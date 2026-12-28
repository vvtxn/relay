import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { getAsset, getAssetKeys, isSea } from "node:sea";
import { RELAY_ENV_VAR, relayEnv, readEnvLayers } from "@vvtxn/relay/core/env-file.ts";
import { relayBaseDir } from "@vvtxn/relay/core/paths.ts";
import { VERSION } from "@vvtxn/relay/version.ts";

/**
 * Single-executable entry point.
 *
 * The SEA contains the CLI/server bundle plus `web/`, `fonts/`, and the
 * `runtime/` Microsandbox dependency tree. On first launch it extracts those
 * assets to a versioned directory under `~/.relay`, then points the normal
 * server at them. In a source checkout this is a no-op and the CLI runs from its
 * usual paths.
 */

function runtimeRoot(): string {
	return join(relayBaseDir(), "runtime", VERSION);
}

function writeAsset(key: string, root: string): void {
	const relative = key.startsWith("runtime/") ? key.slice("runtime/".length) : key;
	const target = resolve(root, relative);
	if (target !== root && !target.startsWith(root + sep)) {
		throw new Error(`Refusing to extract asset outside the runtime directory: ${key}`);
	}
	mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
	// SEA assets carry bytes, not permissions. Runtime packages include helper
	// executables (the Microsandbox manager) and shared libraries, so restore an
	// owner-executable mode there; web/font assets stay private data files.
	const mode = key.startsWith("runtime/") ? 0o700 : 0o600;
	writeFileSync(target, Buffer.from(getAsset(key)), { mode });
}

function ensureRuntime(): void {
	if (!isSea()) return;

	const root = runtimeRoot();
	const marker = join(root, ".complete");
	// Re-extract when the executable itself is newer than the marker. This
	// keeps local rebuilds (same version) from reusing stale assets.
	let needsExtraction = !existsSync(marker);
	if (!needsExtraction) {
		try {
			needsExtraction = statSync(marker).mtimeMs < statSync(process.execPath).mtimeMs;
		} catch {
			needsExtraction = true;
		}
	}

	if (needsExtraction) {
		const keys = getAssetKeys();
		if (keys.length === 0) throw new Error("The Relay executable has no embedded runtime assets");

		rmSync(root, { recursive: true, force: true });
		mkdirSync(root, { recursive: true, mode: 0o700 });
		for (const key of keys) {
			if (key.startsWith("web/") || key.startsWith("fonts/") || key.startsWith("runtime/")) {
				writeAsset(key, root);
			}
		}
		// `createRequire` in the box runtime resolves Microsandbox from this
		// file's directory.
		writeFileSync(join(root, "index.cjs"), "", { mode: 0o600 });
		writeFileSync(marker, `${new Date().toISOString()}\n`, { mode: 0o600 });
	}

	// The embedded assets are authoritative in a SEA. A project or repo `.env`
	// may still point at source paths from development; never use those.
	process.env.RELAY_STATIC_DIR = join(root, "web");
	process.env.RELAY_FONT_DIR = join(root, "fonts");
	// Native runtime packages (Microsandbox) live here and are loaded from disk
	// by the bundled server.
	process.env.RELAY_RUNTIME_ROOT = root;
}

function loadEnvFiles(): void {
	if (!isSea()) return;
	// The installed executable is the `prod` profile unless the process
	// environment overrides it explicitly.
	const env = relayEnv();
	// Most specific first: project cwd, then the home data dir. Values are only
	// filled when absent, so process env > cwd files > home files, and within a
	// directory `.env.<env>` overrides the shared `.env`.
	const roots = [process.cwd(), relayBaseDir()];
	for (const root of roots) {
		const values = readEnvLayers(root, env);
		for (const [key, value] of Object.entries(values)) {
			// Empty values count as unset, matching server config parsing.
			if (value && (process.env[key] === undefined || process.env[key] === "")) process.env[key] = value;
		}
	}
	// Pin the resolved profile after loading: an env file must not be able to
	// switch which profile children (and the background server) select.
	process.env[RELAY_ENV_VAR] = env;
}

// `relay version` is a pure probe: answer before loading env files or
// extracting assets so scripts (and `relay update`'s pre-swap check) stay
// instant and side-effect free.
const command = process.argv[2];
if (command === "version" || command === "--version" || command === "-v") {
	console.log(VERSION);
	process.exit(0);
}

loadEnvFiles();
ensureRuntime();
await import("@vvtxn/cli");
