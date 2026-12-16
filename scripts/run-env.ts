import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { RELAY_ENV_VAR, relayEnv, readEnvLayers } from "../packages/relay/core/env-file.ts";
import { RELAY_SOURCE_ROOT_VAR } from "../packages/relay/core/paths.ts";

/**
 * Environment loader for source commands.
 *
 * Relay reads an environment profile selected by `RELAY_ENV` (default: the
 * build — `dev` for a source checkout). Each directory contributes a shared
 * `.env` plus an environment-specific `.env.<env>` (`.env.dev` for `pnpm
 * relay`), with the specific file winning per key. Files are resolved from the
 * main worktree, the current worktree root, and the working directory; the
 * process environment always wins. Usage:
 *
 *   node scripts/run-env.ts <entrypoint> [args...]
 */

function gitOutput(cwd: string, args: string[]): string | null {
	try {
		const result = spawnSync("git", ["-C", cwd, ...args], {
			stdio: ["ignore", "pipe", "ignore"],
		});
		if (result.error || result.status !== 0) return null;
		return result.stdout.toString();
	} catch {
		return null;
	}
}

/**
 * Directories to read env files from, least to most specific: the main
 * worktree, the current worktree root, then the working directory. Gitignored
 * env files are not copied into linked worktrees, so falling back to the main
 * checkout keeps `pnpm relay` working there.
 */
function envRoots(cwd: string): string[] {
	const current = gitOutput(cwd, ["rev-parse", "--show-toplevel"])?.trim();
	const mainLine = gitOutput(cwd, ["worktree", "list", "--porcelain"])
		?.split("\n")
		.find((line) => line.startsWith("worktree "));
	const main = mainLine?.slice("worktree ".length).trim();
	const roots = [main, current, cwd].filter((root): root is string => !!root);
	return [...new Set(roots)];
}

function loadEnv(processEnv: Record<string, string | undefined>): Record<string, string> {
	const env = relayEnv(processEnv);
	const merged: Record<string, string> = {};
	for (const root of envRoots(process.cwd())) {
		Object.assign(merged, readEnvLayers(root, env));
	}
	for (const [key, value] of Object.entries(processEnv)) {
		if (value) merged[key] = value;
	}
	// Pin the checkout whose source this launcher runs: the bundled CLI and the
	// source server both derive their dev instance id from it.
	merged[RELAY_SOURCE_ROOT_VAR] = fileURLToPath(new URL("..", import.meta.url));
	// Make the resolved profile explicit for the server and every child process.
	merged[RELAY_ENV_VAR] = env;
	return merged;
}

function main(): void {
	const args = process.argv.slice(2);
	if (args.length === 0) {
		console.error("Usage: node scripts/run-env.ts <entrypoint> [args...]");
		process.exit(2);
	}

	const result = spawnSync(process.execPath, args, { env: loadEnv(process.env), stdio: "inherit" });
	process.exit(result.status ?? 1);
}

if (import.meta.main) {
	main();
}
