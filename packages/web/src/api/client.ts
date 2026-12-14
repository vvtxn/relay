import { RelayClient } from "@vvtxn/client/client.ts";

/**
 * The browser client always talks to the origin that served the SPA: in dev
 * Vite proxies `/api` to the server, and in production the server serves both.
 * An empty baseUrl means "relative to the current page".
 */
export const client = new RelayClient({ baseUrl: "" });

/** Human-readable server location for errors and settings. */
export const serverLabel = globalThis.location?.origin ?? "same origin";
