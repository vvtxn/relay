import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isSea } from "node:sea";
import { parseEnv } from "node:util";
import type { HealthResponse } from "@vvtxn/client/protocol.ts";
import { relayDir } from "@vvtxn/relay/core/paths.ts";
import { DEFAULT_SERVER_URL, config } from "./config.ts";
import { ensureServer, stopServerIfRunning } from "./server.ts";

/**
 * `relay setup` — choose how this installation runs.
 *
 * 1. Fully local (default): SQLite on this machine, loopback auto-auth, boxes
 *    run locally. No accounts, no cloud services.
 * 2. Cloud sync: Turso stores sessions and GitHub signs users in, while the
 *    agent and its boxes keep running on this machine. "Cloud" is a database,
 *    not a computer.
 *
 * The choice is persisted to `.env` and takes effect on the next launch; the
 * command restarts the background server so the new mode is validated now.
 */

const USAGE = `Usage: relay setup [--local | --cloud]

Configures how this Relay installation runs.

  1. Fully local (default)   SQLite on this machine; no accounts; boxes run locally.
  2. Sync via your cloud     Turso stores sessions and GitHub signs users in;
                             the agent and its boxes still run on this machine.

The choice is saved to relay's .env file. --cloud prompts for the Turso and
GitHub App values; when run non-interactively it reads them from the
environment instead.`;

interface EnvFile {
	lines: string[];
	values: Record<string, string | undefined>;
}

/** The .env the running form of Relay actually reads. */
function envPath(): string {
	return isSea() ? join(relayDir(), ".env") : join(process.cwd(), ".env");
}

function readEnvFile(): EnvFile {
	const path = envPath();
	let text = "";
	try {
		text = readFileSync(path, "utf8").replace(/\r\n/g, "\n");
	} catch {
		text = "";
	}
	let values: Record<string, string | undefined> = {};
	try {
		values = parseEnv(text);
	} catch {
		// A malformed file is rewritten by the next save; keep going with defaults.
	}
	return { lines: text === "" ? [] : text.split("\n"), values };
}

function formatEnvValue(value: string): string {
	// Keep URLs, tokens, and ids readable; quote anything with spaces or quotes.
	if (/^[A-Za-z0-9_\-.:/@+]+$/.test(value)) return value;
	return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
}

function setEnvValue(lines: string[], key: string, value: string): string[] {
	const rendered = `${key}=${formatEnvValue(value)}`;
	const pattern = new RegExp(`^\\s*#?\\s*${key}\\s*=`);
	const next = [...lines];
	const index = next.findLastIndex((line) => pattern.test(line));
	if (index >= 0) {
		next[index] = rendered;
		return next;
	}
	// Drop trailing blank lines before appending so the file stays tidy.
	while (next.length > 0 && next[next.length - 1]?.trim() === "") next.pop();
	next.push(rendered, "");
	return next;
}

function writeEnvFile(lines: string[]): void {
	const path = envPath();
	mkdirSync(dirname(path), { recursive: true });
	const body = `${lines.join("\n").replace(/\n+$/, "")}\n`;
	const tmp = `${path}.${process.pid}.tmp`;
	try {
		// The file holds API credentials: private permissions, write-then-rename.
		writeFileSync(tmp, body, { mode: 0o600 });
		renameSync(tmp, path);
	} catch (error) {
		try {
			rmSync(tmp, { force: true });
		} catch {
			// Best-effort cleanup.
		}
		throw error;
	}
}

interface LineReader {
	ask(prompt: string, hidden?: boolean): Promise<string>;
	close(): void;
}

/**
 * One raw-mode line reader for the whole command. Using one reader (instead of
 * a readline interface per prompt) keeps pasted multi-line input intact and
 * lets secret prompts suppress echo without losing buffered lines.
 */
