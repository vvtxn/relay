import { Effect } from "effect";
import type { HttpServerRequest, HttpServerResponse } from "effect/http";
import { resolve } from "node:path";
import { realpath, stat } from "node:fs/promises";
import { getGitBranch, validateWorkspacePath } from "@vvtxn/relay/core/workspace.ts";
import { attempt, type StoreError } from "@vvtxn/relay/core/effect.ts";
import { homeDir } from "@vvtxn/relay/core/paths.ts";
import type { SessionHandle } from "@vvtxn/relay/core/sessions/index.ts";
import type { AttachmentRef } from "@vvtxn/relay/core/artifacts.ts";
import type {
	ConfigResponse,
	CreateSessionRequest,
	CreateSessionResponse,
	LlmModelSelection,
	MeResponse,
	OpenSessionResponse,
	RunListResponse,
	SendMessageRequest,
	SendMessageResponse,
	SessionListResponse,
	WorkspacesResponse,
} from "@vvtxn/client/protocol.ts";
import { boxSummary } from "./box-summary.ts";
import type { RequestServices } from "./services.ts";
import { BadRequestError, error, ForbiddenError, json, NotFoundError, readJsonBody, requestUrl } from "./http.ts";
import { resolveSelection } from "./llm.ts";
import { presetInfo, validatePresetModel } from "./llm.ts";
import { RunConflictError } from "./run.ts";

/**
 * Opens a session by id, falling back to the live in-memory handle for
 * sessions that were created in this process but not persisted yet (the
 * database store inserts lazily on first append). A handle with entries is
 * already persisted, so a missing cloud row means it was pruned — do not
 * resurrect it from memory.
 */
export function openSessionHandle(
	services: RequestServices,
	sessionId: string,
): Effect.Effect<SessionHandle, NotFoundError> {
	// The live handle is authoritative while a run is active (and for empty
	// sessions that have not been persisted yet). Opening a fresh handle from
	// the store here would swap the run's handle and reset unflushed counters.
	const live = services.runs.getHandle(sessionId, services.user.id);
	if (live && (services.runs.isRunning(sessionId) || live.getEntries().length === 0)) {
		return Effect.succeed(live);
	}
	return services.sessionStore.open(sessionId, services.user.id).pipe(
		Effect.catchCause(() => {
			if (live && (services.runs.isRunning(sessionId) || live.getEntries().length === 0)) {
				return Effect.succeed(live);
			}
			return Effect.fail(new NotFoundError(`Session not found: ${sessionId}`));
		}),
	);
}

/**
 * Resolve the workspace cwd from the query param or fall back to the server
 * default. Reads canonicalize like writes (symlinks resolved when the path
 * exists), so a client that passes a symlinked directory still matches the
 * stored workspace; a deleted directory keeps its resolved path so its
 * sessions stay listable.
 */
function resolveCwd(services: RequestServices, url: URL): Effect.Effect<string> {
	const raw = url.searchParams.get("cwd");
	if (!raw) return Effect.succeed(services.config.defaultCwd);
	const abs = resolve(raw);
	return attempt(() => realpath(abs)).pipe(Effect.catchCause(() => Effect.succeed(abs)));
}

/** True when `path` is an existing directory. */
function directoryExists(path: string): Effect.Effect<boolean> {
	return attempt(() => stat(path)).pipe(
		Effect.map((info) => info.isDirectory()),
		Effect.catchCause(() => Effect.succeed(false)),
	);
}

export function handleMe(services: RequestServices): Effect.Effect<HttpServerResponse.HttpServerResponse> {
	const { user } = services;
	return Effect.succeed(
		json({
			id: user.id,
			...(user.name && { name: user.name }),
			...(user.provider && { provider: user.provider }),
			...(user.avatarUrl && { avatarUrl: user.avatarUrl }),
		} satisfies MeResponse),
	);
}

/** Model + context info for status displays, reflecting the caller's selection. */
export function handleConfig(
	services: RequestServices,
): Effect.Effect<HttpServerResponse.HttpServerResponse, StoreError> {
	return Effect.gen(function* () {
		const { config } = services;
		const stored = yield* services.userSettings.getLlmStatus(services.user.id);
		const resolved = resolveSelection(config, stored.settings);
		return json({
			provider: resolved.provider,
			model: resolved.model,
			contextTokens: resolved.contextTokens,
			maxSessionsPerWorkspace: config.maxSessionsPerWorkspace,
			home: homeDir() ?? "",
			webUrl: config.publicUrl,
		} satisfies ConfigResponse);
	});
}

