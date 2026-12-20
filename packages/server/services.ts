import { Context, Effect, Exit, Layer, Scope } from "effect";
import { chmodSync, mkdirSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import * as SqlClient from "effect/sql/SqlClient";
import type { SandboxManager } from "@vvtxn/sandbox/types.ts";
import { SandboxImages } from "@vvtxn/sandbox";
import { toSandboxError } from "@vvtxn/sandbox/errors.ts";
import { DisabledSandboxManager, createSandboxManager } from "@vvtxn/sandbox/manager.ts";
import { Sandboxes as Boxes } from "@vvtxn/sandbox/service.ts";
import { createWorkspaceManager, type WorkspaceManager } from "./workspaces/workspaces.ts";
import type { AuthenticatedUser, AuthIdentity } from "@vvtxn/relay/core/index.ts";
import {
	createSecretCipher,
	credentialExpired,
	DatabaseUserSettingsStore,
	DatabaseUserStore,
	FileUserSettingsStore,
	loadMasterKey,
	loadOrCreateLocalMasterKey,
	type OAuthCredential,
	type UserSettingsStore,
} from "@vvtxn/relay/core/index.ts";
import { databaseLayer, type DatabaseClient } from "@vvtxn/relay/core/database.ts";
import { causeMessage, storeEffect, toStoreError, type StoreError } from "@vvtxn/relay/core/effect.ts";
import type { LlmModelSelection } from "@vvtxn/relay/core/llm-presets.ts";
import { getLlmPreset } from "@vvtxn/relay/core/llm-presets.ts";
import { DatabaseSessionStore } from "@vvtxn/relay/core/sessions/index.ts";
import type { ServerConfig } from "./config.ts";
import { removeSessionArtifacts } from "./artifact-store.ts";
import { createRunLlm } from "./llm.ts";
import { refreshOAuthCredential } from "./oauth.ts";
import { RunManager } from "./run.ts";
import { RemoteManager } from "./remotes.ts";

/**
 * Long-lived services shared by every route handler.
 *
 * Composition lives in {@link serverLayer}: services are constructed as Effect
 * Layers and materialized into this bundle by {@link createServices} for the
 * current (promise-based) handlers. The authenticated user is resolved per
 * request and added in {@link RequestServices}, so the same server can host
 * multiple identities.
 */
export interface ServerServices {
	config: ServerConfig;
	userStore: DatabaseUserStore;
	userSettings: UserSettingsStore;
	sessionStore: DatabaseSessionStore;
	runs: RunManager;
	workspaces: WorkspaceManager;
	/** The single local identity every request resolves to. */
	localUser: AuthenticatedUser;
	boxes: SandboxManager;
	/** One logical remote (box) per thread, kept warm across runs. */
	remotes: RemoteManager;
	/** Releases every layer resource (the database connection, box leases). */
	shutdown: () => Promise<void>;
}

/** Base services plus the caller resolved for this request. */
export interface RequestServices extends ServerServices {
	user: AuthenticatedUser;
}

// ---------------------------------------------------------------------------
// Service tags
// ---------------------------------------------------------------------------

export class Config extends Context.Service<Config, ServerConfig>()("relay/server/Config") {}
export class UserStore extends Context.Service<UserStore, DatabaseUserStore>()("relay/server/UserStore") {}
export class UserSettings extends Context.Service<UserSettings, UserSettingsStore>()("relay/server/UserSettings") {}
export class SessionStore extends Context.Service<SessionStore, DatabaseSessionStore>()("relay/server/SessionStore") {}
export class Runs extends Context.Service<Runs, RunManager>()("relay/server/Runs") {}
export class Workspaces extends Context.Service<Workspaces, WorkspaceManager>()("relay/server/Workspaces") {}
export class Remotes extends Context.Service<Remotes, RemoteManager>()("relay/server/Remotes") {}

// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------

const configLayer = (config: ServerConfig) => Layer.succeed(Config, config);

/**
 * The shared database client and its migrations. Relay uses one embedded SQLite
 * file; the stores cannot tell where it lives.
 */
const database = Layer.unwrap(
	Effect.gen(function* () {
		const config = yield* Config;
		if (config.database.path !== ":memory:") {
			mkdirSync(dirname(config.database.path), { recursive: true, mode: 0o700 });
		}
		return databaseLayer(config.database.path);
	}),
);

/**
 * All database stores, acquired in sequence on the shared client. Exported for
 * advanced composition.
 */
export const storesLayer = Layer.effectContext(
	Effect.gen(function* () {
		const db = yield* SqlClient.SqlClient;
		const config = yield* Config;

		const userStore = new DatabaseUserStore({ client: db });
		// Only the backend selected by config creates anything before serving;
		// the database stores' schema comes from the layer's migrations.
		const userSettings = yield* createUserSettingsStore(config, db);
		yield* userSettings.ready;
		const sessionStore = new DatabaseSessionStore({
			client: db,
			maxSessionsPerWorkspace: config.maxSessionsPerWorkspace,
		});
		// The connection has opened the file; tighten its permissions after
		// SQLite creates it. The containing directory is also private.
		if (config.database.path !== ":memory:") {
			try {
				chmodSync(config.database.path, 0o600);
			} catch {
				// Best effort on platforms/filesystems without POSIX permissions.
			}
		}

		return Context.empty()
			.pipe(Context.add(UserStore, userStore))
			.pipe(Context.add(UserSettings, userSettings))
			.pipe(Context.add(SessionStore, sessionStore));
	}),
);

/**
 * Builds the per-user settings store for the configured backend. The file
 * backend (the default) keeps API keys on the server host. The database
 * backend encrypts them at rest under the configured master key.
 */
function createUserSettingsStore(
	config: ServerConfig,
	db: DatabaseClient,
): Effect.Effect<UserSettingsStore, StoreError> {
	return Effect.gen(function* () {
		const cipher = yield* storeEffect(async () => {
			const masterKey =
				(await loadMasterKey({ key: config.secretKey, file: config.secretKeyFile })) ??
				loadOrCreateLocalMasterKey(config.dataDir);
			return await createSecretCipher(masterKey);
		});
		if (config.settingsStore === "database") {
			return new DatabaseUserSettingsStore({
				client: db,
				cipher,
			});
		}
		return new FileUserSettingsStore({ dir: join(config.dataDir, "settings"), cipher });
	});
}

/** Per-session durable workspaces, mounted into the project box pool. */
const workspacesLayer = Layer.effect(
	Workspaces,
	Effect.gen(function* () {
		const config = yield* Config;
		return createWorkspaceManager(config.box.workspaceRoot);
	}),
);

/**
 * The per-process RunManager. Each run resolves a selection (the thread's
 * override or the account default), loads the credential for that preset, and
 * refreshes an expired subscription token before building the provider.
 */
const runsLayer = Layer.effect(
	Runs,
	Effect.gen(function* () {
		const config = yield* Config;
		const userSettings = yield* UserSettings;
		const sessionStore = yield* SessionStore;
		const boxes = yield* Boxes;
		const remotes = yield* Remotes;
		const workspaces = yield* Workspaces;
		/** Coalesce refreshes so concurrent runs rotate one refresh token once. */
		const refreshes = new Map<string, Promise<OAuthCredential>>();
		const refreshCredential = (
			key: string,
			provider: "anthropic" | "openai",
			credential: OAuthCredential,
		): Promise<OAuthCredential> => {
			const existing = refreshes.get(key);
			if (existing) return existing;
			const pending = refreshOAuthCredential(provider, credential).finally(() => {
				refreshes.delete(key);
			});
			refreshes.set(key, pending);
			return pending;
		};
		const llmFor = (ownerId: string, override: LlmModelSelection | null) =>
			Effect.gen(function* () {
				const status = yield* userSettings.getLlmStatus(ownerId);
				const selection = override
					? {
							preset: override.preset,
							provider: null,
							baseURL: null,
							model: override.model,
							contextTokens: override.contextTokens ?? null,
						}
					: status.settings;
				let credential = yield* userSettings.getCredential(ownerId, selection.preset);
				const oauthProvider = getLlmPreset(selection.preset)?.oauth?.provider;
				if (credential?.kind === "oauth" && oauthProvider && credentialExpired(credential)) {
					const expired = credential;
					const key = `${ownerId}:${selection.preset}`;
					credential = yield* Effect.tryPromise({
						try: () => refreshCredential(key, oauthProvider, expired),
						catch: toStoreError,
					}).pipe(
						Effect.tap((refreshed) => userSettings.setCredential(ownerId, selection.preset, refreshed)),
						// A failed refresh must not be silent: the provider call will
						// then fail with an opaque 401. Log it so the operator can tell
						// "the subscription sign-in expired" apart from a provider bug.
						Effect.catchCause((cause) =>
							Effect.sync(() => {
								console.warn(
									`relay llm: could not refresh the "${selection.preset}" subscription token ` +
										`for ${ownerId}; runs will fail until it is reconnected in Settings: ${causeMessage(cause)}`,
								);
								return expired;
							}),
						),
					);
				}
				return createRunLlm(config, { selection, credential });
			});
		return new RunManager({
			config,
			llmFor,
			boxes,
			remotes,
			workspaces,
			recordUsage: (ownerId, preset, model, delta) => sessionStore.recordUsage(ownerId, preset, model, delta),
		});
	}),
);

/** The subject the single local identity is keyed by. */
const LOCAL_SUBJECT = "local";

/** The stable identity every local request uses. */
function localIdentity(): AuthIdentity {
	let name: string | undefined;
	try {
		name = userInfo().username;
	} catch {
		// Some containers do not expose user info; the fallback is still stable.
	}
	return { provider: "local", subject: LOCAL_SUBJECT, ...(name ? { name } : {}) };
}

/**
 * Seed and resolve the local user. Resolving through the normal user store
 * creates a real `users` row, so database-backed settings and auth tables keep
 * their foreign keys valid.
 */
function resolveLocalUser(userStore: DatabaseUserStore): Effect.Effect<AuthenticatedUser, StoreError> {
	return Effect.gen(function* () {
		const identity = localIdentity();
		const user = yield* userStore.resolve(identity);
		const name = user.name ?? identity.name;
		return {
			...user,
			provider: "local",
			...(name ? { name } : {}),
		};
	});
}

/**
 * The full server environment. The `provideMerge` chains keep acquisition
 * sequential (config → database → stores → boxes → runs) and keep every layer's
 * output available to consumers downstream.
 */
const boxesLayer = (config: ServerConfig) =>
	Layer.effect(
		Boxes,
		Effect.sync(() => {
			if (!config.box.enabled) return new DisabledSandboxManager();
			const images = new SandboxImages({
				storeDir: config.box.storeDir,
				log: (message) => console.log(message),
			});
			return createSandboxManager({
				...config.box.manager,
				ensureImage: (definition) =>
					Effect.tryPromise({
						try: () => images.ensureImage(definition),
						catch: (error) =>
							toSandboxError(error, `Could not prepare sandbox image for ${definition.name}`),
					}),
			});
		}),
	);

/** Thread-scoped remotes: one logical box per session, kept warm across runs. */
const remotesLayer = Layer.effect(
	Remotes,
	Effect.gen(function* () {
		const config = yield* Config;
		const boxes = yield* Boxes;
		return new RemoteManager({ config, boxes });
	}),
);

export const serverLayer = (config: ServerConfig) => {
	const base = database.pipe(Layer.provideMerge(configLayer(config)));
	const stores = storesLayer.pipe(Layer.provideMerge(base));
	const boxes = boxesLayer(config).pipe(Layer.provideMerge(stores));
	const workspaces = workspacesLayer.pipe(Layer.provideMerge(boxes));
	const remotes = remotesLayer.pipe(Layer.provideMerge(workspaces));
	return runsLayer.pipe(Layer.provideMerge(remotes));
};

/**
 * Materializes the {@link ServerServices} bundle once for the process. The
 * layers are built inside a scope this bundle owns, so the database connection
 * and box runtime stay alive until {@link ServerServices.shutdown}.
 */
export async function createServices(config: ServerConfig): Promise<ServerServices> {
	const scope = Scope.makeUnsafe();
	const context = await Effect.runPromise(Layer.build(serverLayer(config)).pipe(Scope.provide(scope)));
	const services = await Effect.runPromise(
		Effect.gen(function* () {
			const serverConfig = yield* Config;
			const userStore = yield* UserStore;
			const userSettings = yield* UserSettings;
			const sessionStore = yield* SessionStore;
			const runs = yield* Runs;
			const workspaces = yield* Workspaces;
			const boxes = yield* Boxes;
			const remotes = yield* Remotes;
			// Pruning happens inside the session store's write batch; drop the
			// affected session workspaces asynchronously. A session with an
			// active run is never removed.
			sessionStore.onPruned = (sessionIds) => {
				const removable = new Set(sessionIds.filter((sessionId) => !runs.isRunning(sessionId)));
				for (const sessionId of sessionIds) removeSessionArtifacts(serverConfig.dataDir, sessionId);
				for (const sessionId of sessionIds) {
					void Effect.runPromise(remotes.forget(sessionId)).catch((error: unknown) => {
						console.warn("relay remote: could not release pruned session:", error);
					});
				}
				if (removable.size > 0) {
					void Effect.runPromise(workspaces.removeSessions(removable)).catch((error: unknown) => {
						console.warn("relay workspace: could not remove pruned sessions:", error);
					});
				}
			};
			// The single local identity is seeded once at startup; it owns every
			// session, workspace, and setting on this machine.
			const localUser = yield* resolveLocalUser(userStore);
			return {
				config: serverConfig,
				userStore,
				userSettings,
				sessionStore,
				runs,
				workspaces,
				localUser,
				boxes,
				remotes,
			};
		}).pipe(Effect.provide(context)),
	);
	return {
		...services,
		shutdown: () => Effect.runPromise(Scope.close(scope, Exit.void)),
	};
}