function createLineReader(): LineReader {
	const stdin = process.stdin;
	const stdout = process.stdout;
	stdin.setRawMode(true);
	stdin.resume();
	stdin.setEncoding("utf8");

	let buffered = "";
	let waiter: { resolve: (line: string) => void; hidden: boolean } | null = null;
	let closed = false;

	const flush = () => {
		while (waiter) {
			const match = /[\r\n]/.exec(buffered);
			if (!match) return;
			const index = match.index;
			const newlineLength = buffered[index] === "\r" && buffered[index + 1] === "\n" ? 2 : 1;
			const line = buffered.slice(0, index);
			buffered = buffered.slice(index + newlineLength);
			const current = waiter;
			waiter = null;
			if (current.hidden) stdout.write("\n");
			current.resolve(line);
		}
	};

	const onData = (chunk: string) => {
		for (const char of chunk) {
			if (char === "\u0003") {
				stdout.write("\n");
				cleanup();
				process.exit(130);
			}
			if (char === "\u007f" || char === "\b") {
				if (buffered.length > 0 && !/[\r\n]$/.test(buffered)) {
					buffered = buffered.slice(0, -1);
					if (waiter && !waiter.hidden) stdout.write("\b \b");
				}
				continue;
			}
			if (char === "\r" || char === "\n") {
				buffered += "\n";
				continue;
			}
			buffered += char;
			if (waiter && !waiter.hidden) stdout.write(char);
		}
		flush();
	};

	const cleanup = () => {
		if (closed) return;
		closed = true;
		stdin.off("data", onData);
		stdin.setRawMode(false);
		stdin.pause();
	};

	stdin.on("data", onData);

	return {
		ask(prompt, hidden = false) {
			stdout.write(prompt);
			return new Promise<string>((resolve) => {
				waiter = { resolve, hidden };
				flush();
			});
		},
		close: cleanup,
	};
}

let activeReader: LineReader | null = null;

function lineReader(): LineReader {
	return (activeReader ??= createLineReader());
}

function closeLineReader(): void {
	activeReader?.close();
	activeReader = null;
}

async function chooseMode(): Promise<"local" | "cloud"> {
	console.log("How should Relay run?\n");
	console.log("  1. Fully local (default)  SQLite on this machine; no accounts.");
	console.log("  2. Sync via your cloud    Turso sessions + GitHub sign-in; execution stays local.\n");
	const answer = (await lineReader().ask("Choose [1]: ")).trim().toLowerCase();
	if (answer === "" || answer === "1" || answer === "local") return "local";
	if (answer === "2" || answer === "cloud") return "cloud";
	throw new Error("Please choose 1 or 2.");
}

interface Field {
	key: string;
	label: string;
	secret?: boolean;
	required?: boolean;
}

async function promptField(field: Field, existing: string, interactive: boolean): Promise<string> {
	if (!interactive) {
		if (existing === "" && field.required) {
			throw new Error(`${field.key} is required. Set it in the environment, or run interactively.`);
		}
		return existing;
	}
	const hint = existing === "" ? "" : field.secret ? " (leave blank to keep the saved value)" : ` [${existing}]`;
	const question = `${field.label}${hint}: `;
	const raw = await lineReader().ask(question, field.secret ?? false);
	const answer = field.secret ? raw : raw.trim();
	const value = answer === "" ? existing : answer;
	if (value === "" && field.required) throw new Error(`${field.label} is required.`);
	return value;
}

async function fetchHealth(serverUrl: string): Promise<HealthResponse | null> {
	try {
		const response = await fetch(`${serverUrl}/api/health`, { signal: AbortSignal.timeout(5_000) });
		if (!response.ok) return null;
		return (await response.json()) as HealthResponse;
	} catch {
		return null;
	}
}

/** Stop both flavors' background servers; switching modes shares one port. */
async function stopServers(): Promise<void> {
	const local = await stopServerIfRunning("local");
	const cloud = await stopServerIfRunning("cloud");
	if (local || cloud) console.log("Stopped the running background server.");
}

async function configureLocal(): Promise<void> {
	// A source checkout selects the mode with the package script, not the env
	// file (`pnpm relay` exports RELAY_FLAVOR itself), so there is nothing to write.
	if (!isSea()) {
		console.log("Source checkout: run `pnpm relay:local` for local mode; no .env change is needed.");
		return;
	}
	await stopServers();
	const { lines } = readEnvFile();
	writeEnvFile(setEnvValue(lines, "RELAY_FLAVOR", "local"));
	console.log(`Saved local mode to ${envPath()}.`);
	console.log("Relay runs fully on this machine: SQLite at ~/.relay/relay.db, no sign-in, boxes local.");
	console.log("Run `relay` to start.");
}

