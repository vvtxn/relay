import { Effect, Semaphore } from "effect";
import type { SandboxDefinition } from "@vvtxn/sandbox";
import { SandboxError } from "@vvtxn/sandbox/errors.ts";
import type { SandboxLease, SandboxManager, SandboxStatus } from "@vvtxn/sandbox/types.ts";
import { attempt, causeMessage } from "@vvtxn/relay/core/effect.ts";
import { validateWorkspacePath } from "@vvtxn/relay/core/workspace.ts";
import type { RemoteState, RemoteSummary, RunPhase } from "@vvtxn/client/protocol.ts";
import { boxSummary } from "./box-summary.ts";
import { resolveProjectBox } from "./box-config.ts";
import type { ServerConfig } from "./config.ts";
import { projectWorkspaceRoot, type WorkspaceManager } from "./workspaces/workspaces.ts";

/** The durable workspace a run edits. */
export interface RunWorkspace {
	hostPath: string;
	execPath: string;
}

export interface RemoteTarget {
	sessionId: string;
	ownerId: string;
	/** Project directory the session belongs to (pooling scope). */
	scope: string;
	definition: SandboxDefinition;
	workspace: RunWorkspace;
	/** Host path for each logical mount source in the definition. */
	mounts: Record<string, string>;
}

export interface RemoteHooks {
	onPhase?: (phase: RunPhase, info?: { boxId?: string; queuePosition?: number }) => void;
}

interface RemoteRecord {
	sessionId: string;
	ownerId: string;
	scope: string;
	target: RemoteTarget | null;
	lease: SandboxLease | null;
	boxId: string | null;
	state: RemoteState;
	error: string | null;
	lastUsedAt: number | null;
	idleTimer: NodeJS.Timeout | null;
}

/**
 * Resolves the target inputs for a session remote (project, box definition,
 * durable workspace). Shared by run setup and the remote HTTP routes so waking
 * a cold thread behaves exactly like the first tool call of a run.
 */
export function resolveRemoteTarget(
	deps: { config: ServerConfig; workspaces: WorkspaceManager },
	input: { sessionId: string; ownerId: string; projectCwd: string },
): Effect.Effect<RemoteTarget, Error> {
	return Effect.gen(function* () {
		const project = yield* attempt(() => validateWorkspacePath(input.projectCwd, deps.config.workspaceRoots));
		if (!project.ok) {
			return yield* Effect.fail(new Error(`Workspace "${input.projectCwd}" is not usable: ${project.message}`));
		}
		const resolved = yield* attempt(() => resolveProjectBox(project.path, deps.config.box.defaults));
		const workspace = yield* deps.workspaces
			.ensure({
				sessionId: input.sessionId,
				ownerId: input.ownerId,
				projectCwd: project.path,
				exclude: resolved.exclude,
			})
			.pipe(Effect.mapError((error) => new Error(error.message)));
		return {
			sessionId: input.sessionId,
			ownerId: input.ownerId,
			scope: project.path,
			definition: resolved.definition,
			workspace: { hostPath: workspace.hostPath, execPath: workspace.execPath },
			mounts: {
				workspace: projectWorkspaceRoot(deps.config.box.workspaceRoot, input.ownerId, project.path),
				cache: deps.config.box.cacheDir,
			},
		} satisfies RemoteTarget;
	});
}

type RemoteListener = (sessionId: string, remote: RemoteSummary) => void;

/**
 * Owns one logical remote per thread (session). Runs attach to the thread's
 * remote lease instead of leasing a pooled box for the duration of a run, so a
 * background server or browser session survives between messages.
 *
 * Lifecycle:
 * - `cold`: no box has been allocated in this process
 * - `starting`: the first remote tool call / wake is acquiring a box
 * - `warm`: the thread holds a lease pinned to its box
 * - `asleep`: the lease was released and the VM is paused
 * - `stopped`: the VM is cold; the durable workspace and logs remain
 * - `error`: the last acquire/sleep/stop failed (the next call retries)
 */
export class RemoteManager {
	private readonly config: ServerConfig;
	private readonly boxes: SandboxManager;
	private readonly records = new Map<string, RemoteRecord>();
	private readonly locks = new Map<string, Semaphore.Semaphore>();
	private readonly listeners = new Set<RemoteListener>();
	private readonly activeRuns = new Set<string>();

	constructor(options: { config: ServerConfig; boxes: SandboxManager }) {
		this.config = options.config;
		this.boxes = options.boxes;
	}

