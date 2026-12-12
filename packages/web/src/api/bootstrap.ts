import { Effect, Result } from "effect";
import type { ConfigResponse } from "@vvtxn/client/protocol.ts";
import type { WorkspaceSummary } from "@vvtxn/relay/core/sessions/index.ts";
import { Api, RelayError } from "@vvtxn/client/services.ts";
import { serverLabel } from "./client.ts";

export interface BootResult {
	config: ConfigResponse;
	/** Server default workspace; the last-resort "New chat" target. */
	defaultCwd: string;
	/** Workspace picker data, seeded so the sidebar's first render needs no fetch. */
	workspaces: WorkspaceSummary[] | null;
}

/**
 * Resolve the app for this machine: verify the server, load config, and seed the
 * workspace picker. Landing no longer opens (or creates) a session — the
 * overview lists workspaces, and chats start explicitly from one.
 */
export const bootstrap: Effect.Effect<BootResult, RelayError, Api> = Effect.gen(function* () {
	const api = yield* Api;

	const health = yield* Effect.result(api.health());
	if (Result.isFailure(health)) {
		return yield* Effect.fail(new RelayError({ message: `Cannot reach the Relay server at ${serverLabel}.` }));
	}

	// The picker is optional — its failure must not block first paint; the
	// sidebar's own query retries and reports inline.
	const [config, workspace, workspaces] = yield* Effect.all(
		[api.getConfig(), api.workspace(), Effect.result(api.listWorkspaces())],
		{ concurrency: "unbounded" },
	);

	return {
		config,
		defaultCwd: workspace.cwd,
		workspaces: Result.isSuccess(workspaces) ? workspaces.success.workspaces : null,
	};
});
