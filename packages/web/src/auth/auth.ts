/**
 * Authentication helpers.
 *
 * The server owns sign-in (GitHub App OAuth and local accounts) and the session
 * cookie; the client only calls the endpoints and handles 401 responses (see
 * `bootstrap`). Keeping that behind these helpers means the UI never hardcodes
 * the auth mode.
 */

function env(): Record<string, string | undefined> {
	return (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};
}

function redirect(url: string): void {
	globalThis.location.assign(url);
}

/** Server endpoint that begins the login flow (OAuth redirect when enabled). */
export function loginUrl(returnTo?: string | null): string {
	const base = env().VITE_RELAY_LOGIN_URL ?? "/api/auth/login";
	if (!returnTo) return base;
	const separator = base.includes("?") ? "&" : "?";
	return `${base}${separator}returnTo=${encodeURIComponent(returnTo)}`;
}

/**
 * A validated same-origin destination from `?returnTo=`. Used by the CLI
 * handoff: the server sends an unauthenticated browser here, and the panel (or
 * the overview, when already signed in) forwards it after sign-in.
 */
export function readReturnTo(): string | null {
	const value = new URLSearchParams(globalThis.location.search).get("returnTo");
	if (!value || !value.startsWith("/") || value.startsWith("//")) return null;
	// oxlint-disable-next-line no-control-regex -- reject control chars in redirect targets
	if (/[\u0000-\u001f\u007f\\]/.test(value)) return null;
	return value;
}

export function beginLogin(returnTo?: string | null): void {
	redirect(loginUrl(returnTo));
}

function localLoginUrl(): string {
	return env().VITE_RELAY_LOCAL_LOGIN_URL ?? "/api/auth/local/login";
}

function localRegisterUrl(): string {
	return env().VITE_RELAY_LOCAL_REGISTER_URL ?? "/api/auth/local/register";
}

/** POST JSON and surface the server's error message on failure. */
async function postJson(url: string, body: unknown): Promise<void> {
	const response = await fetch(url, {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	if (response.ok) return;
	let message = `Sign-in failed (${response.status})`;
	try {
		const parsed = (await response.json()) as { error?: unknown };
		if (typeof parsed.error === "string" && parsed.error) message = parsed.error;
	} catch {
		// Keep the status-based message when the body is not JSON.
	}
	throw new Error(message);
}

/** Sign in with an existing local account. */
export async function signInLocal(username: string, password: string): Promise<void> {
	await postJson(localLoginUrl(), { username, password });
}

/** Create a local account (only when the server has sign-up enabled). */
export async function registerLocal(username: string, password: string, name?: string): Promise<void> {
	await postJson(localRegisterUrl(), { username, password, ...(name ? { name } : {}) });
}

export async function signOut(): Promise<void> {
	const logoutUrl = env().VITE_RELAY_LOGOUT_URL ?? "/api/auth/logout";
	await fetch(logoutUrl, { method: "POST", credentials: "include" }).catch(() => {});
	redirect("/");
}
