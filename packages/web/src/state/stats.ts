import type { RunSummary } from "@vvtxn/client/protocol.ts";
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
	// Flushed messages plus the in-flight draft: the draft is not in `messages` yet.
	const calls = [...state.messages.flatMap((message) => message.toolCalls ?? []), ...state.draftToolCalls];
	const byPath = new Map<string, ChangedFile>();
	for (const tool of calls) {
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
	return [...byPath.values()].sort((a, b) => b.adds + b.deletes - (a.adds + a.deletes));
}

/** The live run for this session, when the run manager still knows about it. */
export function sessionRun(sessionId: string, runs: RunSummary[]): RunSummary | null {
	return runs.find((run) => run.sessionId === sessionId) ?? null;
}

/** `4096` → `4 GiB`, `512` → `512 MiB`: box allotments read better in GiB. */
export function formatMiB(mib: number): string {
	return mib >= 1024 ? `${+(mib / 1024).toFixed(1)} GiB` : `${mib} MiB`;
}
