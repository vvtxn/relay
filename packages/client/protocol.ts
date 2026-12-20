/**
 * Wire protocol shared by the Relay server and its clients (CLI, web).
 *
 * Every type here is plain JSON — no runtime dependencies — so the
 * protocol can be consumed from any runtime. The SSE event payloads mirror the
 * agent runner callbacks one-to-one, plus server-side lifecycle events.
 */

import type {
	Entry,
	RunPhase,
	SessionHeader,
	SessionSummary,
	UsageDay,
	UsageModelTotal,
	UsageSummary,
	WorkspaceSummary,
} from "@vvtxn/relay/core/sessions/index.ts";
import type { AttachmentRef } from "@vvtxn/relay/core/artifacts.ts";
import type { WorkspaceRejection } from "@vvtxn/relay/core/workspace.ts";
import type { ToolResult } from "@vvtxn/relay/core/tools/index.ts";
import type { ProviderKind, Usage } from "@vvtxn/relay/api/types.ts";
import type {
	LlmDefaults,
	LlmModelOption,
	LlmModelSelection,
	LlmPreset,
	LlmSelection,
} from "@vvtxn/relay/core/llm-presets.ts";

export type { RunPhase, SessionSummary };
export type { AttachmentRef };
export type { UsageDay, UsageModelTotal };
export type { LlmDefaults, LlmModelOption, LlmModelSelection, LlmPreset, LlmSelection };

// ---------------------------------------------------------------------------
// REST payloads
// ---------------------------------------------------------------------------

export interface HealthResponse {
	status: "ok";
	version: string;
	/** Build serving this process: a source run (`dev`) or the installed executable (`prod`). Absent on older servers. */
	build?: "dev" | "prod";
	/** Instance identity (`prod` or `dev-<checkout hash>`). Absent on servers older than the instance layout. */
	instance?: string;
	/** Code stamp of the running server. Absent on servers older than the instance layout. */
	stamp?: string;
}

/** The server's default workspace directory (used to scope sessions). */
export interface WorkspaceResponse {
	cwd: string;
}

/** Model + context info for status displays. Reflects the caller's selection. */
export interface ConfigResponse {
	/** LLM API flavor the caller's selection resolves to. */
	provider: ProviderKind;
	/** Model the caller's next run will use. */
	model: string;
	/** Context window budget for that model. */
	contextTokens: number;
	/** Maximum sessions (threads) kept per workspace; `0` means unlimited. */
	maxSessionsPerWorkspace: number;
	/** Server user's home directory, used to abbreviate/expand `~` paths. */
	home: string;
	/** Origin where the browser client is reachable (for "open in browser"). */
	webUrl: string;
}

/** What the caller's stored selection resolves to right now. */
export interface EffectiveLlm {
	preset: string;
	label: string;
	provider: ProviderKind;
	model: string;
	contextTokens: number;
}

/**
 * Per-user settings. Credentials are never returned — clients learn only
 * whether a connection is set, which kind it is, and a short masked hint.
 */
export interface SettingsResponse {
	/** The stored default selection for new threads. */
	llm: LlmSelection;
	/** Server-wide fallbacks used by the `default` preset. */
	defaults: LlmDefaults;
	/** The concrete provider/model/context the next default run will use. */
	effective: EffectiveLlm;
	/** Presets this server offers, including `default` and optionally `custom`. */
	presets: LlmPreset[];
	/** Connected subscription/API-key credentials, one per preset. */
	connections: ConnectionStatus[];
	/** Whether a custom base URL may be configured. */
	canCustom: boolean;
}

/** One stored credential, without the secret. */
export interface ConnectionStatus {
	preset: string;
	kind: "api-key" | "oauth";
	/** Short masked hint for keys; account/plan label for OAuth when known. */
	hint: string | null;
	/** Expiry (epoch ms) of an OAuth access token, when known. */
	expiresAt: number | null;
	/** ChatGPT account id attached to an OAuth credential, when known. */
	accountId: string | null;
}

