import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isSea } from "node:sea";

const AGENT_DIR = ".relay";

/** Overrides the checkout identity used to key dev server state (set by the source launcher). */
export const RELAY_SOURCE_ROOT_VAR = "RELAY_SOURCE_ROOT";

/** Which Relay build is running: a source checkout or the installed release executable. */
export type ServerBuild = "dev" | "prod";

/**
 * One independently managed Relay server identity.
 *
 * `prod` is the installed executable and owns `~/.relay` (preserving the
 * pre-instance layout). `dev` instances are keyed by the source checkout, so
 * each checkout/worktree owns a separate data root, state file, log, and
 * browser origin. `RELAY_DATA_DIR` is the escape hatch that overrides the root
 * for every process of that instance.
 */
export interface RelayInstance {
	build: ServerBuild;
	/** Stable identity: `prod`, or `dev-<checkout hash>`. */
	id: string;
	/** Directory owning all persistent state, server state, and logs for this instance. */
	root: string;
	/** Source checkout root for dev runs; null for the installed executable. */
	sourceRoot: string | null;
}

export function homeDir(env: Record<string, string | undefined> = process.env): string | undefined {
	return env.HOME ?? env.USERPROFILE;
}

/** Shared base directory (`~/.relay`) for installed data and dev instance roots. */
export function relayBaseDir(env: Record<string, string | undefined> = process.env): string {
	return join(homeDir(env) ?? ".", AGENT_DIR);
}

/**
 * `dev` for a source checkout (or its bundled CLI, always run under plain
 * `node`), `prod` for the installed single executable.
 */
export function serverBuild(): ServerBuild {
	return isSea() ? "prod" : "dev";
}

/** Resolve a path, expanding a leading `~` when the home directory is known. */
export function expandHomePath(value: string, env: Record<string, string | undefined> = process.env): string {
	const home = homeDir(env);
	if (value === "~" || value.startsWith("~/")) return resolve(home ?? ".", value.slice(2));
	return resolve(value);
}

/**
 * The source checkout whose code this dev process belongs to. The launcher
 * pins it in the environment so the bundled CLI and the unbundled server agree;
 * direct source runs derive it from this module's location (three directories
 * below the repo root, the same depth as the bundled CLI entry).
 */
function sourceCheckoutRoot(env: Record<string, string | undefined>): string {
	const explicit = env[RELAY_SOURCE_ROOT_VAR]?.trim();
	if (explicit) return resolve(explicit);
	return resolve(fileURLToPath(new URL("../../../", import.meta.url)));
}

function checkoutId(root: string): string {
	let canonical = root;
	try {
		canonical = realpathSync(root);
	} catch {
		// Missing paths still get a deterministic id from their resolved form.
	}
	return createHash("sha256").update(canonical).digest("hex").slice(0, 8);
}

/** Resolve the instance for this process from the build and environment. */
export function relayInstance(env: Record<string, string | undefined> = process.env): RelayInstance {
	const build = serverBuild();
	const base = relayBaseDir(env);
	const override = env.RELAY_DATA_DIR?.trim();
	if (build === "prod") {
		return {
			build,
			id: "prod",
			root: override ? expandHomePath(override, env) : base,
			sourceRoot: null,
		};
	}
	const sourceRoot = sourceCheckoutRoot(env);
	const hash = checkoutId(sourceRoot);
	return {
		build,
		id: `dev-${hash}`,
		root: override ? expandHomePath(override, env) : join(base, "dev", hash),
		sourceRoot,
	};
}

/** The current instance's data root. All runtime paths derive from this. */
export function relayDir(env: Record<string, string | undefined> = process.env): string {
	return relayInstance(env).root;
}
