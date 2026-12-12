import { clearStoredSession, readStoredSession } from "@vvtxn/relay/core/auth/session-file.ts";
import { DEFAULT_SERVER_URL, defaultServerUrl, resolveServerUrl, saveServerUrl } from "./config.ts";
import { authStatus, ensureServer, fetchHealth, signInHint, signInThroughBrowser } from "./server.ts";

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

/** True when the server origin is this machine (auto-auth can shadow the panel). */
function isLoopbackOrigin(value: string): boolean {
	try {
		const host = new URL(value).hostname;
		return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
	} catch {
		return false;
	}
}

/**
 * `relay login [--server <url>]` — open the sign-in page and wait for the handoff.
 *
 * A loopback server can sign this machine in automatically as its local user;
 * that is not a CLI session. On loopback, when GitHub is configured, login
 * deliberately forces the GitHub flow so the terminal gets a real account token
 * instead of the auto-seeded local identity. A hosted server keeps the normal
 * panel so local accounts remain selectable.
 */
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
	if (status.status === "unreachable") {
		throw new Error(`Cannot reach the Relay server at ${state.url} (${status.detail}).`);
	}
	if (status.status === "authorized" && status.via === "token") {
		console.log(`Already signed in to ${state.url}.`);
		return;
	}

	const health = await fetchHealth(state.url);
	const methods = health?.authMethods ?? [];
	if (!methods.includes("github") && status.status === "authorized") {
		// Local-only loopback server: this machine already acts as the local user,
		// so there is no separate sign-in to perform.
		console.log("This server signs this machine in automatically as its local user.");
		console.log("Run `relay setup --cloud` to enable GitHub sign-in and cloud sync.");
		return;
	}

	await signInThroughBrowser(
		state,
		`${signInHint(methods)} to continue`,
		methods.includes("github") && isLoopbackOrigin(state.url) ? "github" : undefined,
	);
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
		console.log(`Using this build's local server at ${defaultServerUrl()}.`);
		return;
	}
	if (!target) {
		console.log(`Server: ${resolveServerUrl()}`);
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
