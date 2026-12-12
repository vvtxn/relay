/**
 * Shared database client.
 *
 * Relay uses the libSQL driver against one embedded SQLite file. Keeping the
 * driver (rather than a bespoke SQLite wrapper) preserves the existing stores,
 * schema, and queries.
 */

import { createRequire } from "node:module";
import type { Client } from "@libsql/client";

/** Shared client surface used by the session, user, and settings stores. */
export type DatabaseClient = Client;

/**
 * Resolve the libSQL client relative to the server source in development, or
 * to the extracted runtime in a single executable. The native package cannot
 * be loaded from inside a SEA asset, so the executable extracts it first and
 * points `RELAY_DB_MODULE` at a real file in that runtime directory.
 */
const requireDatabase = createRequire(process.env.RELAY_DB_MODULE ?? import.meta.url);
const { createClient } = requireDatabase("@libsql/client") as typeof import("@libsql/client");

export interface DatabaseCredentials {
	/** `file:` URL for the embedded database. */
	url: string;
}

/** Creates a database client. Share the result between stores to reuse one connection. */
export function createDatabaseClient(credentials: DatabaseCredentials): DatabaseClient {
	return createClient({ url: credentials.url });
}
