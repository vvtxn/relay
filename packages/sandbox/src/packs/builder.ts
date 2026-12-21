import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { Readable, Transform } from "node:stream";
import { createGzip } from "node:zlib";
import { dirname, join, relative, resolve } from "node:path";
import { SandboxError, toSandboxError } from "../errors.ts";
import { sha256Hex } from "../canonical.ts";
import { DEBIAN_SNAPSHOT, baseImageFor, packSpecFor, type BaseImageSpec, type PackSpec } from "./spec.ts";

const FETCH_TIMEOUT_MS = 10 * 60_000;
const OCI_IMAGE_MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const OCI_IMAGE_INDEX = "application/vnd.oci.image.index.v1+json";
const OCI_IMAGE_CONFIG = "application/vnd.oci.image.config.v1+json";
const OCI_LAYER_GZIP = "application/vnd.oci.image.layer.v1.tar+gzip";

export interface PackRecord {
	version: 1;
	name: string;
	hash: string;
	diffId: string;
	blobDigest: string;
	size: number;
	env?: Record<string, string>;
}

export interface OciDescriptor {
	mediaType: string;
	digest: string;
	size: number;
}

interface BaseManifest {
	schemaVersion: number;
	mediaType?: string;
	config: OciDescriptor;
	layers: OciDescriptor[];
}

interface BaseConfig {
	architecture?: string;
	os?: string;
	config?: {
		Env?: string[];
		Cmd?: string[];
		Entrypoint?: string[];
		WorkingDir?: string;
		User?: string;
		Labels?: Record<string, string>;
		[key: string]: unknown;
	};
	rootfs?: { type: string; diff_ids: string[] };
	history?: Array<{ created?: string; created_by?: string; empty_layer?: boolean }>;
	[key: string]: unknown;
}

interface DebianPackage {
	name: string;
	version: string;
	architecture: string;
	filename: string;
	sha256: string;
	depends: string[];
	preDepends: string[];
	provides: string[];
}

interface DebianIndex {
	byName: Map<string, DebianPackage[]>;
	byProvide: Map<string, DebianPackage[]>;
}

function run(command: string, args: string[], options: { cwd?: string; timeoutMs?: number } = {}): Promise<void> {
	return new Promise((resolvePromise, reject) => {
		const child = spawn(command, args, {
			cwd: options.cwd,
			stdio: ["ignore", "ignore", "pipe"],
		});
		let stderr = "";
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(
				new SandboxError({ message: `${command} timed out after ${options.timeoutMs ?? FETCH_TIMEOUT_MS}ms` }),
			);
		}, options.timeoutMs ?? FETCH_TIMEOUT_MS);
		child.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			if (code === 0) resolvePromise();
			else reject(new SandboxError({ message: `${command} exited with code ${code}: ${stderr.trim()}` }));
		});
	});
}

function runCapture(command: string, args: string[], timeoutMs = FETCH_TIMEOUT_MS): Promise<Buffer> {
	return new Promise((resolvePromise, reject) => {
		const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
		const chunks: Buffer[] = [];
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new SandboxError({ message: `${command} timed out after ${timeoutMs}ms` }));
		}, timeoutMs);
		child.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			if (code === 0) resolvePromise(Buffer.concat(chunks));
			else reject(new SandboxError({ message: `${command} exited with code ${code}: ${stderr.trim()}` }));
		});
	});
}

function parseDebianStanzas(text: string): DebianPackage[] {
	const packages: DebianPackage[] = [];
	for (const stanza of text.split("\n\n")) {
		const fields = new Map<string, string>();
		let current = "";
		for (const line of stanza.split("\n")) {
			if (line.startsWith(" ") || line.startsWith("\t")) {
				if (current) fields.set(current, `${fields.get(current) ?? ""}\n${line.trim()}`);
				continue;
			}
			const match = /^([A-Za-z0-9-]+):\s*(.*)$/.exec(line);
			if (!match?.[1]) continue;
			current = match[1];
			fields.set(current, match[2] ?? "");
		}
		const name = fields.get("Package");
		const version = fields.get("Version");
		const filename = fields.get("Filename");
		const sha256 = fields.get("SHA256");
		if (!name || !version || !filename || !sha256) continue;
		const splitList = (value: string | undefined): string[] =>
			(value ?? "")
				.split(",")
				.map((entry) => entry.trim())
				.filter(Boolean);
		const provides = splitList(fields.get("Provides")).map((entry) => entry.split("(")[0]?.trim() ?? "");
		const pkg: DebianPackage = {
			name,
			version,
			architecture: fields.get("Architecture") ?? "amd64",
			filename,
			sha256,
			depends: splitList(fields.get("Depends")),
			preDepends: splitList(fields.get("Pre-Depends")),
			provides: provides.filter(Boolean),
		};
		packages.push(pkg);
	}
	return packages;
}

