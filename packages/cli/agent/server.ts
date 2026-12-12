/**
 * Supervises the background Relay server shared by the TUI and the browser.
 *
 * `relay` and `relay web` call {@link ensureServer}: they attach to a healthy
 * server (tracked in `~/.relay/server-<flavor>[-dev].json`) or start one
 * detached, so a single backend serves every client. The server binds its
 * configured port, writes its own state file (PID, port, web URL) once
 * listening, and the CLI discovers the actual URL from that file — it never
 * assumes a port before the bind succeeds. Local and cloud state files are
 * separate, and so are dev (source) and prod (installed executable) state
 * files, so both products and both builds can be stopped/status-checked
 * independently.
 *
 * Porting rules: `RELAY_PORT` (default 7433 for the installed binary, 7444 for
 * source runs) is the only source for the listen port; `RELAY_PUBLIC_URL` is
 * the browser-facing origin (a reverse proxy in deployment) and must never
 * influence it. When the preferred port is taken by something that is not a
 * healthy Relay server of this build, startup fails with the server log so the
 * conflict is fixed rather than hidden.
 */

import { type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";
import { spawnDetached } from "@vvtxn/relay/core/command.ts";
import type { AuthMethod, HealthResponse, SettingsResponse } from "@vvtxn/client/protocol.ts";
import { readStoredSession, writeStoredSession } from "@vvtxn/relay/core/auth/session-file.ts";
import { relayEnv } from "@vvtxn/relay/core/env-file.ts";
import { serverBuild, type ServerBuild } from "@vvtxn/relay/core/paths.ts";
import { serverLogPath, serverStatePath } from "@vvtxn/relay/core/server-state.ts";
import { encodeWorkspaceToken } from "@vvtxn/relay/core/workspace-token.ts";
import { config, DEFAULT_SERVER_URL, resolveWorkspacePath } from "./config.ts";
import { openBrowser } from "./open.ts";

const DEFAULT_PORT = 7433;
/** Source runs default here so an installed binary can keep {@link DEFAULT_PORT} bound. */
const DEV_PORT = 7444;
const HEALTH_TIMEOUT_MS = 1_000;
/** Cold starts (module compile + schema init) can far exceed the old 10s cap. */
const DEFAULT_START_TIMEOUT_MS = 120_000;
const STOP_TIMEOUT_MS = 5_000;
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
const API_KEY_TIMEOUT_MS = 10 * 60_000;
const POLL_INTERVAL_MS = 100;
/** How long to look for a server another process may be starting after a port conflict. */
const CONFLICT_GRACE_MS = 3_000;
/** Exit code the server uses when its port is taken (`EX_TEMPFAIL` from sysexits). */
const EXIT_ADDR_IN_USE = 75;

export interface ServerState {
	url: string;
	port: number;
	pid: number;
	startedAt: string;
	cwd: string;
	/** Origin where the browser client is reachable. */
	webUrl: string;
}

function statePath(): string {
	return serverStatePath(process.env.RELAY_FLAVOR, serverBuild());
}

function logPath(): string {
	return serverLogPath(process.env.RELAY_FLAVOR, serverBuild());
}

/** User-facing command for an explicit flavor and packaging. */
function relayCommandFor(flavor: string | undefined, subcommand?: string): string {
	const effective = flavor === "local" ? "local" : "cloud";
	const base = isSea()
		? `RELAY_FLAVOR=${effective} ./relay`
		: effective === "local"
			? "pnpm relay:local"
			: "pnpm relay";
	return subcommand ? `${base} ${subcommand}` : base;
}

/** User-facing command for the current mode and packaging. */
function relayCommand(subcommand?: string): string {
	return relayCommandFor(process.env.RELAY_FLAVOR, subcommand);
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
		return {
			url: parsed.url,
			port: parsed.port,
			pid: parsed.pid,
			startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
			cwd: typeof parsed.cwd === "string" ? parsed.cwd : "",
			webUrl: typeof parsed.webUrl === "string" ? parsed.webUrl : parsed.url,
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
	flavor?: string;
	/** Build advertised by the server; absent on servers older than the dev/prod split. */
	build?: ServerBuild;
	/** Advertised sign-in methods; empty for older servers (GitHub assumed). */
	authMethods: AuthMethod[];
	localSignup: boolean;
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
	if (!health || health.status !== "ok") return { ok: false, authMethods: [], localSignup: false };
	// Older servers predate these fields; filter so a malformed payload cannot crash
	// the caller (the UI assumes GitHub when nothing is advertised).
	const authMethods = Array.isArray(health.authMethods)
		? health.authMethods.filter((method): method is AuthMethod => method === "github" || method === "local")
		: [];
	const build = health.build === "dev" || health.build === "prod" ? health.build : undefined;
	return {
		ok: true,
		...(health.flavor ? { flavor: health.flavor } : {}),
		...(build ? { build } : {}),
		authMethods,
		localSignup: health.localSignup === true,
	};
}

/** Human hint for whichever sign-in methods a server advertises. */
export function signInHint(methods: AuthMethod[]): string {
	// Older servers advertise nothing; GitHub was the only option then.
	const effective: AuthMethod[] = methods.length > 0 ? methods : ["github"];
	if (effective.includes("github") && effective.includes("local")) return "sign in with GitHub or a local account";
	if (effective.includes("local")) return "sign in with a local account";
	return "sign in with GitHub";
}

/**
 * Healthy and, when both sides advertise a flavor, the requested one. Older
 * servers without a flavor field remain attachable.
 */
async function isHealthy(url: string, expectedFlavor: string | undefined = process.env.RELAY_FLAVOR): Promise<boolean> {
	const health = await probeHealth(url);
	if (!health.ok) return false;
	return expectedFlavor === undefined || health.flavor === undefined || health.flavor === expectedFlavor;
}

function flavorMismatch(health: HealthProbe, expectedFlavor = process.env.RELAY_FLAVOR): string | null {
	if (!expectedFlavor || !health.flavor || health.flavor === expectedFlavor) return null;
	return `Relay at this URL is running in ${health.flavor} mode, but ${expectedFlavor} mode was requested.`;
}

function foreignModeError(health: HealthProbe): Error | null {
	const mismatch = flavorMismatch(health);
	if (!mismatch) return null;
	const stopCommand = relayCommandFor(health.flavor, "stop");
	return new Error(`${mismatch} Stop it with \`${stopCommand}\`, or set RELAY_PORT to run both modes side by side.`);
}

/** Stop command for whichever build owns the server (not this process's packaging). */
function relayStopCommandFor(build: ServerBuild, flavor: string | undefined): string {
	const effectiveFlavor = flavor === "local" ? "local" : "cloud";
	if (build === "prod") return effectiveFlavor === "local" ? "RELAY_FLAVOR=local relay stop" : "relay stop";
	return effectiveFlavor === "local" ? "pnpm relay:local stop" : "pnpm relay stop";
}

function foreignBuildError(health: HealthProbe): Error | null {
	const other = health.build;
	if (!other || other === serverBuild()) return null;
	const stopCommand = relayStopCommandFor(other, health.flavor);
	return new Error(
		`Relay at this URL is the ${other} build, but this is a ${serverBuild()} run. ` +
			`Dev and prod builds keep separate ports and state files; stop the other server with \`${stopCommand}\` ` +
			"or set RELAY_PORT to choose a port.",
	);
}

/** Port the background server should use: explicit `RELAY_PORT`, else the build's default. */
function preferredPort(): number {
	const explicit = Number(process.env.RELAY_PORT);
	if (Number.isInteger(explicit) && explicit > 0) return explicit;
	return serverBuild() === "dev" ? DEV_PORT : DEFAULT_PORT;
}

function startTimeoutMs(): number {
	const raw = Number(process.env.RELAY_START_TIMEOUT_MS);
	return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_START_TIMEOUT_MS;
}

function loopbackUrl(port: number): string {
	return `http://127.0.0.1:${port}`;
}

/** State for a healthy server the CLI attached to but did not spawn (no PID). */
function adoptedState(url: string, port: number, cwd: string): ServerState {
	return {
		url,
		port,
		pid: 0,
		startedAt: "",
		cwd,
		webUrl: (process.env.RELAY_PUBLIC_URL ?? url).replace(/\/+$/, ""),
	};
}

/** Arguments that re-launch this program as a foreground server. */
function serverArgs(): string[] {
	// In a SEA the executable is the server entry; re-exec it with `serve`.
	if (isSea()) return ["serve"];
	const entry = fileURLToPath(new URL("../../server/entry.ts", import.meta.url));
	return [entry];
}

function spawnServer(port: number, cwd: string): ChildProcess {
	const stateFile = statePath();
	mkdirSync(dirname(stateFile), { recursive: true });
	mkdirSync(dirname(logPath()), { recursive: true });

	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined) env[key] = value;
	}
	env.RELAY_WORKSPACE = cwd;
	env.RELAY_PORT = String(port);
	env.RELAY_STATE_FILE = stateFile;

	// A new process group (detached) survives the terminal closing; stdout and
	// stderr are appended to the shared server log for startup diagnostics.
	const child = spawnDetached(process.execPath, { args: serverArgs(), env, logFile: logPath() });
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
async function awaitStart(child: ChildProcess, port: number, cwd: string): Promise<StartOutcome> {
	const startedAt = Date.now();
	const deadline = startedAt + startTimeoutMs();
	const exit: { status: number | null } = { status: null };
	child.once("exit", (code) => {
		exit.status = code ?? -1;
	});
	let hintShown = false;
	while (Date.now() < deadline) {
		const state = readState();
		if (state && state.pid > 0 && (await isHealthy(state.url))) return { kind: "started", state };
		const url = loopbackUrl(port);
		if (await isHealthy(url)) return { kind: "started", state: adoptedState(url, port, cwd) };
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
async function waitForRunningServer(preferred: number, cwd: string): Promise<ServerState | null> {
	const deadline = Date.now() + CONFLICT_GRACE_MS;
	while (Date.now() < deadline) {
		const state = readState();
		if (state && state.pid > 0 && (await isHealthy(state.url))) return state;
		const url = loopbackUrl(preferred);
		const health = await probeHealth(url);
		if (health.ok) {
			const foreignBuild = foreignBuildError(health);
			if (foreignBuild) throw foreignBuild;
			const foreign = foreignModeError(health);
			if (foreign) throw foreign;
			return adoptedState(url, preferred, cwd);
		}
		await delay(150);
	}
	return null;
}

/** State for an explicitly attached server (no PID; the CLI never manages it). */
function attachState(url: string, cwd: string): ServerState {
	let port = 0;
	try {
		const parsed = new URL(url);
		port = parsed.port ? Number(parsed.port) : 0;
	} catch {
		// A malformed URL was already rejected by the health probe.
	}
	return { url, port, pid: 0, startedAt: "", cwd, webUrl: url };
}

/**
 * Before the dev/prod split, source and installed runs shared one state file per
 * flavor. A dev run today can therefore find a server started by the old layout,
 * which is no longer ours to manage (and may still hold the prod port). Warn
 * once so it can be stopped instead of lingering invisibly.
 */
async function warnLegacyServer(): Promise<void> {
	if (serverBuild() !== "dev") return;
	const state = readStateAt(serverStatePath(process.env.RELAY_FLAVOR, "prod"));
	if (!state || state.pid <= 0) return;
	// A server already on the dev port is the one this run would adopt anyway.
	if (state.port === preferredPort()) return;
	const health = await probeHealth(state.url);
	// A current installed build advertises itself; leave it alone.
	if (!health.ok || health.build === "prod") return;
	console.log(
		`A Relay server from before the dev/prod split is running at ${state.url} (pid ${state.pid}). ` +
			`Dev runs now use ${loopbackUrl(preferredPort())} with their own state file; ` +
			`stop that server with \`kill ${state.pid}\` if it is no longer needed.`,
	);
}

/**
 * Resolve a usable server. An explicit `RELAY_SERVER_URL` (or a server saved
 * with `relay connect`) is attached to, never managed. Otherwise a healthy
 * background server is reused (from the state file or discovered on the
 * preferred port), or a new one is started detached with `cwd` as its
 * workspace.
 */
export async function ensureServer(options: { cwd: string }): Promise<ServerState> {
	const explicit = process.env.RELAY_SERVER_URL;
	if (explicit) {
		const url = explicit.replace(/\/+$/, "");
		const health = await probeHealth(url);
		if (!health.ok) throw new Error(`Cannot reach the Relay server at ${url}.`);
		// Any flavor: a local binary may point at a hosted server.
		return attachState(url, options.cwd);
	}

	// A server saved with `relay connect` is explicit too: attach to it and never
	// silently start a different local server.
	const configured = config.serverUrl.replace(/\/+$/, "");
	if (configured && configured !== DEFAULT_SERVER_URL) {
		const health = await probeHealth(configured);
		if (!health.ok) {
			throw new Error(
				`Cannot reach the Relay server at ${configured} (from ~/.relay/config.json). ` +
					"Check the connection, or run `relay connect <url>` with a reachable server.",
			);
		}
		return attachState(configured, options.cwd);
	}

	const existing = readState();
	if (existing && (await isHealthy(existing.url))) return existing;
	if (existing) clearState();

	await warnLegacyServer();

	// Adopt a healthy server on the preferred port even without a state file —
	// for example a foreground `relay serve` started outside the supervisor. A
	// healthy server for the *other* mode is a conflict, not a fallback: silently
	// moving to another port would leave the open browser pointing at the old
	// mode. The same applies to the other build (dev vs. installed).
	const preferred = preferredPort();
	const preferredUrl = loopbackUrl(preferred);
	const preferredHealth = await probeHealth(preferredUrl);
	if (preferredHealth.ok) {
		const foreignBuild = foreignBuildError(preferredHealth);
		if (foreignBuild) throw foreignBuild;
		const foreign = foreignModeError(preferredHealth);
		if (foreign) throw foreign;
		return adoptedState(preferredUrl, preferred, options.cwd);
	}

	const outcome = await awaitStart(spawnServer(preferred, options.cwd), preferred, options.cwd);
	if (outcome.kind === "started") return outcome.state;
	if (outcome.kind === "exited") throw startupFailure(outcome.detail);
	if (outcome.kind === "timeout") {
		throw startupFailure(`${outcome.detail} (it may still be starting; run \`${relayCommand()}\` again to attach)`);
	}

	// The port was taken from under us: another CLI may be bringing the same
	// mode up on it right now. Adopt it if so; otherwise surface the bind error.
	const winner = await waitForRunningServer(preferred, options.cwd);
	if (winner) return winner;
	throw startupFailure(
		`port ${preferred} is already in use and is not answering as a Relay server. ` +
			`Stop the process holding it, or set RELAY_PORT to a different port.`,
	);
}

export type AuthStatus =
	/**
	 * `/api/me` resolved. `via` is `loopback` when the server signed this
	 * machine in automatically and no CLI token was sent — not a real session.
	 */
	| { status: "authorized"; via: "token" | "loopback" }
	/** The server answered but rejected the token (or none is stored). */
	| { status: "unauthenticated" }
	/** The server could not be reached or failed to resolve the session. */
	| { status: "unreachable"; detail: string };

/**
 * Probe `/api/me` and distinguish a rejected token (401) from a server that is
 * unreachable or failing (network error, 5xx). Treating the latter as "not
 * signed in" would send the user through the whole browser login flow for what
 * is really a database/server problem.
 */
export async function authStatus(serverUrl: string): Promise<AuthStatus> {
	const token = readStoredSession()?.token;
	try {
		const response = await fetch(`${serverUrl}/api/me`, {
			...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
			signal: AbortSignal.timeout(5_000),
		});
		if (response.ok) return { status: "authorized", via: token ? "token" : "loopback" };
		if (response.status === 401) return { status: "unauthenticated" };
		return { status: "unreachable", detail: `the server returned ${response.status}` };
	} catch (error) {
		return { status: "unreachable", detail: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * The CLI has no session until a browser login. Open the web client and wait
 * for the token handoff (`~/.relay/session.json`), so the terminal and the
 * browser act as the same user.
 */
export async function ensureAuthenticated(state: ServerState): Promise<void> {
	const status = await authStatus(state.url);
	if (status.status === "authorized") return;
	if (status.status === "unreachable") {
		throw new Error(
			`Cannot reach the Relay server at ${state.url} (${status.detail}). ` +
				`Check ${logPath()}, then run \`${relayCommand("stop")}\` and \`${relayCommand()}\` again.`,
		);
	}

	const health = await probeHealth(state.url);
	await signInThroughBrowser(state, `${signInHint(health.authMethods)} to continue`);
}

/**
 * The CLI has no session until a browser sign-in. Start a one-shot loopback
 * listener, open the server's handoff URL, and wait for the browser to redirect
 * back with a token. The same flow works for a local or hosted server, so
 * `relay login` and the default command can sign in without shared cookies.
 */
export async function signInThroughBrowser(
	state: ServerState,
	hint = "sign in to continue",
	force?: "github",
): Promise<void> {
	const webUrl = state.webUrl || state.url;
	const handoff = await startBrowserHandoff(webUrl, force);
	try {
		console.log(`Opening ${webUrl} — ${hint}.`);
		openBrowser(handoff.url);
		const token = await handoff.waitForToken();
		writeStoredSession({ serverUrl: state.url, token, createdAt: new Date().toISOString() });
		console.log("Signed in.");
	} finally {
		handoff.close();
	}
}

const SUCCESS_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>Relay — signed in</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0a0a0a;color:#e0e0e0;
font:15px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}main{text-align:center;padding:2rem}
h1{font-size:1.1rem;letter-spacing:.3em;text-transform:uppercase;color:#c0c0c0}
p{color:#808080}</style></head><body><main><h1>Signed in</h1>
<p>You can close this window and return to the terminal.</p></main></body></html>`;

interface BrowserHandoff {
	url: string;
	waitForToken(): Promise<string>;
	close(): void;
}

/** Listen on a random loopback port for the token the server redirects back. */
async function startBrowserHandoff(webUrl: string, force?: "github"): Promise<BrowserHandoff> {
	// The state ties the redirect to this process: a stray local request cannot
	// inject a token into the CLI.
	const state = randomBytes(24).toString("base64url");
	let resolveToken: (token: string) => void = () => {};
	let rejectToken: (error: Error) => void = () => {};
	let settled = false;
	const tokenPromise = new Promise<string>((resolve, reject) => {
		resolveToken = resolve;
		rejectToken = reject;
	});

	const fail = (error: Error) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		rejectToken(error);
	};

	const server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		const token = url.searchParams.get("token") ?? "";
		const received = url.searchParams.get("state") ?? "";
		if (!token || received !== state) {
			response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
			response.end("This sign-in link is invalid.");
			return;
		}
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		response.end(SUCCESS_PAGE);
		server.close();
		resolveToken(token);
	});
	server.once("error", fail);

	const timer = setTimeout(() => {
		server.close();
		fail(new Error("Sign-in timed out. Run `relay login` again when you are ready."));
	}, SIGN_IN_TIMEOUT_MS);

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	if (!port) {
		server.close();
		throw new Error("Could not start the local sign-in listener.");
	}

	const url = new URL("/api/auth/cli", webUrl);
	url.searchParams.set("port", String(port));
	url.searchParams.set("state", state);
	if (force) url.searchParams.set("force", force);
	return { url: url.toString(), waitForToken: () => tokenPromise, close: () => server.close() };
}

export type ApiKeyStatus =
	| { status: "configured" }
	/**
	 * Signed in, but no key has been saved for the selected provider yet. The
	 * label names the selection that needs one (absent on malformed bodies).
	 */
	| { status: "missing"; label?: string }
	/** The stored token was rejected (or none is stored). */
	| { status: "unauthenticated" }
	/** The server could not be reached or failed to answer. */
	| { status: "unreachable"; detail: string };

/** Probe `/api/settings` for whether the caller has an LLM API key configured. */
export async function apiKeyStatus(serverUrl: string): Promise<ApiKeyStatus> {
	const token = readStoredSession()?.token;
	try {
		const response = await fetch(`${serverUrl}/api/settings`, {
			...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
			signal: AbortSignal.timeout(5_000),
		});
		if (response.status === 401) return { status: "unauthenticated" };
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
	if (status.status === "unauthenticated") {
		throw new Error(`Not signed in. Run \`${relayCommand()}\` again to sign in.`);
	}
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
		if (current.status === "unauthenticated") {
			throw new Error(`Signed out while waiting for the connection. Run \`${relayCommand()}\` again.`);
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
 * Stop the recorded background server for a flavor of this build without
 * failing when none runs. Used by `setup`/`remove`, which tear down the servers
 * this executable manages before changing modes or deleting themselves.
 */
export async function stopServerIfRunning(flavor: "local" | "cloud"): Promise<boolean> {
	const previous = process.env.RELAY_FLAVOR;
	process.env.RELAY_FLAVOR = flavor;
	const path = serverStatePath(flavor, serverBuild());
	try {
		const state = readStateAt(path);
		if (!state) return false;
		if (!(await isHealthy(state.url))) {
			clearStateAt(path);
			return false;
		}
		if (state.pid > 0) {
			try {
				process.kill(state.pid, "SIGTERM");
			} catch {
				// Already gone; clearing the state below is enough.
			}
			const deadline = Date.now() + STOP_TIMEOUT_MS;
			while (Date.now() < deadline && (await isHealthy(state.url))) await delay(100);
		}
		clearStateAt(path);
		return true;
	} finally {
		if (previous === undefined) delete process.env.RELAY_FLAVOR;
		else process.env.RELAY_FLAVOR = previous;
	}
}

/** Print the background server's status. */
export async function printStatus(): Promise<void> {
	const state = readState();
	if (!state) {
		console.log("No background Relay server.");
		return;
	}
	const alive = await isHealthy(state.url);
	console.log(`Mode:      ${process.env.RELAY_FLAVOR === "local" ? "local" : "cloud"}`);
	console.log(`Build:     ${serverBuild() === "dev" ? "dev (source)" : "prod (installed)"}`);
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
