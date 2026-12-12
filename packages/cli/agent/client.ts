import { RelayClient } from "@vvtxn/client/client.ts";
import { resolveServerUrl } from "./config.ts";

// The server URL is resolved lazily: `index.ts` sets `RELAY_SERVER_URL` after
// `ensureServer()` runs, but this module may be imported earlier (e.g. by the
// `workspace` command), so a module-level constant would freeze the wrong port.
let cachedClient: RelayClient | null = null;

/** The server URL this CLI talks to (env override, else this build's origin). */
export function serverUrl(): string {
	return resolveServerUrl();
}

/** The shared CLI client, built on first use so it sees the resolved URL. */
export function getClient(): RelayClient {
	return (cachedClient ??= new RelayClient({ baseUrl: serverUrl() }));
}

/** Build a client for an explicit server URL. */
export function createClient(baseUrl: string): RelayClient {
	return new RelayClient({ baseUrl });
}
