import type { HealthResponse } from "@vvtxn/client/protocol.ts";
import { clearStoredSession, readStoredSession } from "@vvtxn/relay/core/auth/session-file.ts";
import { config, DEFAULT_SERVER_URL, resolveServerUrl, saveServerUrl } from "./config.ts";
import { authStatus, ensureServer, signInThroughBrowser } from "./server.ts";

/**
 * `relay login`, `relay logout`, and `relay connect`.
 *
 * Sign-in itself lives in the web client: the server offers GitHub OAuth and/or
 * local accounts, and the browser completes the flow. These commands only open
 * the right page, wait for the CLI session handoff, and manage which server the
 * CLI talks to.
 */

function normalizeServerUrl(value: string): string {
	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		throw new Error(`Not a valid URL: ${value}`);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("Relay server URLs must use http or https.");
	}
	return parsed.toString().replace(/\/+$/, "");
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

/** `relay login [--server <url>]` — open the sign-in page and wait for the handoff. */
export async function runLoginCommand(args: string[]): Promise<void> {
	let server: string | null = null;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--server") {
			const value = args[index + 1];
			if (!value) throw new Error("--server requires a URL");
			server = normalizeServerUrl(value);
			index += 1;
		} else if (arg?.startsWith("-")) {
			throw new Error(`Unknown option: ${arg}`);
		}
	}

	if (server) {
		const health = await fetchHealth(server);
		if (!health) throw new Error(`Cannot reach the Relay server at ${server}.`);
		saveServerUrl(server);
	}

	const state = await ensureServer({ cwd: process.cwd() });
	const status = await authStatus(state.url);
	if (status.status === "authorized") {
		console.log(`Already signed in to ${state.url}.`);
		return;
	}

	const health = await fetchHealth(state.url);
	const methods = health?.authMethods ?? [];
	const hint =
		methods.includes("github") && methods.includes("local")
			? "sign in with GitHub or a local account to continue"
			: methods.includes("local")
				? "sign in with a local account to continue"
				: "sign in with GitHub to continue";
	await signInThroughBrowser(state, hint);
}

/** `relay logout` — revoke the CLI's session token and clear the local handoff. */
export async function runLogoutCommand(): Promise<void> {
	const serverUrl = resolveServerUrl();
	const token = readStoredSession()?.token ?? null;
	try {
		await fetch(`${serverUrl}/api/auth/logout`, {
			method: "POST",
			...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
			signal: AbortSignal.timeout(5_000),
		});
	} catch {
		// The server may be down; clearing the local token still signs this CLI out.
	}
	clearStoredSession();
	console.log("Signed out.");
}

/**
 * `relay connect <url>` — point this CLI at a server (for example a hosted
 * Relay instance) instead of the background server it would otherwise start.
 * `relay connect --local` resets the target to the built-in local origin.
 */
export async function runConnectCommand(args: string[]): Promise<void> {
	const target = args[0];
	if (target === "--local") {
		saveServerUrl(DEFAULT_SERVER_URL);
		console.log(`Using the local server at ${DEFAULT_SERVER_URL}.`);
		return;
	}
	if (!target) {
		console.log(`Server: ${config.serverUrl}`);
		console.log("Usage: relay connect <url>   |   relay connect --local");
		return;
	}
	if (target.startsWith("-")) throw new Error(`Unknown option: ${target}`);

	const serverUrl = normalizeServerUrl(target);
	saveServerUrl(serverUrl);
	const health = await fetchHealth(serverUrl);
	if (!health) {
		console.log(`Saved ${serverUrl}, but it is not reachable right now.`);
		return;
	}
	const methods = health.authMethods?.length ? health.authMethods.join(" + ") : "unknown auth";
	console.log(`Connected to Relay ${health.version} at ${serverUrl} (${methods}).`);
	console.log("Run `relay` to start, or `relay login` to sign in.");
}
