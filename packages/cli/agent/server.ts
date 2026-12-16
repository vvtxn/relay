/**
 * Supervises the background Relay server shared by the TUI and the browser.
 *
 * `relay` and `relay web` call {@link ensureServer}: they attach to a healthy
 * server or start one detached, so a single backend serves every client. Each
 * {@link RelayInstance} (the installed executable, or one source checkout) owns
 * its own data root, state file, log, port lease, and code stamp. The server
 * binds its configured port, writes its state once listening, and the CLI
 * discovers the actual URL from it — ports are addresses, not identities.
 *
 * A managed server with a different code stamp is restarted automatically, so
 * source edits are visible on the next `pnpm relay`. The CLI picks a free
 * loopback address when an instance's preferred port is taken and remembers it
 * as that instance's lease; `RELAY_PORT` remains an explicit one-run override.
 */

import { type ChildProcess } from "node:child_process";
import {
	closeSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer as createNetServer } from "node:net";
import { dirname, join } from "node:path";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";
import { spawnDetached } from "@vvtxn/relay/core/command.ts";
import type { HealthResponse, SettingsResponse } from "@vvtxn/client/protocol.ts";
import { relayEnv } from "@vvtxn/relay/core/env-file.ts";
import {
	RELAY_SOURCE_ROOT_VAR,
	relayBaseDir,
	relayInstance,
	type RelayInstance,
	serverBuild,
	type ServerBuild,
} from "@vvtxn/relay/core/paths.ts";
import { serverLogPath, serverPortPath, serverStatePath, type ServerState } from "@vvtxn/relay/core/server-state.ts";
import { serverStamp } from "@vvtxn/relay/core/server-stamp.ts";
import { encodeWorkspaceToken } from "@vvtxn/relay/core/workspace-token.ts";
import { resolveWorkspacePath } from "./config.ts";
import { openBrowser } from "./open.ts";

const DEFAULT_PORT = 7433;
/** Source runs prefer this for their first instance so an installed binary can keep {@link DEFAULT_PORT}. */
const DEV_PORT = 7444;
const HEALTH_TIMEOUT_MS = 1_000;
/** Cold starts (module compile + schema init) can far exceed the old 10s cap. */
const DEFAULT_START_TIMEOUT_MS = 120_000;
const STOP_TIMEOUT_MS = 5_000;
const API_KEY_TIMEOUT_MS = 10 * 60_000;
const POLL_INTERVAL_MS = 100;
/** How long to look for a server another process may be starting after a port conflict. */
const CONFLICT_GRACE_MS = 3_000;
/** Retries when a freshly allocated loopback port races with another bind. */
const MAX_PORT_ATTEMPTS = 4;
/** Exit code the server uses when its port is taken (`EX_TEMPFAIL` from sysexits). */
const EXIT_ADDR_IN_USE = 75;

export type { ServerState };

function currentInstance(): RelayInstance {
	return relayInstance();
}

function statePath(instance: RelayInstance = currentInstance()): string {
	return serverStatePath(instance);
}

function logPath(instance: RelayInstance = currentInstance()): string {
	return serverLogPath(instance);
}

/** User-facing command for this packaging. */
function relayCommand(subcommand?: string): string {
	const base = serverBuild() === "prod" ? "relay" : "pnpm relay";
	return subcommand ? `${base} ${subcommand}` : base;
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export function readState(): ServerState | null {
	return readStateAt(statePath());
}

function readStateAt(path: string): ServerState | null {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ServerState>;
		if (typeof parsed.url !== "string" || typeof parsed.port !== "number" || typeof parsed.pid !== "number") {
			return null;
		}
		const build = parsed.build === "dev" || parsed.build === "prod" ? parsed.build : undefined;
		return {
			url: parsed.url,
			port: parsed.port,
			pid: parsed.pid,
			startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
			cwd: typeof parsed.cwd === "string" ? parsed.cwd : "",
			webUrl: typeof parsed.webUrl === "string" ? parsed.webUrl : parsed.url,
			...(build ? { build } : {}),
			...(typeof parsed.instance === "string" ? { instance: parsed.instance } : {}),
			...(typeof parsed.stamp === "string" ? { stamp: parsed.stamp } : {}),
			...(typeof parsed.dataDir === "string" ? { dataDir: parsed.dataDir } : {}),
		};
	} catch {
		return null;
	}
}

function clearState(): void {
	clearStateAt(statePath());
}

function clearStateAt(path: string): void {
	try {
		rmSync(path, { force: true });
	} catch {
		// Already gone.
	}
}

