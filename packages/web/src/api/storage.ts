/** Browser storage for client-side preferences. Never throws (private mode, SSR). */

const CWD_KEY = "relay.cwd";
const THEME_KEY = "relay.theme";
const SESSION_ID_KEY = "relay.sessionId";
const INSPECTOR_KEY = "relay.inspector";
const SIDEBAR_KEY = "relay.sidebar";

/** The two palettes the web client offers; dark is the default. */
export type ThemePreference = "dark" | "light";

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
