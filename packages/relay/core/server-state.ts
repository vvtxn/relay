/**
 * Background-server state paths.
 *
 * Dev (source) and prod (installed executable) runs are separate builds: their
 * state files and logs must not overwrite each other, so the build is part of
 * the filename. A dev CLI therefore never adopts — or stops — the server the
 * installed binary manages.
 */

import { join } from "node:path";
import { relayDir, type ServerBuild, serverBuild } from "./paths.ts";

function buildSuffix(build: ServerBuild): string {
	return build === "dev" ? "-dev" : "";
}

/** `~/.relay/server[-dev].json`. */
export function serverStatePath(build: ServerBuild = serverBuild()): string {
	return join(relayDir(), `server${buildSuffix(build)}.json`);
}

/** `~/.relay/logs/server[-dev].log`. */
export function serverLogPath(build: ServerBuild = serverBuild()): string {
	return join(relayDir(), "logs", `server${buildSuffix(build)}.log`);
}
