import type { RunPhase, SessionSummary } from "@vvtxn/relay/core/sessions/index.ts";

/**
 * Display formatting shared by the overview and the thread lists. Pure and
 * signal-free so it can be used from any component without pulling in state.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function toDate(timestamp: number | string): Date | null {
	const date = new Date(timestamp);
	return Number.isNaN(date.getTime()) ? null : date;
}

/** Compact "how long ago" label for thread and workspace rows. */
export function formatRelativeTime(timestamp: number | string, now = Date.now()): string {
	const date = toDate(timestamp);
	if (!date) return "";
	const diff = now - date.getTime();
	if (diff < 45_000) return "just now";
	if (diff < HOUR) return `${Math.max(1, Math.round(diff / MINUTE))}m ago`;
	if (diff < DAY) return `${Math.round(diff / HOUR)}h ago`;
	if (diff < 7 * DAY) return `${Math.round(diff / DAY)}d ago`;
	return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Compact token count: `1.2M`, `345k`, `980`. */
export function formatTokens(count: number): string {
	if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(count >= 10_000_000 ? 0 : 1)}M`;
	if (count >= 1_000) return `${(count / 1_000).toFixed(count >= 100_000 ? 0 : 1)}k`;
	return String(count);
}

/** Full timestamp for `title` tooltips beside a relative label. */
export function formatExactTime(timestamp: number | string): string {
	const date = toDate(timestamp);
	return date ? date.toLocaleString() : "";
}

/** First user message, or a placeholder for a thread with no text yet. */
export function threadPreview(session: SessionSummary, limit = 0): string {
	const text = session.firstUserMessage || "(empty session)";
	if (limit > 0 && text.length > limit) return `${text.slice(0, limit)}…`;
	return text;
}

/** Short label for an active run phase, for status pills. */
export function runPhaseLabel(phase: RunPhase | undefined): string {
	switch (phase) {
		case "preparing-workspace":
			return "preparing";
		case "queued":
			return "queued";
		case "starting-box":
			return "starting box";
		default:
			return "running";
	}
}

/** Elapsed wall clock as `1h 04m`, `12m 30s`, or `45s`. */
export function formatDuration(ms: number): string {
	const total = Math.max(0, Math.floor(ms / 1000));
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const seconds = total % 60;
	if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
	if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
	return `${seconds}s`;
}

/** USD with enough precision for sub-cent runs. */
export function formatCost(value: number): string {
	if (value === 0) return "$0.00";
	if (value < 0.01) return `$${value.toFixed(4)}`;
	return `$${value.toFixed(2)}`;
}

/** Millisecond ordering value; unparseable timestamps sort last. */
export function timestampValue(timestamp: number | string): number {
	const date = toDate(timestamp);
	return date ? date.getTime() : 0;
}
