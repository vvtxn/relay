/**
 * Background-server state paths.
 *
 * Each {@link RelayInstance} owns one state file, port lease, and log under its
 * data root, so an installed binary and every source checkout manage their own
 * server without overwriting each other.
 */

import { join } from "node:path";
import { type RelayInstance, relayInstance, type ServerBuild } from "./paths.ts";

/** Written by the background server once its listener is bound; read by the CLI supervisor. */
export interface ServerState {
	url: string;
	port: number;
	pid: number;
	startedAt: string;
	cwd: string;
	/** Origin where the browser client is reachable. */
	webUrl: string;
	/** Build serving the process; absent on servers older than the instance layout. */
	build?: ServerBuild;
	/** Instance identity (`prod` or `dev-<checkout hash>`); absent on older servers. */
	instance?: string;
	/** Code stamp of the running server; absent on older servers. */
	stamp?: string;
	/** Data root the server is using (diagnostics). */
	dataDir?: string;
}

/** `<instance root>/server.json`. */
export function serverStatePath(instance: RelayInstance = relayInstance()): string {
	return join(instance.root, "server.json");
}

/** `<instance root>/logs/server.log`. */
export function serverLogPath(instance: RelayInstance = relayInstance()): string {
	return join(instance.root, "logs", "server.log");
}

/** `<instance root>/server.port.json`: the CLI-owned preferred port lease for this instance. */
export function serverPortPath(instance: RelayInstance = relayInstance()): string {
	return join(instance.root, "server.port.json");
}
