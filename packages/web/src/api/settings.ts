import { useQueryClient } from "@tanstack/solid-query";
import type { SettingsResponse } from "@vvtxn/client/protocol.ts";
import { hasSelectedCredential } from "@vvtxn/relay/core/llm-presets.ts";
import { queryKeys } from "./query-client.ts";

/** The single "Relay can run a model" rule, shared with the CLI startup gate. */
export function isLlmConfigured(settings: SettingsResponse): boolean {
	return hasSelectedCredential(settings.llm, settings.connections);
}

/** Invalidates every query affected by an LLM settings write. */
export function useInvalidateSettings(): () => Promise<void> {
	const queryClient = useQueryClient();
	return async () => {
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: queryKeys.settings }),
			queryClient.invalidateQueries({ queryKey: queryKeys.config }),
			queryClient.invalidateQueries({ queryKey: queryKeys.modelCatalog }),
		]);
	};
}
