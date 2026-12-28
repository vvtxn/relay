import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { homeDir } from "@vvtxn/relay/core/paths.ts";

/**
 * Shell detection and PATH wiring for the installed executable.
 *
 * `relay update` adds its directory to the user's shell profile behind a
 * marked, idempotent block when it is not already on PATH. `relay remove`
 * strips the same block.
 */

export type SupportedShell = "bash" | "zsh" | "fish" | "nu";

export const SUPPORTED_SHELLS: readonly SupportedShell[] = ["bash", "zsh", "fish", "nu"];

const BLOCK_START = "# >>> relay >>>";
const BLOCK_END = "# <<< relay <<<";
const BLOCK_PATTERN = /# >>> relay >>>[\s\S]*?# <<< relay <<<\r?\n?/g;

/** Map a shell name or executable path to a supported shell. */
export function parseShell(value: string | undefined): SupportedShell | null {
	if (!value) return null;
	const name = basename(value).replace(/^-/, "").toLowerCase();
	if (name === "bash") return "bash";
	if (name === "zsh") return "zsh";
	if (name === "fish") return "fish";
	if (name === "nu" || name === "nushell") return "nu";
	return null;
}

function processComm(pid: number): string | null {
	try {
		return readFileSync(`/proc/${pid}/comm`, "utf8").trim();
	} catch {
		return null;
	}
}

function processParent(pid: number): number | null {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const close = stat.lastIndexOf(")");
		if (close < 0) return null;
		const fields = stat
			.slice(close + 1)
			.trim()
			.split(/\s+/);
		// After the `(comm)` field: state is index 0, ppid is index 1.
		const ppid = Number.parseInt(fields[1] ?? "", 10);
		return Number.isFinite(ppid) && ppid > 0 ? ppid : null;
	} catch {
		return null;
	}
}

/**
 * Determine the user's interactive shell: walk the parent process chain for a
 * known shell (so `bash -c 'fish'`-style nesting resolves to the closest one),
 * then fall back to `$SHELL`.
 */
export function detectShell(env: Record<string, string | undefined> = process.env): SupportedShell | null {
	let pid = process.ppid;
	for (let depth = 0; depth < 16 && pid > 1; depth++) {
		const shell = parseShell(processComm(pid) ?? undefined);
		if (shell) return shell;
		pid = processParent(pid) ?? 0;
	}
	return parseShell(env.SHELL);
}

/** The rc/config file a shell reads on interactive startup. */
export function shellConfigPath(shell: SupportedShell, env: Record<string, string | undefined> = process.env): string {
	const home = homeDir(env) ?? ".";
	const xdgConfig = env.XDG_CONFIG_HOME || join(home, ".config");
	switch (shell) {
		case "bash":
			return join(home, ".bashrc");
		case "zsh":
			return join(env.ZDOTDIR || home, ".zshrc");
		case "fish":
			return join(xdgConfig, "fish", "config.fish");
		case "nu":
			return join(xdgConfig, "nushell", "config.nu");
	}
}

function quoteDouble(value: string): string {
	return value.replace(/[\\"$`]/g, (char) => `\\${char}`);
}

function pathBlock(shell: SupportedShell, dir: string): string {
	const escaped = quoteDouble(dir);
	let body: string;
	switch (shell) {
		case "bash":
		case "zsh":
			body = `case ":$PATH:" in\n\t*:"${escaped}":*) ;;\n\t*) export PATH="${escaped}:$PATH" ;;\nesac`;
			break;
		case "fish":
			body = `if not contains -- "${escaped}" $PATH\n\tset -gx PATH "${escaped}" $PATH\nend`;
			break;
		case "nu":
			body = `$env.PATH = ($env.PATH | prepend "${escaped}" | uniq)`;
			break;
	}
	return `${BLOCK_START}\n${body}\n${BLOCK_END}\n`;
}

function canonical(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

/** True when `dir` is already listed in `PATH` (or on a profile's marked block). */
export function isDirOnPath(dir: string, env: Record<string, string | undefined> = process.env): boolean {
	const target = canonical(dir);
	const entries = (env.PATH ?? "").split(delimiter).filter((entry) => entry.length > 0);
	return entries.some((entry) => canonical(entry) === target);
}

export interface PathWireResult {
	status: "added" | "updated" | "unchanged";
	file: string;
}

/**
 * Insert (or update) Relay's marked PATH block in the shell's config file.
 * Idempotent: running it again with the same directory is a no-op.
 */
export function ensureShellPath(
	shell: SupportedShell,
	dir: string,
	env: Record<string, string | undefined> = process.env,
): PathWireResult {
	const file = shellConfigPath(shell, env);
	let existing = "";
	try {
		existing = readFileSync(file, "utf8");
	} catch {
		existing = "";
	}
	const hadBlock = new RegExp(BLOCK_START).test(existing);
	const stripped = existing.replace(BLOCK_PATTERN, "").replace(/\n+$/, "");
	const block = pathBlock(shell, dir);
	const next = stripped.length > 0 ? `${stripped}\n\n${block}` : block;
	if (next === existing) return { status: "unchanged", file };
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, next);
	return { status: hadBlock ? "updated" : "added", file };
}

/** Remove Relay's marked PATH block from one config file. Returns true if it changed. */
export function stripShellPathBlock(file: string): boolean {
	let existing: string;
	try {
		existing = readFileSync(file, "utf8");
	} catch {
		return false;
	}
	if (!existing.includes(BLOCK_START)) return false;
	const stripped = existing.replace(BLOCK_PATTERN, "").replace(/\n+$/, "");
	const next = stripped.length > 0 ? `${stripped}\n` : "";
	if (next === existing) return false;
	writeFileSync(file, next);
	return true;
}

/** Every shell config file Relay may have edited for this user. */
export function shellConfigPaths(env: Record<string, string | undefined> = process.env): string[] {
	return SUPPORTED_SHELLS.map((shell) => shellConfigPath(shell, env));
}

/** Whether a config file exists (used by tests/remove to keep output quiet). */
export function shellConfigExists(file: string): boolean {
	return existsSync(file);
}
