/**
 * @vvtxn/relay — Core agent library.
 *
 * Provides the agent loop, tool execution, session management, and display
 * utilities. Designed to be consumed by any frontend (TUI, HTTP, WebSocket,
 * mobile) through a callback-based runner interface.
 *
 * @example Recommended usage with {@link runAgentLoop}
 * ```ts
 * import { runAgentLoop, createProvider, createToolRegistry, defaultTools, SYSTEM_PROMPT } from "@vvtxn/relay";
 *
 * const provider = createProvider({ provider: "openai", apiKey, baseURL: "https://openrouter.ai/api/v1" });
 * const tools = createToolRegistry(defaultTools);
 *
 * await runAgentLoop(messages, {
 *     provider, tools,
 *     model: "moonshotai/kimi-k2.6",
 *     systemPrompt: SYSTEM_PROMPT,
 *     signal: abortController.signal,
 * }, {
 *     onTextDelta(delta)         { socket.send(JSON.stringify({ type: "text", delta })); },
 *     onToolCallEnd(id, name, a) { socket.send(JSON.stringify({ type: "tool", id, name, args: a })); },
 *     onToolResult(id, result)   { socket.send(JSON.stringify({ type: "result", id, ... })); },
 *     onTurnComplete(msg, trs)   { db.save(msg, trs); },
 *     onError(err)               { socket.send(JSON.stringify({ type: "error", msg: err.message })); },
 * });
 * ```
 *
 * @example Raw event stream (when you need full control)
 * ```ts
 * import { run } from "@vvtxn/relay";
 * import { Effect, Stream } from "effect";
 *
 * await Effect.runPromise(Stream.runForEach(run(messages, config), (event) =>
 *     Effect.sync(() => {
 *         switch (event.type) {
 *             case "text_delta":
 *                 // accumulate text
 *                 break;
 *             case "tool_call_start":
 *                 // track name and id
 *                 break;
 *             case "tool_result":
 *                 // update output, show diff
 *                 break;
 *             case "turn_complete":
 *                 // persist to session
 *                 break;
 *             case "error":
 *                 // handle
 *                 break;
 *         }
 *     }),
 * ));
 * ```
 *
 * @module
 */

// Agent loop
export { run } from "./core/agent.ts";
export type { AgentConfig, AgentEvent } from "./core/agent.ts";

// Agent runner (convenience wrapper with callbacks)
export { runAgentLoop } from "./core/runner.ts";
export type { RunnerCallbacks } from "./core/runner.ts";

// Display utilities
export { attachmentUrl, isVideoAttachment } from "./core/artifacts.ts";
export type { AttachmentRef } from "./core/artifacts.ts";

export {
	abbreviateHome,
	createUIToolCall,
	diffStats,
	entriesToUIMessages,
	expandHome,
	getToolDisplayName,
	isPendingToolCall,
	parseDiff,
	summarizeToolArgs,
	TOOL_DISPLAY_NAMES,
	toolCallStat,
} from "./core/display.ts";
export type { DiffFile, DiffHunk, DiffLine, UIMessage, UIToolCall } from "./core/display.ts";

export { diffRowBackground, diffRowToken, formatDiffGutter, prettyDiff } from "./core/diff-view.ts";
export type { DiffLineKind, DiffView, DiffViewOptions, DiffViewRow } from "./core/diff-view.ts";

export { bundleSummary, bundleTranscript, pluralize } from "./core/transcript.ts";
export type { TranscriptBlock } from "./core/transcript.ts";

// Theme (shared design tokens for terminal and web clients)
export { theme, themeToCssVariables } from "./core/theme.ts";
export type { Theme } from "./core/theme.ts";

// Typography (shared font identity for terminal and web clients)
export { font } from "./core/fonts.ts";
export type { FontWeight, RelayFont, WebFontFace } from "./core/fonts.ts";

// Context trimming
export { estimateMessageTokens, estimateTokens, trimContext } from "./core/context.ts";
export type { TrimOptions } from "./core/context.ts";

