import type { Effect } from "effect";
import type { DatabaseClient } from "../database.ts";
import { storeEffect, type StoreError } from "../effect.ts";
import type { LlmModelSelection } from "../llm-presets.ts";
import { normalizeEntry } from "./normalize.ts";
import type {
	Entry,
	NewEntry,
	SessionHandle,
	SessionScope,
	SessionStore,
	SessionSummary,
	UsageDelta,
	UsageModelTotal,
	UsageSummary,
	WorkspaceSummary,
} from "./types.ts";
import { CURRENT_VERSION } from "./types.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
	id TEXT PRIMARY KEY,
	owner_id TEXT NOT NULL,
	cwd TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	version INTEGER NOT NULL,
	first_user_message TEXT,
	model TEXT,
	tokens INTEGER,
	cost REAL
);
CREATE INDEX IF NOT EXISTS sessions_owner_cwd_updated_idx
	ON sessions (owner_id, cwd, updated_at DESC);
CREATE TABLE IF NOT EXISTS session_entries (
	session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
	seq INTEGER NOT NULL,
	entry_id TEXT NOT NULL,
	type TEXT NOT NULL,
	timestamp TEXT NOT NULL,
	data TEXT NOT NULL,
	PRIMARY KEY (session_id, entry_id)
);
CREATE INDEX IF NOT EXISTS session_entries_session_seq_idx
	ON session_entries (session_id, seq);
