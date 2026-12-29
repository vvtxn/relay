import { createEffect, createMemo, For, Match, Show, Suspense, Switch } from "solid-js";
import { useNavigate, useSearch } from "@tanstack/solid-router";
import { useQuery } from "@tanstack/solid-query";
import { settingsQuery } from "#/api/queries.ts";
import { isLlmConfigured } from "#/api/settings.ts";
import { BootScreen } from "#/components/BootScreen.tsx";
import { CustomEndpointCard } from "#/components/CustomEndpointCard.tsx";
import { ProviderConnections } from "#/components/ProviderConnections.tsx";
import { RelayAnimation } from "#/components/RelayAnimation.tsx";

export type OnboardingStep = "welcome" | "connect" | "ready";

export interface OnboardingSearch {
	step?: OnboardingStep;
	from?: "cli";
	next?: string;
}

const STEPS: ReadonlyArray<{ id: OnboardingStep; label: string }> = [
	{ id: "welcome", label: "Welcome" },
	{ id: "connect", label: "Connect" },
	{ id: "ready", label: "Ready" },
];

/** Only same-origin app paths are accepted as a post-setup destination. */
function safeNextPath(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	try {
		const url = new URL(raw, globalThis.location.origin);
		if (url.origin !== globalThis.location.origin) return undefined;
		if (url.pathname === "/onboarding") return undefined;
		return `${url.pathname}${url.search}${url.hash}`;
	} catch {
		return undefined;
	}
}

