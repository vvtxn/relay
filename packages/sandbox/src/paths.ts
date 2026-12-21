import { createHash, randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { SandboxError } from "./errors.ts";

export const SANDBOX_DIR_MODE = 0o700;
export const SANDBOX_FILE_MODE = 0o600;

/** Independent, filesystem-safe sandbox id (never derived from a session). */
export function createBoxId(): string {
	return randomBytes(18).toString("base64url");
}

/** Short hash that namespaces runtime sandbox names to one data directory. */
export function dataDirHash(dataDir: string): string {
	return createHash("sha256").update(dataDir).digest("base64url").slice(0, 8);
}

export function sandboxNameFor(dataDir: string, boxId: string): string {
	return `sandbox-${dataDirHash(dataDir)}-${boxId}`;
}

export function boxDir(dataDir: string, boxId: string): string {
	return join(dataDir, boxId);
}

export function manifestPath(dataDir: string, boxId: string): string {
	return join(boxDir(dataDir, boxId), "box.json");
}

export function trashDir(dataDir: string): string {
	return join(dataDir, ".trash");
}

/**
 * One manager per data directory. A stale lock (dead pid) is reclaimed; a live
 * lock is a startup error so two managers cannot fight over the same sandboxes.
 */
export function acquireDataDirLock(dataDir: string): () => void {
	mkdirSync(dataDir, { recursive: true, mode: SANDBOX_DIR_MODE });
	const path = join(dataDir, ".lock");

	const tryLock = (): number | null => {
		try {
			return openSync(path, "wx", SANDBOX_FILE_MODE);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			return null;
		}
	};

	let fd = tryLock();
	if (fd === null) {
		let stale = false;
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown };
			const pid = typeof parsed.pid === "number" ? parsed.pid : null;
			if (pid === null) stale = true;
			else {
				try {
					process.kill(pid, 0);
				} catch (error) {
					stale = (error as NodeJS.ErrnoException).code === "ESRCH";
				}
			}
		} catch {
			stale = true;
		}
		if (!stale) throw new SandboxError({ message: `Another manager owns the sandbox data directory ${dataDir}` });
		rmSync(path, { force: true });
		fd = tryLock();
		if (fd === null) throw new SandboxError({ message: `Could not lock the sandbox data directory ${dataDir}` });
	}

	writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
	closeSync(fd);

	let released = false;
	return () => {
		if (released) return;
		released = true;
		try {
			rmSync(path, { force: true });
		} catch {
			// Best effort; a stale pid is reclaimed on the next start.
		}
	};
}
