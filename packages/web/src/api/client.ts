import { RelayClient } from "@vvtxn/client/client.ts";
import { readStoredServerUrl } from "./storage.ts";

/**
 * Fetch wrapper for the browser: same-origin requests carry no credentials
 * beyond the stored server URL, because every request already runs as the
 * machine's single local user.
 */
function browserFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
	return fetch(input, init);
}

export const serverUrl = readStoredServerUrl();

/** Human-readable server location for errors and settings. */
export const serverLabel = serverUrl || globalThis.location?.origin || "same origin";

/** Prefix a server-relative path (artifact URLs) with the configured origin. */
export function absoluteUrl(path: string): string {
	return serverUrl ? `${serverUrl}${path}` : path;
}

export const client = new RelayClient({ baseUrl: serverUrl, fetch: browserFetch });
