/**
 * Shared database client and schema.
 *
 * Relay keeps one embedded SQLite file. The driver is Effect's `node:sqlite`
 * adapter, which ships inside Node itself: the single executable no longer has
 * to extract a native driver, and every store speaks the same Effect SQL client.
 */

import { Effect, Layer } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-node";
import { StoreError, toStoreError } from "./effect.ts";

/** The Effect SQL client every store queries through. */
export type DatabaseClient = SqlClient.SqlClient;

/**
 * Lifts a client call onto the store error channel. Query failures and thrown
 * defects (a malformed row, a decrypt failure) become `StoreError`s; a
 * `StoreError` raised by the caller passes through untouched.
 */
export function sqlEffect<A, E extends StoreError>(
	client: DatabaseClient,
	f: (sql: DatabaseClient) => Effect.Effect<A, E | SqlError>,
): Effect.Effect<A, StoreError> {
	return f(client).pipe(
		Effect.mapError((error) => (error instanceof StoreError ? error : toStoreError(error))),
		Effect.catchDefect((defect) => Effect.fail(toStoreError(defect))),
	);
}

/**
 * Every table Relay keeps. Idempotent on purpose: the first migration runs
 * against both a fresh file and one created by the old libSQL driver, whose
 * schema is already current.
 */
const SCHEMA = [
	`CREATE TABLE IF NOT EXISTS sessions (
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
	)`,
	`CREATE INDEX IF NOT EXISTS sessions_owner_cwd_updated_idx
		ON sessions (owner_id, cwd, updated_at DESC)`,
	`CREATE TABLE IF NOT EXISTS session_entries (
		session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
		seq INTEGER NOT NULL,
		entry_id TEXT NOT NULL,
		type TEXT NOT NULL,
		timestamp TEXT NOT NULL,
		data TEXT NOT NULL,
		PRIMARY KEY (session_id, entry_id)
	)`,
	`CREATE INDEX IF NOT EXISTS session_entries_session_seq_idx
		ON session_entries (session_id, seq)`,
	`CREATE TABLE IF NOT EXISTS workspaces (
		owner_id TEXT NOT NULL,
		cwd TEXT NOT NULL,
		created_at TEXT NOT NULL,
		PRIMARY KEY (owner_id, cwd)
	)`,
	`CREATE TABLE IF NOT EXISTS usage_daily (
		owner_id TEXT NOT NULL,
		day TEXT NOT NULL,
		preset TEXT NOT NULL,
		model TEXT NOT NULL,
		input_tokens INTEGER NOT NULL DEFAULT 0,
		output_tokens INTEGER NOT NULL DEFAULT 0,
		requests INTEGER NOT NULL DEFAULT 0,
		last_used_at TEXT NOT NULL,
		PRIMARY KEY (owner_id, day, preset, model)
	)`,
	`CREATE TABLE IF NOT EXISTS hidden_workspaces (
		owner_id TEXT NOT NULL,
		cwd TEXT NOT NULL,
		hidden_at TEXT NOT NULL,
		PRIMARY KEY (owner_id, cwd)
	)`,
	`CREATE TABLE IF NOT EXISTS users (
		id TEXT PRIMARY KEY,
		created_at TEXT NOT NULL,
		display_name TEXT,
		avatar_url TEXT
	)`,
	`CREATE TABLE IF NOT EXISTS auth_identities (
		user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		provider TEXT NOT NULL,
		provider_subject TEXT NOT NULL,
		email TEXT,
		created_at TEXT NOT NULL,
		PRIMARY KEY (provider, provider_subject)
	)`,
	`CREATE INDEX IF NOT EXISTS auth_identities_user_idx ON auth_identities (user_id)`,
	`CREATE TABLE IF NOT EXISTS user_settings (
		user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
		llm_api_key TEXT,
		llm_api_key_hint TEXT,
		llm_preset TEXT,
		llm_provider TEXT,
		llm_base_url TEXT,
		llm_model TEXT,
		llm_context_tokens INTEGER,
		llm_key_preset TEXT,
		llm_credentials TEXT,
		updated_at TEXT NOT NULL
	)`,
];

const migrations = SqliteMigrator.layer({
	loader: SqliteMigrator.fromRecord({
		"0001_initial": Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			for (const statement of SCHEMA) yield* sql.unsafe(statement);
		}),
	}),
});

/**
 * The migrated database client: one connection per process, acquired and closed
 * with the layer's scope. `node:sqlite` enables foreign keys and WAL, so the
 * `ON DELETE CASCADE` declarations hold.
 */
export const databaseLayer = (path: string) =>
	migrations.pipe(Layer.provideMerge(SqliteClient.layer({ filename: path })));
