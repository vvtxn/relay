import { randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import type { Effect } from "effect";
import type { DatabaseClient } from "../database.ts";
import { storeEffect, type StoreError } from "../effect.ts";
import { isConstraintViolation } from "./db.ts";
import type { AuthIdentity, AuthProvider } from "./types.ts";

/**
 * Local accounts: username/password credentials stored in the same database as
 * every other identity.
 *
 * This is the second authentication method next to GitHub. A loopback server
 * still auto-authenticates its own machine (see the seeded `local` identity in
 * the server), but a local account is a real, named user: it owns sessions,
 * workspaces, and settings like any GitHub identity, and it works remotely
 * when the operator enables local auth on a public host.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS local_credentials (
	username TEXT PRIMARY KEY,
	user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	password_hash TEXT NOT NULL,
	password_salt TEXT NOT NULL,
	created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS local_credentials_user_idx ON local_credentials (user_id);
`;

/** The seeded loopback identity's subject; local accounts may not claim it. */
export const LOCAL_SUBJECT = "local";

const USERNAME_PATTERN = /^[a-z0-9][a-z0-9_-]{2,31}$/;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 256;
const KEY_LENGTH = 64;
const SALT_LENGTH = 16;
/** A real salt for the not-found path, so a missing username costs one scrypt too. */
const DUMMY_SALT = Buffer.alloc(SALT_LENGTH, 7);

export interface LocalLoginInput {
	username: string;
	password: string;
}

export interface LocalAccount {
	/** Normalized (lowercase) username. */
	username: string;
	/** Display name shown in clients. */
	name?: string;
}

export interface NewLocalAccount extends LocalLoginInput {
	name?: string;
}

/** Credential storage contract. `verifyAccount` is the promise seam providers use. */
export interface LocalCredentialsStore {
	readonly ready: Effect.Effect<void, StoreError>;
	create(input: NewLocalAccount): Effect.Effect<LocalAccount, StoreError>;
	verify(username: string, password: string): Effect.Effect<LocalAccount | null, StoreError>;
	/** Promise form for the provider adapter (the provider contract is async). */
	verifyAccount(username: string, password: string): Promise<LocalAccount | null>;
}

function normalizeUsername(value: string): string {
	return value.trim().toLowerCase();
}

function assertUsername(username: string): void {
	if (username === LOCAL_SUBJECT) throw new Error(`The username "${LOCAL_SUBJECT}" is reserved`);
	if (!USERNAME_PATTERN.test(username)) {
		throw new Error("Usernames are 3-32 characters: lowercase letters, digits, `-`, and `_`");
	}
}

function assertPassword(password: string): void {
	if (password.length < MIN_PASSWORD_LENGTH) {
		throw new Error(`Passwords must be at least ${MIN_PASSWORD_LENGTH} characters`);
	}
	if (password.length > MAX_PASSWORD_LENGTH) {
		throw new Error(`Passwords must be at most ${MAX_PASSWORD_LENGTH} characters`);
	}
}

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		scrypt(password, salt, KEY_LENGTH, (error, key) => {
			if (error) reject(error);
			else resolve(key);
		});
	});
}

async function hashPassword(password: string, salt: Buffer): Promise<Buffer> {
	return await deriveKey(password, salt);
}

