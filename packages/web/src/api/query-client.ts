import { QueryClient } from "@tanstack/solid-query";

/**
 * Shared query cache. Server state (workspace, sessions, files) lives here;
 * live run state lives in the session stream store instead.
 */
export const queryClient = new QueryClient({
	defaultOptions: {
		queries: {
			staleTime: 30_000,
			// Keep cached server state around for the life of the tab so revisiting
			// a chat or settings never falls back to a loading state.
			gcTime: 30 * 60_000,
			retry: 1,
			refetchOnWindowFocus: false,
		},
	},
});

/** Query key helpers — one place so reads and invalidations cannot drift. */
export const queryKeys = {
	config: ["config"] as const,
	settings: ["settings"] as const,
	models: (preset: string) => ["models", preset] as const,
	modelCatalog: ["models"] as const,
	workspace: ["workspace"] as const,
	sessions: (cwd: string) => ["sessions", cwd] as const,
	workspaces: ["workspaces"] as const,
	session: (id: string) => ["session", id] as const,
	files: (sessionId: string) => ["files", sessionId] as const,
	usage: ["usage"] as const,
	boxes: ["boxes"] as const,
	runs: ["runs"] as const,
};
