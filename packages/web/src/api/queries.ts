import { queryOptions } from "@tanstack/solid-query";
import { Effect } from "effect";
import { runApi } from "./runtime.ts";
import { queryKeys } from "./query-client.ts";

export const configQuery = queryOptions({
	queryKey: queryKeys.config,
	queryFn: () => runApi((api) => api.getConfig()),
	staleTime: Infinity,
	gcTime: Infinity,
});

/** Per-user settings (LLM selection + API key presence). Mutated from Settings. */
export const settingsQuery = queryOptions({
	queryKey: queryKeys.settings,
	queryFn: () => runApi((api) => api.getSettings()),
	// Prefetched at boot; this app is the only writer (mutations invalidate).
	staleTime: 5 * 60_000,
});

/** Model picker options for one preset (live catalog with a curated fallback). */
export function modelsQuery(preset: string) {
	return queryOptions({
		queryKey: queryKeys.models(preset),
		queryFn: () => runApi((api) => api.listModels(preset)),
		staleTime: 10 * 60_000,
	});
}

/** Models from every connected subscription, for the in-thread selector. */
export const modelCatalogQuery = queryOptions({
	queryKey: queryKeys.modelCatalog,
	queryFn: () => runApi((api) => api.listModelCatalog()),
	staleTime: 10 * 60_000,
});

/**
 * Pooled boxes for the session inspector. Only polled while the panel is open:
 * the sidebar/status bar do not read it, so nothing else pays for the request.
 */
export function boxesQuery(enabled: boolean) {
	return queryOptions({
		queryKey: queryKeys.boxes,
		queryFn: () => runApi((api) => Effect.map(api.listBoxes(), (response) => response.boxes)),
		enabled,
		staleTime: 2_000,
		// Lifecycle moves without this client (pool recycling, another tab).
		refetchInterval: enabled ? 5_000 : false,
	});
}

/** Active runs across the caller's threads; the inspector derives run elapsed from it. */
export function runsQuery(enabled: boolean) {
	return queryOptions({
		queryKey: queryKeys.runs,
		queryFn: () => runApi((api) => Effect.map(api.listRuns(), (response) => response.runs)),
		enabled,
		staleTime: 2_000,
		refetchInterval: enabled ? 3_000 : false,
	});
}

/** Recorded token usage per model. Invalidated when a run finishes. */
export const usageQuery = queryOptions({
	queryKey: queryKeys.usage,
	queryFn: () => runApi((api) => api.getUsage()),
	staleTime: 60_000,
});

/**
 * Sidebar-footer copy of the usage query. `deferStream` keeps the underlying
 * Solid resource from suspending the shell on a cold first read (the footer
 * shows its placeholder until the next render); mutations invalidate the
 * shared key, so the cached data stays fresh.
 */
export const usageFooterQuery = queryOptions({
	queryKey: queryKeys.usage,
	queryFn: () => runApi((api) => api.getUsage()),
	staleTime: 60_000,
	deferStream: true,
});

export const workspaceQuery = queryOptions({
	queryKey: queryKeys.workspace,
	queryFn: () => runApi((api) => api.workspace()),
	staleTime: Infinity,
});

export function sessionsQuery(cwd: string) {
	return queryOptions({
		queryKey: queryKeys.sessions(cwd),
		queryFn: () => runApi((api) => Effect.map(api.listSessions(cwd), (response) => response.sessions)),
		enabled: cwd.length > 0,
		// Keep the sidebar's running badge fresh while other threads work.
		refetchInterval: 10_000,
	});
}

/** Known workspaces (project directories) for the workspace picker. */
export const workspacesQuery = queryOptions({
	queryKey: queryKeys.workspaces,
	queryFn: () => runApi((api) => Effect.map(api.listWorkspaces(), (response) => response.workspaces)),
	staleTime: 10_000,
});

export function sessionQuery(id: string) {
	return queryOptions({
		queryKey: queryKeys.session(id),
		queryFn: () => runApi((api) => api.openSession(id)),
		enabled: id.length > 0,
		// The live stream owns this session while it is attached, and leaving a
		// session invalidates the snapshot explicitly. Treat cached data as
		// fresh so opening a child route (the settings overlay) never triggers a
		// blocking refetch of the parent route's loader.
		staleTime: Infinity,
	});
}

export function filesQuery(sessionId: string) {
	return queryOptions({
		queryKey: queryKeys.files(sessionId),
		queryFn: () => runApi((api) => Effect.map(api.listFiles(sessionId), (response) => response.files)),
		enabled: sessionId.length > 0,
		staleTime: 60_000,
	});
}
