import { Effect, Semaphore } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { Fragment } from "effect/sql/Statement";
import type { DatabaseClient } from "../database.ts";
import { sqlEffect } from "../database.ts";
import { StoreError } from "../effect.ts";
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

type Row = Record<string, unknown>;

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

function stringValue(row: Row, key: string): string {
	const value = row[key];
	if (typeof value !== "string") throw new Error(`Invalid session row: ${key} is not a string`);
	return value;
}

function optionalNumber(row: Row, key: string): number | undefined {
	const value = row[key];
	return typeof value === "number" ? value : undefined;
}

function rowToEntry(row: Row): Entry {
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
	}

	/** The schema is created by the database layer's migrations. */
	get ready(): Effect.Effect<void, StoreError> {
		return Effect.void;
	}

	create(scope: SessionScope): SessionHandle {
		const now = new Date().toISOString();
		return createSessionHandle(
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
		return sqlEffect(this.client, (sql) => continueRecentSession(this, sql, scope));
	}

	open(reference: string, ownerId: string): Effect.Effect<SessionHandle, StoreError> {
		return sqlEffect(this.client, (sql) => openSession(this, sql, reference, ownerId));
	}

	listSummaries(scope: SessionScope): Effect.Effect<SessionSummary[], StoreError> {
		return sqlEffect(this.client, (sql) =>
			Effect.gen(function* () {
				const rows = yield* sql`SELECT id, created_at, first_user_message
					FROM sessions
					WHERE owner_id = ${scope.ownerId} AND cwd = ${scope.cwd}
					ORDER BY updated_at DESC`;
				return rows.map((row) => ({
					id: stringValue(row, "id"),
					reference: stringValue(row, "id"),
					timestamp: stringValue(row, "created_at"),
					firstUserMessage: typeof row.first_user_message === "string" ? row.first_user_message : null,
				}));
			}),
		);
	}

	/** Distinct workspaces (registered + session cwds) for a user, most recently active first. */
	listWorkspaces(ownerId: string): Effect.Effect<WorkspaceSummary[], StoreError> {
		return sqlEffect(this.client, (sql) =>
			Effect.gen(function* () {
				const rows = yield* sql`SELECT cwd, COALESCE(SUM(session_count), 0) AS session_count,
						MAX(last_activity) AS last_activity
					FROM (
						SELECT cwd, 0 AS session_count, created_at AS last_activity
						FROM workspaces
						WHERE owner_id = ${ownerId}
						UNION ALL
						SELECT cwd, COUNT(*) AS session_count, MAX(updated_at) AS last_activity
						FROM sessions
						WHERE owner_id = ${ownerId}
						GROUP BY cwd
					)
					WHERE cwd NOT IN (SELECT cwd FROM hidden_workspaces WHERE owner_id = ${ownerId})
					GROUP BY cwd
					ORDER BY last_activity DESC`;
				return rows.map((row) => ({
					cwd: stringValue(row, "cwd"),
					sessionCount: Number(row.session_count ?? 0),
					lastActivity: typeof row.last_activity === "string" ? row.last_activity : "",
				}));
			}),
		);
	}

	/**
	 * True when the workspace has been hidden (removed) for this owner. Hidden
	 * workspaces stay out of the picker until re-registered or a new session is
	 * created in them, even though their sessions remain reachable.
	 */
	isWorkspaceHidden(scope: SessionScope): Effect.Effect<boolean, StoreError> {
		return sqlEffect(this.client, (sql) =>
			Effect.gen(function* () {
				const rows = yield* sql`SELECT 1 FROM hidden_workspaces
					WHERE owner_id = ${scope.ownerId} AND cwd = ${scope.cwd} LIMIT 1`;
				return rows.length > 0;
			}),
		);
	}

	/**
	 * Every persisted session id, used to garbage-collect session-scoped box
	 * workspaces at startup. Session rows for a workspace are bounded by the
	 * per-workspace limit; a box with no surviving session is orphaned.
	 */
	allSessionIds(): Effect.Effect<ReadonlySet<string>, StoreError> {
		return sqlEffect(this.client, (sql) =>
			Effect.gen(function* () {
				const rows = yield* sql`SELECT id FROM sessions`;
				return new Set(rows.map((row) => stringValue(row, "id")));
			}),
		);
	}

	/**
	 * Trims every owner/workspace that exceeds the session limit. Intended for
	 * startup, before runs can be active; returns the number of sessions removed.
	 */
	pruneAll(): Effect.Effect<number, StoreError> {
		const maxSessions = this.maxSessionsPerWorkspace;
		return sqlEffect(this.client, (sql) => pruneAllSessions(this, maxSessions, sql));
	}

	/**
	 * Adds one model call's tokens to the owner's daily total for that preset
	 * and model. Usage rows are deliberately not linked to sessions, so they
	 * outlive session pruning.
	 */
	recordUsage(ownerId: string, preset: string, model: string, delta: UsageDelta): Effect.Effect<void, StoreError> {
		return sqlEffect(this.client, (sql) => {
			const now = new Date();
			return sql`INSERT INTO usage_daily
					(owner_id, day, preset, model, input_tokens, output_tokens, requests, last_used_at)
				VALUES (
					${ownerId}, ${now.toISOString().slice(0, 10)}, ${preset}, ${model},
					${delta.inputTokens}, ${delta.outputTokens}, ${delta.calls}, ${now.toISOString()}
				)
				ON CONFLICT (owner_id, day, preset, model) DO UPDATE SET
					input_tokens = input_tokens + excluded.input_tokens,
					output_tokens = output_tokens + excluded.output_tokens,
					requests = requests + excluded.requests,
					last_used_at = excluded.last_used_at`.pipe(Effect.asVoid);
		});
	}

	/** The owner's usage per model (lifetime) and per model per day. */
	summarizeUsage(ownerId: string): Effect.Effect<UsageSummary, StoreError> {
		return sqlEffect(this.client, (sql) =>
			Effect.gen(function* () {
				const models = yield* sql`SELECT preset, model,
						SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
						SUM(requests) AS requests, MIN(day) AS since, MAX(last_used_at) AS last_used_at
					FROM usage_daily
					WHERE owner_id = ${ownerId}
					GROUP BY preset, model`;
				const days = yield* sql`SELECT day, preset, model, input_tokens, output_tokens
					FROM usage_daily
					WHERE owner_id = ${ownerId}
					ORDER BY day ASC, preset ASC, model ASC`;
				const totals: UsageModelTotal[] = models.map((row) => ({
					preset: stringValue(row, "preset"),
					model: stringValue(row, "model"),
					inputTokens: Number(row.input_tokens ?? 0),
					outputTokens: Number(row.output_tokens ?? 0),
					requests: Number(row.requests ?? 0),
					lastUsedAt: typeof row.last_used_at === "string" ? row.last_used_at : "",
				}));
				const firstDays = models
					.map((row) => row.since)
					.filter((day): day is string => typeof day === "string")
					.sort();
				return {
					since: firstDays[0] ?? null,
					models: totals,
					days: days.map((row) => ({
						day: stringValue(row, "day"),
						preset: stringValue(row, "preset"),
						model: stringValue(row, "model"),
						inputTokens: Number(row.input_tokens ?? 0),
						outputTokens: Number(row.output_tokens ?? 0),
					})),
				};
			}),
		);
	}

	/**
	 * Records a workspace so it appears in the picker before its first session.
	 * Idempotent — re-registering an existing workspace is a no-op. Also clears
	 * any hidden marker, so adding a workspace back restores it.
	 */
	registerWorkspace(scope: SessionScope): Effect.Effect<void, StoreError> {
		return sqlEffect(this.client, (sql) =>
			sql
				.withTransaction(
					Effect.gen(function* () {
						yield* sql`INSERT OR IGNORE INTO workspaces (owner_id, cwd, created_at)
							VALUES (${scope.ownerId}, ${scope.cwd}, ${new Date().toISOString()})`;
						yield* sql`DELETE FROM hidden_workspaces
							WHERE owner_id = ${scope.ownerId} AND cwd = ${scope.cwd}`;
					}),
				)
				.pipe(Effect.asVoid),
		);
	}

	/**
	 * Hides a workspace registration. Sessions for that cwd are left intact and
	 * stay reachable by URL; the workspace reappears once it is re-registered or
	 * a new session is created in it.
	 */
	unregisterWorkspace(scope: SessionScope): Effect.Effect<void, StoreError> {
		return sqlEffect(this.client, (sql) =>
			sql
				.withTransaction(
					Effect.gen(function* () {
						yield* sql`DELETE FROM workspaces WHERE owner_id = ${scope.ownerId} AND cwd = ${scope.cwd}`;
						yield* sql`INSERT OR REPLACE INTO hidden_workspaces (owner_id, cwd, hidden_at)
							VALUES (${scope.ownerId}, ${scope.cwd}, ${new Date().toISOString()})`;
					}),
				)
				.pipe(Effect.asVoid),
		);
	}

	/** @internal Persistence primitive used by the session handle. */
	append(
		scope: SessionScope,
		header: DatabaseSessionHeader,
		entries: Entry[],
		entry: NewEntry,
		isNew: boolean,
	): Effect.Effect<{ id: string; timestamp: string }, StoreError> {
		const maxSessions = this.maxSessionsPerWorkspace;
		return sqlEffect(this.client, (sql) =>
			appendEntry(this, maxSessions, sql, scope, header, entries, entry, isNew),
		);
	}

	/** @internal Persistence primitive used by the session handle. */
	updateHeader(scope: SessionScope, header: DatabaseSessionHeader): Effect.Effect<void, StoreError> {
		return sqlEffect(this.client, (sql) =>
			sql`UPDATE sessions
				SET model = ${header.model ? JSON.stringify(header.model) : null},
					tokens = ${header.tokens ?? null}, cost = ${header.cost ?? null}
				WHERE id = ${header.id} AND owner_id = ${scope.ownerId}`.pipe(Effect.asVoid),
		);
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

function continueRecentSession(
	store: DatabaseSessionStore,
	sql: DatabaseClient,
	scope: SessionScope,
): Effect.Effect<SessionHandle | null, SqlError | StoreError> {
	return Effect.gen(function* () {
		const rows = yield* sql`SELECT id FROM sessions
			WHERE owner_id = ${scope.ownerId} AND cwd = ${scope.cwd}
			ORDER BY updated_at DESC LIMIT 1`;
		const row = rows[0];
		if (!row) return null;
		return yield* openSession(store, sql, stringValue(row, "id"), scope.ownerId);
	});
}

function openSession(
	store: DatabaseSessionStore,
	sql: DatabaseClient,
	reference: string,
	ownerId: string,
): Effect.Effect<SessionHandle, SqlError | StoreError> {
	return Effect.gen(function* () {
		const sessions = yield* sql`SELECT * FROM sessions WHERE id = ${reference} AND owner_id = ${ownerId}`;
		const row = sessions[0];
		if (!row) {
			return yield* Effect.fail(new StoreError({ message: `Session not found: ${reference}` }));
		}

		const entries = yield* sql`SELECT data FROM session_entries
			WHERE session_id = ${reference} ORDER BY seq ASC, entry_id ASC`;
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
		return createSessionHandle(store, { ownerId, cwd: header.cwd }, header, entries.map(rowToEntry), true);
	});
}

/** Trims every owner/workspace above the limit; returns the sessions removed. */
function pruneAllSessions(
	store: DatabaseSessionStore,
	maxSessions: number,
	sql: DatabaseClient,
): Effect.Effect<number, SqlError> {
	return Effect.gen(function* () {
		if (maxSessions === 0) return 0;
		const rows = yield* sql`SELECT owner_id, cwd FROM (
				SELECT owner_id, cwd, COUNT(*) AS session_count
				FROM sessions
				GROUP BY owner_id, cwd
			) WHERE session_count > ${maxSessions}`;
		let removed = 0;
		for (const row of rows) {
			removed += yield* pruneScope(store, maxSessions, sql, {
				ownerId: stringValue(row, "owner_id"),
				cwd: stringValue(row, "cwd"),
			});
		}
		return removed;
	});
}

/** Deletes every session beyond the newest `maxSessions` in one workspace. */
function pruneScope(
	store: DatabaseSessionStore,
	maxSessions: number,
	sql: DatabaseClient,
	scope: SessionScope,
): Effect.Effect<number, SqlError> {
	return Effect.gen(function* () {
		if (maxSessions === 0) return 0;
		const before = yield* sessionIdsInScope(sql, scope);
		const removed = yield* sql.withTransaction(
			Effect.gen(function* () {
				const doomed = doomedSessions(sql, scope, maxSessions);
				yield* sql`DELETE FROM session_entries WHERE session_id IN (${doomed})`;
				const deleted = yield* sql`DELETE FROM sessions WHERE id IN (${doomed}) RETURNING id`;
				return deleted.length;
			}),
		);
		yield* notifyPruned(sql, store, scope, before);
		return removed;
	});
}

/**
 * Deletes every session outside the newest `maxSessions`, keeping `keepId` when
 * it is set (it still counts against the limit).
 */
function pruneWithinTransaction(
	sql: DatabaseClient,
	scope: SessionScope,
	maxSessions: number,
	keepId?: string,
): Effect.Effect<void, SqlError> {
	const offset = maxSessions - (keepId === undefined ? 0 : 1);
	return Effect.gen(function* () {
		const doomed = doomedSessions(sql, scope, offset, keepId);
		yield* sql`DELETE FROM session_entries WHERE session_id IN (${doomed})`;
		yield* sql`DELETE FROM sessions WHERE id IN (${doomed})`;
	});
}

function appendEntry(
	store: DatabaseSessionStore,
	maxSessions: number,
	sql: DatabaseClient,
	scope: SessionScope,
	header: DatabaseSessionHeader,
	entries: Entry[],
	entry: NewEntry,
	isNew: boolean,
): Effect.Effect<{ id: string; timestamp: string }, SqlError> {
	return Effect.gen(function* () {
		const id = newId();
		const timestamp = new Date().toISOString();
		const full = { ...entry, id, timestamp } as Entry;
		// A user message is the point where a lazily-created session becomes a
		// persisted row. Prune in the same transaction so a workspace never
		// observably exceeds the configured limit.
		const pruning = maxSessions > 0 && full.type === "message" && full.role === "user";
		const before = pruning ? yield* sessionIdsInScope(sql, scope) : null;

		yield* sql.withTransaction(
			Effect.gen(function* () {
				if (isNew) {
					yield* sql`INSERT INTO sessions
						(id, owner_id, cwd, created_at, updated_at, version, first_user_message, model, tokens, cost)
						VALUES (
							${header.id}, ${scope.ownerId}, ${scope.cwd}, ${header.timestamp}, ${full.timestamp},
							${header.version},
							${full.type === "message" && full.role === "user" ? full.content : null},
							${header.model ? JSON.stringify(header.model) : null},
							${header.tokens ?? null}, ${header.cost ?? null}
						)`;
				} else {
					yield* sql`UPDATE sessions
						SET updated_at = ${full.timestamp},
							model = ${header.model ? JSON.stringify(header.model) : null},
							tokens = ${header.tokens ?? null}, cost = ${header.cost ?? null}
						WHERE id = ${header.id} AND owner_id = ${scope.ownerId}`;
					if (full.type === "message" && full.role === "user") {
						yield* sql`UPDATE sessions SET first_user_message = COALESCE(first_user_message, ${full.content})
							WHERE id = ${header.id}`;
					}
				}
				yield* sql`INSERT INTO session_entries (session_id, seq, entry_id, type, timestamp, data)
					VALUES (
						${header.id}, ${entries.length + 1}, ${id}, ${full.type}, ${full.timestamp},
						${JSON.stringify(full)}
					)`;
				if (pruning) yield* pruneWithinTransaction(sql, scope, maxSessions, header.id);
			}),
		);
		if (before) yield* notifyPruned(sql, store, scope, before);
		return { id, timestamp };
	});
}

/** Session ids currently persisted for one owner/workspace. */
function sessionIdsInScope(sql: DatabaseClient, scope: SessionScope): Effect.Effect<Set<string>, SqlError> {
	return sql`SELECT id FROM sessions WHERE owner_id = ${scope.ownerId} AND cwd = ${scope.cwd}`.pipe(
		Effect.map((rows) => new Set(rows.map((row) => stringValue(row, "id")))),
	);
}

/** Subquery selecting the sessions a prune removes, newest first. */
function doomedSessions(sql: DatabaseClient, scope: SessionScope, offset: number, keepId?: string): Fragment {
	const keep = keepId === undefined ? sql`` : sql` AND id <> ${keepId}`;
	return sql`SELECT id FROM sessions
		WHERE owner_id = ${scope.ownerId} AND cwd = ${scope.cwd}${keep}
		ORDER BY updated_at DESC, created_at DESC, id DESC
		LIMIT -1 OFFSET ${offset}`;
}

/** Reports the sessions a write removed, so their resources can be released. */
function notifyPruned(
	sql: DatabaseClient,
	store: Pick<DatabaseSessionStore, "onPruned">,
	scope: SessionScope,
	before: Set<string>,
): Effect.Effect<void, SqlError> {
	const onPruned = store.onPruned;
	if (!onPruned || before.size === 0) return Effect.void;
	return Effect.gen(function* () {
		const after = yield* sessionIdsInScope(sql, scope);
		const removed = [...before].filter((id) => !after.has(id));
		if (removed.length > 0) onPruned(removed);
	});
}

function createSessionHandle(
	store: DatabaseSessionStore,
	scope: SessionScope,
	header: DatabaseSessionHeader,
	entries: Entry[],
	persisted: boolean,
): SessionHandle {
	let headerDirty = false;
	let isPersisted = persisted;
	/** Writes for one session run one at a time, in call order. */
	const writes = Semaphore.makeUnsafe(1);

	return {
		append(entry: NewEntry) {
			return writes.withPermits(1)(
				Effect.gen(function* () {
					const result = yield* store.append(scope, header, entries, entry, !isPersisted);
					entries.push({ ...entry, id: result.id, timestamp: result.timestamp } as Entry);
					isPersisted = true;
					headerDirty = false;
					return result.id;
				}),
			);
		},
		getEntries() {
			return entries;
		},
		getHeader() {
			return header;
		},
		getTokens() {
			return header.tokens ?? 0;
		},
		setTokens(tokens: number) {
			header.tokens = tokens;
			headerDirty = true;
		},
		getCost() {
			return header.cost ?? 0;
		},
		setCost(cost: number) {
			header.cost = cost;
			headerDirty = true;
		},
		getModel() {
			return header.model ?? null;
		},
		setModel(model: LlmModelSelection | null) {
			if (model) header.model = model;
			else delete header.model;
			headerDirty = true;
		},
		flush() {
			return writes.withPermits(1)(
				Effect.gen(function* () {
					if (!isPersisted || !headerDirty) return;
					yield* store.updateHeader(scope, header);
					headerDirty = false;
				}),
			);
		},
	};
}
