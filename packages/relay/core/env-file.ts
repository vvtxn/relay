import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { type ServerBuild, serverBuild } from "./paths.ts";

/**
 * Relay environment profiles.
 *
 * `dev` and `prod` map to separate env files (`.env.dev` / `.env.prod`) so a
 * source checkout and the installed release can point at different databases
 * while running side by side. The profile also selects which of the two
 * production Turso databases a build talks to: `pnpm relay` is `dev`, the
 * installed executable is `prod`.
 *
 * `RELAY_ENV` overrides the build-derived default when set explicitly (for
 * example running the bundled CLI against the production database on purpose).
 * It is read from the process environment only: a value inside an env file
 * cannot change which file is loaded and is overwritten after loading.
 */

export type RelayEnv = ServerBuild;

export const RELAY_ENV_VAR = "RELAY_ENV";

/** Resolve the environment profile: explicit `RELAY_ENV` wins, else the build decides. */
export function relayEnv(env: Record<string, string | undefined> = process.env): RelayEnv {
	const raw = env[RELAY_ENV_VAR]?.trim().toLowerCase();
	if (raw === "dev" || raw === "prod") return raw;
	if (raw) throw new Error(`RELAY_ENV must be "dev" or "prod" (got "${env[RELAY_ENV_VAR]}")`);
	return serverBuild();
}

/** `.env.dev` for development, `.env.prod` for production. */
export function relayEnvFileName(env: RelayEnv = relayEnv()): string {
	return `.env.${env}`;
}

/** Reads one env file; a missing or malformed file reads as absent. */
function readEnvFile(path: string): Record<string, string | undefined> | null {
	try {
		return parseEnv(readFileSync(path, "utf8"));
	} catch {
		return null;
	}
}

/**
 * Merges the shared `.env` (cross-environment defaults) with the
 * environment-specific `.env.<env>` from one directory. The specific file wins
 * per key; empty values count as unset, matching server config parsing.
 */
export function readEnvLayers(root: string, env: RelayEnv): Record<string, string> {
	const merged: Record<string, string> = {};
	for (const file of [".env", relayEnvFileName(env)]) {
		const values = readEnvFile(join(root, file));
		if (!values) continue;
		for (const [key, value] of Object.entries(values)) {
			if (value) merged[key] = value;
		}
	}
	return merged;
}