function optionalRowString(row: Record<string, unknown>, key: string): string | undefined {
	const value = row[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function rowString(row: Record<string, unknown>, key: string): string {
	const value = row[key];
	if (typeof value !== "string") throw new Error(`Invalid local credential row: ${key} is not a string`);
	return value;
}

export interface DatabaseLocalCredentialsStoreOptions {
	client: DatabaseClient;
}

/**
 * Database-backed local account store. Credentials are hashed with scrypt and
 * a per-account salt; the plaintext password is never stored.
 */
export class DatabaseLocalCredentialsStore implements LocalCredentialsStore {
	private readonly client: DatabaseClient;
	private readonly schemaReady: Promise<void>;

	constructor(options: DatabaseLocalCredentialsStoreOptions) {
		this.client = options.client;
		this.schemaReady = this.initialize();
	}

	get ready(): Effect.Effect<void, StoreError> {
		return storeEffect(() => this.schemaReady);
	}

	create(input: NewLocalAccount): Effect.Effect<LocalAccount, StoreError> {
		return storeEffect(() => this.createPromise(input));
	}

	private async createPromise(input: NewLocalAccount): Promise<LocalAccount> {
		await this.schemaReady;
		const username = normalizeUsername(input.username);
		assertUsername(username);
		assertPassword(input.password);

		const existing = await this.client.execute({
			sql: "SELECT 1 FROM local_credentials WHERE username = ?",
			args: [username],
		});
		if (existing.rows.length > 0) throw new Error("That username is already taken");

		const salt = randomBytes(SALT_LENGTH);
		const hash = await hashPassword(input.password, salt);
		const userId = randomUUID();
		const now = new Date().toISOString();
		const displayName = input.name?.trim() || username;
		try {
			// One batch: the user row, its identity mapping, and the credential.
			// `auth_sessions` and per-user stores point at the same user id.
			await this.client.batch(
				[
					{
						sql: "INSERT INTO users (id, created_at, display_name) VALUES (?, ?, ?)",
						args: [userId, now, displayName],
					},
					{
						sql: `INSERT INTO auth_identities
							(user_id, provider, provider_subject, email, created_at) VALUES (?, 'local', ?, NULL, ?)`,
						args: [userId, username, now],
					},
					{
						sql: `INSERT INTO local_credentials
							(username, user_id, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?, ?)`,
						args: [username, userId, hash.toString("hex"), salt.toString("hex"), now],
					},
				],
				"write",
			);
		} catch (error) {
			// Another client may have claimed the username between read and insert.
			if (isConstraintViolation(error)) throw new Error("That username is already taken");
			throw error;
		}
		return { username, name: displayName };
	}

	verify(username: string, password: string): Effect.Effect<LocalAccount | null, StoreError> {
		return storeEffect(() => this.verifyPromise(username, password));
	}

	/** Promise form used by {@link LocalAuthProvider}. */
	async verifyAccount(username: string, password: string): Promise<LocalAccount | null> {
		return await this.verifyPromise(username, password);
	}

	private async verifyPromise(username: string, password: string): Promise<LocalAccount | null> {
		await this.schemaReady;
		const normalized = normalizeUsername(username);
		if (password.length > MAX_PASSWORD_LENGTH) return null;

		const result = await this.client.execute({
			sql: `SELECT c.username, c.password_hash, c.password_salt, u.display_name
				FROM local_credentials c
				JOIN users u ON u.id = c.user_id
				WHERE c.username = ?`,
			args: [normalized],
		});
		const row = result.rows[0];
		if (!row) {
			// Keep the not-found path close to the real one so response timing
			// does not reveal which usernames exist.
			await hashPassword(password, DUMMY_SALT);
			return null;
		}

		const salt = Buffer.from(rowString(row, "password_salt"), "hex");
		const expected = Buffer.from(rowString(row, "password_hash"), "hex");
		const actual = await hashPassword(password, salt);
		if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;

		const displayName = optionalRowString(row, "display_name");
		return { username: rowString(row, "username"), ...(displayName ? { name: displayName } : {}) };
	}

	private async initialize(): Promise<void> {
		for (const sql of SCHEMA.split(";")
			.map((part) => part.trim())
			.filter(Boolean))
			await this.client.execute(sql);
	}
}

/** Converts verified local credentials into the application identity format. */
export class LocalAuthProvider implements AuthProvider<LocalLoginInput> {
	private readonly credentials: Pick<LocalCredentialsStore, "verifyAccount">;

	constructor(credentials: Pick<LocalCredentialsStore, "verifyAccount">) {
		this.credentials = credentials;
	}

	async authenticate(input: LocalLoginInput): Promise<AuthIdentity> {
		const account = await this.credentials.verifyAccount(input.username, input.password);
		if (!account) throw new Error("Invalid username or password");
		return {
			provider: "local",
			subject: account.username,
			...(account.name ? { name: account.name } : {}),
		};
	}
}
