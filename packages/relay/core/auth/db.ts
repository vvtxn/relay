import { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import { isSqlError } from "effect/sql/SqlError";
import type { DatabaseClient } from "../database.ts";
import { sqlEffect } from "../database.ts";
import { StoreError } from "../effect.ts";
import type { AuthenticatedUser, AuthIdentity, UserDirectory, UserStore } from "./types.ts";

type Row = Record<string, unknown>;

/** True when the failure is a uniqueness/constraint rejection. */
export function isConstraintViolation(error: unknown): boolean {
	if (!isSqlError(error)) return false;
	const tag = error.reason._tag;
	return tag === "UniqueViolation" || tag === "ConstraintError";
}

export interface DatabaseUserStoreOptions {
	client: DatabaseClient;
}

function newId(): string {
	return crypto.randomUUID();
}

function rowString(row: Row, key: string): string {
	const value = row[key];
	if (typeof value !== "string") throw new Error(`Invalid auth row: ${key} is not a string`);
	return value;
}

function optionalRowString(row: Row, key: string): string | undefined {
	const value = row[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function userFromRow(row: Row): AuthenticatedUser {
	const user: AuthenticatedUser = { id: rowString(row, "user_id") };
	const name = optionalRowString(row, "display_name") ?? optionalRowString(row, "email");
	const avatarUrl = optionalRowString(row, "avatar_url");
	if (name) user.name = name;
	if (avatarUrl) user.avatarUrl = avatarUrl;
	return user;
}

/** Database-backed mapping from provider identities to internal user IDs. */
export class DatabaseUserStore implements UserStore, UserDirectory {
	private readonly client: DatabaseClient;

	constructor(options: DatabaseUserStoreOptions) {
		this.client = options.client;
	}

	/** The schema is created by the database layer's migrations. */
	get ready(): Effect.Effect<void, StoreError> {
		return Effect.void;
	}

	resolve(identity: AuthIdentity): Effect.Effect<AuthenticatedUser, StoreError> {
		return sqlEffect(this.client, (sql) =>
			Effect.gen(function* () {
				const existing = yield* sql`SELECT ai.user_id, ai.email, u.display_name, u.avatar_url
					FROM auth_identities ai
					LEFT JOIN users u ON u.id = ai.user_id
					WHERE ai.provider = ${identity.provider} AND ai.provider_subject = ${identity.subject}`;
				const row = existing[0];
				if (row) {
					const userId = rowString(row, "user_id");
					yield* refreshProfile(sql, userId, identity);
					return userFromRow({
						user_id: userId,
						email: row.email,
						display_name: identity.name ?? row.display_name,
						avatar_url: identity.avatarUrl ?? row.avatar_url,
					});
				}

				const userId = newId();
				const now = new Date().toISOString();
				// Another client may have claimed the identity between our read and
				// insert; the transaction rolls back and we adopt the winner's row.
				const inserted = yield* sql.withTransaction(insertIdentity(sql, userId, now, identity)).pipe(
					Effect.as(true),
					Effect.catchIf(isConstraintViolation, () => Effect.succeed(false)),
				);
				if (inserted) {
					return userFromRow({
						user_id: userId,
						email: identity.email,
						display_name: identity.name,
						avatar_url: identity.avatarUrl,
					});
				}
				const raced = yield* sql`SELECT ai.user_id, ai.email, u.display_name, u.avatar_url
					FROM auth_identities ai
					LEFT JOIN users u ON u.id = ai.user_id
					WHERE ai.provider = ${identity.provider} AND ai.provider_subject = ${identity.subject}`;
				const claimed = raced[0];
				if (!claimed) {
					return yield* Effect.fail(new StoreError({ message: `The identity could not be resolved` }));
				}
				return userFromRow(claimed);
			}),
		);
	}

	getById(id: string): Effect.Effect<AuthenticatedUser | null, StoreError> {
		return sqlEffect(this.client, (sql) =>
			Effect.gen(function* () {
				const rows = yield* sql`SELECT u.id AS user_id, u.display_name, u.avatar_url, ai.email, ai.provider
					FROM users u
					LEFT JOIN auth_identities ai ON ai.user_id = u.id
					WHERE u.id = ${id}
					LIMIT 1`;
				const row = rows[0];
				if (!row) return null;
				const user = userFromRow(row);
				const provider = optionalRowString(row, "provider");
				if (provider) user.provider = provider;
				return user;
			}),
		);
	}
}

/** Inserts the user and its provider identity as one unit. */
function insertIdentity(
	sql: DatabaseClient,
	userId: string,
	now: string,
	identity: AuthIdentity,
): Effect.Effect<void, SqlError> {
	return Effect.gen(function* () {
		yield* sql`INSERT INTO users (id, created_at, display_name, avatar_url)
			VALUES (${userId}, ${now}, ${identity.name ?? null}, ${identity.avatarUrl ?? null})`;
		yield* sql`INSERT INTO auth_identities (user_id, provider, provider_subject, email, created_at)
			VALUES (${userId}, ${identity.provider}, ${identity.subject}, ${identity.email ?? null}, ${now})`;
	});
}

/** Keep the stored profile fresh when the provider reports a new name or avatar. */
function refreshProfile(sql: DatabaseClient, userId: string, identity: AuthIdentity): Effect.Effect<void, SqlError> {
	if (!identity.name && !identity.avatarUrl) return Effect.void;
	return sql`UPDATE users
		SET display_name = COALESCE(${identity.name ?? null}, display_name),
			avatar_url = COALESCE(${identity.avatarUrl ?? null}, avatar_url)
		WHERE id = ${userId}`.pipe(Effect.asVoid);
}