export function handleListSessions(
	services: RequestServices,
	request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<HttpServerResponse.HttpServerResponse, StoreError> {
	return Effect.gen(function* () {
		const cwd = yield* resolveCwd(services, requestUrl(request));
		const sessions = yield* services.sessionStore.listSummaries({ ownerId: services.user.id, cwd });
		const runs = services.runs.listActive(services.user.id);
		const bySession = new Map(runs.map((run) => [run.sessionId, run]));
		return json({
			sessions: sessions.map((session) => {
				const run = bySession.get(session.id) ?? bySession.get(session.reference);
				if (!run) return session;
				return { ...session, running: true, runPhase: run.phase };
			}),
		} satisfies SessionListResponse);
	});
}

/** Active runs for the workspace picker and `relay threads`. */
export function handleListRuns(services: RequestServices): Effect.Effect<HttpServerResponse.HttpServerResponse> {
	return Effect.succeed(json({ runs: services.runs.listActive(services.user.id) } satisfies RunListResponse));
}

/** Distinct workspaces for the user's workspace picker. */
export function handleListWorkspaces(
	services: RequestServices,
): Effect.Effect<HttpServerResponse.HttpServerResponse, StoreError> {
	return Effect.gen(function* () {
		const summaries = yield* services.sessionStore.listWorkspaces(services.user.id);
		const byCwd = new Map(summaries.map((summary) => [summary.cwd, summary]));
		// Surface the server's default workspace only when nothing else is known,
		// so a freshly launched project has an anchor and a stale daemon cwd does
		// not linger in the picker. A hidden default stays hidden.
		if (byCwd.size === 0) {
			const hidden = yield* services.sessionStore.isWorkspaceHidden({
				ownerId: services.user.id,
				cwd: services.config.defaultCwd,
			});
			if (!hidden) {
				byCwd.set(services.config.defaultCwd, {
					cwd: services.config.defaultCwd,
					sessionCount: 0,
					lastActivity: "",
				});
			}
		}
		// Mark directories that have since been deleted/renamed so clients can flag
		// them instead of failing later.
		const workspaces = yield* Effect.forEach([...byCwd.values()], (summary) =>
			directoryExists(summary.cwd).pipe(Effect.map((exists) => ({ ...summary, exists }))),
		);
		return json({ workspaces } satisfies WorkspacesResponse);
	});
}

export function handleCreateSession(
	services: RequestServices,
	request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<HttpServerResponse.HttpServerResponse, BadRequestError | ForbiddenError> {
	return Effect.gen(function* () {
		const body = (yield* readJsonBody<CreateSessionRequest>(request)) ?? ({} as CreateSessionRequest);
		const raw = typeof body.cwd === "string" && body.cwd.trim() ? body.cwd : services.config.defaultCwd;
		const validation = yield* attempt(() => validateWorkspacePath(raw, services.config.workspaceRoots));
		if (!validation.ok) {
			if (validation.reason === "outside-roots") {
				return yield* Effect.fail(new ForbiddenError(validation.message));
			}
			return yield* Effect.fail(new BadRequestError(validation.message));
		}
		const scope = { ownerId: services.user.id, cwd: validation.path };
		// Register eagerly so the workspace appears in the picker before the first
		// append persists the session row.
		yield* services.sessionStore.registerWorkspace(scope);
		// Reuse an idle, never-used session instead of piling up blank ones: the
		// session is not persisted until its first message, so this check is in
		// memory. Repeated "New chat" clicks and `relay` launches land on the same
		// blank thread until something is sent. `forceNew` is for clients that
		// specifically want a separate blank thread (multiple CLI instances).
		const empty = body.forceNew === true ? null : services.runs.findIdleEmpty(services.user.id, validation.path);
		const handle = empty ?? services.sessionStore.create(scope);
		services.runs.attachHandle(handle.getHeader().id, handle, services.user.id);
		return json({ id: handle.getHeader().id, header: handle.getHeader() } satisfies CreateSessionResponse, 201);
	});
}

export function handleOpenSession(
	services: RequestServices,
	sessionId: string,
): Effect.Effect<HttpServerResponse.HttpServerResponse, NotFoundError> {
	return Effect.gen(function* () {
		const handle = yield* openSessionHandle(services, sessionId);
		services.runs.attachHandle(sessionId, handle, services.user.id);
		const activeBoxId = services.runs.getActiveBoxId(sessionId);
		const box = yield* (activeBoxId ? services.boxes.status(activeBoxId) : Effect.succeed(null)).pipe(
			Effect.catchCause(() => Effect.succeed(null)),
		);
		const projectCwd = handle.getHeader().cwd;
		const workspace = services.workspaces.find({
			sessionId,
			ownerId: services.user.id,
			projectCwd,
		});
		const branch = yield* attempt(() => getGitBranch(workspace?.hostPath ?? projectCwd)).pipe(
			Effect.catchCause(() => Effect.succeed(null)),
		);

		const runPhase = services.runs.getRunPhase(sessionId);
		return json({
			header: handle.getHeader(),
			entries: handle.getEntries(),
			tokens: handle.getTokens(),
			cost: handle.getCost(),
			branch,
			running: runPhase !== null,
			...(runPhase ? { runPhase } : {}),
			...(box ? { box: boxSummary(box) } : {}),
		} satisfies OpenSessionResponse);
	});
}

export function handleSendMessage(
	services: RequestServices,
	sessionId: string,
	request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<HttpServerResponse.HttpServerResponse, BadRequestError | NotFoundError> {
	return Effect.gen(function* () {
		const body = yield* readJsonBody<SendMessageRequest>(request);
		const attachments = parseAttachments(body.attachments);
		const content = typeof body.content === "string" ? body.content : "";
		// Media-only messages are valid: the attachment is the message.
		if (!content.trim() && attachments.length === 0) {
			return yield* Effect.fail(new BadRequestError("Message content is required"));
		}

		// Ensure the handle is open. `hasHandle` is owner-scoped, so a request from
		// another user never skips the ownership check in `openSessionHandle`.
		if (!services.runs.hasHandle(sessionId, services.user.id)) {
			services.runs.attachHandle(sessionId, yield* openSessionHandle(services, sessionId), services.user.id);
		}

		// A per-message model override is validated against the preset it names
		// before any run starts, so an unknown preset/model fails fast. `null`
		// explicitly clears the thread's sticky override (account default).
		const clearModel = body.model === null;
		const override = parseModelOverride(body.model);
		if (override) {
			const preset = presetInfo(services.config, override.preset);
			if (!preset) return yield* Effect.fail(new BadRequestError(`Unknown preset "${override.preset}"`));
			const modelError = validatePresetModel(preset, override.model);
			if (modelError) return yield* Effect.fail(new BadRequestError(modelError));
		}

		// Fail fast with a clear message rather than starting a run that can only
		// error out: the chosen preset needs a stored credential.
		const stored = yield* services.userSettings
			.getLlmStatus(services.user.id)
			.pipe(
				Effect.catchTag("StoreError", (storeError) =>
					Effect.fail(new BadRequestError(`Stored settings could not be read: ${storeError.message}`)),
				),
			);
		// The thread may already carry a sticky model that differs from the
		// account default; the credential check must follow the model the run
		// will actually use.
		const sticky = clearModel ? null : (services.runs.getHandle(sessionId, services.user.id)?.getModel() ?? null);
		const presetId = override?.preset ?? sticky?.preset ?? stored.settings.preset;
		const credential = yield* services.userSettings
			.getCredential(services.user.id, presetId)
			.pipe(
				Effect.catchTag("StoreError", (storeError) =>
					Effect.fail(new BadRequestError(`Stored credentials could not be read: ${storeError.message}`)),
				),
			);
		if (!credential) {
			const effective = override ?? sticky;
			const resolved = resolveSelection(services.config, {
				...stored.settings,
				...(effective
					? { preset: effective.preset, model: effective.model, provider: null, baseURL: null }
					: {}),
			});
			return error(400, `No credential configured for ${resolved.label}. Connect it in Settings.`);
		}

		try {
			services.runs.startMessage(sessionId, content, override, {
				clearModel,
				attachments,
			});
		} catch (err) {
			if (err instanceof RunConflictError) return error(409, err.message);
			throw err;
		}
		return json({ status: "started", sessionId } satisfies SendMessageResponse, 202);
	});
}

/** Upper bound on media attached to one message. */
const MAX_ATTACHMENTS = 10;
const UPLOAD_ID = /^uploads\/[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Validates client-supplied attachment references. Only uploads may be sent
 * with a message; tool artifacts are produced server-side and never accepted
 * from a client.
 */
function parseAttachments(raw: AttachmentRef[] | undefined): AttachmentRef[] {
	if (!Array.isArray(raw) || raw.length === 0) return [];
	const attachments: AttachmentRef[] = [];
	for (const entry of raw.slice(0, MAX_ATTACHMENTS)) {
		if (!entry || typeof entry !== "object") continue;
		const { id, name, mime, size } = entry;
		if (typeof id !== "string" || !UPLOAD_ID.test(id)) continue;
		if (typeof name !== "string" || !name.trim()) continue;
		if (typeof mime !== "string" || (!mime.startsWith("image/") && !mime.startsWith("video/"))) continue;
		if (typeof size !== "number" || !Number.isFinite(size) || size < 0) continue;
		attachments.push({ id, name: name.slice(0, 200), mime, size });
	}
	return attachments;
}

/** Normalizes a wire model override; null when absent/cleared/invalid. */
function parseModelOverride(raw: LlmModelSelection | null | undefined): LlmModelSelection | null {
	if (!raw || typeof raw !== "object") return null;
	if (typeof raw.preset !== "string" || !raw.preset) return null;
	if (typeof raw.model !== "string" || !raw.model) return null;
	return {
		preset: raw.preset,
		model: raw.model,
		...(typeof raw.contextTokens === "number" && raw.contextTokens > 0 ? { contextTokens: raw.contextTokens } : {}),
	};
}