interface HealthProbe {
	ok: boolean;
	/** Build advertised by the server; absent on servers older than the dev/prod split. */
	build?: ServerBuild;
	/** Instance identity advertised by the server; absent on older servers. */
	instance?: string;
	/** Code stamp advertised by the server; absent on older servers. */
	stamp?: string;
}

/** Parsed `/api/health` payload, or null when the server is unreachable. */
export async function fetchHealth(serverUrl: string, timeoutMs = 5_000): Promise<HealthResponse | null> {
	try {
		const response = await fetch(`${serverUrl}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
		if (!response.ok) return null;
		return (await response.json()) as HealthResponse;
	} catch {
		return null;
	}
}

async function probeHealth(url: string): Promise<HealthProbe> {
	const health = await fetchHealth(url, HEALTH_TIMEOUT_MS);
	if (!health || health.status !== "ok") return { ok: false };
	const build = health.build === "dev" || health.build === "prod" ? health.build : undefined;
	return {
		ok: true,
		...(build ? { build } : {}),
		...(typeof health.instance === "string" ? { instance: health.instance } : {}),
		...(typeof health.stamp === "string" ? { stamp: health.stamp } : {}),
	};
}

async function isHealthy(url: string): Promise<boolean> {
	return (await probeHealth(url)).ok;
}

/** True when a health probe names exactly the instance and code stamp this process expects. */
function healthMatches(health: HealthProbe, instance: RelayInstance, stamp: string): boolean {
	return health.build === instance.build && health.instance === instance.id && health.stamp === stamp;
}

/** Explicit `RELAY_PORT` for this run, or null when the instance's lease/default should be used. */
function explicitPort(): number | null {
	const raw = process.env.RELAY_PORT?.trim();
	if (!raw) return null;
	const parsed = Number(raw);
	if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65_535) {
		throw new Error(`RELAY_PORT must be a positive integer <= 65535 (got "${raw}")`);
	}
	return parsed;
}

function defaultPort(build: ServerBuild): number {
	return build === "dev" ? DEV_PORT : DEFAULT_PORT;
}

function readPortLease(instance: RelayInstance): number | null {
	try {
		const parsed = JSON.parse(readFileSync(serverPortPath(instance), "utf8")) as { port?: unknown };
		const port = parsed.port;
		return typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65_535 ? port : null;
	} catch {
		return null;
	}
}

function writePortLease(instance: RelayInstance, port: number): void {
	const path = serverPortPath(instance);
	try {
		mkdirSync(instance.root, { recursive: true, mode: 0o700 });
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		const tmp = `${path}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify({ port }, null, "\t") + "\n", { mode: 0o600 });
		renameSync(tmp, path);
	} catch {
		// Best effort: a missing lease just falls back to the build default.
	}
}

/** Ask the OS for a currently free loopback port (the server still binds it strictly). */
function allocateFreePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createNetServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address !== null ? address.port : 0;
			server.close((error) => {
				if (error) reject(error);
				else if (port > 0) resolve(port);
				else reject(new Error("Could not allocate a free loopback port"));
			});
		});
	});
}

function startTimeoutMs(): number {
	const raw = Number(process.env.RELAY_START_TIMEOUT_MS);
	return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_START_TIMEOUT_MS;
}

function loopbackUrl(port: number): string {
	return `http://127.0.0.1:${port}`;
}

/** State for a healthy server the CLI attached to but did not spawn (no PID). */
function adoptedState(url: string, port: number, cwd: string, instance: RelayInstance, stamp: string): ServerState {
	return {
		url,
		port,
		pid: 0,
		startedAt: "",
		cwd,
		webUrl: url,
		build: instance.build,
		instance: instance.id,
		stamp,
		dataDir: instance.root,
	};
}

/** Arguments that re-launch this program as a foreground server. */
function serverArgs(): string[] {
	// In a SEA the executable is the server entry; re-exec it with `serve`.
	if (isSea()) return ["serve"];
	const entry = fileURLToPath(new URL("../../server/entry.ts", import.meta.url));
	return [entry];
}

