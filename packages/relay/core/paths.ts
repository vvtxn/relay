import { join } from "node:path";
import { isSea } from "node:sea";

const AGENT_DIR = ".relay";

/** Which Relay build is running: a source checkout or the installed release executable. */
export type ServerBuild = "dev" | "prod";

export function homeDir(): string | undefined {
	return process.env.HOME ?? process.env.USERPROFILE;
}

export function relayDir(): string {
	return join(homeDir() ?? ".", AGENT_DIR);
}

/**
 * `dev` for a source checkout (or its bundled CLI, always run under plain
 * `node`), `prod` for the installed single executable. Dev and prod runs keep
 * separate default ports, supervisor state files, and server logs, so both can
 * run side by side without one attaching to — or stopping — the other.
 */
export function serverBuild(): ServerBuild {
	return isSea() ? "prod" : "dev";
}
