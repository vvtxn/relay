import type { BoxSummary, RunSummary } from "@vvtxn/client/protocol.ts";
import type { SessionStreamState } from "@vvtxn/client/session-state.ts";
import { diffStats } from "@vvtxn/relay/core/display.ts";

/**
 * Derived numbers for the session inspector. Pure and signal-free: the
 * component reads it inside a memo, so every field tracks the live stream.
 */

/** One file touched by a tool call, with its net line churn. */
export interface ChangedFile {
	/** Repo-relative path when the diff carries one, else the tool's argument. */
	path: string;
	adds: number;
	deletes: number;
	/** Most recent diff for this path, so the panel can open the review modal. */
	diff: string;
	/** How many edits/writes this session made to the path. */
	touches: number;
}

const DIFF_HEADER = /^\+\+\+\s+(?:b\/)?(\S+)/m;

/** Best-effort path for a diff: the `+++ b/...` header, else the tool argument. */
function diffPath(diff: string, fallback: string): string {
	const match = DIFF_HEADER.exec(diff);
	return match?.[1]?.trim() || fallback.trim() || "(unknown file)";
}

/**
 * Files this session changed, newest diff kept per path. Diffs come from the
 * live stream state, which already folds persisted tool results and streamed
 * ones, so this matches what the transcript shows.
 */
export function changedFiles(state: SessionStreamState): ChangedFile[] {
	const byPath = new Map<string, ChangedFile>();
	for (const message of state.messages) {
		for (const tool of message.toolCalls ?? []) {
			if (!tool.diff) continue;
			const path = diffPath(tool.diff, tool.input);
			const { adds, deletes } = diffStats(tool.diff);
			const existing = byPath.get(path);
			byPath.set(path, {
				path,
				adds: (existing?.adds ?? 0) + adds,
				deletes: (existing?.deletes ?? 0) + deletes,
				touches: (existing?.touches ?? 0) + 1,
				// A later diff for the same file is a later edit of it.
				diff: tool.diff,
			});
		}
	}
	// Files touched in the in-flight turn count too; the draft is not in `messages` yet.
	for (const tool of state.draftToolCalls) {
		if (!tool.diff) continue;
		const path = diffPath(tool.diff, tool.input);
		const { adds, deletes } = diffStats(tool.diff);
		const existing = byPath.get(path);
		byPath.set(path, {
			path,
			adds: (existing?.adds ?? 0) + adds,
			deletes: (existing?.deletes ?? 0) + deletes,
			touches: (existing?.touches ?? 0) + 1,
			diff: tool.diff,
		});
	}
	return [...byPath.values()].sort((a, b) => b.adds + b.deletes - (a.adds + a.deletes));
}

/** `1234` → `1.2k`, `1234567` → `1.2m`; keeps the row narrow. */
export function compactCount(value: number): string {
	if (value < 1000) return String(value);
	if (value < 1_000_000) return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)}k`;
	return `${(value / 1_000_000).toFixed(1)}m`;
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

/**
 * The box backing this session: the box leased by the active run, resolved
 * against the pool so lifecycle state and capacity come along.
 * `null` when boxes are disabled (the server reports none).
 */
export function sessionBox(boxId: string | null, boxes: BoxSummary[]): BoxSummary | null {
	if (boxId) {
		const match = boxes.find((box) => box.boxId === boxId);
		if (match) return match;
	}
	return null;
}

/** The run for this session, when the run manager still knows about it. */
export function sessionRun(sessionId: string, runs: RunSummary[]): RunSummary | null {
	return runs.find((run) => run.sessionId === sessionId) ?? null;
}