/** Begin a subscription sign-in. */
export interface OAuthStartResponse {
	/** Provider authorization URL to open in the browser. */
	url: string;
	/** "paste" asks the client to submit the displayed code; "redirect" completes automatically. */
	flow: "paste" | "redirect";
	/** Human instructions for the paste flow. */
	instructions?: string;
}

/** Finish the paste flow: the code (optionally `code#state`) shown by the provider. */
export interface OAuthCompleteRequest {
	code: string;
}

/** Result of a completed subscription sign-in. */
export interface OAuthCompleteResponse {
	status: "connected";
	preset: string;
}

/** Store an API key for one provider preset (does not change the default). */
export interface SetConnectionRequest {
	apiKey: string;
}

export interface SetConnectionResponse {
	status: "connected";
	preset: string;
}

/**
 * Update the caller's LLM selection. Omitted fields are preserved; `apiKey`
 * missing keeps the key, `null` clears it.
 */
export interface UpdateSettingsRequest {
	apiKey?: string | null;
	preset?: string;
	provider?: ProviderKind | null;
	baseURL?: string | null;
	model?: string | null;
	contextTokens?: number | null;
}

/** Model picker options for one preset. */
export interface ModelsResponse {
	preset: string;
	models: LlmModelOption[];
	source: "live" | "curated";
}

/** Models offered by every connected preset, for the in-thread selector. */
export interface ModelGroup {
	preset: string;
	label: string;
	models: LlmModelOption[];
	source: "live" | "curated";
}

export interface ModelCatalogResponse {
	groups: ModelGroup[];
}

/**
 * The caller's recorded token usage: lifetime totals per model plus the same
 * numbers per UTC day. Counted by Relay from each model call; providers do not
 * report plan allowances, so these are not "percent of plan".
 */
export type UsageResponse = UsageSummary;

export interface SessionListResponse {
	sessions: SessionSummary[];
}

/** One active agent run, owned by the server's RunManager. */
export interface RunSummary {
	runId: string;
	/** Session key accepted by the session routes. */
	sessionId: string;
	cwd: string;
	phase: RunPhase;
	startedAt: string;
	boxId?: string;
	/** Position in the box-acquisition queue when `phase` is "queued". */
	queuePosition?: number;
}

export interface RunListResponse {
	runs: RunSummary[];
}

/** Distinct workspaces (project directories) with sessions for the user. */
export interface WorkspacesResponse {
	workspaces: WorkspaceSummary[];
}

/** Result of `GET /api/workspaces/validate`. Always 200 — `ok` carries the outcome. */
export interface WorkspaceValidateResponse {
	ok: boolean;
	/** Canonical absolute path (symlinks resolved) when `ok`. */
	path?: string;
	/** Machine-readable rejection reason when not `ok`. */
	reason?: WorkspaceRejection;
	/** Human-readable message, safe to render verbatim. */
	message?: string;
	/** Roots the server enforces; empty means "any directory". */
	roots: string[];
}

export interface RegisterWorkspaceRequest {
	cwd: string;
}

export interface RegisterWorkspaceResponse {
	workspace: WorkspaceSummary;
}

export interface CreateSessionRequest {
	cwd: string;
	/** Skip idle-empty reuse and force a fresh thread. */
	forceNew?: boolean;
}

export interface CreateSessionResponse {
	id: string;
	header: SessionHeader;
}

export interface OpenSessionResponse {
	header: SessionHeader;
	entries: Entry[];
	tokens: number;
	cost: number;
	/** Current git branch of the session workspace, when available. */
	branch: string | null;
	/** True while a run is active on this session (another client may be driving it). */
	running: boolean;
	/** Phase of the active run, when `running` is true. */
	runPhase?: RunPhase;
	/** The thread's own remote box, when boxes are enabled. */
	remote?: RemoteSummary;
}

// ---------------------------------------------------------------------------
// Boxes
// ---------------------------------------------------------------------------

export type BoxProfileName = "tiny" | "small" | "medium" | "large";

export type BoxLifecycleState = "provisioning" | "starting" | "ready" | "busy" | "paused" | "stopped" | "error";

/** Thread-scoped remote lifecycle. `asleep` is a paused box; `stopped` is cold. */
export type RemoteState = "cold" | "starting" | "warm" | "asleep" | "stopped" | "error";

