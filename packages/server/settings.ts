import { Effect } from "effect";
import type { HttpServerResponse } from "effect/http";
import type { StoreError } from "@vvtxn/relay/core/effect.ts";
import type { SettingsResponse } from "@vvtxn/client/protocol.ts";
import type { RequestServices } from "./services.ts";
import type { CredentialStatus, UserLlmStatus } from "@vvtxn/relay/core/auth/settings.ts";
import { json } from "./http.ts";
import { llmDefaults, resolveSelection, settingsPresets } from "./llm.ts";

/** Per-user settings: selection, connections, and the presets this server offers. */
export function handleGetSettings(
	services: RequestServices,
): Effect.Effect<HttpServerResponse.HttpServerResponse, StoreError> {
	return Effect.gen(function* () {
		const status = yield* services.userSettings.getLlmStatus(services.user.id);
		const connections = yield* services.userSettings.listCredentials(services.user.id);
		return json(settingsPayload(services, status, connections));
	});
}

function settingsPayload(
	services: RequestServices,
	status: UserLlmStatus,
	connections: CredentialStatus[],
): SettingsResponse {
	const config = services.config;
	const resolved = resolveSelection(config, status.settings);
	return {
		llm: status.settings,
		defaults: llmDefaults(config),
		// The resolved values make the "what will runs use" preview trivial.
		effective: {
			preset: resolved.preset,
			label: resolved.label,
			provider: resolved.provider,
			model: resolved.model,
			contextTokens: resolved.contextTokens,
		},
		presets: settingsPresets(config).map((preset) => ({
			...preset,
			models: [...preset.models],
		})),
		connections,
	};
}
