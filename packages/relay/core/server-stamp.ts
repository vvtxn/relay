import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { VERSION } from "../version.ts";
import { type RelayInstance, relayInstance } from "./paths.ts";

/**
 * Identity stamp for the code serving a Relay process.
 *
 * The CLI compares its own stamp with the running server's stamp before
 * attaching: a matching stamp reuses the process, a different one replaces a
 * managed dev server so source edits are visible after the next launch.
 *
 * - Dev: content hash of the runtime packages (server/client/relay/sandbox) in
 *   the checkout. The tree is small enough to read on every launch.
 * - Prod: the executable's size/mtime plus the version. Hashing a ~280 MB SEA
 *   on every command would be wasteful; any rebuilt or replaced binary changes
 *   its stat.
 */

const DEV_PACKAGES = ["packages/server", "packages/client", "packages/relay", "packages/sandbox/src"];
const DEV_FILES = ["package.json", "pnpm-lock.yaml", "packages/sandbox/package.json"];
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".json"]);

function digest(...parts: string[]): string {
	const hash = createHash("sha256");
	for (const part of parts) {
		hash.update(part);
		hash.update("\0");
	}
	return hash.digest("hex").slice(0, 12);
}

function collectFiles(root: string, dir: string, files: string[]): void {
	const path = join(root, dir);
	if (!existsSync(path)) return;
	for (const entry of readdirSync(path, { withFileTypes: true })) {
		if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
		const child = join(dir, entry.name);
		if (entry.isDirectory()) {
			collectFiles(root, child, files);
		} else if (entry.isFile()) {
			const dot = entry.name.lastIndexOf(".");
			const ext = dot >= 0 ? entry.name.slice(dot) : "";
			if (SOURCE_EXTENSIONS.has(ext)) files.push(child);
		}
	}
}

function devStamp(sourceRoot: string): string {
	const files: string[] = [];
	for (const dir of DEV_PACKAGES) collectFiles(sourceRoot, dir, files);
	for (const file of DEV_FILES) {
		if (existsSync(join(sourceRoot, file))) files.push(file);
	}
	files.sort();
	const hash = createHash("sha256");
	for (const file of files) {
		hash.update(file.split(sep).join("/"));
		hash.update("\0");
		hash.update(readFileSync(join(sourceRoot, file)));
		hash.update("\0");
	}
	return hash.digest("hex").slice(0, 12);
}

/** Short stamp of the server code that this process would run. */
export function serverStamp(instance: RelayInstance = relayInstance()): string {
	if (instance.build === "prod") {
		let binary = "missing";
		try {
			const stat = statSync(process.execPath);
			binary = `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
		} catch {
			// Keep a deterministic version-only stamp if the executable cannot be stat'd.
		}
		return digest(VERSION, binary);
	}
	if (!instance.sourceRoot) return digest(VERSION, "dev");
	return devStamp(instance.sourceRoot);
}
