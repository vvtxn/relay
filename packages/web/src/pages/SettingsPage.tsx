import { createEffect, createSignal, For, Show, Suspense, type Component } from "solid-js";
import { Dynamic } from "solid-js/web";
import { useNavigate, useParams, useRouter, useSearch } from "@tanstack/solid-router";
import { useMutation, useQuery } from "@tanstack/solid-query";
import type { LlmPreset, SettingsResponse, UpdateSettingsRequest, UsageDay } from "@vvtxn/client/protocol.ts";
import { CUSTOM_PRESET_ID, DEFAULT_PRESET_ID } from "@vvtxn/relay/core/llm-presets.ts";
import { modelCatalogQuery, settingsQuery, usageQuery } from "#/api/queries.ts";
import { updateSettings } from "#/api/mutations.ts";
import { useInvalidateSettings } from "#/api/settings.ts";
import { CustomEndpointCard } from "#/components/CustomEndpointCard.tsx";
import { ProviderConnections } from "#/components/ProviderConnections.tsx";
import { formatExactTime, formatRelativeTime, formatTokens } from "#/state/format.ts";

export type SettingsSectionId = "connections" | "model" | "usage";

const CUSTOM_PRESET = CUSTOM_PRESET_ID;
const DEFAULT_PRESET = DEFAULT_PRESET_ID;