CREATE TABLE IF NOT EXISTS workspaces (
	owner_id TEXT NOT NULL,
	cwd TEXT NOT NULL,
	created_at TEXT NOT NULL,
	PRIMARY KEY (owner_id, cwd)
);
CREATE TABLE IF NOT EXISTS usage_daily (
	owner_id TEXT NOT NULL,
	day TEXT NOT NULL,
	preset TEXT NOT NULL,
	model TEXT NOT NULL,
	input_tokens INTEGER NOT NULL DEFAULT 0,
	output_tokens INTEGER NOT NULL DEFAULT 0,
	requests INTEGER NOT NULL DEFAULT 0,
	last_used_at TEXT NOT NULL,
	PRIMARY KEY (owner_id, day, preset, model)
);
CREATE TABLE IF NOT EXISTS hidden_workspaces (
	owner_id TEXT NOT NULL,
	cwd TEXT NOT NULL,
	hidden_at TEXT NOT NULL,
	PRIMARY KEY (owner_id, cwd)
);
`;

type QueryArgs = (string | number | null)[];
type Statement = { sql: string; args?: QueryArgs };
type Result = { rows: Record<string, unknown>[] };

export interface DatabaseSessionStoreOptions {
	client: DatabaseClient;
	/** Maximum persisted sessions kept per owner and workspace. `0` = unlimited. */
	maxSessionsPerWorkspace?: number;
	/** Notified after pruning removes sessions, so dependent resources can detach. */
	onPruned?: (sessionIds: readonly string[]) => void;
}

const DEFAULT_MAX_SESSIONS_PER_WORKSPACE = 10;

function newId(): string {
	return crypto.randomUUID();
}

function stringValue(row: Record<string, unknown>, key: string): string {
	const value = row[key];
	if (typeof value !== "string") throw new Error(`Invalid session row: ${key} is not a string`);
	return value;
}

function optionalNumber(row: Record<string, unknown>, key: string): number | undefined {
	const value = row[key];
	return typeof value === "number" ? value : undefined;
}

function rowToEntry(row: Record<string, unknown>): Entry {
	return normalizeEntry(JSON.parse(stringValue(row, "data")) as Entry);
}

/** Parses the persisted per-thread model override. */
function parseModel(raw: unknown): LlmModelSelection | undefined {
	if (typeof raw !== "string" || raw.length === 0) return undefined;
	try {
		const parsed = JSON.parse(raw) as Partial<LlmModelSelection>;
		if (typeof parsed.preset !== "string" || typeof parsed.model !== "string") return undefined;
		return {
			preset: parsed.preset,
			model: parsed.model,
			...(typeof parsed.contextTokens === "number" ? { contextTokens: parsed.contextTokens } : {}),
		};
	} catch {
		return undefined;
	}
}

export class DatabaseSessionStore implements SessionStore {
	private readonly client: DatabaseClient;
	private readonly schemaReady: Promise<void>;
	private readonly maxSessionsPerWorkspace: number;
	/** Notified after pruning removes sessions, so their workspaces can be removed. */
	onPruned: ((sessionIds: readonly string[]) => void) | undefined;

	constructor(options: DatabaseSessionStoreOptions) {
		this.client = options.client;
		const maxSessions = options.maxSessionsPerWorkspace ?? DEFAULT_MAX_SESSIONS_PER_WORKSPACE;
		if (!Number.isInteger(maxSessions) || maxSessions < 0) {
			throw new Error("maxSessionsPerWorkspace must be a non-negative integer");
		}
		this.maxSessionsPerWorkspace = maxSessions;
		this.onPruned = options.onPruned;
		this.schemaReady = this.initialize();
	}

	/** Resolves once the store's schema has been initialized. */
	get ready(): Effect.Effect<void, StoreError> {
		return storeEffect(() => this.schemaReady);
	}

	create(scope: SessionScope): SessionHandle {
		const now = new Date().toISOString();
		return new DatabaseSessionHandle(
			this,
			scope,
			{
				type: "session",
				version: CURRENT_VERSION,
				id: newId(),
				timestamp: now,
				cwd: scope.cwd,
			},
			[],
			false,
		);
	}

	continueRecent(scope: SessionScope): Effect.Effect<SessionHandle | null, StoreError> {
		return storeEffect(() => this.continueRecentPromise(scope));
	}

	private async continueRecentPromise(scope: SessionScope): Promise<SessionHandle | null> {
		const result = await this.execute({
			sql: `SELECT id FROM sessions
				WHERE owner_id = ? AND cwd = ?
				ORDER BY updated_at DESC LIMIT 1`,
			args: [scope.ownerId, scope.cwd],
		});
		const row = result.rows[0];
		return row ? await this.openPromise(stringValue(row, "id"), scope.ownerId) : null;
	}

	open(reference: string, ownerId: string): Effect.Effect<SessionHandle, StoreError> {
		return storeEffect(() => this.openPromise(reference, ownerId));
	}

	private async openPromise(reference: string, ownerId: string): Promise<SessionHandle> {
		const sessionResult = await this.execute({
			sql: "SELECT * FROM sessions WHERE id = ? AND owner_id = ?",
			args: [reference, ownerId],
		});
		const row = sessionResult.rows[0];
		if (!row) throw new Error(`Session not found: ${reference}`);

		const entriesResult = await this.execute({
			sql: "SELECT data FROM session_entries WHERE session_id = ? ORDER BY seq ASC, entry_id ASC",
			args: [reference],
		});
		const tokens = optionalNumber(row, "tokens");
		const cost = optionalNumber(row, "cost");
		const model = parseModel(row.model);
		const header = {
			type: "session" as const,
			version: optionalNumber(row, "version") ?? CURRENT_VERSION,
			id: stringValue(row, "id"),
			timestamp: stringValue(row, "created_at"),
			cwd: stringValue(row, "cwd"),
			...(model ? { model } : {}),
			...(tokens !== undefined ? { tokens } : {}),
			...(cost !== undefined ? { cost } : {}),
		};
		return new DatabaseSessionHandle(
			this,
			{ ownerId, cwd: header.cwd },
			header,
			entriesResult.rows.map(rowToEntry),
			true,
		);
	}

	listSummaries(scope: SessionScope): Effect.Effect<SessionSummary[], StoreError> {
		return storeEffect(() => this.listSummariesPromise(scope));
	}

	private async listSummariesPromise(scope: SessionScope): Promise<SessionSummary[]> {
		const result = await this.execute({
			sql: `SELECT id, created_at, first_user_message
				FROM sessions
				WHERE owner_id = ? AND cwd = ?
				ORDER BY updated_at DESC`,
			args: [scope.ownerId, scope.cwd],
		});
		return result.rows.map((row) => ({
			id: stringValue(row, "id"),
			reference: stringValue(row, "id"),
			timestamp: stringValue(row, "created_at"),
			firstUserMessage: typeof row.first_user_message === "string" ? row.first_user_message : null,
		}));
	}

	/** Distinct workspaces (registered + session cwds) for a user, most recently active first. */
	listWorkspaces(ownerId: string): Effect.Effect<WorkspaceSummary[], StoreError> {
		return storeEffect(() => this.listWorkspacesPromise(ownerId));
	}

	private async listWorkspacesPromise(ownerId: string): Promise<WorkspaceSummary[]> {
		const result = await this.execute({
			// Order by the selected alias: libSQL's engine rejects ORDER BY MAX(...)
			// here ("misuse of aggregate function MAX()").
			sql: `SELECT cwd, COALESCE(SUM(session_count), 0) AS session_count, MAX(last_activity) AS last_activity
				FROM (
					SELECT cwd, 0 AS session_count, created_at AS last_activity
					FROM workspaces
					WHERE owner_id = ?
					UNION ALL
					SELECT cwd, COUNT(*) AS session_count, MAX(updated_at) AS last_activity
					FROM sessions
					WHERE owner_id = ?
					GROUP BY cwd
				)
				WHERE cwd NOT IN (SELECT cwd FROM hidden_workspaces WHERE owner_id = ?)
				GROUP BY cwd
				ORDER BY last_activity DESC`,
			args: [ownerId, ownerId, ownerId],
		});
		return result.rows.map((row) => ({
			cwd: stringValue(row, "cwd"),
			sessionCount: Number(row.session_count ?? 0),
			lastActivity: typeof row.last_activity === "string" ? row.last_activity : "",
		}));
	}

	/**
	 * True when the workspace has been hidden (removed) for this owner. Hidden
	 * workspaces stay out of the picker until re-registered or a new session is
	 * created in them, even though their sessions remain reachable.
	 */
	isWorkspaceHidden(scope: SessionScope): Effect.Effect<boolean, StoreError> {
		return storeEffect(() => this.isWorkspaceHiddenPromise(scope));
	}

	/**
	 * Every persisted session id, used to garbage-collect session-scoped box
	 * workspaces at startup. Session rows for a workspace are bounded by the
	 * per-workspace limit; a box with no surviving session is orphaned.
	 */
	allSessionIds(): Effect.Effect<ReadonlySet<string>, StoreError> {
		return storeEffect(async () => {
			const result = await this.execute({ sql: "SELECT id FROM sessions", args: [] });
			return new Set(result.rows.map((row) => stringValue(row, "id")));
		});
	}

	/**
	 * Trims every owner/workspace that exceeds the session limit. Intended for
	 * startup, before runs can be active; returns the number of sessions removed.
	 */
	pruneAll(): Effect.Effect<number, StoreError> {
		return storeEffect(() => this.pruneAllPromise());
	}

	private async pruneAllPromise(): Promise<number> {
		if (this.maxSessionsPerWorkspace === 0) return 0;
		const result = await this.execute({
			// Count in a derived table so the engine never has to order by or
			// filter an aggregate expression (libSQL rejects some of those forms).
			sql: `SELECT owner_id, cwd FROM (
				SELECT owner_id, cwd, COUNT(*) AS session_count
				FROM sessions
				GROUP BY owner_id, cwd
			) WHERE session_count > ?`,
			args: [this.maxSessionsPerWorkspace],
		});
		let removed = 0;
		for (const row of result.rows) {
			removed += await this.pruneScopePromise({
				ownerId: stringValue(row, "owner_id"),
				cwd: stringValue(row, "cwd"),
			});
		}
		return removed;
	}

	private async pruneScopePromise(scope: SessionScope): Promise<number> {
		await this.schemaReady;
		const statements = this.pruneStatements(scope);
		if (statements.length === 0) return 0;
		const before = await this.sessionIdsInScope(scope);
		const results = await this.client.batch(statements, "write");
		await this.notifyPruned(scope, before);
		return results[1]?.rowsAffected ?? 0;
	}

	/** Session ids currently persisted for one owner/workspace. */
	private async sessionIdsInScope(scope: SessionScope): Promise<Set<string>> {
		const result = await this.execute({
			sql: "SELECT id FROM sessions WHERE owner_id = ? AND cwd = ?",
			args: [scope.ownerId, scope.cwd],
		});
		return new Set(result.rows.map((row) => stringValue(row, "id")));
	}

	private async notifyPruned(scope: SessionScope, before: Set<string>): Promise<void> {
		if (!this.onPruned || before.size === 0) return;
		const after = await this.sessionIdsInScope(scope);
		const removed = [...before].filter((id) => !after.has(id));
		if (removed.length > 0) this.onPruned(removed);
	}

	/**
	 * Deletes all but the newest sessions for a workspace. When `keepId` is set
	 * that session is never deleted and counts against the configured limit.
	 */
	private pruneStatements(scope: SessionScope, keepId?: string): Statement[] {
		if (this.maxSessionsPerWorkspace === 0) return [];
		const offset = this.maxSessionsPerWorkspace - (keepId === undefined ? 0 : 1);
		const exclude = keepId === undefined ? "" : " AND id <> ?";
		const args: QueryArgs =
			keepId === undefined ? [scope.ownerId, scope.cwd, offset] : [scope.ownerId, scope.cwd, keepId, offset];
		const doomed = `SELECT id FROM sessions
			WHERE owner_id = ? AND cwd = ?${exclude}
			ORDER BY updated_at DESC, created_at DESC, id DESC
			LIMIT -1 OFFSET ?`;
		return [
			{ sql: `DELETE FROM session_entries WHERE session_id IN (${doomed})`, args },
			{ sql: `DELETE FROM sessions WHERE id IN (${doomed})`, args },
		];
	}

	private async isWorkspaceHiddenPromise(scope: SessionScope): Promise<boolean> {
		const result = await this.execute({
			sql: "SELECT 1 FROM hidden_workspaces WHERE owner_id = ? AND cwd = ? LIMIT 1",
			args: [scope.ownerId, scope.cwd],
		});
		return result.rows.length > 0;
	}

	/**
	 * Adds one model call's tokens to the owner's daily total for that preset
	 * and model. Usage rows are deliberately not linked to sessions, so they
	 * outlive session pruning.
	 */
	recordUsage(ownerId: string, preset: string, model: string, delta: UsageDelta): Effect.Effect<void, StoreError> {
		return storeEffect(() => this.recordUsagePromise(ownerId, preset, model, delta));
	}

	private async recordUsagePromise(ownerId: string, preset: string, model: string, delta: UsageDelta): Promise<void> {
		const now = new Date();
		await this.execute({
			sql: `INSERT INTO usage_daily
				(owner_id, day, preset, model, input_tokens, output_tokens, requests, last_used_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT (owner_id, day, preset, model) DO UPDATE SET
					input_tokens = input_tokens + excluded.input_tokens,
					output_tokens = output_tokens + excluded.output_tokens,
					requests = requests + excluded.requests,
					last_used_at = excluded.last_used_at`,
			args: [
				ownerId,
				now.toISOString().slice(0, 10),
				preset,
				model,
				delta.inputTokens,
				delta.outputTokens,
				delta.calls,
				now.toISOString(),
			],
		});
	}

	/** The owner's usage per model (lifetime) and per model per day. */
	summarizeUsage(ownerId: string): Effect.Effect<UsageSummary, StoreError> {
		return storeEffect(() => this.summarizeUsagePromise(ownerId));
	}

	private async summarizeUsagePromise(ownerId: string): Promise<UsageSummary> {
		const models = await this.execute({
			sql: `SELECT preset, model,
					SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
					SUM(requests) AS requests, MIN(day) AS since, MAX(last_used_at) AS last_used_at
				FROM usage_daily
				WHERE owner_id = ?
				GROUP BY preset, model`,
			args: [ownerId],
		});
		const days = await this.execute({
			sql: `SELECT day, preset, model, input_tokens, output_tokens
				FROM usage_daily
				WHERE owner_id = ?
				ORDER BY day ASC, preset ASC, model ASC`,
			args: [ownerId],
		});
		const totals: UsageModelTotal[] = models.rows.map((row) => ({
			preset: stringValue(row, "preset"),
			model: stringValue(row, "model"),
			inputTokens: Number(row.input_tokens ?? 0),
			outputTokens: Number(row.output_tokens ?? 0),
			requests: Number(row.requests ?? 0),
			lastUsedAt: typeof row.last_used_at === "string" ? row.last_used_at : "",
		}));
		const firstDays = models.rows
			.map((row) => row.since)
			.filter((day): day is string => typeof day === "string")
			.sort();
		return {
			since: firstDays[0] ?? null,
			models: totals,
			days: days.rows.map((row) => ({
				day: stringValue(row, "day"),
				preset: stringValue(row, "preset"),
				model: stringValue(row, "model"),
				inputTokens: Number(row.input_tokens ?? 0),
				outputTokens: Number(row.output_tokens ?? 0),
			})),
		};
	}

	/**
	 * Records a workspace so it appears in the picker before its first session.
	 * Idempotent — re-registering an existing workspace is a no-op. Also clears
	 * any hidden marker, so adding a workspace back restores it.
	 */
	registerWorkspace(scope: SessionScope): Effect.Effect<void, StoreError> {
		return storeEffect(() => this.registerWorkspacePromise(scope));
	}

	private async registerWorkspacePromise(scope: SessionScope): Promise<void> {
		await this.schemaReady;
		await this.client.batch(
			[
				{
					sql: "INSERT OR IGNORE INTO workspaces (owner_id, cwd, created_at) VALUES (?, ?, ?)",
					args: [scope.ownerId, scope.cwd, new Date().toISOString()],
				},
				{
					sql: "DELETE FROM hidden_workspaces WHERE owner_id = ? AND cwd = ?",
					args: [scope.ownerId, scope.cwd],
				},
			],
			"write",
		);
	}

	/**
	 * Hides a workspace registration. Sessions for that cwd are left intact and
	 * stay reachable by URL; the workspace reappears once it is re-registered or
	 * a new session is created in it.
	 */
	unregisterWorkspace(scope: SessionScope): Effect.Effect<void, StoreError> {
		return storeEffect(() => this.unregisterWorkspacePromise(scope));
	}

	private async unregisterWorkspacePromise(scope: SessionScope): Promise<void> {
		await this.schemaReady;
		await this.client.batch(
			[
				{
					sql: "DELETE FROM workspaces WHERE owner_id = ? AND cwd = ?",
					args: [scope.ownerId, scope.cwd],
				},
				{
					sql: "INSERT OR REPLACE INTO hidden_workspaces (owner_id, cwd, hidden_at) VALUES (?, ?, ?)",
					args: [scope.ownerId, scope.cwd, new Date().toISOString()],
				},
			],
			"write",
		);
	}

	/** @internal Persistence primitive used by the session handle. */
	async append(
		scope: SessionScope,
		header: DatabaseSessionHeader,
		entries: Entry[],
		entry: NewEntry,
		isNew: boolean,
	): Promise<{ id: string; timestamp: string }> {
		await this.schemaReady;
		const id = newId();
		const timestamp = new Date().toISOString();
		const full = { ...entry, id, timestamp } as Entry;
		const statements: Statement[] = [];
		if (isNew) {
			statements.push({
				sql: `INSERT INTO sessions
					(id, owner_id, cwd, created_at, updated_at, version, first_user_message, model, tokens, cost)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				args: [
					header.id,
					scope.ownerId,
					scope.cwd,
					header.timestamp,
					full.timestamp,
					header.version,
					full.type === "message" && full.role === "user" ? full.content : null,
					header.model ? JSON.stringify(header.model) : null,
					header.tokens ?? null,
					header.cost ?? null,
				],
			});
		} else {
			statements.push({
				sql: "UPDATE sessions SET updated_at = ?, model = ?, tokens = ?, cost = ? WHERE id = ? AND owner_id = ?",
				args: [
					full.timestamp,
					header.model ? JSON.stringify(header.model) : null,
					header.tokens ?? null,
					header.cost ?? null,
					header.id,
					scope.ownerId,
				],
			});
			if (full.type === "message" && full.role === "user") {
				statements.push({
					sql: "UPDATE sessions SET first_user_message = COALESCE(first_user_message, ?) WHERE id = ?",
					args: [full.content, header.id],
				});
			}
		}
		statements.push({
			sql: `INSERT INTO session_entries (session_id, seq, entry_id, type, timestamp, data)
			VALUES (?, ?, ?, ?, ?, ?)`,
			args: [header.id, entries.length + 1, id, full.type, full.timestamp, JSON.stringify(full)],
		});
		// A user message is the point where a lazily-created session becomes a
		// persisted row. Prune in the same atomic batch so a workspace never
		// observably exceeds the configured limit.
		const pruning = this.maxSessionsPerWorkspace > 0 && full.type === "message" && full.role === "user";
		if (pruning) {
			statements.push(...this.pruneStatements(scope, header.id));
		}
		const before = pruning ? await this.sessionIdsInScope(scope) : null;
		await this.client.batch(statements, "write");
		if (before) await this.notifyPruned(scope, before);
		return { id, timestamp };
	}

	/** @internal Persistence primitive used by the session handle. */
	async updateHeader(scope: SessionScope, header: DatabaseSessionHeader): Promise<void> {
		await this.schemaReady;
		await this.execute({
			sql: "UPDATE sessions SET model = ?, tokens = ?, cost = ? WHERE id = ? AND owner_id = ?",
			args: [
				header.model ? JSON.stringify(header.model) : null,
				header.tokens ?? null,
				header.cost ?? null,
				header.id,
				scope.ownerId,
			],
		});
	}

	private async initialize(): Promise<void> {
		for (const sql of SCHEMA.split(";")
			.map((part) => part.trim())
			.filter(Boolean)) {
			await this.client.execute(sql);
		}
		// Additive columns for databases created before per-thread models.
		try {
			await this.client.execute("ALTER TABLE sessions ADD COLUMN model TEXT");
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!/duplicate column/i.test(message)) throw error;
		}
	}

	private async execute(statement: Statement): Promise<Result> {
		await this.schemaReady;
		return (await this.client.execute(statement)) as unknown as Result;
	}
}

