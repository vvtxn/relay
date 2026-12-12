import type { CommandPaletteItem } from "#/tui/render/hooks/command-palette.ts";
import { useSignal } from "#/tui/render/hooks/signals.ts";
import { getClient } from "../client.ts";
import { workspaceCwd } from "../config.ts";

/** Indexing lifecycle for the picker; `indexing` always resolves to `ready`/`error`. */
export type ProjectFilesStatus = "idle" | "indexing" | "ready" | "error";

/**
 * Project file listing for the @-mention picker, served by the Relay server
 * (the server owns the workspace filesystem).
 *
 * The TUI is scoped to one workspace for its lifetime, so the listing is
 * cached per workspace rather than per session: switching threads or starting
 * a New Chat reuses it instead of refetching the identical list. Call
 * `startIndexing()` eagerly at session resolution so the picker opens with
 * data already present.
 */
export function useProjectFiles(getSessionId: () => string | null) {
	const files = useSignal<CommandPaletteItem[]>([]);
	const status = useSignal<ProjectFilesStatus>("idle");
	const generation = useSignal(0);
	const cachedWorkspace = useSignal<string | null>(null);

	const startIndexing = () => {
		const id = getSessionId();
		if (!id || status.value === "indexing") return;
		const workspace = workspaceCwd();
		if (cachedWorkspace.value === workspace && status.value === "ready") return;

		status.value = "indexing";
		const gen = ++generation.value;

		void (async () => {
			try {
				const response = await getClient().listFiles(id);
				if (gen !== generation.value) return;
				files.value = response.files.map((p) => ({ id: p, title: p }));
				cachedWorkspace.value = workspace;
				status.value = "ready";
			} catch {
				if (gen !== generation.value) return;
				status.value = "error";
			}
		})();
	};

	return { files, status, startIndexing };
}