// Tools
export {
	createDelegateTool,
	createSkillTool,
	createToolRegistry,
	createWorkspaceTools,
	defaultTools,
	defineTool,
	getDefinitions,
} from "./core/tools/index.ts";
export type { DelegateToolOptions, Tool, ToolRegistry, ToolResult } from "./core/tools/index.ts";
export { ToolError } from "./core/tools/index.ts";

// Sessions
export { entriesToMessages, FileSessionStore, SessionManager, stripAttachedContext } from "./core/sessions/index.ts";
export { DatabaseSessionStore } from "./core/sessions/index.ts";
export { sessionDir, sessionsBaseDir } from "./core/sessions/index.ts";
export type {
	Entry,
	MessageEntry,
	NewEntry,
	Session,
	SessionHandle,
	SessionHeader,
	SessionScope,
	SessionStore,
	SessionSummary,
	ToolResultEntry,
	WorkspaceSummary,
} from "./core/sessions/index.ts";

// Authentication
export {
	authenticate,
	clearStoredSession,
	DatabaseAuthSessionStore,
	DatabaseUserStore,
	GitHubAuthProvider,
	readStoredSession,
	writeStoredSession,
} from "./core/index.ts";
export type {
	AuthenticatedUser,
	AuthIdentity,
	AuthProvider,
	AuthSession,
	AuthSessionStore,
	GitHubProfile,
	StoredSession,
	UserDirectory,
	UserStore,
} from "./core/index.ts";

// Database (shared Turso client for the session and user stores)
export { createDatabaseClient, normalizeDatabaseUrl } from "./core/database.ts";
export type { DatabaseClient, DatabaseCredentials } from "./core/database.ts";

// Paths
export { homeDir, relayDir } from "./core/paths.ts";
export { serverLogPath, serverStatePath } from "./core/server-state.ts";

// System prompt (shared default + compact builder)
export { buildSystemPrompt, SYSTEM_PROMPT } from "./core/system-prompt.ts";
export type { BuildSystemPromptOptions, SystemPromptMode } from "./core/system-prompt.ts";

export {
	discoverSkills,
	parseSkillsConfig,
	readSkillsConfig,
	skillsAdvertisement,
	splitFrontmatter,
} from "./core/skills.ts";
export type { DiscoverSkillsOptions, Skill, SkillsConfig } from "./core/skills.ts";

// Workspace helpers (filesystem operations rooted at an explicit directory)
export {
	expandMentions,
	getGitBranch,
	isGitRepo,
	listProjectFiles,
	resolveRealWithinRoot,
	resolveWithinRoot,
	validateWorkspacePath,
	validateWorkspacePathSync,
} from "./core/workspace.ts";
export type { WorkspaceRejection, WorkspaceValidation } from "./core/workspace.ts";
export { decodeWorkspaceToken, encodeWorkspaceToken } from "./core/workspace-token.ts";

// API types
export type {
	CompletionRequest,
	CompletionResult,
	FinishReason,
	ImagePart,
	JsonSchema,
	LLMProvider,
	LLMStreamEvent,
	Message,
	ProviderConfig,
	ProviderKind,
	Role,
	ToolCall,
	ToolChoice,
	ToolDefinition,
	Usage,
} from "./api/types.ts";

// API providers
export { isRetryableStatus, ProviderError, toProviderError } from "./api/errors.ts";
export {
	AnthropicProvider,
	createProvider,
	OpenAICompletionsProvider,
	OpenAIResponsesProvider,
} from "./api/providers/index.ts";

// Provider presets + per-user LLM selection (browser-pure)
export {
	availableLlmPresets,
	CUSTOM_PRESET_ID,
	DEFAULT_PRESET_ID,
	defaultPreset,
	getLlmPreset,
	isOpenCodeGoBaseURL,
	llmPresets,
	resolveLlmSelection,
	resolveModelSelection,
	sessionHeaderFor,
} from "./core/llm-presets.ts";
export type {
	LlmApi,
	LlmAuthKind,
	LlmAuthStyle,
	LlmDefaults,
	LlmModelOption,
	LlmModelSelection,
	LlmPreset,
	LlmSelection,
	ResolvedLlm,
} from "./core/llm-presets.ts";
