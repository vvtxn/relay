import { createSignal, For, onCleanup, Show } from "solid-js";
import { useMutation, useQuery } from "@tanstack/solid-query";
import type { ConnectionStatus, LlmPreset, OAuthStartResponse } from "@vvtxn/client/protocol.ts";
import { settingsQuery } from "#/api/queries.ts";
import { useInvalidateSettings } from "#/api/settings.ts";
import { cancelOAuth, completeOAuth, removeConnection, setConnection, startOAuth } from "#/api/mutations.ts";

const CUSTOM_PRESET = "custom";
const DEFAULT_PRESET = "default";

interface OAuthFlow {
	preset: string;
	provider: "anthropic" | "openai";
	url: string;
	flow: OAuthStartResponse["flow"];
	instructions?: string;
}

function isConnectionPreset(preset: LlmPreset): boolean {
	return preset.id !== DEFAULT_PRESET && preset.id !== CUSTOM_PRESET;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

interface ConnectionCardProps {
	preset: LlmPreset;
	connection: ConnectionStatus | undefined;
	draft: string;
	connecting: boolean;
	connectPending: boolean;
	disconnectPending: boolean;
	onDraft: (value: string) => void;
	onConnect: () => void;
	onDisconnect: () => void;
	onBeginSignIn: () => void;
	flow: OAuthFlow | undefined;
	oauthCode: string;
	onOAuthCode: (value: string) => void;
	onFinishOAuth: () => void;
	finishPending: boolean;
	onCancelOAuth: () => void;
}

function ConnectionCard(props: ConnectionCardProps) {
	const apiKeyForm = (placeholder: string, submitLabel: string) => (
		<form
			class="connection-form"
			onSubmit={(event) => {
				event.preventDefault();
				if (!props.draft.trim()) return;
				props.onConnect();
			}}
		>
			<input
				class="input"
				type="password"
				autocomplete="new-password"
				placeholder={placeholder}
				value={props.draft}
				onInput={(event) => props.onDraft(event.currentTarget.value)}
			/>
			<button type="submit" class="btn primary" disabled={props.connectPending || !props.draft.trim()}>
				{submitLabel}
			</button>
		</form>
	);

	return (
		<div class="connection-card">
			<div class="connection-head">
				<span class="connection-mark" aria-hidden="true">
					{props.preset.label.slice(0, 1)}
				</span>
				<div class="connection-copy">
					<span class="connection-name">{props.preset.label}</span>
					<Show when={props.connection} fallback={<span class="connection-badge off">Not connected</span>}>
						{(current) => (
							<span class="connection-badge on">
								<span class="connection-dot" />
								Connected{current().hint ? ` · ${current().hint}` : ""}
							</span>
						)}
					</Show>
				</div>
				<Show when={props.connection}>
					<button
						type="button"
						class="btn ghost connection-action"
						disabled={props.disconnectPending}
						onClick={props.onDisconnect}
					>
						Disconnect
					</button>
				</Show>
			</div>
			<Show when={props.preset.hint}>{(hint) => <p class="settings-hint">{hint()}</p>}</Show>

			<div class="connection-footer">
				<Show when={props.preset.auth === "api-key" && !props.connection}>
					{apiKeyForm(`Paste your ${props.preset.label} API key`, "Connect")}
				</Show>

				<Show when={props.preset.auth === "api-key" && props.connection}>
					<details class="connection-replace">
						<summary>Replace key</summary>
						{apiKeyForm("Paste a new key", "Save")}
					</details>
				</Show>

				<Show when={props.preset.auth === "oauth" && !props.connection}>
					<div class="settings-actions">
						<button
							type="button"
							class="btn primary"
							disabled={props.connecting}
							onClick={props.onBeginSignIn}
						>
							{props.connecting ? "Opening…" : `Connect ${props.preset.label}`}
						</button>
					</div>
				</Show>

				<Show when={props.flow}>
					{(active) => (
						<div class="connection-flow">
							<p class="settings-hint">{active().instructions}</p>
							<a class="settings-link" href={active().url} target="_blank" rel="noreferrer noopener">
								Open the sign-in page →
							</a>
							<Show when={active().flow === "paste"}>
								<form
									class="connection-form"
									onSubmit={(event) => {
										event.preventDefault();
										if (!props.oauthCode.trim()) return;
										props.onFinishOAuth();
									}}
								>
									<input
										class="input"
										placeholder="Paste the code (code#state)"
										value={props.oauthCode}
										onInput={(event) => props.onOAuthCode(event.currentTarget.value)}
									/>
									<button
										type="submit"
										class="btn primary"
										disabled={props.finishPending || !props.oauthCode.trim()}
									>
										{props.finishPending ? "Finishing…" : "Finish"}
									</button>
								</form>
							</Show>
							<Show when={active().flow === "redirect"}>
								<p class="settings-hint">Waiting for the browser sign-in to complete…</p>
								<div class="settings-actions">
									<button type="button" class="btn ghost" onClick={props.onCancelOAuth}>
										Cancel
									</button>
								</div>
							</Show>
						</div>
					)}
				</Show>
			</div>
		</div>
	);
}

/**
 * Provider connection cards + OAuth/paste polling, shared by Settings and
 * onboarding. `onConnected` fires after the settings cache reflects the new
 * credential, so onboarding can advance to its Ready step.
 */
export function ProviderConnections(props: { onConnected?: (preset: string) => void }) {
	const settings = useQuery(() => settingsQuery);
	const invalidate = useInvalidateSettings();

	const [keyDrafts, setKeyDrafts] = createSignal<Record<string, string>>({});
	const [message, setMessage] = createSignal("");
	const [error, setError] = createSignal("");
	const [connecting, setConnecting] = createSignal<string | null>(null);
	const [oauthFlow, setOauthFlow] = createSignal<OAuthFlow | null>(null);
	const [oauthCode, setOAuthCode] = createSignal("");

	let pollToken = 0;
	onCleanup(() => {
		pollToken++;
	});

	const connectionFor = (preset: string): ConnectionStatus | undefined =>
		settings.data?.connections.find((connection) => connection.preset === preset);
	const presets = () => (settings.data?.presets ?? []).filter(isConnectionPreset);

	const connectKey = useMutation(() => ({
		mutationFn: (input: { preset: string; apiKey: string }) => setConnection(input.preset, input.apiKey),
		onSuccess: async (_result, input) => {
			const label = presets().find((preset) => preset.id === input.preset)?.label ?? input.preset;
			setMessage(`${label} connected.`);
			setError("");
			setKeyDrafts((drafts) => ({ ...drafts, [input.preset]: "" }));
			await invalidate();
			props.onConnected?.(input.preset);
		},
		onError: (cause) => {
			setMessage("");
			setError(errorMessage(cause));
		},
	}));

	const disconnect = useMutation(() => ({
		mutationFn: (preset: string) => removeConnection(preset),
		onSuccess: async () => {
			setMessage("Disconnected.");
			setError("");
			await invalidate();
		},
		onError: (cause) => {
			setMessage("");
			setError(errorMessage(cause));
		},
	}));

	const finishOAuth = useMutation(() => ({
		mutationFn: (input: { preset: string; provider: string; code: string }) =>
			completeOAuth(input.provider, input.code),
		onSuccess: async (_result, input) => {
			setOauthFlow(null);
			setOAuthCode("");
			setMessage("Subscription connected.");
			setError("");
			await invalidate();
			props.onConnected?.(input.preset);
		},
		onError: (cause) => {
			setError(errorMessage(cause));
		},
	}));

	/** Best effort: drops the server's pending attempt and closes its listener. */
	const cancelSignIn = useMutation(() => ({
		mutationFn: (provider: string) => cancelOAuth(provider),
	}));

	async function beginSignIn(preset: LlmPreset): Promise<void> {
		const provider = preset.oauth?.provider;
		if (!provider) return;
		setConnecting(preset.id);
		setError("");
		setMessage("");
		setOAuthCode("");
		try {
			const start = await startOAuth(provider);
			setOauthFlow({ preset: preset.id, provider, ...start });
			globalThis.open(start.url, "_blank", "noopener,noreferrer");
			if (start.flow === "redirect") {
				const token = ++pollToken;
				void pollForConnection(preset.id, token);
			}
		} catch (cause) {
			setError(errorMessage(cause));
		} finally {
			setConnecting(null);
		}
	}

	async function pollForConnection(preset: string, token: number): Promise<void> {
		const deadline = Date.now() + 120_000;
		while (Date.now() < deadline && token === pollToken) {
			await new Promise((resolve) => setTimeout(resolve, 2_000));
			if (token !== pollToken) return;
			const result = await settings.refetch();
			if (result.data?.connections.some((connection) => connection.preset === preset)) {
				setOauthFlow(null);
				setMessage("Subscription connected.");
				await invalidate();
				props.onConnected?.(preset);
				return;
			}
		}
		if (token !== pollToken) return;
		setOauthFlow(null);
		setError("Timed out waiting for the provider. Try connecting again.");
	}

	return (
		<>
			<Show when={settings.isError}>
				<p class="settings-error">Could not load your connections: {errorMessage(settings.error)}</p>
			</Show>
			<Show when={settings.data}>
				<div class="connection-grid">
					<For each={presets()}>
						{(preset) => {
							const connection = () => connectionFor(preset.id);
							const draft = () => keyDrafts()[preset.id] ?? "";
							const activeFlow = () => {
								const current = oauthFlow();
								return current?.preset === preset.id ? current : undefined;
							};
							return (
								<ConnectionCard
									preset={preset}
									connection={connection()}
									draft={draft()}
									connecting={connecting() === preset.id}
									connectPending={connectKey.isPending}
									disconnectPending={disconnect.isPending}
									onDraft={(value) => setKeyDrafts((drafts) => ({ ...drafts, [preset.id]: value }))}
									onConnect={() => {
										if (!draft().trim()) return;
										connectKey.mutate({ preset: preset.id, apiKey: draft().trim() });
									}}
									onDisconnect={() => disconnect.mutate(preset.id)}
									onBeginSignIn={() => void beginSignIn(preset)}
									flow={activeFlow()}
									oauthCode={oauthCode()}
									onOAuthCode={setOAuthCode}
									onFinishOAuth={() => {
										const active = activeFlow();
										if (!active || !oauthCode().trim()) return;
										finishOAuth.mutate({
											preset: active.preset,
											provider: active.provider,
											code: oauthCode().trim(),
										});
									}}
									finishPending={finishOAuth.isPending}
									onCancelOAuth={() => {
										const active = activeFlow();
										pollToken++;
										setOauthFlow(null);
										setOAuthCode("");
										if (active) cancelSignIn.mutate(active.provider);
									}}
								/>
							);
						}}
					</For>
				</div>
				<Show when={error()}>
					<p class="settings-error">{error()}</p>
				</Show>
				<Show when={!error() && message()}>
					<p class="settings-ok">{message()}</p>
				</Show>
			</Show>
		</>
	);
}
