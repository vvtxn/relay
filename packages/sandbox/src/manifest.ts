import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SandboxDefinition, SandboxResources } from "./definition.ts";
import { SandboxError } from "./errors.ts";
import { boxDir, manifestPath, SANDBOX_DIR_MODE, SANDBOX_FILE_MODE, trashDir } from "./paths.ts";
import type { SandboxState } from "./types.ts";

export const MANIFEST_VERSION = 1;

export interface SandboxManifest {
	version: number;
	boxId: string;
	ownerId: string;
	scope: string;
	/** Host path mounted for the workspace (for status/projection). */
	workspacePath: string;
	/** Session (thread) that owns this box, when it is not a shared pool box. */
	sessionId?: string;
	sandboxName: string;
	runtime: { kind: string; version: string };
	definition: SandboxDefinition;
	/** Current allocation (may differ from definition.resources after resize). */
	resources: SandboxResources;
	/** Logical source -> resolved host path mount bindings. */
	mounts: Record<string, string>;
	image: string;
	state: SandboxState;
	/** Hash of the runtime credential env; values are never persisted. */
	secretHash?: string;
	createdAt: string;
	lastUsedAt: string;
	pausedAt?: string;
	error?: string;
}

function requireString(value: unknown, field: string): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new SandboxError({ message: `Invalid sandbox manifest: ${field} must be a non-empty string` });
	}
	return value;
}

function parseState(value: unknown): SandboxState {
	switch (value) {
		case "provisioning":
		case "starting":
		case "ready":
		case "busy":
		case "paused":
		case "stopped":
		case "error":
			return value;
		default:
			return "stopped";
	}
}

function parseResources(value: unknown): SandboxResources {
	const raw = (value ?? {}) as Partial<SandboxResources>;
	return {
		cpus: typeof raw.cpus === "number" ? raw.cpus : 1,
		memoryMiB: typeof raw.memoryMiB === "number" ? raw.memoryMiB : 512,
		rootDiskMiB: typeof raw.rootDiskMiB === "number" ? raw.rootDiskMiB : 2048,
	};
}

function parseDefinition(value: unknown): SandboxDefinition {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new SandboxError({ message: "Invalid sandbox manifest: definition must be an object" });
	}
	const raw = value as Partial<SandboxDefinition>;
	return {
		version: 1,
		name: requireString(raw.name, "definition.name"),
		base: requireString(raw.base, "definition.base"),
		packs: Array.isArray(raw.packs) ? raw.packs.filter((entry): entry is string => typeof entry === "string") : [],
		resources: parseResources(raw.resources),
		...(raw.env ? { env: raw.env } : {}),
		...(raw.mounts ? { mounts: raw.mounts } : {}),
	};
}

function parseManifest(raw: unknown): SandboxManifest {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new SandboxError({ message: "Invalid sandbox manifest: expected an object" });
	}
	const value = raw as Record<string, unknown>;
	if (value.version !== MANIFEST_VERSION) {
		throw new SandboxError({ message: `Unsupported sandbox manifest version: ${String(value.version)}` });
	}
	const mountsRaw = (value.mounts ?? {}) as Record<string, unknown>;
	const mounts: Record<string, string> = {};
	for (const [key, entry] of Object.entries(mountsRaw)) {
		if (typeof entry === "string") mounts[key] = entry;
	}
	return {
		version: MANIFEST_VERSION,
		boxId: requireString(value.boxId, "boxId"),
		ownerId: requireString(value.ownerId, "ownerId"),
		scope: requireString(value.scope, "scope"),
		workspacePath: typeof value.workspacePath === "string" ? value.workspacePath : "",
		...(typeof value.sessionId === "string" && value.sessionId ? { sessionId: value.sessionId } : {}),
		sandboxName: requireString(value.sandboxName, "sandboxName"),
		runtime:
			typeof value.runtime === "object" && value.runtime !== null
				? (value.runtime as SandboxManifest["runtime"])
				: { kind: "microsandbox", version: "unknown" },
		definition: parseDefinition(value.definition),
		resources: parseResources(value.resources),
		mounts,
		image: requireString(value.image, "image"),
		state: parseState(value.state),
		...(typeof value.secretHash === "string" ? { secretHash: value.secretHash } : {}),
		createdAt: requireString(value.createdAt, "createdAt"),
		lastUsedAt: requireString(value.lastUsedAt, "lastUsedAt"),
		...(typeof value.pausedAt === "string" ? { pausedAt: value.pausedAt } : {}),
		...(typeof value.error === "string" ? { error: value.error } : {}),
	};
}

/** File-backed sandbox registry. One manifest per sandbox; no shared index. */
export class FileSandboxStore {
	readonly dataDir: string;

	constructor(dataDir: string) {
		this.dataDir = dataDir;
		mkdirSync(dataDir, { recursive: true, mode: SANDBOX_DIR_MODE });
	}

	dir(boxId: string): string {
		return boxDir(this.dataDir, boxId);
	}

	load(boxId: string): SandboxManifest | null {
		const path = manifestPath(this.dataDir, boxId);
		try {
			return parseManifest(JSON.parse(readFileSync(path, "utf8")) as unknown);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			if (error instanceof SandboxError) throw error;
			throw new SandboxError({ message: `Could not read sandbox manifest ${path}`, cause: error });
		}
	}

	list(): SandboxManifest[] {
		let entries: string[];
		try {
			entries = readdirSync(this.dataDir);
		} catch {
			return [];
		}
		const manifests: SandboxManifest[] = [];
		for (const entry of entries) {
			if (entry === ".trash" || entry === ".lock" || entry.startsWith("workspace.tmp-")) continue;
			try {
				const manifest = this.load(entry);
				if (manifest) manifests.push(manifest);
			} catch {
				// Corrupt or legacy manifests are reported when addressed directly.
			}
		}
		return manifests;
	}

	write(manifest: SandboxManifest): void {
		mkdirSync(this.dir(manifest.boxId), { recursive: true, mode: SANDBOX_DIR_MODE });
		const path = manifestPath(this.dataDir, manifest.boxId);
		const tmp = `${path}.${process.pid}.tmp`;
		const persisted: SandboxManifest = { ...manifest, version: MANIFEST_VERSION };
		writeFileSync(tmp, `${JSON.stringify(persisted, null, "\t")}\n`, { mode: SANDBOX_FILE_MODE });
		renameSync(tmp, path);
	}

	trash(manifest: SandboxManifest): string {
		const root = trashDir(this.dataDir);
		mkdirSync(root, { recursive: true, mode: SANDBOX_DIR_MODE });
		const destination = join(root, `${manifest.boxId}-${Date.now()}`);
		try {
			renameSync(this.dir(manifest.boxId), destination);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return destination;
			throw error;
		}
		return destination;
	}

	removeTrash(olderThanMs: number): number {
		const root = trashDir(this.dataDir);
		let entries: string[];
		try {
			entries = readdirSync(root);
		} catch {
			return 0;
		}
		const cutoff = Date.now() - olderThanMs;
		let removed = 0;
		for (const entry of entries) {
			const path = join(root, entry);
			const stamp = Number(entry.slice(entry.lastIndexOf("-") + 1));
			if (!Number.isFinite(stamp) || stamp > cutoff) continue;
			try {
				rmSync(path, { recursive: true, force: true });
				removed += 1;
			} catch {
				// Leave it for the next sweep.
			}
		}
		return removed;
	}
}
