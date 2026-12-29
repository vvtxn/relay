import { createEffect, createSignal, Show } from "solid-js";
import { useMutation, useQuery } from "@tanstack/solid-query";
import type { SettingsResponse, UpdateSettingsRequest } from "@vvtxn/client/protocol.ts";
import { CUSTOM_PRESET_ID } from "@vvtxn/relay/core/llm-presets.ts";
import { settingsQuery } from "#/api/queries.ts";
import { useInvalidateSettings } from "#/api/settings.ts";
import { updateSettings } from "#/api/mutations.ts";

type ProviderDraft = "openai" | "anthropic";

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Custom OpenAI-compatible / Anthropic endpoint form. Shared by Settings
 * (Model section) and onboarding (where a key is required on first connect).
 */
export function CustomEndpointCard(props: { requireApiKey?: boolean; onSaved?: () => void }) {
	const settings = useQuery(() => settingsQuery);
	const invalidate = useInvalidateSettings();

	const [provider, setProvider] = createSignal<ProviderDraft>("openai");
	const [baseUrl, setBaseUrl] = createSignal("");
	const [model, setModel] = createSignal("");
	const [context, setContext] = createSignal("");
	const [apiKey, setApiKey] = createSignal("");
	const [status, setStatus] = createSignal("");
	const [error, setError] = createSignal("");

	let hydrated: SettingsResponse | undefined;
	createEffect(() => {
		const data = settings.data;
		if (!data || data === hydrated) return;
		hydrated = data;
		if (data.llm.preset === CUSTOM_PRESET_ID) {
			setProvider(data.llm.provider === "anthropic" ? "anthropic" : "openai");
			setBaseUrl(data.llm.baseURL ?? "");
			setModel(data.llm.model ?? "");
			setContext(data.llm.contextTokens ? String(data.llm.contextTokens) : "");
		}
	});

	const save = useMutation(() => ({
		mutationFn: (request: UpdateSettingsRequest) => updateSettings(request),
		onSuccess: async () => {
			setApiKey("");
			setStatus(props.requireApiKey ? "Connected." : "Saved. New threads use this endpoint.");
			setError("");
			await invalidate();
			props.onSaved?.();
		},
		onError: (cause) => {
			setStatus("");
			setError(errorMessage(cause));
		},
	}));

	function saveEndpoint(): void {
		const tokenBudget = context().trim();
		save.mutate({
			preset: CUSTOM_PRESET_ID,
			provider: provider(),
			baseURL: baseUrl().trim(),
			model: model().trim(),
			contextTokens: tokenBudget.length > 0 ? Number(tokenBudget) : null,
			...(apiKey().trim() ? { apiKey: apiKey().trim() } : {}),
		});
	}

	const canSave = () =>
		!save.isPending &&
		baseUrl().trim().length > 0 &&
		model().trim().length > 0 &&
		(!props.requireApiKey || apiKey().trim().length > 0);

	return (
		<div class="settings-card">
			<div class="settings-subhead">
				<span class="settings-subhead-title">Custom endpoint</span>
				<span class="settings-subhead-desc">
					Point Relay at any OpenAI-compatible or Anthropic Messages endpoint. Saving here also makes it the
					default for new threads.
				</span>
			</div>
			<div class="settings-form-grid">
				<div class="settings-field">
					<label class="settings-field-label" for="relay-provider">
						API family
					</label>
					<select
						id="relay-provider"
						class="input settings-select"
						value={provider()}
						onChange={(event) => setProvider(event.currentTarget.value as ProviderDraft)}
					>
						<option value="openai">OpenAI-compatible</option>
						<option value="anthropic">Anthropic Messages</option>
					</select>
				</div>
				<div class="settings-field">
					<label class="settings-field-label" for="relay-model-text">
						Model id
					</label>
					<input
						id="relay-model-text"
						class="input"
						placeholder="model-id"
						value={model()}
						onInput={(event) => setModel(event.currentTarget.value)}
					/>
				</div>
				<div class="settings-field wide">
					<label class="settings-field-label" for="relay-base-url">
						Base URL
					</label>
					<input
						id="relay-base-url"
						class="input"
						type="url"
						placeholder="https://example.com/v1"
						value={baseUrl()}
						onInput={(event) => setBaseUrl(event.currentTarget.value)}
					/>
				</div>
				<div class="settings-field">
					<label class="settings-field-label" for="relay-context">
						Context tokens (optional)
					</label>
					<input
						id="relay-context"
						class="input"
						type="number"
						min="4096"
						step="1024"
						placeholder="e.g. 128000"
						value={context()}
						onInput={(event) => setContext(event.currentTarget.value)}
					/>
				</div>
				<div class="settings-field">
					<label class="settings-field-label" for="relay-custom-key">
						API key
					</label>
					<input
						id="relay-custom-key"
						class="input"
						type="password"
						autocomplete="new-password"
						placeholder={
							props.requireApiKey ? "Paste your API key" : "Paste a key to replace the saved one"
						}
						value={apiKey()}
						onInput={(event) => setApiKey(event.currentTarget.value)}
					/>
				</div>
			</div>
			<div class="settings-actions">
				<button type="button" class="btn primary" disabled={!canSave()} onClick={saveEndpoint}>
					{save.isPending ? "Saving…" : props.requireApiKey ? "Connect" : "Save endpoint"}
				</button>
			</div>
			<Show when={error()}>
				<p class="settings-error">{error()}</p>
			</Show>
			<Show when={!error() && status()}>
				<p class="settings-ok">{status()}</p>
			</Show>
		</div>
	);
}
