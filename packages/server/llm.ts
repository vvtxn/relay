/**
 * Resolution of a user's stored LLM selection into a concrete provider.
 *
 * Presets live in `@vvtxn/relay/core/llm-presets.ts`; this module adds the
 * server-side pieces: config defaults, provider construction, and validation.
 */

import { createProvider } from "@vvtxn/relay/api/providers/index.ts";
import type { LLMProvider } from "@vvtxn/relay/api/types.ts";
import type { LlmCredential } from "@vvtxn/relay/core/auth/settings.ts";
import {
	availableLlmPresets,
	DEFAULT_PRESET_ID,
	defaultPreset,
	getLlmPreset,
	type LlmDefaults,
	type LlmModelSelection,
	type LlmPreset,
	type LlmSelection,
	type ResolvedLlm,
	resolveLlmSelection,
	resolveModelSelection,
} from "@vvtxn/relay/core/llm-presets.ts";
import type { ServerConfig } from "./config.ts";

/** Server-wide fallbacks for the `default` preset. */
export function llmDefaults(config: ServerConfig): LlmDefaults {
	return {
		provider: config.provider,
		baseURL: config.baseURL,
		model: config.model,
		contextTokens: config.maxTokens,
	};
}

export function resolveSelection(config: ServerConfig, selection: LlmSelection): ResolvedLlm {
	return resolveLlmSelection(selection, llmDefaults(config));
}

/** The provider plus the model/context a run should use. */
export interface RunLlm {
	provider: LLMProvider | null;
	model: string;
	modelLabel: string;
	contextTokens: number;
	preset: string;
	label: string;
}

/** Selection plus the credential that pays for it. */
export interface RunLlmInput {
	selection: LlmSelection;
	credential: LlmCredential | null;
}

/** Resolves a per-thread model override against the server defaults. */
export function resolveOverride(config: ServerConfig, override: LlmModelSelection): ResolvedLlm {
	return resolveModelSelection(override, llmDefaults(config));
}

/**
 * Builds the provider for one run. The credential must belong to the resolved
 * preset; callers fetch it by preset id, so a key is never sent to a different
 * host.
 */
export function createRunLlm(config: ServerConfig, input: RunLlmInput): RunLlm {
	const resolved = resolveSelection(config, input.selection);
	const credential = input.credential;
	return {
		provider: credential
			? createProvider({
					provider: resolved.provider,
					api: resolved.api,
					apiKey: credential.kind === "api-key" ? credential.apiKey : credential.accessToken,
					authStyle: resolved.authStyle,
					baseURL: resolved.baseURL,
					headers: {
						...resolved.headers,
						...(credential.kind === "oauth" && credential.accountId
							? { "chatgpt-account-id": credential.accountId }
							: {}),
					},
					...(resolved.sessionHeader ? { sessionHeader: resolved.sessionHeader } : {}),
				})
			: null,
		model: resolved.model,
		modelLabel: resolved.modelLabel,
		contextTokens: resolved.contextTokens,
		preset: resolved.preset,
		label: resolved.label,
	};
}

/** Presets offered by the settings UI, including the server default. */
export function settingsPresets(config: ServerConfig): LlmPreset[] {
	return [defaultPreset(llmDefaults(config)), ...availableLlmPresets()];
}

const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/;

/** Validates a model id from any preset. */
export function validateModelId(model: string | null): string | null {
	if (model === null || model.length === 0) return "Model id is required";
	if (model.length > 200) return "Model id is too long";
	if (!MODEL_PATTERN.test(model)) return "Model id contains unsupported characters";
	return null;
}

/**
 * Validates a model id chosen for a preset. Presets without
 * `allowAnyModel: false` accept any well-formed id; plan-scoped presets only
 * accept ids from their curated list, so a Go key is never aimed at a model the
 * plan does not cover.
 */
export function validatePresetModel(preset: LlmPreset, model: string | null): string | null {
	if (model === null) return null;
	const error = validateModelId(model);
	if (error) return error;
	if (preset.allowAnyModel === false && !preset.models.some((entry) => entry.id === model)) {
		return `Model "${model}" is not part of the ${preset.label} plan. Pick one of the listed models.`;
	}
	return null;
}

/** Looks up preset metadata, including the server-default pseudo-preset. */
export function presetInfo(config: ServerConfig, presetId: string): LlmPreset | undefined {
	if (presetId === DEFAULT_PRESET_ID) return defaultPreset(llmDefaults(config));
	return getLlmPreset(presetId);
}