	/** Listen for lifecycle transitions (wired to SSE `remote_status`). */
	onChange(listener: RemoteListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	/**
	 * Runs `fn` with this thread's remote lease, acquiring it on first use.
	 * The lease stays pinned after `fn` completes; the run's idle timer (or an
	 * explicit sleep/stop) releases it later.
	 */
	withLease<T>(
		target: RemoteTarget,
		options: { runId?: string; signal?: AbortSignal; hooks?: RemoteHooks },
		fn: (lease: SandboxLease) => Effect.Effect<T, SandboxError>,
	): Effect.Effect<T, SandboxError> {
		const ensureLease = (
			target: RemoteTarget,
			options: { runId?: string; signal?: AbortSignal; hooks?: RemoteHooks },
		) => this.ensureLease(target, options);
		return Effect.gen(function* () {
			const lease = yield* ensureLease(target, options);
			return yield* fn(lease);
		});
	}

	/** Proactively acquire/resume the thread's remote. */
	wake(target: RemoteTarget): Effect.Effect<RemoteSummary, SandboxError> {
		const ensureLease = (target: RemoteTarget) => this.ensureLease(target, {});
		const status = (sessionId: string) => this.status(sessionId);
		return Effect.gen(function* () {
			yield* ensureLease(target);
			return yield* status(target.sessionId);
		});
	}

	/** Release the pinned lease and pause the VM (best-effort in-memory sleep). */
	sleep(sessionId: string): Effect.Effect<RemoteSummary, SandboxError> {
		const records = this.records;
		const boxes = this.boxes;
		const status = (sessionId: string) => this.status(sessionId);
		const clearIdleTimer = (record: RemoteRecord) => this.clearIdleTimer(record);
		const detectState = (record: RemoteRecord) => this.detectState(record);
		const emit = (sessionId: string) => this.emit(sessionId);
		return this.withSessionLock(sessionId, () =>
			Effect.gen(function* () {
				const record = records.get(sessionId);
				if (!record || !record.boxId) return yield* status(sessionId);
				const boxId = record.boxId;
				clearIdleTimer(record);
				const lease = record.lease;
				record.lease = null;
				if (lease) {
					yield* lease.release().pipe(
						Effect.catchCause((cause) =>
							Effect.sync(() => {
								console.warn(
									`relay remote ${sessionId}: could not release the lease for ${boxId}: ${causeMessage(cause)}`,
								);
							}),
						),
					);
				}
				record.state = "asleep";
				yield* boxes.pause(boxId).pipe(
					Effect.catchCause((cause) =>
						Effect.sync(() => {
							record.state = "error";
							record.error = causeMessage(cause);
						}),
					),
				);
				yield* detectState(record);
				emit(sessionId);
				return yield* status(sessionId);
			}),
		);
	}

	/** Release the lease and stop the VM; the workspace and captured logs stay. */
	stop(sessionId: string): Effect.Effect<RemoteSummary, SandboxError> {
		const records = this.records;
		const boxes = this.boxes;
		const status = (sessionId: string) => this.status(sessionId);
		const clearIdleTimer = (record: RemoteRecord) => this.clearIdleTimer(record);
		const emit = (sessionId: string) => this.emit(sessionId);
		return this.withSessionLock(sessionId, () =>
			Effect.gen(function* () {
				const record = records.get(sessionId);
				if (!record || !record.boxId) return yield* status(sessionId);
				const boxId = record.boxId;
				clearIdleTimer(record);
				const lease = record.lease;
				record.lease = null;
				if (lease) {
					yield* lease.release().pipe(
						Effect.catchCause((cause) =>
							Effect.sync(() => {
								console.warn(
									`relay remote ${sessionId}: could not release the lease for ${boxId}: ${causeMessage(cause)}`,
								);
							}),
						),
					);
				}
				record.state = "stopped";
				record.error = null;
				yield* boxes.stop(boxId).pipe(
					Effect.catchCause((cause) =>
						Effect.sync(() => {
							record.state = "error";
							record.error = causeMessage(cause);
						}),
					),
				);
				emit(sessionId);
				return yield* status(sessionId);
			}),
		);
	}

	/** Drop a pruned session's remote without touching the durable workspace. */
	forget(sessionId: string): Effect.Effect<void> {
		const stop = (sessionId: string) => this.stop(sessionId);
		const clearIdleTimer = (record: RemoteRecord | null) => this.clearIdleTimer(record);
		const records = this.records;
		const locks = this.locks;
		return Effect.gen(function* () {
			yield* stop(sessionId).pipe(Effect.catchCause(() => Effect.void));
			clearIdleTimer(records.get(sessionId) ?? null);
			records.delete(sessionId);
			locks.delete(sessionId);
		});
	}

	/** Track whether a session has a run in flight (its remote must not be evicted). */
	setRunActive(sessionId: string, active: boolean): void {
		if (active) this.activeRuns.add(sessionId);
		else this.activeRuns.delete(sessionId);
	}

	/** Update idle bookkeeping after a run finishes; keeps the lease warm. */
	touch(sessionId: string): void {
		const record = this.records.get(sessionId);
		if (!record || !record.lease) return;
		record.lastUsedAt = Date.now();
		this.scheduleIdle(record);
	}

	/** Current lifecycle + backing box (cold when the thread has no remote yet). */
	status(sessionId: string): Effect.Effect<RemoteSummary> {
		const records = this.records;
		const boxSnapshot = (record: RemoteRecord) => this.boxSnapshot(record);
		return Effect.gen(function* () {
			const record = records.get(sessionId);
			if (!record) return { state: "cold" } satisfies RemoteSummary;
			const box = yield* boxSnapshot(record);
			let state: RemoteState = record.state;
			if (box) {
				if (state === "warm" && box.state === "paused") state = "asleep";
				if (state === "warm" && !record.lease && box.state === "stopped") state = "stopped";
				if (state === "asleep" && box.state === "stopped") state = "stopped";
				if (box.state === "error") state = "error";
			}
			return {
				state,
				...(box ? { box: boxSummary(box) } : {}),
				...(state === "error" && record.error ? { error: record.error } : {}),
			} satisfies RemoteSummary;
		});
	}

	/** Status for the model-facing box tool (does not provision a box). */
	boxStatus(sessionId: string): Effect.Effect<SandboxStatus | null, SandboxError> {
		const record = this.records.get(sessionId);
		if (!record?.boxId) return Effect.succeed(null);
		return this.boxes.status(record.boxId);
	}

	private withSessionLock<T>(
		sessionId: string,
		build: () => Effect.Effect<T, SandboxError>,
	): Effect.Effect<T, SandboxError> {
		let lock = this.locks.get(sessionId);
		if (!lock) {
			lock = Semaphore.makeUnsafe(1);
			this.locks.set(sessionId, lock);
		}
		return Semaphore.withPermit(lock)(build());
	}

	private ensureLease(
		target: RemoteTarget,
		options: { runId?: string; signal?: AbortSignal; hooks?: RemoteHooks },
	): Effect.Effect<SandboxLease, SandboxError> {
		const record = this.recordFor(target);
		const existing = record.lease;
		if (existing) {
			options.hooks?.onPhase?.("running", { boxId: existing.boxId });
			return Effect.succeed(existing);
		}
		const boxes = this.boxes;
		const emit = (sessionId: string) => this.emit(sessionId);
		const scheduleIdle = (record: RemoteRecord) => this.scheduleIdle(record);
		const evictIdleWarm = (exceptSessionId: string) => this.evictIdleWarm(exceptSessionId);
		return this.withSessionLock(target.sessionId, () =>
			Effect.gen(function* () {
				const current = record.lease;
				if (current) return current;
				record.target = target;
				record.ownerId = target.ownerId;
				record.scope = target.scope;
				const previousState = record.state;
				const acquire = Effect.gen(function* () {
					if (options.signal?.aborted) {
						return yield* Effect.fail(new SandboxError({ message: "Sandbox acquisition was cancelled" }));
					}
					record.state = "starting";
					record.error = null;
					emit(target.sessionId);
					options.hooks?.onPhase?.("starting-box");
					const acquired = yield* boxes.acquire({
						ownerId: target.ownerId,
						scope: target.scope,
						definition: target.definition,
						mounts: target.mounts,
						sessionId: target.sessionId,
						...(options.runId ? { runId: options.runId } : {}),
						workspace: target.workspace.hostPath,
						execPath: target.workspace.execPath,
						...(options.signal ? { signal: options.signal } : {}),
						onQueued: (position) => {
							options.hooks?.onPhase?.("queued", { queuePosition: position });
							// Capacity is tight: cold-stop idle warm remotes so their boxes are
							// freed for the queue instead of waiting for the idle timer.
							if (position > 0) {
								void Effect.runPromise(evictIdleWarm(target.sessionId)).catch(() => {});
							}
						},
					});
					record.lease = acquired;
					record.boxId = acquired.boxId;
					record.state = "warm";
					record.error = null;
					record.lastUsedAt = Date.now();
					scheduleIdle(record);
					options.hooks?.onPhase?.("running", { boxId: acquired.boxId });
					emit(target.sessionId);
					return acquired;
				});
				return yield* acquire.pipe(
					Effect.catchTag("SandboxError", (error) =>
						Effect.gen(function* () {
							if (options.signal?.aborted) {
								record.state = record.boxId
									? previousState === "starting"
										? "asleep"
										: previousState
									: "cold";
							} else {
								record.state = "error";
								record.error = error.message;
							}
							emit(target.sessionId);
							return yield* Effect.fail(error);
						}),
					),
				);
			}),
		);
	}

	private recordFor(target: RemoteTarget): RemoteRecord {
		let record = this.records.get(target.sessionId);
		if (!record) {
			record = {
				sessionId: target.sessionId,
				ownerId: target.ownerId,
				scope: target.scope,
				target,
				lease: null,
				boxId: null,
				state: "cold",
				error: null,
				lastUsedAt: null,
				idleTimer: null,
			};
			this.records.set(target.sessionId, record);
		}
		return record;
	}

	/** Stop warm remotes that have no run in flight (oldest first) to make room for a queued acquire. */
	private evictIdleWarm(exceptSessionId: string): Effect.Effect<void> {
		const stop = (sessionId: string) => this.stop(sessionId);
		const candidates = [...this.records.values()]
			.filter(
				(record) =>
					record.sessionId !== exceptSessionId &&
					record.lease !== null &&
					!this.activeRuns.has(record.sessionId),
			)
			.sort((a, b) => (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0));
		return Effect.forEach(
			candidates,
			(record) => stop(record.sessionId).pipe(Effect.catchCause(() => Effect.void)),
			{ discard: true },
		);
	}

	private boxSnapshot(record: RemoteRecord): Effect.Effect<SandboxStatus | null> {
		if (!record.boxId) return Effect.succeed(null);
		return this.boxes.status(record.boxId).pipe(Effect.catchCause(() => Effect.succeed(null)));
	}

	/** Reconcile a recorded state with the manager's view (e.g. idle sweep stopped it). */
	private detectState(record: RemoteRecord): Effect.Effect<void> {
		const boxSnapshot = (record: RemoteRecord) => this.boxSnapshot(record);
		return Effect.gen(function* () {
			const status = yield* boxSnapshot(record);
			if (!status) return;
			if (record.state === "asleep" && status.state === "stopped") record.state = "stopped";
			if (record.state === "warm" && !record.lease) {
				if (status.state === "paused") record.state = "asleep";
				else if (status.state === "stopped") record.state = "stopped";
			}
		});
	}

	private scheduleIdle(record: RemoteRecord): void {
		this.clearIdleTimer(record);
		if (!record.lease) return;
		const { pauseMs, stopMs } = this.config.box.manager;
		const delay = pauseMs > 0 ? pauseMs : stopMs;
		if (delay <= 0) return;
		const timer = setTimeout(() => {
			record.idleTimer = null;
			if (!this.records.has(record.sessionId)) return;
			void Effect.runPromise(
				(pauseMs > 0 ? this.sleep(record.sessionId) : this.stop(record.sessionId)).pipe(
					Effect.catchCause((cause) =>
						Effect.sync(() => {
							console.warn(
								`relay remote ${record.sessionId}: idle transition failed: ${causeMessage(cause)}`,
							);
						}),
					),
				),
			).catch(() => {});
		}, delay);
		timer.unref();
		record.idleTimer = timer;
	}

	private clearIdleTimer(record: RemoteRecord | null): void {
		if (!record?.idleTimer) return;
		clearTimeout(record.idleTimer);
		record.idleTimer = null;
	}

	private emit(sessionId: string): void {
		if (this.listeners.size === 0) return;
		void Effect.runPromise(
			this.status(sessionId).pipe(
				Effect.tap((remote) =>
					Effect.sync(() => {
						for (const listener of this.listeners) {
							try {
								listener(sessionId, remote);
							} catch {
								// A broken listener must not break lifecycle transitions.
							}
						}
					}),
				),
			),
		).catch(() => {});
	}
}