function modelLabel(preset: LlmPreset | undefined, modelId: string): string {
	return preset?.models.find((model) => model.id === modelId)?.label ?? modelId;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/* ------------------------------------------------------------------ */
/* Icons                                                               */
/* ------------------------------------------------------------------ */

const iconProps = {
	viewBox: "0 0 16 16",
	fill: "none",
	stroke: "currentColor",
	"stroke-width": "1.3",
	"stroke-linecap": "round",
	"stroke-linejoin": "round",
	"aria-hidden": "true",
} as const;

const BackIcon: Component = () => (
	<svg {...iconProps} class="settings-icon">
		<path d="M9.5 3.5 5 8l4.5 4.5" />
	</svg>
);

const ConnectionsIcon: Component = () => (
	<svg {...iconProps} class="settings-icon">
		<path d="M6.5 9.5 9.5 6.5" />
		<path d="M7 5.2 8.4 3.8a2.6 2.6 0 0 1 3.7 3.7L10.7 8.9" />
		<path d="M9 10.8 7.6 12.2a2.6 2.6 0 0 1-3.7-3.7L5.3 7.1" />
	</svg>
);

const ModelIcon: Component = () => (
	<svg {...iconProps} class="settings-icon">
		<path d="M7.4 2.4 8.5 5.5l3.1 1.1-3.1 1.1-1.1 3.1-1.1-3.1-3.1-1.1 3.1-1.1Z" />
		<path d="M12.2 9.8l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6Z" />
	</svg>
);

const UsageIcon: Component = () => (
	<svg {...iconProps} class="settings-icon">
		<path d="M2.5 13.5h11" />
		<path d="M4 13.5V9" />
		<path d="M8 13.5V4.5" />
		<path d="M12 13.5V7" />
	</svg>
);

/* ------------------------------------------------------------------ */
/* Shared building blocks                                              */
/* ------------------------------------------------------------------ */

function SectionHeader(props: {
	icon: Component;
	title: string;
	description: string;
	meta?: string | undefined;
	metaOn?: boolean | undefined;
}) {
	return (
		<header class="settings-section-head">
			<span class="settings-section-icon" aria-hidden="true">
				<Dynamic component={props.icon} />
			</span>
			<span class="settings-section-copy">
				<span class="settings-section-title-row">
					<h2 class="settings-section-title">{props.title}</h2>
					<Show when={props.meta}>
						<span class="settings-section-meta" classList={{ on: props.metaOn }}>
							{props.meta}
						</span>
					</Show>
				</span>
				<p class="settings-section-desc">{props.description}</p>
			</span>
		</header>
	);
}

/* ------------------------------------------------------------------ */
/* Connections                                                         */
/* ------------------------------------------------------------------ */

function ConnectionsSection() {
	const settings = useQuery(() => settingsQuery);
	return (
		<section class="settings-section settings-wide">
			<SectionHeader
				icon={ConnectionsIcon}
				title="Connections"
				description="Subscriptions power the model picker in every thread. Credentials are encrypted per account and never shown again."
				meta={
					(settings.data?.connections.length ?? 0) > 0
						? `${settings.data?.connections.length} connected`
						: "Not connected"
				}
				metaOn={(settings.data?.connections.length ?? 0) > 0}
			/>
			<ProviderConnections />
		</section>
	);
}

/* ------------------------------------------------------------------ */
/* Model · default model + custom endpoint                             */
/* ------------------------------------------------------------------ */

function ModelSection() {
	const settings = useQuery(() => settingsQuery);
	const catalog = useQuery(() => modelCatalogQuery);
	const invalidate = useInvalidateSettings();

	const [preset, setPreset] = createSignal(DEFAULT_PRESET);
	const [model, setModel] = createSignal("");
	const [status, setStatus] = createSignal("");
	const [error, setError] = createSignal("");

	let hydrated: SettingsResponse | undefined;
	createEffect(() => {
		const data = settings.data;
		if (!data || data === hydrated) return;
		hydrated = data;
		if (data.llm.preset !== DEFAULT_PRESET && data.llm.preset !== CUSTOM_PRESET) {
			setPreset(data.llm.preset);
			setModel(data.llm.model ?? "");
		} else if (data.llm.preset === CUSTOM_PRESET) {
			setPreset(CUSTOM_PRESET);
			setModel("");
		} else {
			setPreset(DEFAULT_PRESET);
			setModel("");
		}
	});

	const save = useMutation(() => ({
		mutationFn: (request: UpdateSettingsRequest) => updateSettings(request),
		onSuccess: async () => {
			setStatus("Saved.");
			setError("");
			await invalidate();
		},
		onError: (cause) => {
			setStatus("");
			setError(errorMessage(cause));
		},
	}));

	/** Groups of models offered by connected subscriptions. */
	const modelGroups = () => {
		const groups = catalog.data?.groups ?? [];
		if (groups.length > 0) return groups;
		const connected = new Set((settings.data?.connections ?? []).map((connection) => connection.preset));
		return (settings.data?.presets ?? [])
			.filter((item) => connected.has(item.id))
			.map((item) => ({
				preset: item.id,
				label: item.label,
				models: [...item.models],
				source: "curated",
			}));
	};

	const effectiveLabel = () => {
		const effective = settings.data?.effective;
		if (!effective) return "";
		const found = settings.data?.presets.find((item) => item.id === effective.preset);
		return `${effective.label} · ${modelLabel(found, effective.model)}`;
	};

	function saveDefaultModel(): void {
		const selected = preset();
		if (selected === DEFAULT_PRESET) {
			save.mutate({ preset: DEFAULT_PRESET });
			return;
		}
		if (selected === CUSTOM_PRESET) {
			// The endpoint fields live in the advanced section; keep the stored
			// custom configuration as the default.
			save.mutate({ preset: CUSTOM_PRESET });
			return;
		}
		const option = modelGroups()
			.find((group) => group.preset === selected)
			?.models.find((entry) => entry.id === model());
		save.mutate({
			preset: selected,
			model: model(),
			contextTokens: option?.contextTokens ?? null,
		});
	}

	return (
		<section class="settings-section">
			<SectionHeader
				icon={ModelIcon}
				title="Model"
				description="The model a brand-new thread starts with. Any thread's model can still be switched from the composer."
				meta={settings.data?.effective.model}
			/>
			<Show when={settings.data}>
				{(data) => (
					<div class="settings-card">
						<div class="settings-field">
							<label class="settings-field-label" for="relay-default-model">
								Model for new threads
							</label>
							<select
								id="relay-default-model"
								class="input settings-select"
								value={`${preset()}::${model()}`}
								onChange={(event) => {
									const [nextPreset = DEFAULT_PRESET, nextModel = ""] =
										event.currentTarget.value.split("::");
									setPreset(nextPreset);
									setModel(nextModel);
									setStatus("");
									setError("");
								}}
							>
								<option value={`${DEFAULT_PRESET}::`}>Server default</option>
								<Show when={data().canCustom || data().llm.preset === CUSTOM_PRESET}>
									<option value={`${CUSTOM_PRESET}::`}>Custom endpoint</option>
								</Show>
								<For each={modelGroups()}>
									{(group) => (
										<optgroup label={group.label}>
											<For each={group.models}>
												{(entry) => (
													<option value={`${group.preset}::${entry.id}`}>
														{entry.label}
													</option>
												)}
											</For>
										</optgroup>
									)}
								</For>
							</select>
						</div>
						<div class="settings-effective">
							<span class="settings-effective-label">Currently</span>
							<span class="settings-effective-value">{effectiveLabel()}</span>
						</div>
						<div class="settings-actions">
							<button
								type="button"
								class="btn primary"
								disabled={save.isPending}
								onClick={saveDefaultModel}
							>
								{save.isPending ? "Saving…" : "Save default"}
							</button>
						</div>
						<Show when={error()}>
							<p class="settings-error">{error()}</p>
						</Show>
						<Show when={!error() && status()}>
							<p class="settings-ok">{status()}</p>
						</Show>
					</div>
				)}
			</Show>
			<Show when={settings.data?.canCustom}>
				<CustomEndpointCard />
			</Show>
		</section>
	);
}

/* ------------------------------------------------------------------ */
/* Advanced · custom endpoint                                          */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Usage                                                               */
/* ------------------------------------------------------------------ */

/** Chart ranges offered above the usage chart, in days. */
const USAGE_RANGES = [7, 30, 90] as const;
type UsageRange = (typeof USAGE_RANGES)[number];
const USAGE_DAY_MS = 24 * 60 * 60 * 1000;

interface UsageRow {
	preset: string;
	model: string;
	/** Provider/connection label the model was served through. */
	source: string;
	label: string;
	inputTokens: number;
	outputTokens: number;
	total: number;
	requests: number;
	lastUsedAt: string;
	/** Share of all recorded tokens, 0–1. */
	share: number;
}

interface UsageChartPoint {
	day: string;
	inputTokens: number;
	outputTokens: number;
	total: number;
}

function usageDayLabel(day: string): string {
	const [year, month, date] = day.split("-").map(Number);
	if (!year || !month || !date) return day;
	return new Date(Date.UTC(year, month - 1, date)).toLocaleDateString(undefined, {
		month: "short",
		day: "numeric",
		year: "numeric",
	});
}

/** Short axis label: `Mar 4`. */
function usageAxisLabel(day: string): string {
	const [year, month, date] = day.split("-").map(Number);
	if (!year || !month || !date) return day;
	return new Date(Date.UTC(year, month - 1, date)).toLocaleDateString(undefined, {
		month: "short",
		day: "numeric",
	});
}

/**
 * The chart's stacked-bar points: consecutive UTC days ending at the last one
 * with recorded usage, so a quiet stretch before the first run is not drawn.
 */
function usageChartPoints(days: UsageDay[], range: UsageRange): UsageChartPoint[] {
	const byDay = new Map<string, { inputTokens: number; outputTokens: number }>();
	for (const row of days) {
		const current = byDay.get(row.day) ?? { inputTokens: 0, outputTokens: 0 };
		current.inputTokens += row.inputTokens;
		current.outputTokens += row.outputTokens;
		byDay.set(row.day, current);
	}
	const latest = days.reduce<string | undefined>(
		(max, row) => (max === undefined || row.day > max ? row.day : max),
		undefined,
	);
	const [year, month, date] = (latest ?? new Date().toISOString().slice(0, 10)).split("-").map(Number);
	if (!year || !month || !date) return [];
	const end = Date.UTC(year, month - 1, date);
	const points: UsageChartPoint[] = [];
	for (let index = range - 1; index >= 0; index--) {
		const day = new Date(end - index * USAGE_DAY_MS).toISOString().slice(0, 10);
		const usage = byDay.get(day);
		const inputTokens = usage?.inputTokens ?? 0;
		const outputTokens = usage?.outputTokens ?? 0;
		points.push({ day, inputTokens, outputTokens, total: inputTokens + outputTokens });
	}
	return points;
}

/** A single headline number with its caption, used across the usage page. */
function UsageStat(props: { label: string; value: string; hint?: string | undefined }) {
	return (
		<div class="usage-stat">
			<span class="usage-stat-label">{props.label}</span>
			<span class="usage-stat-value">{props.value}</span>
			<Show when={props.hint}>
				<span class="usage-stat-hint">{props.hint}</span>
			</Show>
		</div>
	);
}

function UsageChart(props: { days: UsageDay[]; since: string | null }) {
	const [range, setRange] = createSignal<UsageRange>(30);
	const [hovered, setHovered] = createSignal<number | null>(null);
	let plot: HTMLDivElement | undefined;

	const points = () => usageChartPoints(props.days, range());
	const max = () => Math.max(1, ...points().map((point) => point.total));
	const total = () => points().reduce((sum, point) => sum + point.total, 0);
	const activeDays = () => points().filter((point) => point.total > 0).length;
	/** Gridline values, tallest first. */
	const ticks = () => [1, 0.75, 0.5, 0.25, 0].map((fraction) => formatTokens(Math.round(max() * fraction)));
	const barHeight = (tokens: number): string => `${(tokens / max()) * 100}%`;
	const hoveredPoint = () => {
		const index = hovered();
		return index === null ? undefined : points()[index];
	};

	function onPointerMove(event: PointerEvent): void {
		const element = plot;
		if (!element) return;
		const rect = element.getBoundingClientRect();
		if (rect.width <= 0) return;
		const count = points().length;
		const index = Math.max(0, Math.min(count - 1, Math.floor(((event.clientX - rect.left) / rect.width) * count)));
		setHovered(index);
	}

	return (
		<div class="settings-card usage-chart-card">
			<div class="usage-chart-head">
				<div class="usage-chart-heading">
					<span class="usage-chart-title">Tokens per day</span>
					<span class="usage-chart-sub">
						{formatTokens(total())} tokens across {activeDays()} active{" "}
						{activeDays() === 1 ? "day" : "days"}
						{props.since ? ` · counting since ${usageDayLabel(props.since)}` : ""}
					</span>
				</div>
				<div class="usage-range" role="group" aria-label="Chart range">
					<For each={USAGE_RANGES}>
						{(value) => (
							<button
								type="button"
								class="usage-range-button"
								classList={{ active: range() === value }}
								aria-pressed={range() === value}
								onClick={() => {
									setRange(value);
									setHovered(null);
								}}
							>
								{value}d
							</button>
						)}
					</For>
				</div>
			</div>
			<div class="usage-chart">
				<div class="usage-chart-y" aria-hidden="true">
					<For each={ticks()}>{(tick) => <span>{tick}</span>}</For>
				</div>
				<div
					class="usage-chart-plot"
					ref={plot}
					role="img"
					aria-label={`Tokens per day over the last ${range()} days, input and output`}
					onPointerMove={onPointerMove}
					onPointerLeave={() => setHovered(null)}
				>
					<div class="usage-chart-grid" aria-hidden="true">
						<For each={[0, 1, 2, 3, 4]}>{(index) => <span style={{ top: `${index * 25}%` }} />}</For>
					</div>
					<div class="usage-chart-bars">
						<For each={points()}>
							{(point, index) => (
								<div
									class="usage-chart-bar"
									classList={{ hovered: hovered() === index(), empty: point.total === 0 }}
									title={`${usageDayLabel(point.day)}: ${formatTokens(point.total)} tokens`}
								>
									<span
										class="usage-chart-output"
										style={{ height: barHeight(point.outputTokens) }}
									/>
									<span class="usage-chart-input" style={{ height: barHeight(point.inputTokens) }} />
								</div>
							)}
						</For>
					</div>
					<Show when={hoveredPoint()}>
						{(point) => (
							<div
								class="usage-chart-tip"
								classList={{
									flipped: (hovered() ?? 0) > points().length * 0.72,
									start: (hovered() ?? 0) === 0,
								}}
								style={{ left: `${(((hovered() ?? 0) + 0.5) / points().length) * 100}%` }}
							>
								<span class="usage-chart-tip-day">{usageDayLabel(point().day)}</span>
								<span class="usage-chart-tip-row">
									<span class="usage-swatch input" aria-hidden="true" />
									Input
									<span class="num">{point().inputTokens.toLocaleString()}</span>
								</span>
								<span class="usage-chart-tip-row">
									<span class="usage-swatch output" aria-hidden="true" />
									Output
									<span class="num">{point().outputTokens.toLocaleString()}</span>
								</span>
								<span class="usage-chart-tip-row total">
									Total
									<span class="num">{point().total.toLocaleString()}</span>
								</span>
							</div>
						)}
					</Show>
				</div>
			</div>
			<div class="usage-chart-x" aria-hidden="true">
				<span>{usageAxisLabel(points()[0]?.day ?? "")}</span>
				<span>{usageAxisLabel(points()[Math.floor(points().length / 2)]?.day ?? "")}</span>
				<span>{usageAxisLabel(points()[points().length - 1]?.day ?? "")}</span>
			</div>
			<div class="usage-legend">
				<span class="usage-legend-item">
					<span class="usage-swatch input" aria-hidden="true" />
					Input
				</span>
				<span class="usage-legend-item">
					<span class="usage-swatch output" aria-hidden="true" />
					Output
				</span>
				<span class="usage-legend-hint">Hover a day for the exact split</span>
			</div>
		</div>
	);
}

function UsageSection() {
	const usage = useQuery(() => usageQuery);
	const settings = useQuery(() => settingsQuery);

	const rows = (): UsageRow[] => {
		const presets = settings.data?.presets ?? [];
		const models = usage.data?.models ?? [];
		const total = models.reduce((sum, model) => sum + model.inputTokens + model.outputTokens, 0);
		return models
			.map((model) => {
				const preset = presets.find((entry) => entry.id === model.preset);
				return {
					preset: model.preset,
					model: model.model,
					source: preset?.label ?? model.preset,
					label: modelLabel(preset, model.model),
					inputTokens: model.inputTokens,
					outputTokens: model.outputTokens,
					total: model.inputTokens + model.outputTokens,
					requests: model.requests,
					lastUsedAt: model.lastUsedAt,
					share: total > 0 ? (model.inputTokens + model.outputTokens) / total : 0,
				};
			})
			.sort((a, b) => b.total - a.total || a.label.localeCompare(b.label));
	};

	const totals = () => {
		const models = usage.data?.models ?? [];
		const inputTokens = models.reduce((sum, model) => sum + model.inputTokens, 0);
		const outputTokens = models.reduce((sum, model) => sum + model.outputTokens, 0);
		const requests = models.reduce((sum, model) => sum + model.requests, 0);
		return { inputTokens, outputTokens, total: inputTokens + outputTokens, requests };
	};
	const percent = (value: number): string => {
		const total = totals().total;
		return total > 0 ? `${Math.round((value / total) * 100)}%` : "0%";
	};
	const perCall = (): string => {
		const { total, requests } = totals();
		return requests > 0 ? `${formatTokens(Math.round(total / requests))} tokens` : "—";
	};
	const lastActive = (): string =>
		rows().reduce<string>((latest, row) => (row.lastUsedAt > latest ? row.lastUsedAt : latest), "");

	return (
		<section class="settings-section settings-wide">
			<SectionHeader
				icon={UsageIcon}
				title="Usage"
				description="Tokens Relay sent to each model, counted on every call (subagents included). Providers do not report plan allowances, so this is your recorded usage, not a share of a plan."
				meta={usage.data?.since ? `since ${usageDayLabel(usage.data.since)}` : "No data"}
				metaOn={(usage.data?.models.length ?? 0) > 0}
			/>
			<Show when={usage.isError}>
				<p class="settings-error">Could not load usage: {errorMessage(usage.error)}</p>
			</Show>
			<Show when={!!usage.data}>
				<Show
					when={rows().length > 0}
					fallback={
						<div class="settings-card usage-empty">
							<span class="usage-empty-title">No tokens recorded yet</span>
							<p class="settings-hint">
								Relay counts tokens from this version on. Run a thread and this page fills in with daily
								totals and a per-model breakdown.
							</p>
						</div>
					}
				>
					<div class="usage-stats">
						<UsageStat
							label="Total tokens"
							value={formatTokens(totals().total)}
							hint={usage.data?.since ? `since ${usageAxisLabel(usage.data.since)}` : undefined}
						/>
						<UsageStat
							label="Input"
							value={formatTokens(totals().inputTokens)}
							hint={percent(totals().inputTokens)}
						/>
						<UsageStat
							label="Output"
							value={formatTokens(totals().outputTokens)}
							hint={percent(totals().outputTokens)}
						/>
						<UsageStat
							label="Calls"
							value={totals().requests.toLocaleString()}
							hint={`${perCall()} per call`}
						/>
						<UsageStat
							label="Models"
							value={String(rows().length)}
							hint={lastActive() ? `last ${formatRelativeTime(lastActive())}` : undefined}
						/>
					</div>
					<UsageChart days={usage.data?.days ?? []} since={usage.data?.since ?? null} />
					<div class="settings-card usage-table" role="table" aria-label="Usage per model">
						<div class="usage-row head" role="row">
							<span role="columnheader">Model</span>
							<span role="columnheader">Share</span>
							<span role="columnheader" class="num">
								Tokens in
							</span>
							<span role="columnheader" class="num">
								Tokens out
							</span>
							<span role="columnheader" class="num">
								Total
							</span>
							<span role="columnheader" class="num">
								Calls
							</span>
							<span role="columnheader" class="num">
								Last used
							</span>
						</div>
						<For each={rows()}>
							{(row) => (
								<div class="usage-row" role="row">
									<span class="usage-model" role="cell">
										<span class="usage-model-name" title={row.model}>
											{row.label}
										</span>
										<span class="usage-model-source">{row.source}</span>
									</span>
									<span
										class="usage-share-cell"
										role="cell"
										title={`${Math.round(row.share * 100)}% of tokens`}
									>
										<span class="usage-bar" aria-hidden="true">
											<span
												class="usage-bar-input"
												style={{
													width: `${(row.inputTokens / Math.max(1, totals().total)) * 100}%`,
												}}
											/>
											<span
												class="usage-bar-output"
												style={{
													width: `${(row.outputTokens / Math.max(1, totals().total)) * 100}%`,
												}}
											/>
										</span>
										<span class="usage-share-label">{Math.round(row.share * 100)}%</span>
									</span>
									<span class="num" role="cell" title={row.inputTokens.toLocaleString()}>
										{formatTokens(row.inputTokens)}
									</span>
									<span class="num" role="cell" title={row.outputTokens.toLocaleString()}>
										{formatTokens(row.outputTokens)}
									</span>
									<span class="num usage-total" role="cell" title={row.total.toLocaleString()}>
										{formatTokens(row.total)}
									</span>
									<span class="num" role="cell">
										{row.requests.toLocaleString()}
									</span>
									<span class="num usage-last" role="cell" title={formatExactTime(row.lastUsedAt)}>
										{formatRelativeTime(row.lastUsedAt)}
									</span>
								</div>
							)}
						</For>
					</div>
				</Show>
			</Show>
		</section>
	);
}

/* ------------------------------------------------------------------ */
/* Panel                                                               */
/* ------------------------------------------------------------------ */

export function SettingsPanel(props: { onBack: () => void; initialSection?: SettingsSectionId | undefined }) {
	const settings = useQuery(() => settingsQuery);
	// Land on the section that has work in it: a fresh install opens settings to
	// connect a subscription, everyone else starts on the model.
	const [section, setSection] = createSignal<SettingsSectionId>(
		props.initialSection ?? ((settings.data?.connections.length ?? 0) > 0 ? "model" : "connections"),
	);
	let body: HTMLDivElement | undefined;

	const selectSection = (next: SettingsSectionId) => {
		setSection(next);
		body?.scrollTo({ top: 0 });
	};

	const onNavKeyDown = (event: KeyboardEvent) => {
		if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
		event.preventDefault();
		const items = navItems.map((item) => item.id);
		const index = items.indexOf(section());
		const delta = event.key === "ArrowDown" ? 1 : -1;
		const next = items[(index + delta + items.length) % items.length] ?? items[0];
		if (!next) return;
		selectSection(next);
		document.getElementById(`settings-nav-${next}`)?.focus();
	};

	const connected = () => (settings.data?.connections.length ?? 0) > 0;

	const navItems: Array<{ id: SettingsSectionId; label: string; icon: Component; dot?: boolean }> = [
		{ id: "connections", label: "Connections", icon: ConnectionsIcon, dot: connected() },
		{ id: "model", label: "Model", icon: ModelIcon },
		{ id: "usage", label: "Usage", icon: UsageIcon },
	];

	return (
		<div class="settings">
			<header class="settings-header">
				<button type="button" class="settings-back" aria-label="Back" onClick={props.onBack}>
					<BackIcon />
					<span>Back</span>
				</button>
				<span class="settings-title">Settings</span>
			</header>

			<div class="settings-layout">
				<nav class="settings-nav" aria-label="Settings sections" onKeyDown={onNavKeyDown}>
					<For each={navItems}>
						{(item) => (
							<button
								type="button"
								id={`settings-nav-${item.id}`}
								class="settings-nav-item"
								classList={{ active: section() === item.id }}
								aria-current={section() === item.id ? "page" : undefined}
								onClick={() => selectSection(item.id)}
							>
								<span class="settings-nav-icon" aria-hidden="true">
									<Dynamic component={item.icon} />
								</span>
								<span class="settings-nav-label">{item.label}</span>
								<Show when={item.dot}>
									<span class="settings-nav-dot" aria-hidden="true" />
								</Show>
							</button>
						)}
					</For>
				</nav>

				<div class="settings-body" ref={body}>
					<div
						class="settings-page"
						classList={{ "settings-page-wide": section() === "usage" }}
						role="tabpanel"
						aria-label={section()}
					>
						<Show when={section() === "connections"}>
							<ConnectionsSection />
						</Show>
						<Show when={section() === "model"}>
							<ModelSection />
						</Show>
						<Show when={section() === "usage"}>
							<Suspense fallback={<SectionLoading />}>
								<UsageSection />
							</Suspense>
						</Show>
					</div>
				</div>
			</div>
		</div>
	);
}

/** Inline progress bar for a section whose first read is still loading. */
function SectionLoading() {
	return (
		<div class="settings-loading" role="status" aria-label="Loading">
			<span class="settings-loading-bar" />
		</div>
	);
}

function SettingsLoading(props: { onBack: () => void }) {
	return (
		<div class="settings">
			<header class="settings-header">
				<button type="button" class="settings-back" aria-label="Back" onClick={props.onBack}>
					<BackIcon />
					<span>Back</span>
				</button>
				<span class="settings-title">Settings</span>
			</header>
			<div class="settings-body">
				<div class="settings-loading" role="status" aria-label="Loading settings">
					<span class="settings-loading-bar" />
				</div>
			</div>
		</div>
	);
}

/**
 * Nested under `/s/:sessionId`: rendered on top of the live chat so the
 * session, its stream, and the composer keep running behind it.
 *
 * The panel is wrapped in its own Suspense boundary (the component invocation,
 * not just its JSX) so a cold `settings`/catalog fetch suspends inside the
 * overlay instead of the session route's boundary and never flashes BootScreen.
 */
export function SessionSettingsRoute() {
	const params = useParams({ from: "/s/$sessionId/settings" });
	const search = useSearch({ from: "/s/$sessionId/settings" });
	const navigate = useNavigate();
	const onBack = () => void navigate({ to: "/s/$sessionId", params: { sessionId: params().sessionId } });
	return (
		<div class="settings-overlay">
			<Suspense fallback={<SettingsLoading onBack={onBack} />}>
				<SettingsPanel onBack={onBack} initialSection={search().section} />
			</Suspense>
		</div>
	);
}

/**
 * Standalone page (sidebar/overview entry points). Returns to wherever the
 * user came from when settings was opened inside the app; a direct visit falls
 * back to the overview rather than guessing at a stored session.
 */
export function SettingsPage() {
	const navigate = useNavigate();
	const router = useRouter();
	const search = useSearch({ from: "/settings" });
	const onBack = () => {
		if (router.history.canGoBack()) {
			router.history.back();
			return;
		}
		void navigate({ to: "/" });
	};
	return (
		<Suspense fallback={<SettingsLoading onBack={onBack} />}>
			<SettingsPanel onBack={onBack} initialSection={search().section} />
		</Suspense>
	);
}