async function configureCloud(interactive: boolean): Promise<void> {
	const { lines, values } = readEnvFile();
	const existing = (key: string) => process.env[key] ?? values[key] ?? "";

	console.log("Cloud sync stores sessions in Turso and signs users in with GitHub.\n");
	console.log("GitHub App (Settings → Developer settings → GitHub Apps → New GitHub App):");
	console.log(`  Callback URL: ${new URL("/api/auth/callback", DEFAULT_SERVER_URL).toString()}`);
	console.log("  Permissions → Account permissions → Email addresses: Read-only\n");

	const next: Record<string, string> = {};
	next.TURSO_DB_URL = await promptField(
		{ key: "TURSO_DB_URL", label: "Turso database URL", required: true },
		existing("TURSO_DB_URL"),
		interactive,
	);
	if (!/^(?:libsql|turso|https):\/\//i.test(next.TURSO_DB_URL)) {
		throw new Error("TURSO_DB_URL must be a libsql://, turso://, or https:// URL.");
	}
	next.TURSO_DB_TOKEN = await promptField(
		{ key: "TURSO_DB_TOKEN", label: "Turso database token", secret: true, required: true },
		existing("TURSO_DB_TOKEN"),
		interactive,
	);
	next.GITHUB_APP_CLIENT_ID = await promptField(
		{ key: "GITHUB_APP_CLIENT_ID", label: "GitHub App client id", required: true },
		existing("GITHUB_APP_CLIENT_ID"),
		interactive,
	);
	next.GITHUB_APP_CLIENT_SECRET = await promptField(
		{ key: "GITHUB_APP_CLIENT_SECRET", label: "GitHub App client secret", secret: true, required: true },
		existing("GITHUB_APP_CLIENT_SECRET"),
		interactive,
	);
	next.RELAY_FLAVOR = "cloud";

	await stopServers();
	let updated = lines;
	for (const [key, value] of Object.entries(next)) {
		// The installed executable stores its mode in the env file; a source
		// checkout runs the mode from the package script, so only write the
		// credentials there.
		if (key === "RELAY_FLAVOR" && !isSea()) continue;
		updated = setEnvValue(updated, key, value);
	}
	writeEnvFile(updated);
	// Make the values visible to the server this process is about to start.
	for (const [key, value] of Object.entries(next)) process.env[key] = value;

	console.log(`\nSaved cloud-sync settings to ${envPath()}.`);
	if (!isSea()) console.log("Source checkout: run `pnpm relay` for sync mode (`pnpm relay:local` stays local).");
	console.log("The agent and its boxes still run on this machine.\n");

	if (config.serverUrl !== DEFAULT_SERVER_URL) {
		console.log(
			`Note: this CLI is pointed at ${config.serverUrl}; run \`relay connect --local\` to return to its own server.`,
		);
		return;
	}

	console.log("Starting the cloud-mode server…");
	const state = await ensureServer({ cwd: process.cwd() });
	// `pid: 0` means the CLI attached to a server it did not start (for example a
	// foreground `relay serve`). Restarting it is the only way the new settings
	// take effect, and validating the old process would be misleading.
	if (state.pid === 0) {
		console.log(
			`A Relay server is already running at ${state.url} but was not started by setup. ` +
				"Restart it (or stop it), then run `relay` to apply the new settings.",
		);
		return;
	}
	const health = await fetchHealth(state.url);
	if (!health || health.flavor !== "cloud") {
		throw new Error(`The server at ${state.url} did not start in cloud mode. Check its log and ~/.relay/.env.`);
	}
	const methods = Array.isArray(health.authMethods) ? health.authMethods : [];
	if (!methods.includes("github")) {
		throw new Error("GitHub sign-in is not enabled. Check GITHUB_APP_CLIENT_ID and GITHUB_APP_CLIENT_SECRET.");
	}
	console.log(`Cloud sync is ready at ${state.url} (auth: ${methods.join(" + ")}).`);
	console.log("Next: `relay login` to sign in, or `relay` to start.");
}

export async function runSetupCommand(args: string[]): Promise<void> {
	let local = false;
	let cloud = false;
	for (const arg of args) {
		if (arg === "--local") local = true;
		else if (arg === "--cloud") cloud = true;
		else if (arg === "--help" || arg === "-h") {
			console.log(USAGE);
			return;
		} else if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
	}
	if (local && cloud) throw new Error("Choose either --local or --cloud.");

	const interactive = Boolean(process.stdin.isTTY);
	try {
		if (!local && !cloud) {
			if (!interactive) throw new Error("Non-interactive: pass --local or --cloud.");
			const choice = await chooseMode();
			if (choice === "local") await configureLocal();
			else await configureCloud(interactive);
			return;
		}
		if (cloud) await configureCloud(interactive);
		else await configureLocal();
	} finally {
		if (interactive) closeLineReader();
	}
}
