/**
 * Background-server state paths.
 *
 * Local and cloud runs are separate products, and dev (source) and prod
 * (installed executable) runs are separate builds: their state files and logs
 * must not overwrite each other, so both the flavor and the build are part of
 * the filename. A dev CLI therefore never adopts — or stops — the server the
 * installed binary manages.
 */

import { join } from "node:path";
import { relayDir, type ServerBuild, serverBuild } from "./paths.ts";

function flavorSuffix(flavor: string | undefined): string {
	return flavor?.trim() === "local" ? "-local" : "-cloud";
}

function buildSuffix(build: ServerBuild): string {
	return build === "dev" ? "-dev" : "";
}

/** `~/.relay/server-<flavor>[-dev].json`. */
export function serverStatePath(
	flavor: string | undefined = process.env.RELAY_FLAVOR,
	build: ServerBuild = serverBuild(),
): string {
	return join(relayDir(), `server${flavorSuffix(flavor)}${buildSuffix(build)}.json`);
}

/** `~/.relay/logs/server-<flavor>[-dev].log`. */
export function serverLogPath(
	flavor: string | undefined = process.env.RELAY_FLAVOR,
	build: ServerBuild = serverBuild(),
): string {
	return join(relayDir(), "logs", `server${flavorSuffix(flavor)}${buildSuffix(build)}.log`);
}