/** The remote execution environment owned by one thread. */
export interface RemoteSummary {
	state: RemoteState;
	/** Box backing this thread's remote, when one has been allocated. */
	box?: BoxSummary;
	error?: string;
}

/** A managed execution box. Boxes are pooled per project and leased by runs. */
export interface BoxSummary {
	boxId: string;
	state: BoxLifecycleState;
	/** OCI image backing this box (for example `relay-box:local`). */
	image: string;
	/** Named profile, or "custom" when a project overrides exact resources. */
	profile: BoxProfileName | "custom";
	cpus: number;
	memoryMiB: number;
	rootDiskMiB: number;
	createdAt: string;
	lastUsedAt: string;
	pausedAt?: string;
	error?: string;
	capacity?: {
		maxRunning: number;
		running: number;
		/** Runs waiting for a box lease. */
		queued?: number;
		maxCpus: number;
		usedCpus: number;
		maxMemoryMiB: number;
		usedMemoryMiB: number;
	};
}

export interface BoxListResponse {
	boxes: BoxSummary[];
}

export interface RemoteResponse {
	remote: RemoteSummary;
}

export interface BoxResponse {
	box: BoxSummary;
}

export interface CreateBoxRequest {
	/** Project directory to clone. Defaults to the server workspace. */
	cwd?: string;
	profile?: BoxProfileName;
}

export interface BoxResizeRequest {
	profile: BoxProfileName;
}

export interface FileListResponse {
	cwd: string;
	files: string[];
}

export interface SendMessageRequest {
	content: string;
	/**
	 * Media uploaded to this session (`POST /api/sessions/:id/attachments`)
	 * that belongs to this message. The bytes stay server-side; clients and
	 * transcripts only carry the reference.
	 */
	attachments?: AttachmentRef[];
	/**
	 * Override the thread's model for this message. The selection sticks to the
	 * session (and to its persisted header) until changed again. `null` clears
	 * the thread override so the account default applies again.
	 */
	model?: LlmModelSelection | null;
}

export interface SendMessageResponse {
	status: "started";
	sessionId: string;
}

/**
 * Upload a media file for one session. The request body is the raw file bytes;
 * the display name travels in the `name` query parameter and the MIME type in
 * `Content-Type`.
 */
export interface UploadAttachmentResponse {
	attachment: AttachmentRef;
}

export interface StatusResponse {
	status: "ok";
}

/** Error bodies always have this shape so clients can render them directly. */
export interface ErrorResponse {
	error: string;
}

// ---------------------------------------------------------------------------
// SSE events — `GET /api/sessions/:id/events`
// ---------------------------------------------------------------------------

/** Snapshot sent immediately on subscribe while a run is in progress. */
export interface RunStateEvent {
	type: "run_state";
	runId: string;
	phase: RunPhase;
	/** Text streamed so far for the in-flight assistant message. */
	draftText: string;
	/** Tool calls that have completed streaming args (may or may not have results yet). */
	toolCalls: { id: string; name: string; args: string; result?: ToolResult }[];
	tokens: number;
	cost: number;
	boxId?: string;
	queuePosition?: number;
}

export type ServerEvent =
	| RunStateEvent
	| {
			type: "run_status";
			runId: string;
			phase: RunPhase;
			boxId?: string;
			queuePosition?: number;
	  }
	| { type: "text_delta"; content: string }
	| { type: "tool_call_start"; id: string; name: string }
	| { type: "tool_call_args_delta"; id: string; args: string }
	| { type: "tool_call_end"; id: string; name: string; args: string }
	| { type: "tool_result"; id: string; result: ToolResult }
	| { type: "message_complete"; usage?: Usage; tokens: number; cost: number }
	| { type: "turn_complete" }
	| { type: "remote_status"; remote: RemoteSummary }
	| {
			type: "model_changed";
			preset: string;
			model: string;
			label: string;
			contextTokens?: number;
	  }
	| { type: "run_finished"; reason: "completed" | "cancelled" | "error" }
	| { type: "error"; message: string };