function buildDebianIndex(packages: DebianPackage[]): DebianIndex {
	const byName = new Map<string, DebianPackage[]>();
	const byProvide = new Map<string, DebianPackage[]>();
	for (const pkg of packages) {
		const list = byName.get(pkg.name) ?? [];
		list.push(pkg);
		byName.set(pkg.name, list);
		for (const provided of pkg.provides) {
			const providers = byProvide.get(provided) ?? [];
			providers.push(pkg);
			byProvide.set(provided, providers);
		}
	}
	return { byName, byProvide };
}

function pickPackage(index: DebianIndex, name: string): DebianPackage | undefined {
	const entries = index.byName.get(name);
	if (entries && entries.length > 0) {
		return (
			entries.find((entry) => entry.architecture === "amd64") ??
			entries.find((entry) => entry.architecture === "all") ??
			entries[0]
		);
	}
	const providers = index.byProvide.get(name);
	return providers?.find((entry) => entry.architecture === "amd64") ?? providers?.[0];
}

function resolveDebianClosure(index: DebianIndex, roots: readonly string[]): DebianPackage[] {
	const selected = new Map<string, DebianPackage>();
	const visit = (pkg: DebianPackage): void => {
		if (selected.has(pkg.name)) return;
		selected.set(pkg.name, pkg);
		for (const group of [...pkg.preDepends, ...pkg.depends]) {
			const alternatives = group.split("|").map((entry) => entry.trim());
			let chosen: DebianPackage | undefined;
			for (const alternative of alternatives) {
				const name = alternative.split(/[\s(:]/)[0]?.trim();
				if (!name) continue;
				chosen = pickPackage(index, name);
				if (chosen) break;
			}
			if (!chosen) {
				throw new SandboxError({
					message: `Could not resolve Debian dependency ${JSON.stringify(group)} of ${pkg.name}`,
				});
			}
			visit(chosen);
		}
	};
	for (const root of roots) {
		const pkg = pickPackage(index, root);
		if (!pkg) throw new SandboxError({ message: `Unknown Debian package ${JSON.stringify(root)}` });
		visit(pkg);
	}
	return [...selected.values()].sort((left, right) => left.name.localeCompare(right.name));
}

function parseArEntries(buffer: Buffer): Array<{ name: string; data: Buffer }> {
	const magic = "!<arch>\n";
	if (buffer.subarray(0, 8).toString("utf8") !== magic) {
		throw new SandboxError({ message: "Invalid .deb archive: bad ar magic" });
	}
	const entries: Array<{ name: string; data: Buffer }> = [];
	let offset = 8;
	while (offset + 60 <= buffer.length) {
		const header = buffer.subarray(offset, offset + 60).toString("utf8");
		const name = header.slice(0, 16).trim().replace(/\/$/, "");
		const sizeText = header.slice(48, 58).trim();
		const size = Number.parseInt(sizeText, 10);
		if (!Number.isFinite(size) || size < 0) break;
		const start = offset + 60;
		const end = start + size;
		if (end > buffer.length) break;
		entries.push({ name, data: buffer.subarray(start, end) });
		offset = end + (size % 2);
	}
	return entries;
}

function safeGuestPath(root: string, guestPath: string): string {
	if (!guestPath.startsWith("/")) throw new SandboxError({ message: `Pack path must be absolute: ${guestPath}` });
	const target = resolve(root, `.${guestPath}`);
	const rel = relative(root, target);
	if (rel.startsWith("..") || rel.includes(`..${"/"}`)) {
		throw new SandboxError({ message: `Pack path escapes root: ${guestPath}` });
	}
	return target;
}

function copyOrLink(source: string, destination: string): void {
	mkdirSync(dirname(destination), { recursive: true });
	if (!existsSync(destination)) {
		try {
			// Hard links keep the layout cheap; fall back to copies on other filesystems.
			linkSync(source, destination);
		} catch {
			try {
				copyFileSync(source, destination);
			} catch (error) {
				throw toSandboxError(error, `Could not stage blob ${source}`);
			}
		}
	}
}

const MERGED_USR_PATHS: ReadonlyArray<readonly [string, string]> = [
	["bin", "usr/bin"],
	["sbin", "usr/sbin"],
	["lib", "usr/lib"],
	["lib64", "usr/lib64"],
];

function mergeInto(source: string, destination: string): void {
	if (!existsSync(destination)) {
		mkdirSync(dirname(destination), { recursive: true });
		renameSync(source, destination);
		return;
	}
	const sourceStat = lstatSync(source);
	const destinationStat = lstatSync(destination);
	if (sourceStat.isDirectory() && destinationStat.isDirectory()) {
		for (const entry of readdirSync(source)) {
			mergeInto(join(source, entry), join(destination, entry));
		}
		rmSync(source, { recursive: true, force: true });
		return;
	}
	rmSync(destination, { recursive: true, force: true });
	renameSync(source, destination);
}

/**
 * Debian packages still install into /bin, /sbin, /lib, /lib64 even though the
 * base image uses usrmerge symlinks (bin -> usr/bin, ...). Extracting a package
 * creates real directories there, which would mask the base symlinks and hide
 * base files such as /bin/sh. Fold those paths into /usr instead.
 */
function mergeUsrMergePaths(root: string): void {
	for (const [sourceName, targetName] of MERGED_USR_PATHS) {
		const source = join(root, sourceName);
		if (!existsSync(source)) continue;
		if (!lstatSync(source).isDirectory()) continue;
		mergeInto(source, join(root, targetName));
	}
}

export interface PackBuilderOptions {
	/** Root for cached downloads, blobs, and pack records. */
	storeDir: string;
	/** Progress log sink; defaults to silent. */
	log?: (message: string) => void;
}

/**
 * Own pinned artifact pack builder. It verifies every pinned input hash,
 * resolves Debian dependency closures from a pinned snapshot index, and writes
 * deterministic rootfs layers to a content-addressed store. No container
 * engine or root privileges are required.
 *
 * Build-time host tools: tar, xz (via tar), unzip.
 */
export class PackBuilder {
	readonly storeDir: string;
	private readonly log: (message: string) => void;
	private readonly inflight = new Map<string, Promise<unknown>>();
	private debianIndexPromise: Promise<DebianIndex> | null = null;
	private registryTokenPromise: Promise<string> | null = null;

	constructor(options: PackBuilderOptions) {
		this.storeDir = resolve(options.storeDir);
		this.log = options.log ?? (() => {});
		mkdirSync(this.blobsDir, { recursive: true, mode: 0o700 });
		mkdirSync(this.downloadsDir, { recursive: true, mode: 0o700 });
		mkdirSync(this.packsDir, { recursive: true, mode: 0o700 });
		mkdirSync(this.tmpDir, { recursive: true, mode: 0o700 });
	}

	get blobsDir(): string {
		return join(this.storeDir, "blobs", "sha256");
	}

	get downloadsDir(): string {
		return join(this.storeDir, "downloads", "sha256");
	}

	get packsDir(): string {
		return join(this.storeDir, "packs");
	}

	get tmpDir(): string {
		return join(this.storeDir, "tmp");
	}

	blobPath(digest: string): string {
		const hex = digest.startsWith("sha256:") ? digest.slice("sha256:".length) : digest;
		return join(this.blobsDir, hex);
	}

	private recordPath(hash: string): string {
		return join(this.packsDir, `${hash}.json`);
	}

	private async singleFlight<T>(key: string, fn: () => Promise<T>): Promise<T> {
		const existing = this.inflight.get(key) as Promise<T> | undefined;
		if (existing) return existing;
		const promise = fn().finally(() => {
			this.inflight.delete(key);
		});
		this.inflight.set(key, promise);
		return promise;
	}

	private async downloadVerified(
		url: string,
		sha256: string,
		destination: string,
		headers: Record<string, string> = {},
	): Promise<void> {
		if (existsSync(destination)) return;
		const tmp = `${destination}.partial-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
		mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
		this.log(`sandbox: fetch ${url}`);
		const response = await fetch(url, {
			headers,
			redirect: "follow",
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		});
		if (!response.ok || !response.body) {
			throw new SandboxError({ message: `Could not download ${url}: ${response.status} ${response.statusText}` });
		}
		const hash = createHash("sha256");
		const tap = new Transform({
			transform(chunk: Buffer, _encoding, callback) {
				hash.update(chunk);
				callback(null, chunk);
			},
		});
		try {
			await pipeline(Readable.fromWeb(response.body as never), tap, createWriteStream(tmp, { mode: 0o600 }));
			const actual = hash.digest("hex");
			if (actual !== sha256) {
				throw new SandboxError({
					message: `Integrity mismatch for ${url}: expected ${sha256}, got ${actual}`,
				});
			}
			renameSync(tmp, destination);
		} catch (error) {
			rmSync(tmp, { force: true });
			throw error;
		}
	}

	private async downloadPinned(url: string, sha256: string): Promise<string> {
		const path = join(this.downloadsDir, sha256);
		await this.downloadVerified(url, sha256, path);
		return path;
	}

	private async downloadBlob(descriptor: OciDescriptor, source: { base: BaseImageSpec }): Promise<string> {
		const hex = descriptor.digest.slice("sha256:".length);
		const destination = join(this.blobsDir, hex);
		if (existsSync(destination)) return destination;
		const digest = descriptor.digest;
		const token = await this.registryToken(source.base.repository);
		await this.downloadVerified(
			`https://${source.base.registry}/v2/${source.base.repository}/blobs/${digest}`,
			hex,
			destination,
			{ Authorization: `Bearer ${token}`, Accept: "*/*" },
		);
		return destination;
	}

	private async registryToken(repository: string): Promise<string> {
		if (!this.registryTokenPromise) {
			this.registryTokenPromise = (async () => {
				const url = `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repository}:pull`;
				const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
				if (!response.ok) {
					throw new SandboxError({
						message: `Registry auth failed: ${response.status} ${response.statusText}`,
					});
				}
				const body = (await response.json()) as { token?: unknown };
				if (typeof body.token !== "string" || !body.token) {
					throw new SandboxError({ message: "Registry auth response did not include a token" });
				}
				return body.token;
			})().catch((error: unknown) => {
				this.registryTokenPromise = null;
				throw error;
			});
		}
		return await this.registryTokenPromise;
	}

	/** Download and verify one pack layer; cached by pack content hash. */
	async ensurePack(name: string): Promise<PackRecord> {
		const spec = packSpecFor(name);
		return await this.singleFlight(`pack:${spec.hash}`, () => this.ensurePackInternal(spec));
	}

	private async ensurePackInternal(spec: PackSpec): Promise<PackRecord> {
		const recordPath = this.recordPath(spec.hash);
		if (existsSync(recordPath)) {
			const record = JSON.parse(readFileSync(recordPath, "utf8")) as PackRecord;
			if (record.blobDigest && existsSync(this.blobPath(record.blobDigest))) return record;
		}
		this.log(`sandbox: build pack ${spec.name} (${spec.hash.slice(0, 12)})`);
		const root = mkdtempSync(join(this.tmpDir, `pack-${spec.name}-`));
		try {
			if (spec.debianPackages?.length) {
				await this.extractDebianPackages(root, spec.debianPackages);
			}
			for (const archive of spec.archives ?? []) {
				await this.extractArchive(root, archive);
			}
			for (const file of spec.files ?? []) {
				const target = safeGuestPath(root, file.path);
				mkdirSync(dirname(target), { recursive: true });
				writeFileSync(target, file.content, { mode: file.mode ?? 0o644 });
				chmodSync(target, file.mode ?? 0o644);
			}
			for (const link of spec.symlinks ?? []) {
				const target = safeGuestPath(root, link.path);
				mkdirSync(dirname(target), { recursive: true });
				rmSync(target, { force: true });
				symlinkSync(link.target, target);
			}
			for (const entry of spec.executables ?? []) {
				const path = safeGuestPath(root, entry);
				if (existsSync(path)) chmodSync(path, 0o755);
			}
			const layer = await this.createLayerFromRoot(root);
			const record: PackRecord = {
				version: 1,
				name: spec.name,
				hash: spec.hash,
				diffId: layer.diffId,
				blobDigest: layer.blobDigest,
				size: layer.size,
				...(spec.env ? { env: { ...spec.env } } : {}),
			};
			const tmp = `${recordPath}.partial-${process.pid}`;
			writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
			renameSync(tmp, recordPath);
			this.log(`sandbox: pack ${spec.name} ready (${(layer.size / 1024 / 1024).toFixed(1)} MiB)`);
			return record;
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}

	private async debianIndex(): Promise<DebianIndex> {
		if (!this.debianIndexPromise) {
			this.debianIndexPromise = (async () => {
				const packagesUrl = `${DEBIAN_SNAPSHOT.baseUrl}/${DEBIAN_SNAPSHOT.packagesPath}`;
				const packagesPath = await this.downloadPinned(packagesUrl, DEBIAN_SNAPSHOT.packagesSha256);
				const decompressed = await runCapture("xz", ["-dc", packagesPath]);
				const index = buildDebianIndex(parseDebianStanzas(decompressed.toString("utf8")));
				return index;
			})().catch((error: unknown) => {
				this.debianIndexPromise = null;
				throw error;
			});
		}
		return await this.debianIndexPromise;
	}

	private async extractDebianPackages(root: string, roots: readonly string[]): Promise<void> {
		const index = await this.debianIndex();
		const packages = resolveDebianClosure(index, roots);
		this.log(`sandbox: ${roots.length} requested / ${packages.length} resolved Debian packages`);
		for (const pkg of packages) {
			const url = `${DEBIAN_SNAPSHOT.baseUrl}/${pkg.filename}`;
			const debPath = await this.downloadPinned(url, pkg.sha256);
			await this.extractDeb(root, debPath);
		}
		mergeUsrMergePaths(root);
	}

	private async extractDeb(root: string, debPath: string): Promise<void> {
		const entries = parseArEntries(readFileSync(debPath));
		const data = entries.find((entry) => entry.name.startsWith("data.tar"));
		if (!data) throw new SandboxError({ message: `Debian package has no data archive: ${debPath}` });
		const suffix = data.name.endsWith(".zst") ? "tar.zst" : data.name.endsWith(".gz") ? "tar.gz" : "tar.xz";
		const temp = join(this.tmpDir, `deb-${process.pid}-${Math.random().toString(16).slice(2)}.${suffix}`);
		try {
			writeFileSync(temp, data.data);
			await run("tar", ["-xf", temp, "-C", root, "--no-same-owner"]);
		} finally {
			rmSync(temp, { force: true });
		}
	}

	private async extractArchive(
		root: string,
		archive: { url: string; sha256: string; dest: string; strip?: number },
	): Promise<void> {
		const archivePath = await this.downloadPinned(archive.url, archive.sha256);
		const dest = safeGuestPath(root, archive.dest);
		mkdirSync(dest, { recursive: true });
		if (archivePath.endsWith(".zip") || archive.url.endsWith(".zip")) {
			await run("unzip", ["-q", "-o", archivePath, "-d", dest]);
			return;
		}
		const args = ["-xf", archivePath, "-C", dest, "--no-same-owner"];
		if (archive.strip && archive.strip > 0) args.push(`--strip-components=${archive.strip}`);
		await run("tar", args);
	}

	private async createLayerFromRoot(root: string): Promise<{ diffId: string; blobDigest: string; size: number }> {
		const tempBlob = join(this.tmpDir, `layer-${process.pid}-${Math.random().toString(16).slice(2)}.tar.gz`);
		const child = spawn(
			"tar",
			[
				"--sort=name",
				"--mtime=@0",
				"--owner=0",
				"--group=0",
				"--numeric-owner",
				"--format=gnu",
				"-C",
				root,
				"-cf",
				"-",
				".",
			],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
		let stderr = "";
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		const diffHash = createHash("sha256");
		const blobHash = createHash("sha256");
		let size = 0;
		const diffTap = new Transform({
			transform(chunk: Buffer, _encoding, callback) {
				diffHash.update(chunk);
				callback(null, chunk);
			},
		});
		const blobTap = new Transform({
			transform(chunk: Buffer, _encoding, callback) {
				blobHash.update(chunk);
				size += chunk.length;
				callback(null, chunk);
			},
		});
		const closed = new Promise<void>((resolvePromise, rejectPromise) => {
			child.once("error", rejectPromise);
			child.once("close", (code) => {
				if (code === 0) resolvePromise();
				else rejectPromise(new SandboxError({ message: `tar failed creating pack layer: ${stderr.trim()}` }));
			});
		});
		try {
			if (!child.stdout) throw new SandboxError({ message: "tar did not expose stdout" });
			await pipeline(
				child.stdout,
				diffTap,
				createGzip({ level: 6 }),
				blobTap,
				createWriteStream(tempBlob, { mode: 0o600 }),
			);
			await closed;
			const diffId = `sha256:${diffHash.digest("hex")}`;
			const blobDigest = `sha256:${blobHash.digest("hex")}`;
			const destination = this.blobPath(blobDigest);
			if (!existsSync(destination)) renameSync(tempBlob, destination);
			else rmSync(tempBlob, { force: true });
			return { diffId, blobDigest, size };
		} catch (error) {
			rmSync(tempBlob, { force: true });
			child.kill("SIGKILL");
			throw error;
		}
	}

	/** Ensure every pack in a definition exists in the store; returns records sorted by pack name. */
	async ensurePacks(packs: readonly string[]): Promise<PackRecord[]> {
		const names = [...new Set(packs)].sort();
		const records: PackRecord[] = [];
		for (const name of names) records.push(await this.ensurePack(name));
		return records;
	}

	/** Ensure the pinned base manifest + blobs are in the store; returns manifest and config. */
	async ensureBase(baseId: string): Promise<{ manifest: BaseManifest; config: BaseConfig }> {
		const base = baseImageFor(baseId);
		return await this.singleFlight(`base:${base.id}`, async () => {
			const token = await this.registryToken(base.repository);
			const manifestUrl = `https://${base.registry}/v2/${base.repository}/manifests/${base.manifestDigest}`;
			const response = await fetch(manifestUrl, {
				headers: {
					Authorization: `Bearer ${token}`,
					Accept: `${OCI_IMAGE_MANIFEST}, application/vnd.docker.distribution.manifest.v2+json`,
				},
				signal: AbortSignal.timeout(120_000),
			});
			if (!response.ok) {
				throw new SandboxError({
					message: `Could not fetch base manifest: ${response.status} ${response.statusText}`,
				});
			}
			const bytes = Buffer.from(await response.arrayBuffer());
			const actualDigest = `sha256:${sha256Hex(bytes)}`;
			if (actualDigest !== base.manifestDigest) {
				throw new SandboxError({
					message: `Base manifest digest mismatch: expected ${base.manifestDigest}, got ${actualDigest}`,
				});
			}
			const manifest = JSON.parse(bytes.toString("utf8")) as BaseManifest;
			const manifestBlob = this.blobPath(base.manifestDigest);
			if (!existsSync(manifestBlob)) writeFileSync(manifestBlob, bytes);
			const configPath = await this.downloadBlob(manifest.config, { base });
			const config = JSON.parse(readFileSync(configPath, "utf8")) as BaseConfig;
			for (const layer of manifest.layers) await this.downloadBlob(layer, { base });
			return { manifest, config };
		});
	}

	/**
	 * Compose the OCI image archive for a definition in `tmpDir`, returning its
	 * path and tag. Layers are the pinned base plus each pack layer in order.
	 */
	async composeOciArchive(
		definition: { base: string; packs: readonly string[] },
		tag: string,
	): Promise<{ archivePath: string; env: Record<string, string> }> {
		const { manifest: baseManifest, config: baseConfig } = await this.ensureBase(definition.base);
		const packRecords = await this.ensurePacks(definition.packs);
		const config: BaseConfig = structuredClone(baseConfig);
		const env = new Map<string, string>();
		for (const entry of config.config?.Env ?? []) {
			const index = entry.indexOf("=");
			if (index > 0) env.set(entry.slice(0, index), entry.slice(index + 1));
		}
		const packEnv: Record<string, string> = {};
		for (const record of packRecords) Object.assign(packEnv, record.env ?? {});
		for (const [key, value] of Object.entries(packEnv)) env.set(key, value);
		config.config = { ...(config.config ?? {}), Env: [...env.entries()].map(([key, value]) => `${key}=${value}`) };
		config.rootfs = {
			type: config.rootfs?.type ?? "layers",
			diff_ids: [...(config.rootfs?.diff_ids ?? []), ...packRecords.map((record) => record.diffId)],
		};
		config.history = [
			...(config.history ?? []),
			...packRecords.map((record) => ({
				created: "1970-01-01T00:00:00Z",
				created_by: `sandbox pack ${record.name}@${record.hash.slice(0, 12)}`,
			})),
		];

		const layout = mkdtempSync(join(this.tmpDir, "oci-"));
		try {
			mkdirSync(join(layout, "blobs", "sha256"), { recursive: true });
			const linkBlob = (digest: string): void => {
				const source = this.blobPath(digest);
				const target = join(layout, "blobs", "sha256", digest.slice("sha256:".length));
				if (!existsSync(target)) copyOrLink(source, target);
			};
			for (const layer of baseManifest.layers) linkBlob(layer.digest);
			for (const record of packRecords) linkBlob(record.blobDigest);

			const configBytes = Buffer.from(JSON.stringify(config));
			const configDigest = `sha256:${sha256Hex(configBytes)}`;
			const configPath = join(layout, "blobs", "sha256", configDigest.slice("sha256:".length));
			writeFileSync(configPath, configBytes);

			const layers: OciDescriptor[] = [
				...baseManifest.layers.map((layer) => {
					const mediaType = layer.mediaType.includes("zstd")
						? "application/vnd.oci.image.layer.v1.tar+zstd"
						: OCI_LAYER_GZIP;
					return { mediaType, digest: layer.digest, size: layer.size };
				}),
				...packRecords.map((record) => ({
					mediaType: OCI_LAYER_GZIP,
					digest: record.blobDigest,
					size: record.size,
				})),
			];
			const imageManifest = {
				schemaVersion: 2,
				mediaType: OCI_IMAGE_MANIFEST,
				config: {
					mediaType: OCI_IMAGE_CONFIG,
					digest: configDigest,
					size: configBytes.length,
				},
				layers,
			};
			const manifestBytes = Buffer.from(JSON.stringify(imageManifest));
			const manifestDigest = `sha256:${sha256Hex(manifestBytes)}`;
			writeFileSync(join(layout, "blobs", "sha256", manifestDigest.slice("sha256:".length)), manifestBytes);

			const index = {
				schemaVersion: 2,
				mediaType: OCI_IMAGE_INDEX,
				manifests: [
					{
						mediaType: OCI_IMAGE_MANIFEST,
						digest: manifestDigest,
						size: manifestBytes.length,
						annotations: { "org.opencontainers.image.ref.name": tag },
					},
				],
			};
			writeFileSync(join(layout, "index.json"), JSON.stringify(index));
			writeFileSync(join(layout, "oci-layout"), JSON.stringify({ imageLayoutVersion: "1.0.0" }));

			const archivePath = `${layout}.tar`;
			await run("tar", ["-cf", archivePath, "-C", layout, "."]);
			rmSync(layout, { recursive: true, force: true });
			return { archivePath, env: packEnv };
		} catch (error) {
			rmSync(layout, { recursive: true, force: true });
			throw toSandboxError(error, "Could not compose sandbox image");
		}
	}
}