type DatabaseSessionHeader = {
	type: "session";
	version: number;
	id: string;
	timestamp: string;
	cwd: string;
	model?: LlmModelSelection;
	tokens?: number;
	cost?: number;
};

class DatabaseSessionHandle implements SessionHandle {
	private headerDirty = false;
	private appendQueue = Promise.resolve();
	private readonly store: DatabaseSessionStore;
	private readonly scope: SessionScope;
	private readonly header: DatabaseSessionHeader;
	private readonly entries: Entry[];
	private persisted: boolean;

	constructor(
		store: DatabaseSessionStore,
		scope: SessionScope,
		header: DatabaseSessionHeader,
		entries: Entry[],
		persisted: boolean,
	) {
		this.store = store;
		this.scope = scope;
		this.header = header;
		this.entries = entries;
		this.persisted = persisted;
	}

	append(entry: NewEntry): Effect.Effect<string, StoreError> {
		return storeEffect(() => this.appendQueued(entry));
	}

	private async appendQueued(entry: NewEntry): Promise<string> {
		let id = "";
		const operation = this.appendQueue.then(async () => {
			const result = await this.store.append(this.scope, this.header, this.entries, entry, !this.persisted);
			id = result.id;
			this.entries.push({ ...entry, id: result.id, timestamp: result.timestamp } as Entry);
			this.persisted = true;
			this.headerDirty = false;
		});
		this.appendQueue = operation.catch(() => {});
		await operation;
		return id;
	}

	getEntries(): Entry[] {
		return this.entries;
	}

	getHeader(): DatabaseSessionHeader {
		return this.header;
	}

	getTokens(): number {
		return this.header.tokens ?? 0;
	}

	setTokens(tokens: number): void {
		this.header.tokens = tokens;
		this.headerDirty = true;
	}

	getCost(): number {
		return this.header.cost ?? 0;
	}

	setCost(cost: number): void {
		this.header.cost = cost;
		this.headerDirty = true;
	}

	getModel(): LlmModelSelection | null {
		return this.header.model ?? null;
	}

	setModel(model: LlmModelSelection | null): void {
		if (model) this.header.model = model;
		else delete this.header.model;
		this.headerDirty = true;
	}

	flush(): Effect.Effect<void, StoreError> {
		return storeEffect(() => this.flushQueued());
	}

	private async flushQueued(): Promise<void> {
		await this.appendQueue;
		if (!this.persisted || !this.headerDirty) return;
		await this.store.updateHeader(this.scope, this.header);
		this.headerDirty = false;
	}
}
