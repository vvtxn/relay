/** Browser storage for client-side preferences. Never throws (private mode, SSR). */

const SERVER_URL_KEY = "relay.serverUrl";
const CWD_KEY = "relay.cwd";
const THEME_KEY = "relay.theme";
const SESSION_ID_KEY = "relay.sessionId";
const INSPECTOR_KEY = "relay.inspector";
const SIDEBAR_KEY = "relay.sidebar";

/** The two palettes the web client offers; dark is the default. */
export type ThemePreference = "dark" | "light";

/**
 * Empty means same-origin. That is the default so the app works in both dev
 * (Vite proxies `/api` to the server) and production (the server serves the
 * SPA and API from one origin). Set `relay.serverUrl` in localStorage to point
 * at a different server, which then needs to allow the browser origin.
 */
const DEFAULT_SERVER_URL = "";

function read(key: string): string | null {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}

function write(key: string, value: string): void {
	try {
		localStorage.setItem(key, value);
	} catch {
		// Storage unavailable — preference is simply not persisted.
	}
}

export function readStoredServerUrl(): string {
	return read(SERVER_URL_KEY)?.replace(/\/+$/, "") || DEFAULT_SERVER_URL;
}

export function writeStoredServerUrl(url: string): void {
	write(SERVER_URL_KEY, url.replace(/\/+$/, ""));
}

export function readStoredCwd(): string | null {
	return read(CWD_KEY);
}

export function writeStoredCwd(cwd: string): void {
	write(CWD_KEY, cwd);
}

/** The last session the user opened in this browser, for "back to chat" links. */
export function readStoredSessionId(): string | null {
	return read(SESSION_ID_KEY);
}

export function writeStoredSessionId(id: string): void {
	write(SESSION_ID_KEY, id);
}

/** Persisted palette preference; anything other than "light" means dark. */
export function readStoredTheme(): ThemePreference {
	return read(THEME_KEY) === "light" ? "light" : "dark";
}

export function writeStoredTheme(mode: ThemePreference): void {
	write(THEME_KEY, mode);
}

/** Whether the session inspector panel starts open; closed unless opted in. */
export function readStoredInspectorOpen(): boolean {
	return read(INSPECTOR_KEY) === "open";
}

export function writeStoredInspectorOpen(open: boolean): void {
	write(INSPECTOR_KEY, open ? "open" : "closed");
}

/** Whether the workspace sidebar starts collapsed; expanded unless opted out. */
export function readStoredSidebarOpen(): boolean {
	return read(SIDEBAR_KEY) !== "closed";
}

export function writeStoredSidebarOpen(open: boolean): void {
	write(SIDEBAR_KEY, open ? "open" : "closed");
}