function spawnServer(port: number, cwd: string, instance: RelayInstance): ChildProcess {
	const stateFile = statePath(instance);
	mkdirSync(instance.root, { recursive: true, mode: 0o700 });
	mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 });
	mkdirSync(dirname(logPath(instance)), { recursive: true, mode: 0o700 });

	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined) env[key] = value;
	}
	env.RELAY_WORKSPACE = cwd;
	env.RELAY_PORT = String(port);
	env.RELAY_STATE_FILE = stateFile;
	// Pin the resolved root/checkout so the server cannot disagree with the CLI
	// about which instance it is serving.
	env.RELAY_DATA_DIR = instance.root;
	if (instance.sourceRoot) env[RELAY_SOURCE_ROOT_VAR] = instance.sourceRoot;

	// A new process group (detached) survives the terminal closing; stdout and
	// stderr are appended to the shared server log for startup diagnostics.
	const child = spawnDetached(process.execPath, { args: serverArgs(), env, logFile: logPath(instance) });
	child.unref();
	return child;
}

/** Last lines of the background server log, for startup failure messages. */
function readLogTail(maxLines = 15, maxBytes = 32 * 1024): string {
	try {
		const path = logPath();
		const size = statSync(path).size;
		const start = Math.max(0, size - maxBytes);
		const file = openSync(path, "r");
		try {
			const buffer = Buffer.alloc(size - start);
			let read = 0;
			while (read < buffer.length) {
				const chunk = readSync(file, buffer, read, buffer.length - read, start + read);
				if (chunk === 0) break;
				read += chunk;
			}
			// oxlint-disable-next-line no-control-regex -- strip ANSI color codes from the log tail
			const text = new TextDecoder().decode(buffer.subarray(0, read)).replace(/\x1b\[[0-9;]*m/g, "");
			const lines = text.split("\n");
			if (start > 0) lines.shift();
			return lines
				.filter((line) => line.trim() !== "")
				.slice(-maxLines)
				.join("\n")
				.trim();
		} finally {
			closeSync(file);
		}
	} catch {
		return "";
	}
}

/** Build the error shown when the background server could not be started. */
function startupFailure(detail: string): Error {
	const parts = [`Relay server failed to start: ${detail}`];
	const tail = readLogTail();
	if (tail) parts.push("", "Last server log lines:", tail);
	parts.push("", `Full log: ${logPath()}`);
	return new Error(parts.join("\n"));
}

type StartOutcome =
	/** A healthy server is reachable. */
	| { kind: "started"; state: ServerState }
	/** The spawned server exited because its port is taken. */
	| { kind: "addr-in-use" }
	/** The spawned server exited for another reason (bad config, missing env…). */
	| { kind: "exited"; detail: string }
	/** The timeout elapsed while the server was still starting. */
	| { kind: "timeout"; detail: string };

/** Wait until the spawned server is healthy, exits, or the timeout elapses. */
async function awaitStart(
	child: ChildProcess,
	port: number,
	cwd: string,
	instance: RelayInstance,
	stamp: string,
): Promise<StartOutcome> {
	const startedAt = Date.now();
	const deadline = startedAt + startTimeoutMs();
	const exit: { status: number | null } = { status: null };
	child.once("exit", (code) => {
		exit.status = code ?? -1;
	});
	let hintShown = false;
	while (Date.now() < deadline) {
		const state = readState();
		if (state && state.pid > 0) {
			const health = await probeHealth(state.url);
			if (health.ok && healthMatches(health, instance, stamp)) return { kind: "started", state };
		}
		const url = loopbackUrl(port);
		const health = await probeHealth(url);
		if (health.ok && healthMatches(health, instance, stamp)) {
			return { kind: "started", state: adoptedState(url, port, cwd, instance, stamp) };
		}
		if (exit.status !== null) {
			if (exit.status === EXIT_ADDR_IN_USE) return { kind: "addr-in-use" };
			return { kind: "exited", detail: `the server exited (code ${exit.status})` };
		}
		if (!hintShown && Date.now() - startedAt > 3_000) {
			hintShown = true;
			console.log("Waiting for the Relay server to start (the first run may take a while)…");
		}
		await delay(POLL_INTERVAL_MS);
	}
	const timeout = startTimeoutMs();
	return {
		kind: "timeout",
		detail: `the server did not become healthy within ${
			timeout >= 1_000 ? `${Math.round(timeout / 1_000)}s` : `${timeout}ms`
		}`,
	};
}

/** After a port conflict, give a server another process is starting a moment to appear. */
async function waitForRunningServer(
	port: number,
	cwd: string,
	instance: RelayInstance,
	stamp: string,
): Promise<ServerState | null> {
	const deadline = Date.now() + CONFLICT_GRACE_MS;
	while (Date.now() < deadline) {
		const state = readState();
		if (state && state.pid > 0) {
			const health = await probeHealth(state.url);
			if (health.ok && healthMatches(health, instance, stamp)) return state;
		}
		const url = loopbackUrl(port);
		const health = await probeHealth(url);
		if (health.ok && healthMatches(health, instance, stamp)) {
			return adoptedState(url, port, cwd, instance, stamp);
		}
		await delay(150);
	}
	return null;
}

/** Signal a recorded managed server and wait for its listener to go away. */
async function terminateRecorded(state: ServerState): Promise<void> {
	if (state.pid > 0) {
		try {
			process.kill(state.pid, "SIGTERM");
		} catch {
			// Already gone.
		}
	}
	const deadline = Date.now() + STOP_TIMEOUT_MS;
	while (Date.now() < deadline && (await isHealthy(state.url))) await delay(100);
}

let legacyDevChecked = false;

/**
 * One-time migration from the pre-instance layout, where a dev server shared
 * `~/.relay/server-dev.json` with the installed binary's data root.
 */
async function stopLegacyDevServer(instance: RelayInstance): Promise<void> {
	if (instance.build !== "dev" || legacyDevChecked) return;
	legacyDevChecked = true;
	const legacyPath = join(relayBaseDir(), "server-dev.json");
	const legacy = readStateAt(legacyPath);
	if (!legacy) return;
	const health = await probeHealth(legacy.url);
	if (health.ok) {
		if (legacy.pid <= 0) {
			throw new Error(
				`A previous dev Relay server is still running at ${legacy.url}. ` +
					`Stop it, then run \`${relayCommand()}\` again.`,
			);
		}
		console.log(`Stopping the previous dev server at ${legacy.url} (state moved to ${instance.root}).`);
		await terminateRecorded(legacy);
	}
	clearStateAt(legacyPath);
}

/** State for an explicitly attached server (no PID; the CLI never manages it). */
function attachState(url: string, cwd: string, health: HealthProbe): ServerState {
	let port = 0;
	try {
		const parsed = new URL(url);
		port = parsed.port ? Number(parsed.port) : 0;
	} catch {
		// A malformed URL was already rejected by the health probe.
	}
	return {
		url,
		port,
		pid: 0,
		startedAt: "",
		cwd,
		webUrl: url,
		...(health.build ? { build: health.build } : {}),
		...(health.instance ? { instance: health.instance } : {}),
		...(health.stamp ? { stamp: health.stamp } : {}),
	};
}

function describeInstance(instance: RelayInstance): string {
	return instance.build === "dev" ? `dev instance ${instance.id}` : "installed (prod) server";
}

/**
 * Resolve a usable server. An explicit `RELAY_SERVER_URL` is attached to, never
 * managed. Otherwise a healthy server of this instance with the current code
 * stamp is reused; a managed server running stale code is restarted; a healthy
 * server on the preferred address is adopted only when its identity and stamp
 * match (e.g. a foreground `relay serve`). Fresh instances bind a free loopback
 * port and remember it as their lease.
 */
export async function ensureServer(options: { cwd: string }): Promise<ServerState> {
	const instance = currentInstance();
	const stamp = serverStamp(instance);
	const explicitUrl = process.env.RELAY_SERVER_URL;
	if (explicitUrl) {
		const url = explicitUrl.replace(/\/+$/, "");
		const health = await probeHealth(url);
		if (!health.ok) throw new Error(`Cannot reach the Relay server at ${url}.`);
		return attachState(url, options.cwd, health);
	}

	await stopLegacyDevServer(instance);

	const existing = readState();
	if (existing) {
		const health = await probeHealth(existing.url);
		if (health.ok) {
			if (existing.instance && existing.instance !== instance.id) {
				throw new Error(
					`The Relay state in ${instance.root} belongs to instance ${existing.instance}, not ${instance.id}. ` +
						"Use a separate RELAY_DATA_DIR for each instance.",
				);
			}
			if (healthMatches(health, instance, stamp)) return existing;
			if (existing.pid > 0) {
				console.log(
					`Restarting Relay ${instance.build} server: code changed (${health.stamp ?? "legacy"} → ${stamp}).`,
				);
				await terminateRecorded(existing);
				clearState();
			} else {
				// A persisted adopted state should not exist; drop it and re-evaluate the port.
				clearState();
			}
		} else {
			clearState();
		}
	}

	const requestedPort = explicitPort();
	const leased = readPortLease(instance);
	let target = requestedPort ?? leased ?? defaultPort(instance.build);

	// Adopt a healthy foreground `relay serve` on the preferred address when it
	// is this exact instance/stamp; otherwise pick another address (or report a
	// conflict when RELAY_PORT pinned the port).
	const preferredUrl = loopbackUrl(target);
	const preferredHealth = await probeHealth(preferredUrl);
	if (preferredHealth.ok) {
		if (healthMatches(preferredHealth, instance, stamp)) {
			if (requestedPort === null) writePortLease(instance, target);
			return adoptedState(preferredUrl, target, options.cwd, instance, stamp);
		}
		if (preferredHealth.build === instance.build && preferredHealth.instance === instance.id) {
			throw new Error(
				`A Relay ${instance.build} server for this instance is already running at ${preferredUrl} with stale code ` +
					`(${preferredHealth.stamp ?? "legacy"} → ${stamp}). Restart that server, then run \`${relayCommand()}\` again.`,
			);
		}
		if (requestedPort !== null) {
			throw new Error(
				`Relay at ${preferredUrl} is ${preferredHealth.instance ?? "another Relay server"}, not this ${describeInstance(instance)}. ` +
					"Choose another RELAY_PORT or stop it.",
			);
		}
		target = 0;
	}

	let attempts = 0;
	while (true) {
		if (target === 0) target = await allocateFreePort();
		const outcome = await awaitStart(
			spawnServer(target, options.cwd, instance),
			target,
			options.cwd,
			instance,
			stamp,
		);
		if (outcome.kind === "started") {
			if (requestedPort === null) writePortLease(instance, outcome.state.port);
			return outcome.state;
		}
		if (outcome.kind === "exited") throw startupFailure(outcome.detail);
		if (outcome.kind === "timeout") {
			throw startupFailure(
				`${outcome.detail} (it may still be starting; run \`${relayCommand()}\` again to attach)`,
			);
		}

		// The address was taken from under us: another CLI may be bringing this
		// same instance up on it right now. Adopt it if so; otherwise move on.
		const winner = await waitForRunningServer(target, options.cwd, instance, stamp);
		if (winner) {
			if (requestedPort === null) writePortLease(instance, winner.port);
			return winner;
		}
		if (requestedPort !== null || attempts >= MAX_PORT_ATTEMPTS) {
			const detail =
				requestedPort !== null
					? `port ${requestedPort} is already in use and is not answering as this Relay instance. Stop the process holding it or unset RELAY_PORT.`
					: `could not find a free loopback port after ${MAX_PORT_ATTEMPTS + 1} attempts.`;
			throw startupFailure(detail);
		}
		attempts += 1;
		target = 0;
	}
}

export type ApiKeyStatus =
	| { status: "configured" }
	/**
	 * No key has been saved for the selected provider yet. The label names the
	 * selection that needs one (absent on malformed bodies).
	 */
	| { status: "missing"; label?: string }
	/** The server could not be reached or failed to answer. */
	| { status: "unreachable"; detail: string };

/** Probe `/api/settings` for whether the caller has an LLM API key configured. */
export async function apiKeyStatus(serverUrl: string): Promise<ApiKeyStatus> {
	try {
		const response = await fetch(`${serverUrl}/api/settings`, {
			signal: AbortSignal.timeout(5_000),
		});
		if (!response.ok) return { status: "unreachable", detail: `the server returned ${response.status}` };
		const body = (await response.json()) as Partial<SettingsResponse> | null;
		// A malformed body counts as "missing": the TUI can only be entered once a
		// connection is confirmed, and the user can always reconnect it.
		const selected = body?.llm?.preset;
		const connected = body?.connections?.some((connection) => connection.preset === selected) ?? false;
		if (connected) return { status: "configured" };
		const label = body?.effective?.label;
		return { status: "missing", ...(label ? { label } : {}) };
	} catch (error) {
		return { status: "unreachable", detail: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * The agent cannot run without an LLM API key, and the key is only ever entered
 * in the web Settings page. Open that page and wait for the key to be saved, so
 * the terminal never drops into the TUI in an unusable state.
 */
export async function ensureApiKey(state: ServerState): Promise<void> {
	const status = await apiKeyStatus(state.url);
	if (status.status === "configured") return;
	if (status.status === "unreachable") {
		throw new Error(
			`Cannot reach the Relay server at ${state.url} (${status.detail}). ` +
				`Check ${logPath()}, then run \`${relayCommand("stop")}\` and \`${relayCommand()}\` again.`,
		);
	}

	const settingsUrl = new URL("/settings", state.webUrl || state.url).toString();
	const label = status.label ? ` for ${status.label}` : "";
	console.log(`No model connection configured${label}. Opening ${settingsUrl} — connect one to continue.`);
	openBrowser(settingsUrl);

	const deadline = Date.now() + API_KEY_TIMEOUT_MS;
	let warned = false;
	while (Date.now() < deadline) {
		await delay(1_000);
		const current = await apiKeyStatus(state.url);
		if (current.status === "configured") {
			console.log("Connection saved.");
			return;
		}
		if (current.status === "unreachable" && !warned) {
			// A transient blip (server restart) should not abort the wait; the
			// user can still save the key once it is back.
			warned = true;
			console.log(`Lost contact with the server (${current.detail}); waiting for it to return…`);
		}
	}
	throw new Error(
		`Timed out waiting for a model connection. Connect one in the web Settings page, then run \`${relayCommand()}\` again.`,
	);
}

/** Stop the background server recorded in the state file. */ export async function stopServer(): Promise<void> {
	await stopLegacyDevServer(currentInstance());
	const state = readState();
	if (!state) {
		console.log("No background Relay server.");
		return;
	}
	if (!(await isHealthy(state.url))) {
		clearState();
		console.log("Relay server is not running (cleared stale state).");
		return;
	}
	if (state.pid <= 0) {
		clearState();
		console.log(`The server at ${state.url} was not started by this CLI; stop it from its own process manager.`);
		return;
	}
	try {
		process.kill(state.pid, "SIGTERM");
	} catch (error) {
		console.error(`Failed to signal the server: ${error instanceof Error ? error.message : String(error)}`);
	}
	const deadline = Date.now() + STOP_TIMEOUT_MS;
	while (Date.now() < deadline && (await isHealthy(state.url))) await delay(100);
	clearState();
	console.log("Relay server stopped.");
}

/**
 * Stop the recorded background server for this instance without failing when
 * none runs. Used by `remove`, which tears down the server this executable
 * manages before deleting itself.
 */
export async function stopServerIfRunning(): Promise<boolean> {
	const path = serverStatePath(currentInstance());
	const state = readStateAt(path);
	if (!state) return false;
	if (!(await isHealthy(state.url))) {
		clearStateAt(path);
		return false;
	}
	if (state.pid > 0) await terminateRecorded(state);
	clearStateAt(path);
	return true;
}

/** Print the background server's status. */
export async function printStatus(): Promise<void> {
	const instance = currentInstance();
	const state = readState();
	if (!state) {
		console.log(`No background Relay server for ${describeInstance(instance)}.`);
		return;
	}
	const alive = await isHealthy(state.url);
	console.log(`Build:     ${instance.build === "dev" ? "dev (source)" : "prod (installed)"}`);
	console.log(`Instance:  ${state.instance ?? instance.id}`);
	console.log(`Data:      ${state.dataDir ?? instance.root}`);
	console.log(`Stamp:     ${state.stamp ?? "legacy"}`);
	console.log(`Env:       ${relayEnv()}`);
	console.log(`Server:    ${state.url} (${alive ? "running" : "not responding"})`);
	console.log(`Workspace: ${state.cwd}`);
	console.log(`Web:       ${state.webUrl}`);
	if (state.pid > 0) console.log(`PID:       ${state.pid}`);
}

/** `relay web`: ensure a server, open the browser at the workspace, then return (or stay watching). */
export async function runWeb(args: string[]): Promise<void> {
	let foreground = false;
	let workspaceArg: string | null = null;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--foreground") {
			foreground = true;
		} else if (arg === "--workspace") {
			const value = args[index + 1];
			if (!value) throw new Error("--workspace requires a directory path");
			workspaceArg = value;
			index += 1;
		} else if (arg?.startsWith("-")) {
			throw new Error(`Unknown option: ${arg}`);
		}
	}

	const state = await ensureServer({ cwd: process.cwd() });
	const webUrl = state.webUrl || state.url;

	// Deep-link into the workspace pane; an unregistered directory shows the
	// "add workspace" flow rather than failing.
	const cwd = workspaceArg ? resolveWorkspacePath(workspaceArg) : process.cwd();
	const target = `${webUrl}/w/${encodeWorkspaceToken(cwd)}`;
	openBrowser(target);
	console.log(`Relay is running at ${target}`);

	if (!foreground) return;
	console.log("Watching in the foreground; press Ctrl-C to detach (the server keeps running).");
	await new Promise<void>((resolve) => {
		process.once("SIGINT", () => resolve());
	});
}
