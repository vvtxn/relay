import type { Effect } from "effect";
import type { ToolCall } from "#/api/types.ts";
import type { AttachmentRef } from "#/core/artifacts.ts";
import type { LlmModelSelection } from "../llm-presets.ts";
import type { StoreError } from "../effect.ts";

// ---------------------------------------------------------------------------
// Session header — first line of every .jsonl file
// ---------------------------------------------------------------------------

export interface SessionHeader {
	type: "session";
	version: number;
	id: string;
	timestamp: string;
	cwd: string;
	/** Sticky model override for this thread, when it differs from the account default. */
	model?: LlmModelSelection;
	tokens?: number;
	cost?: number;
}

// ---------------------------------------------------------------------------
// Entry types — every line after the header is one of these
// ---------------------------------------------------------------------------

export interface EntryBase {
	type: string;
	id: string;
	timestamp: string;
}

export interface MessageEntry extends EntryBase {
	type: "message";
	role: "user" | "assistant";
	content: string | null;
	toolCalls?: ToolCall[];
	/** Media the user attached to this message. */
	attachments?: AttachmentRef[];
}

export interface ToolResultEntry extends EntryBase {
	type: "tool_result";
	toolCallId: string;
	toolName: string;
	content: string;
	isError?: boolean;
	/** Unified diff from file-editing tools, so reloaded transcripts can still show the change. */
	diff?: string;
	/** Media produced by the tool (screenshots, recordings), so reloaded transcripts keep them. */
	artifacts?: AttachmentRef[];
}

/** Transcript record of a per-thread model switch. */
export interface ModelChangeEntry extends EntryBase {
	type: "model_change";
	preset: string;
	model: string;
	label: string;
	contextTokens?: number;
}

export type Entry = MessageEntry | ToolResultEntry | ModelChangeEntry;

/** Entry input before the store assigns its id and timestamp. */
export type NewEntry =
	| Omit<MessageEntry, "id" | "timestamp">
	| Omit<ToolResultEntry, "id" | "timestamp">
	| Omit<ModelChangeEntry, "id" | "timestamp">;

// ---------------------------------------------------------------------------
// In-memory session
// ---------------------------------------------------------------------------

export interface Session {
	header: SessionHeader;
	entries: Entry[];
}

/** Lifecycle phase of an active run, shared by the server and every client. */
export type RunPhase = "preparing-workspace" | "queued" | "starting-box" | "running";

export interface SessionSummary {
	id: string;
	/** Opaque value passed back to SessionStore.open(). */
	reference: string;
	timestamp: string;
	firstUserMessage: string | null;
	/** True while a run is active on the session. */
	running?: boolean;
	/** Phase of the active run, when `running` is true. */
	runPhase?: RunPhase;
}

/** Aggregated per-workspace info for a client's workspace picker. */
export interface WorkspaceSummary {
	cwd: string;
	sessionCount: number;
	lastActivity: string;
	/** False when the directory no longer exists on the server (stale workspace). */
	exists?: boolean;
}

export interface SessionScope {
	ownerId: string;
	cwd: string;
}

// ---------------------------------------------------------------------------
// Usage — token totals per model, kept independently of session retention
// ---------------------------------------------------------------------------

/** One model-call's tokens, as added to the daily usage totals. */
export interface UsageDelta {
	inputTokens: number;
	outputTokens: number;
	/** Number of model calls this delta covers (a subagent report covers several). */
	calls: number;
}

/** Lifetime usage of one preset + model for an owner. */
export interface UsageModelTotal {
	preset: string;
	model: string;
	inputTokens: number;
	outputTokens: number;
	/** Number of model calls. */
	requests: number;
	/** ISO timestamp of the most recent call. */
	lastUsedAt: string;
}

/** One day's usage of one preset + model (UTC day). */
export interface UsageDay {
	day: string;
	preset: string;
	model: string;
	inputTokens: number;
	outputTokens: number;
}

/** The caller's recorded usage; `since` is the first recorded UTC day. */
export interface UsageSummary {
	since: string | null;
	models: UsageModelTotal[];
	days: UsageDay[];
}

/**
 * Storage-backed session handle shared by filesystem and database stores.
 * Async operations are Effects; reads of in-memory state stay synchronous.
 */
export interface SessionHandle {
	append(entry: NewEntry): Effect.Effect<string, StoreError>;
	getEntries(): Entry[];
	getHeader(): SessionHeader;
	getTokens(): number;
	setTokens(tokens: number): void;
	getCost(): number;
	setCost(cost: number): void;
	/** Sticky model override for this thread, when set. */
	getModel(): LlmModelSelection | null;
	/** Set (or with null, clear) the thread's model override; persisted on flush. */
	setModel(model: LlmModelSelection | null): void;
	flush(): Effect.Effect<void, StoreError>;
}

/** Minimal store contract required by frontends to manage sessions. */
export interface SessionStore {
	create(scope: SessionScope): SessionHandle;
	continueRecent(scope: SessionScope): Effect.Effect<SessionHandle | null, StoreError>;
	open(reference: string, ownerId: string): Effect.Effect<SessionHandle, StoreError>;
	listSummaries(scope: SessionScope): Effect.Effect<SessionSummary[], StoreError>;
}

export const CURRENT_VERSION = 2;