export function validateOnboardingSearch(search: Record<string, unknown>): OnboardingSearch {
	const step =
		search.step === "welcome" || search.step === "connect" || search.step === "ready" ? search.step : undefined;
	const from = search.from === "cli" ? "cli" : undefined;
	const next = safeNextPath(typeof search.next === "string" ? search.next : undefined);
	return {
		...(step ? { step } : {}),
		...(from ? { from } : {}),
		...(next ? { next } : {}),
	};
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function OnboardingPage() {
	return (
		<Suspense fallback={<BootScreen />}>
			<OnboardingBody />
		</Suspense>
	);
}

function OnboardingBody() {
	const navigate = useNavigate();
	const search = useSearch({ from: "/onboarding" });
	const settings = useQuery(() => settingsQuery);

	const fromCli = () => search().from === "cli";
	const step = (): OnboardingStep => search().step ?? "welcome";
	const configured = createMemo(() => {
		const data = settings.data;
		return data ? isLlmConfigured(data) : false;
	});
	const exitHref = () => search().next ?? "/";
	const viewStep = (): OnboardingStep => (step() === "ready" && !configured() ? "connect" : step());

	// Steps replace the single onboarding history entry, so Back never strands
	// the user in a previous setup step; the explicit Back button moves steps.
	const go = (next: OnboardingStep) => {
		const current = search();
		if ((current.step ?? "welcome") === next) return;
		void navigate({
			to: "/onboarding",
			search: {
				step: next,
				...(current.from ? { from: current.from } : {}),
				...(current.next ? { next: current.next } : {}),
			},
			replace: true,
		});
	};

	const exit = () => {
		void navigate({ href: exitHref(), replace: true });
	};

	createEffect(() => {
		const data = settings.data;
		if (!data) return;
		if (isLlmConfigured(data)) {
			if (step() !== "ready") go("ready");
			return;
		}
		if (step() === "ready") go("connect");
	});

	const stepState = (id: OnboardingStep): "done" | "active" | "todo" => {
		const order = STEPS.findIndex((entry) => entry.id === viewStep());
		const index = STEPS.findIndex((entry) => entry.id === id);
		if (index < order) return "done";
		if (index === order) return "active";
		return "todo";
	};

	return (
		<div class="onboarding">
			<header class="onboarding-top">
				<div class="onboarding-brand">
					<span class="onboarding-logo">RELAY</span>
					<span class="onboarding-tagline">coding agent</span>
				</div>
				<ol class="onboarding-steps" aria-label="Setup progress">
					<For each={STEPS}>
						{(item, index) => (
							<li
								class={`onboarding-step ${stepState(item.id)}`}
								aria-current={stepState(item.id) === "active" ? "step" : undefined}
							>
								<span class="onboarding-step-dot" aria-hidden="true">
									{stepState(item.id) === "done" ? "✓" : index() + 1}
								</span>
								<span class="onboarding-step-label">{item.label}</span>
							</li>
						)}
					</For>
				</ol>
			</header>

			<main class="onboarding-main">
				<Show
					when={settings.isError}
					fallback={
						<Show when={settings.data} fallback={<BootScreen />}>
							{(data) => (
								<Switch>
									<Match when={viewStep() === "welcome"}>
										<section class="onboarding-panel onboarding-welcome">
											<div class="onboarding-art" aria-hidden="true">
												<span class="landing-ring" />
												<span class="landing-ring late" />
												<RelayAnimation />
											</div>
											<div class="onboarding-copy">
												<span class="onboarding-eyebrow">Welcome</span>
												<h1 class="onboarding-title">Your coding agent, ready in a minute.</h1>
												<p class="onboarding-sub">
													Relay works on your project folders from the terminal and the
													browser. Connect a provider you already use, then start your first
													thread.
												</p>
												<Show when={fromCli()}>
													<p class="onboarding-note">
														Your terminal is waiting. Relay will start there as soon as a
														provider is connected.
													</p>
												</Show>
												<div class="onboarding-actions">
													<button
														type="button"
														class="btn primary onboarding-cta"
														onClick={() => go("connect")}
													>
														Connect a provider →
													</button>
												</div>
												<ul class="onboarding-points">
													<li>Claude, ChatGPT, OpenCode Go, or a custom endpoint</li>
													<li>Credentials are encrypted on this machine</li>
													<li>Pick models and workspaces once you're in</li>
												</ul>
											</div>
										</section>
									</Match>

									<Match when={viewStep() === "connect"}>
										<section class="onboarding-panel onboarding-connect">
											<div class="onboarding-head">
												<button
													type="button"
													class="onboarding-back"
													onClick={() => go("welcome")}
												>
													← Back
												</button>
												<span class="onboarding-eyebrow">Connect</span>
												<h1 class="onboarding-title">Connect a model provider</h1>
												<p class="onboarding-sub">
													Sign in to a subscription or paste an API key. Relay adopts the
													provider's first model as its default; you can change it later in
													Settings.
												</p>
											</div>
											<ProviderConnections onConnected={() => go("ready")} />
											<details class="onboarding-custom">
												<summary>Use a custom endpoint</summary>
												<CustomEndpointCard requireApiKey onSaved={() => go("ready")} />
											</details>
										</section>
									</Match>

									<Match when={viewStep() === "ready"}>
										<section class="onboarding-panel onboarding-ready">
											<div class="onboarding-check" aria-hidden="true">
												✓
											</div>
											<div class="onboarding-copy">
												<span class="onboarding-eyebrow">Ready</span>
												<h1 class="onboarding-title">Relay is ready.</h1>
												<p class="onboarding-sub">
													{fromCli()
														? "Connection saved. Return to your terminal — Relay is starting there."
														: "Your provider is connected. Open Relay to choose a workspace and start your first thread."}
												</p>
												<div class="onboarding-summary">
													<span class="onboarding-summary-label">Default model</span>
													<span class="onboarding-summary-value">
														{data().effective.label} · {data().effective.model}
													</span>
												</div>
												<div class="onboarding-actions">
													<button
														type="button"
														class="btn primary onboarding-cta"
														onClick={exit}
													>
														{fromCli() ? "Open Relay in the browser" : "Open Relay"}
													</button>
													<button
														type="button"
														class="btn ghost"
														onClick={() =>
															void navigate({
																to: "/settings",
																search: { section: "model" },
															})
														}
													>
														Adjust in Settings
													</button>
												</div>
												<Show when={fromCli()}>
													<p class="onboarding-note">
														You can also close this tab — the terminal is already resuming.
													</p>
												</Show>
											</div>
										</section>
									</Match>
								</Switch>
							)}
						</Show>
					}
				>
					<section class="onboarding-panel onboarding-error">
						<span class="onboarding-eyebrow">Setup</span>
						<h1 class="onboarding-title">Couldn't load Relay setup</h1>
						<p class="onboarding-sub">{errorMessage(settings.error)}</p>
						<div class="onboarding-actions">
							<button type="button" class="btn primary" onClick={() => void settings.refetch()}>
								Retry
							</button>
						</div>
					</section>
				</Show>
			</main>

			<footer class="onboarding-foot">Local-first · credentials encrypted at rest</footer>
		</div>
	);
}
