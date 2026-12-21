import { existsSync, mkdirSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { Effect } from "effect";
import { canonicalJson } from "./canonical.ts";
import { definitionHash, guestEnv, type SandboxDefinition, type SandboxResources } from "./definition.ts";
import { SandboxError, toSandboxError } from "./errors.ts";
import { FileSandboxStore, MANIFEST_VERSION, type SandboxManifest } from "./manifest.ts";
import { MicrosandboxRuntime } from "./runtime/microsandbox.ts";
import { acquireDataDirLock, boxDir, createBoxId, dataDirHash, sandboxNameFor } from "./paths.ts";
import type {
	ExecOptions,
	ExecResult,
	GcResult,
	RuntimeResizeResult,
	RuntimeStatus,
	SandboxLease,
	SandboxManager,
	SandboxManagerConfig,
	SandboxSecret,
	SandboxSpec,
	SandboxState,
	SandboxStatus,
	SandboxRuntime,
} from "./types.ts";

const SWEEP_INTERVAL_MS = 30_000;
const GC_INTERVAL_MS = 5 * 60_000;
const EVICTION_RETRY_MS = 30_000;
const TRASH_TTL_MS = 7 * 24 * 60 * 60_000;
const MICROSANDBOX_VERSION = "0.7.8";

interface Resident {
	boxId: string;
	resources: SandboxResources;
	leases: number;
	state: "starting" | "ready" | "busy" | "paused";
	lastUsedAt: number;
	pausedAt: number | null;
	stopping: boolean;
}

interface Grant {
	boxId: string;
	isNew: boolean;
	removeOnAbort: boolean;
}

interface PendingAcquire {
	boxId: string;
	spec: SandboxSpec;
	requestedDefinition: SandboxDefinition;
	resources: SandboxResources;
	ownerId: string;
	scope: string;
	isNew: boolean;
	signal?: AbortSignal;
	lastQueuedPosition: number | null;
	resolve: (grant: Grant) => void;
	reject: (error: SandboxError) => void;
	timer: NodeJS.Timeout | null;
	settled: boolean;
	cleanup: () => void;
}

function combineSignals(first: AbortSignal | undefined, second: AbortSignal | undefined): AbortSignal | undefined {
	if (!first) return second;
	if (!second) return first;
	return AbortSignal.any([first, second]);
}

class Mutex {
	private tail: Promise<void> = Promise.resolve();

	async run<T>(fn: () => Promise<T> | T): Promise<T> {
		let release!: () => void;
		const next = new Promise<void>((resolve) => {
			release = resolve;
		});
		const previous = this.tail;
		this.tail = previous.then(() => next);
		await previous;
		try {
			return await fn();
		} finally {
			release();
		}
	}
}

function secretHash(secrets: readonly SandboxSecret[]): string {
	return createHash("sha256").update(JSON.stringify(secrets)).digest("hex");
}

const EMPTY_SECRET_HASH = secretHash([]);

function sameResources(left: SandboxResources, right: SandboxResources): boolean {
	return left.cpus === right.cpus && left.memoryMiB === right.memoryMiB && left.rootDiskMiB === right.rootDiskMiB;
}

function resolveMountBindings(spec: SandboxSpec): Record<string, string> {
	const bindings: Record<string, string> = {};
	for (const mount of spec.definition.mounts ?? []) {
		const hostPath = spec.mounts?.[mount.source];
		if (!hostPath) {
			throw new SandboxError({
				message: `Sandbox definition ${spec.definition.name} mounts source ${JSON.stringify(mount.source)} but no host path was supplied`,
			});
		}
		bindings[mount.source] = hostPath;
	}
	return bindings;
}

class Lease implements SandboxLease {
	private released = false;
	private readonly manager: SandboxManagerImpl;
	readonly boxId: string;
	readonly status: SandboxStatus;
	readonly workspace: string;
	readonly execPath: string;

	constructor(manager: SandboxManagerImpl, status: SandboxStatus, workspace: string, execPath: string) {
		this.manager = manager;
		this.boxId = status.boxId;
		this.status = status;
		this.workspace = workspace;
		this.execPath = execPath;
	}

	exec(command: string, options?: ExecOptions): Effect.Effect<ExecResult, SandboxError> {
		return this.manager.exec(this.boxId, command, { ...options, cwd: options?.cwd ?? this.execPath });
	}

	release(): Effect.Effect<void> {
		return Effect.promise(async () => {
			if (this.released) return;
			this.released = true;
			await this.manager.release(this.boxId);
		});
	}
}

/** Sandboxes disabled: callers keep using the host workspace. */
export class DisabledSandboxManager implements SandboxManager {
	readonly enabled = false;

	create(): Effect.Effect<SandboxStatus, SandboxError> {
		return Effect.fail(new SandboxError({ message: "Sandboxes are disabled" }));
	}

	acquire(): Effect.Effect<SandboxLease, SandboxError> {
		return Effect.fail(new SandboxError({ message: "Sandboxes are disabled" }));
	}

	status(): Effect.Effect<SandboxStatus | null, SandboxError> {
		return Effect.succeed(null);
	}

	list(): Effect.Effect<SandboxStatus[], SandboxError> {
		return Effect.succeed([]);
	}

	resize(): Effect.Effect<SandboxStatus, SandboxError> {
		return Effect.fail(new SandboxError({ message: "Sandboxes are disabled" }));
	}

	pause(): Effect.Effect<void, SandboxError> {
		return Effect.void;
	}

	resume(): Effect.Effect<void, SandboxError> {
		return Effect.void;
	}

	stop(): Effect.Effect<void, SandboxError> {
		return Effect.void;
	}

	destroy(): Effect.Effect<void, SandboxError> {
		return Effect.void;
	}

	gc(): Effect.Effect<GcResult, SandboxError> {
		return Effect.succeed({ removed: 0, trashed: 0 });
	}

	reconcile(): Effect.Effect<void, SandboxError> {
		return Effect.void;
	}

	shutdown(): Effect.Effect<void, SandboxError> {
		return Effect.void;
	}
}

export class SandboxManagerImpl implements SandboxManager {
	readonly enabled = true;
	private readonly config: SandboxManagerConfig;
	private readonly store: FileSandboxStore;
	private readonly runtime: SandboxRuntime;
	private readonly releaseLock: () => void;
	private readonly resident = new Map<string, Resident>();
	private readonly boxesLock = new Map<string, Mutex>();
	private readonly sessionsLock = new Map<string, Mutex>();
	private readonly manifestLocks = new Map<string, Mutex>();
	private readonly evictionFailures = new Map<string, number>();
	private readonly schedulerLock = new Mutex();
	private readonly queue: PendingAcquire[] = [];
	private sweepTimer: NodeJS.Timeout | null = null;
	private sweeping = false;
	private shuttingDown = false;
	private pumpScheduled = false;
	private queuePositionsScheduled = false;
	private lastGcAt = 0;

	constructor(config: SandboxManagerConfig, runtime?: SandboxRuntime) {
		this.config = config;
		mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
		mkdirSync(config.cacheDir, { recursive: true, mode: 0o700 });
		this.store = new FileSandboxStore(config.dataDir);
		this.releaseLock = acquireDataDirLock(config.dataDir);
		this.runtime = runtime ?? new MicrosandboxRuntime();
		this.sweepTimer = setInterval(() => {
			void this.sweep();
		}, SWEEP_INTERVAL_MS);
		this.sweepTimer.unref();
	}

	create(spec: SandboxSpec): Effect.Effect<SandboxStatus, SandboxError> {
		return Effect.tryPromise({
			try: async () => {
				const boxId = this.nextBoxId();
				const secrets = this.config.secrets();
				const manifest = await this.withBoxLock(boxId, () => this.createManifest(spec, boxId, secrets));
				const status = await this.statusInternal(boxId, manifest);
				if (!status) throw new SandboxError({ message: `Sandbox ${boxId} disappeared after creation` });
				return status;
			},
			catch: (error) => toSandboxError(error, "Could not create sandbox"),
		});
	}

	acquire(spec: SandboxSpec): Effect.Effect<SandboxLease, SandboxError> {
		return Effect.tryPromise({
			try: (signal) => this.acquireInternal(spec, signal),
			catch: (error) => toSandboxError(error, "Could not acquire sandbox"),
		});
	}

	status(boxId: string): Effect.Effect<SandboxStatus | null, SandboxError> {
		return Effect.tryPromise({
			try: () => this.statusInternal(boxId),
			catch: (error) => toSandboxError(error, "Could not inspect sandbox"),
		});
	}

	list(ownerId?: string): Effect.Effect<SandboxStatus[], SandboxError> {
		return Effect.tryPromise({
			try: async () => {
				const statuses: SandboxStatus[] = [];
				for (const manifest of this.store.list()) {
					if (ownerId !== undefined && manifest.ownerId !== ownerId) continue;
					const status = await this.statusInternal(manifest.boxId, manifest);
					if (status) statuses.push(status);
				}
				return statuses.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
			},
			catch: (error) => toSandboxError(error, "Could not list sandboxes"),
		});
	}

	resize(boxId: string, resources: Partial<SandboxResources>): Effect.Effect<SandboxStatus, SandboxError> {
		return Effect.tryPromise({
			try: () => this.withBoxLock(boxId, () => this.resizeInternal(boxId, resources)),
			catch: (error) => toSandboxError(error, "Could not resize sandbox"),
		});
	}

	pause(boxId: string): Effect.Effect<void, SandboxError> {
		return Effect.tryPromise({
			try: () => this.pauseInternal(boxId),
			catch: (error) => toSandboxError(error, "Could not pause sandbox"),
		});
	}

	resume(boxId: string): Effect.Effect<void, SandboxError> {
		return Effect.tryPromise({
			try: () => this.resumeInternal(boxId),
			catch: (error) => toSandboxError(error, "Could not resume sandbox"),
		});
	}

	stop(boxId: string): Effect.Effect<void, SandboxError> {
		return Effect.tryPromise({
			try: () => this.stopInternal(boxId),
			catch: (error) => toSandboxError(error, "Could not stop sandbox"),
		});
	}

	destroy(boxId: string): Effect.Effect<void, SandboxError> {
		return Effect.tryPromise({
			try: () => this.destroyInternal(boxId),
			catch: (error) => toSandboxError(error, "Could not remove sandbox"),
		});
	}

	gc(): Effect.Effect<GcResult, SandboxError> {
		return Effect.tryPromise({
			try: () => this.gcInternal(),
			catch: (error) => toSandboxError(error, "Could not collect sandboxes"),
		});
	}

	reconcile(): Effect.Effect<void, SandboxError> {
		return Effect.tryPromise({
			try: () => this.reconcileInternal(),
			catch: (error) => toSandboxError(error, "Could not reconcile sandboxes"),
		});
	}

	shutdown(): Effect.Effect<void, SandboxError> {
		return Effect.tryPromise({
			try: () => this.shutdownInternal(),
			catch: (error) => toSandboxError(error, "Could not stop sandboxes"),
		});
	}

	exec(boxId: string, command: string, options: ExecOptions = {}): Effect.Effect<ExecResult, SandboxError> {
		return Effect.tryPromise({
			try: async (interruptSignal) => {
				const manifest = this.store.load(boxId);
				if (!manifest) throw new SandboxError({ message: `No sandbox found: ${boxId}` });
				const resident = this.resident.get(boxId);
				if (!resident || resident.state === "paused") {
					throw new SandboxError({ message: `Sandbox ${boxId} is not running` });
				}
				const signal = combineSignals(options.signal, interruptSignal);
				return await this.runtime.exec(manifest.sandboxName, command, {
					cwd: options.cwd ?? "/workspace",
					env: guestEnv(manifest.definition, options.env ?? {}),
					timeoutMs: options.timeoutMs ?? 30_000,
					...(signal ? { signal } : {}),
				});
			},
			catch: (error) => toSandboxError(error, "Command failed"),
		});
	}

	async release(boxId: string): Promise<void> {
		let lastLease = false;
		await this.schedulerLock.run(() => {
			const resident = this.resident.get(boxId);
			if (!resident) return;
			resident.leases = Math.max(0, resident.leases - 1);
			if (resident.leases === 0) {
				resident.state = "ready";
				resident.lastUsedAt = Date.now();
				lastLease = true;
			}
		});
		if (lastLease) {
			await this.updateManifest(boxId, (manifest) => ({
				...manifest,
				state: "ready",
				lastUsedAt: new Date().toISOString(),
			}));
		}
		this.schedulePump();
	}

	private async ensureImage(definition: SandboxDefinition): Promise<string> {
		return await Effect.runPromise(this.config.ensureImage(definition));
	}

	private async acquireInternal(spec: SandboxSpec, interruptSignal: AbortSignal): Promise<SandboxLease> {
		const signal = combineSignals(spec.signal, interruptSignal);
		const key = spec.sessionId ?? `standalone:${createBoxId()}`;
		return await this.withSessionLock(key, async () => {
			if (signal?.aborted) throw new SandboxError({ message: "Sandbox acquisition was cancelled" });
			const bindings = resolveMountBindings(spec);
			const requestedResources = spec.definition.resources;
			const candidate = this.findFreeBox(
				spec.ownerId,
				spec.scope,
				spec.sessionId,
				spec.definition,
				bindings,
				requestedResources,
			);
			const resources = candidate ? candidate.resources : requestedResources;
			const boxId = candidate?.boxId ?? this.nextBoxId();

			const grant = await this.waitForGrant({
				boxId,
				spec: { ...spec, definition: spec.definition, mounts: { ...(spec.mounts ?? {}), ...bindings } },
				requestedDefinition: spec.definition,
				resources,
				ownerId: spec.ownerId,
				scope: spec.scope,
				isNew: candidate === null,
				...(signal ? { signal } : {}),
			});
			if (signal?.aborted) {
				await this.releaseReservation(grant.boxId, grant.removeOnAbort);
				throw new SandboxError({ message: "Sandbox acquisition was cancelled" });
			}

			const grantedBoxId = grant.boxId;
			const secrets = this.config.secrets();
			try {
				let manifest = this.store.load(grantedBoxId);
				if (!manifest) {
					manifest = await this.withBoxLock(grantedBoxId, () =>
						this.createManifest(spec, grantedBoxId, secrets),
					);
				}
				const started = await this.withBoxLock(grantedBoxId, () =>
					this.startBox(manifest as SandboxManifest, secrets, signal),
				);
				if (signal?.aborted) throw new SandboxError({ message: "Sandbox acquisition was cancelled" });
				const status = await this.statusInternal(grantedBoxId, started);
				if (!status) throw new SandboxError({ message: `Sandbox ${grantedBoxId} disappeared during startup` });
				if (signal?.aborted) throw new SandboxError({ message: "Sandbox acquisition was cancelled" });
				const workspace = spec.workspace ?? status.workspace;
				const execPath = spec.execPath ?? "/workspace";
				return new Lease(this, status, workspace, execPath);
			} catch (error) {
				const cancelled = signal?.aborted === true;
				const failed = this.store.load(grantedBoxId);
				if (failed) {
					await this.runtime.stop(failed.sandboxName).catch(() => {});
					await this.updateManifest(grantedBoxId, (current) =>
						cancelled
							? this.stoppedManifest(current)
							: { ...current, state: "error", error: toSandboxError(error).message },
					);
				}
				await this.releaseReservation(grantedBoxId, true);
				if (cancelled) throw new SandboxError({ message: "Sandbox acquisition was cancelled" });
				throw toSandboxError(error, "Could not start sandbox");
			}
		});
	}

	private manifestMatches(
		manifest: SandboxManifest,
		ownerId: string,
		scope: string,
		sessionId: string | undefined,
		definition: SandboxDefinition,
		bindings: Record<string, string>,
		resources: SandboxResources,
	): boolean {
		if (manifest.ownerId !== ownerId || manifest.scope !== scope) return false;
		// Session-owned boxes only ever return to their own session; pooled
		// (standalone) boxes only match callers that did not name a session.
		if (manifest.sessionId !== sessionId) return false;
		if (definitionHash(manifest.definition) !== definitionHash(definition)) return false;
		if (canonicalJson(manifest.mounts) !== canonicalJson(bindings)) return false;
		// A session remote keeps its live resize across runs; only its initial
		// definition resources matter when creating a fresh box.
		if (sessionId === undefined && !sameResources(manifest.resources, resources)) return false;
		return true;
	}

	private findFreeBox(
		ownerId: string,
		scope: string,
		sessionId: string | undefined,
		definition: SandboxDefinition,
		bindings: Record<string, string>,
		resources: SandboxResources,
	): SandboxManifest | null {
		let best: SandboxManifest | null = null;
		for (const manifest of this.store.list()) {
			if (!this.manifestMatches(manifest, ownerId, scope, sessionId, definition, bindings, resources)) continue;
			if (manifest.state === "error") continue;
			const resident = this.resident.get(manifest.boxId);
			if (resident && (resident.leases > 0 || resident.stopping || resident.state === "starting")) continue;
			if (sessionId !== undefined) {
				// A thread has at most one live remote; prefer the most recently
				// used box if an older definition left a second manifest behind.
				if (!best || manifest.lastUsedAt > best.lastUsedAt) best = manifest;
			} else if (!best || manifest.lastUsedAt < best.lastUsedAt) {
				best = manifest;
			}
		}
		return best;
	}

	private async waitForGrant(
		item: Omit<PendingAcquire, "resolve" | "reject" | "timer" | "settled" | "cleanup" | "lastQueuedPosition">,
	): Promise<Grant> {
		return await new Promise<Grant>((resolvePromise, rejectPromise) => {
			const pending: PendingAcquire = {
				...item,
				resolve: resolvePromise,
				reject: rejectPromise,
				timer: null,
				settled: false,
				lastQueuedPosition: null,
				cleanup: () => {},
			};
			const cleanup = (): void => {
				if (pending.timer) clearTimeout(pending.timer);
				pending.timer = null;
				pending.signal?.removeEventListener("abort", onAbort);
			};
			const fail = (error: SandboxError): void => {
				if (pending.settled) return;
				pending.settled = true;
				cleanup();
				const index = this.queue.indexOf(pending);
				if (index >= 0) this.queue.splice(index, 1);
				this.publishQueuePositions();
				this.schedulePump();
				rejectPromise(error);
			};
			const onAbort = (): void => fail(new SandboxError({ message: "Sandbox acquisition was cancelled" }));
			pending.cleanup = cleanup;
			pending.timer = setTimeout(
				() => fail(new SandboxError({ message: "Timed out waiting for sandbox capacity" })),
				this.config.acquireTimeoutMs,
			);
			pending.timer.unref();
			pending.signal?.addEventListener("abort", onAbort, { once: true });
			if (pending.signal?.aborted) {
				fail(new SandboxError({ message: "Sandbox acquisition was cancelled" }));
				return;
			}
			this.queue.push(pending);
			this.publishQueuePositions();
			void this.pump();
		});
	}

	private publishQueuePositions(): void {
		if (this.queuePositionsScheduled) return;
		this.queuePositionsScheduled = true;
		setImmediate(() => {
			this.queuePositionsScheduled = false;
			for (let index = 0; index < this.queue.length; index++) {
				const pending = this.queue[index];
				if (!pending || pending.settled) continue;
				const position = index + 1;
				if (pending.lastQueuedPosition === position) continue;
				pending.lastQueuedPosition = position;
				pending.spec.onQueued?.(position);
			}
		});
	}

	private schedulePump(): void {
		if (this.pumpScheduled) return;
		this.pumpScheduled = true;
		setImmediate(() => {
			this.pumpScheduled = false;
			void this.pump();
		});
	}

	private async pump(): Promise<void> {
		const grants: (Grant & { pending: PendingAcquire })[] = [];
		const evictions: string[] = [];
		await this.schedulerLock.run(() => {
			if (this.shuttingDown) return;
			for (let index = 0; index < this.queue.length;) {
				const pending = this.queue[index];
				if (!pending) break;
				if (pending.settled) {
					this.queue.splice(index, 1);
					continue;
				}
				const exact = this.resident.get(pending.boxId);
				if (exact && !exact.stopping && exact.state !== "starting" && exact.leases === 0) {
					exact.leases = 1;
					exact.state = "busy";
					exact.lastUsedAt = Date.now();
					this.queue.splice(index, 1);
					pending.isNew = false;
					grants.push({ pending, boxId: exact.boxId, isNew: false, removeOnAbort: false });
					continue;
				}
				const bindings = resolveMountBindings(pending.spec);
				const free = this.findFreeResident(
					pending.ownerId,
					pending.scope,
					pending.spec.sessionId,
					pending.boxId,
					pending.requestedDefinition,
					bindings,
					pending.resources,
				);
				if (free) {
					free.leases = 1;
					free.state = "busy";
					free.lastUsedAt = Date.now();
					this.queue.splice(index, 1);
					pending.boxId = free.boxId;
					pending.isNew = false;
					grants.push({ pending, boxId: free.boxId, isNew: false, removeOnAbort: false });
					continue;
				}
				const fresh = exact !== undefined;
				if (!this.canFit(pending.resources)) {
					const victim = this.pickVictim();
					if (victim) {
						victim.stopping = true;
						evictions.push(victim.boxId);
					}
					break;
				}
				if (fresh) {
					pending.boxId = this.nextBoxId();
					pending.isNew = true;
				}
				this.resident.set(pending.boxId, {
					boxId: pending.boxId,
					resources: pending.resources,
					leases: 1,
					state: "starting",
					lastUsedAt: Date.now(),
					pausedAt: null,
					stopping: false,
				});
				this.queue.splice(index, 1);
				grants.push({ pending, boxId: pending.boxId, isNew: pending.isNew, removeOnAbort: true });
			}
		});
		for (const { pending, boxId, isNew, removeOnAbort } of grants) {
			pending.settled = true;
			pending.cleanup();
			pending.resolve({ boxId, isNew, removeOnAbort });
		}
		this.publishQueuePositions();
		for (const boxId of evictions) void this.evict(boxId);
	}

	private findFreeResident(
		ownerId: string,
		scope: string,
		sessionId: string | undefined,
		excludeBoxId: string,
		definition: SandboxDefinition,
		bindings: Record<string, string>,
		resources: SandboxResources,
	): Resident | null {
		for (const resident of this.resident.values()) {
			if (resident.boxId === excludeBoxId) continue;
			if (resident.leases > 0 || resident.stopping || resident.state === "starting") continue;
			const manifest = this.store.load(resident.boxId);
			if (!manifest || manifest.state === "error") continue;
			if (!this.manifestMatches(manifest, ownerId, scope, sessionId, definition, bindings, resources)) continue;
			return resident;
		}
		return null;
	}

	private canFit(resources: SandboxResources): boolean {
		if (this.resident.size >= this.config.maxRunning) return false;
		let cpus = 0;
		let memory = 0;
		for (const resident of this.resident.values()) {
			cpus += resident.resources.cpus;
			memory += resident.resources.memoryMiB + this.config.vmOverheadMiB;
		}
		return (
			cpus + resources.cpus <= this.config.maxCpus &&
			memory + resources.memoryMiB + this.config.vmOverheadMiB <= this.config.maxMemoryMiB
		);
	}

	private pickVictim(excludeBoxId?: string, excluded?: ReadonlySet<string>): Resident | null {
		const now = Date.now();
		let victim: Resident | null = null;
		for (const resident of this.resident.values()) {
			if (resident.boxId === excludeBoxId) continue;
			if (excluded?.has(resident.boxId)) continue;
			if (resident.leases > 0 || resident.stopping) continue;
			const failedAt = this.evictionFailures.get(resident.boxId);
			if (failedAt !== undefined && now - failedAt < EVICTION_RETRY_MS) continue;
			if (!victim) {
				victim = resident;
				continue;
			}
			const residentPaused = resident.state === "paused";
			const victimPaused = victim.state === "paused";
			if (residentPaused !== victimPaused) {
				if (residentPaused) victim = resident;
				continue;
			}
			if (resident.lastUsedAt < victim.lastUsedAt) victim = resident;
		}
		return victim;
	}

	private async evict(boxId: string): Promise<boolean> {
		const manifest = this.store.load(boxId);
		let evicted = false;
		try {
			if (manifest) await this.runtime.stop(manifest.sandboxName);
			if (manifest) await this.updateManifest(boxId, (current) => this.stoppedManifest(current));
			await this.schedulerLock.run(() => {
				this.resident.delete(boxId);
			});
			this.evictionFailures.delete(boxId);
			evicted = true;
			return true;
		} catch (error) {
			this.evictionFailures.set(boxId, Date.now());
			console.warn(`sandbox: could not evict ${boxId}: ${toSandboxError(error).message}`);
			await this.schedulerLock.run(() => {
				const resident = this.resident.get(boxId);
				if (resident) resident.stopping = false;
			});
			return false;
		} finally {
			if (evicted) this.schedulePump();
			else {
				const timer = setTimeout(() => this.schedulePump(), EVICTION_RETRY_MS);
				timer.unref();
			}
		}
	}

	private async releaseReservation(boxId: string, remove: boolean): Promise<void> {
		await this.schedulerLock.run(() => {
			const resident = this.resident.get(boxId);
			if (!resident) return;
			resident.leases = Math.max(0, resident.leases - 1);
			if (remove || (resident.leases === 0 && resident.state === "starting")) {
				this.resident.delete(boxId);
				return;
			}
			if (resident.leases === 0) {
				const manifest = this.store.load(boxId);
				if (resident.pausedAt !== null || manifest?.state === "paused") {
					const pausedAt = manifest?.pausedAt ? Date.parse(manifest.pausedAt) : Number.NaN;
					resident.state = "paused";
					resident.pausedAt = Number.isFinite(pausedAt) ? pausedAt : (resident.pausedAt ?? Date.now());
				} else {
					resident.state = "ready";
					resident.lastUsedAt = Date.now();
				}
			}
		});
		this.schedulePump();
	}

	private async createManifest(
		spec: SandboxSpec,
		boxId: string,
		secrets: readonly SandboxSecret[],
	): Promise<SandboxManifest> {
		const bindings = resolveMountBindings(spec);
		const dir = boxDir(this.config.dataDir, boxId);
		for (const hostPath of Object.values(bindings)) {
			if (hostPath === this.config.dataDir) continue;
			mkdirSync(hostPath, { recursive: true, mode: 0o700 });
		}
		const image = await this.ensureImage(spec.definition);
		let wrote = false;
		try {
			const now = new Date().toISOString();
			const hash = secretHash(secrets);
			const workspacePath = bindings.workspace ?? spec.workspace ?? "";
			const manifest: SandboxManifest = {
				version: MANIFEST_VERSION,
				boxId,
				ownerId: spec.ownerId,
				scope: spec.scope,
				workspacePath,
				...(spec.sessionId ? { sessionId: spec.sessionId } : {}),
				sandboxName: sandboxNameFor(this.config.dataDir, boxId),
				runtime: { kind: this.runtime.kind, version: MICROSANDBOX_VERSION },
				definition: spec.definition,
				resources: { ...spec.definition.resources },
				mounts: bindings,
				image,
				state: "provisioning",
				...(hash !== EMPTY_SECRET_HASH ? { secretHash: hash } : {}),
				createdAt: now,
				lastUsedAt: now,
			};
			this.store.write(manifest);
			wrote = true;
			console.log(`sandbox: created ${boxId} (${spec.definition.name})`);
			return manifest;
		} catch (error) {
			if (!wrote) {
				try {
					rmSync(dir, { recursive: true, force: true });
				} catch {
					// Leave cleanup for a later pass.
				}
			}
			throw error;
		}
	}

	private resolvedRuntimeMounts(manifest: SandboxManifest): Array<{ guestPath: string; hostPath: string }> {
		const mounts: Array<{ guestPath: string; hostPath: string }> = [];
		for (const mount of manifest.definition.mounts ?? []) {
			const hostPath = manifest.mounts[mount.source];
			if (!hostPath) continue;
			mounts.push({ guestPath: mount.target, hostPath });
		}
		return mounts;
	}

	private async startBox(
		initial: SandboxManifest,
		secrets: readonly SandboxSecret[],
		signal?: AbortSignal,
	): Promise<SandboxManifest> {
		const checkAborted = (): void => {
			if (signal?.aborted) throw new SandboxError({ message: "Sandbox start was cancelled" });
		};
		checkAborted();
		let manifest = initial;
		const hash = secretHash(secrets);
		if ((manifest.secretHash ?? EMPTY_SECRET_HASH) !== hash) {
			await this.runtime.destroy(manifest.sandboxName).catch(() => {});
			const remaining = await this.runtime.status(manifest.sandboxName).catch(() => "absent" as const);
			if (remaining !== "absent") {
				throw new SandboxError({
					message: `Could not recreate sandbox ${manifest.boxId} to apply updated credentials`,
				});
			}
			const refreshed = await this.updateManifest(manifest.boxId, (current) => {
				const next = { ...current };
				if (hash === EMPTY_SECRET_HASH) delete next.secretHash;
				else next.secretHash = hash;
				return next;
			});
			if (!refreshed) throw new SandboxError({ message: `Sandbox ${manifest.boxId} disappeared during startup` });
			manifest = refreshed;
		}
		for (const hostPath of Object.values(manifest.mounts)) {
			mkdirSync(hostPath, { recursive: true, mode: 0o700 });
		}
		checkAborted();
		const before = await this.runtime.status(manifest.sandboxName);
		checkAborted();
		if (before === "paused") {
			await this.runtime.resume(manifest.sandboxName);
			checkAborted();
		} else {
			const needsStart = before !== "running" && before !== "starting" && before !== "draining";
			if (before === "absent") {
				try {
					await this.runtime.create({
						name: manifest.sandboxName,
						image: manifest.image,
						resources: manifest.resources,
						env: guestEnv(manifest.definition),
						mounts: this.resolvedRuntimeMounts(manifest),
						labels: this.labels(manifest.boxId),
						secrets,
						maxCpus: this.config.maxCpus,
						maxMemoryMiB: this.config.maxMemoryMiB,
					});
					checkAborted();
				} catch (error) {
					const current = await this.runtime.status(manifest.sandboxName).catch(() => "absent" as const);
					if (current !== "absent") {
						await this.runtime.start(manifest.sandboxName);
						checkAborted();
					} else {
						await this.markBoxError(manifest.boxId, toSandboxError(error).message);
						throw error;
					}
				}
			} else if (needsStart) {
				try {
					await this.runtime.start(manifest.sandboxName);
					checkAborted();
				} catch (error) {
					if (before === "crashed") {
						await this.runtime.destroy(manifest.sandboxName).catch(() => {});
						await this.runtime.create({
							name: manifest.sandboxName,
							image: manifest.image,
							resources: manifest.resources,
							env: guestEnv(manifest.definition),
							mounts: this.resolvedRuntimeMounts(manifest),
							labels: this.labels(manifest.boxId),
							secrets,
							maxCpus: this.config.maxCpus,
							maxMemoryMiB: this.config.maxMemoryMiB,
						});
						checkAborted();
					} else {
						await this.markBoxError(manifest.boxId, toSandboxError(error).message);
						throw error;
					}
				}
			}
		}

		checkAborted();
		const busy = await this.updateManifest(manifest.boxId, (current) => {
			const next = this.withState(current, "busy");
			delete next.pausedAt;
			return next;
		});
		if (!busy) throw new SandboxError({ message: `Sandbox ${manifest.boxId} disappeared during startup` });
		await this.schedulerLock.run(() => {
			const resident = this.resident.get(manifest.boxId);
			if (resident) {
				resident.state = "busy";
				resident.pausedAt = null;
				resident.stopping = false;
				resident.lastUsedAt = Date.now();
			}
		});
		return busy;
	}

	private async statusInternal(boxId: string, known?: SandboxManifest): Promise<SandboxStatus | null> {
		const manifest = known ?? this.store.load(boxId);
		if (!manifest) return null;
		const resident = this.resident.get(boxId);
		let runtimeStatus: RuntimeStatus = "absent";
		if (!resident && manifest.state !== "stopped" && manifest.state !== "provisioning") {
			try {
				runtimeStatus = await this.runtime.status(manifest.sandboxName);
			} catch {
				runtimeStatus = manifest.state === "error" ? "crashed" : "absent";
			}
		}
		let state: SandboxState;
		if (resident) {
			if (resident.state === "paused") state = "paused";
			else if (resident.leases > 0) state = "busy";
			else if (resident.state === "starting") state = "starting";
			else state = "ready";
		} else {
			state = this.mapRuntimeState(manifest, runtimeStatus);
		}
		const status = this.statusFromManifest(manifest, state);
		return { ...status, capacity: this.capacity() };
	}

	private capacity(): NonNullable<SandboxStatus["capacity"]> {
		let usedCpus = 0;
		let usedMemoryMiB = 0;
		for (const resident of this.resident.values()) {
			usedCpus += resident.resources.cpus;
			usedMemoryMiB += resident.resources.memoryMiB + this.config.vmOverheadMiB;
		}
		return {
			maxRunning: this.config.maxRunning,
			running: this.resident.size,
			queued: this.queue.length,
			maxCpus: this.config.maxCpus,
			usedCpus,
			maxMemoryMiB: this.config.maxMemoryMiB,
			usedMemoryMiB,
		};
	}

	private mapRuntimeState(manifest: SandboxManifest, status: RuntimeStatus): SandboxState {
		switch (status) {
			case "running":
			case "starting":
			case "draining":
				return "ready";
			case "paused":
				return "paused";
			case "crashed":
				return "error";
			case "created":
			case "stopped":
			case "absent":
				return manifest.state === "error" ? "error" : "stopped";
		}
	}

	private statusFromManifest(manifest: SandboxManifest, state: SandboxState): SandboxStatus {
		return {
			boxId: manifest.boxId,
			ownerId: manifest.ownerId,
			scope: manifest.scope,
			workspace: manifest.workspacePath,
			...(manifest.sessionId ? { sessionId: manifest.sessionId } : {}),
			state,
			definition: manifest.definition,
			resources: manifest.resources,
			image: manifest.image,
			createdAt: manifest.createdAt,
			lastUsedAt: manifest.lastUsedAt,
			...(manifest.pausedAt ? { pausedAt: manifest.pausedAt } : {}),
			...(manifest.error ? { error: manifest.error } : {}),
		};
	}

	private async pauseInternal(boxId: string): Promise<void> {
		const manifest = this.requireManifest(boxId);
		const resident = this.resident.get(boxId);
		if (!resident) return;
		await this.schedulerLock.run(() => {
			if (resident.leases > 0) throw new SandboxError({ message: "Cannot pause a sandbox while it is in use" });
			resident.stopping = true;
		});
		try {
			await this.runtime.pause(manifest.sandboxName);
			await this.schedulerLock.run(() => {
				resident.state = "paused";
				resident.pausedAt = Date.now();
				resident.stopping = false;
			});
			const pausedAt = new Date().toISOString();
			await this.updateManifest(boxId, (current) => ({
				...current,
				state: "paused",
				pausedAt,
			}));
		} catch (error) {
			console.warn(`sandbox: pause failed for ${boxId}; stopping instead: ${toSandboxError(error).message}`);
			await this.stopResident(boxId, resident);
		} finally {
			this.schedulePump();
		}
	}

	private async resumeInternal(boxId: string): Promise<void> {
		const manifest = this.requireManifest(boxId);
		const resident = this.resident.get(boxId);
		if (!resident || resident.state !== "paused") {
			throw new SandboxError({ message: "Sandbox is not paused" });
		}
		await this.schedulerLock.run(() => {
			resident.stopping = true;
		});
		try {
			await this.runtime.resume(manifest.sandboxName);
			await this.schedulerLock.run(() => {
				resident.state = "ready";
				resident.pausedAt = null;
				resident.stopping = false;
				resident.lastUsedAt = Date.now();
			});
			await this.updateManifest(boxId, (current) => {
				const ready = { ...current, state: "ready" as const, lastUsedAt: new Date().toISOString() };
				delete ready.pausedAt;
				return ready;
			});
		} catch (error) {
			await this.schedulerLock.run(() => {
				resident.stopping = false;
			});
			throw error;
		} finally {
			this.schedulePump();
		}
	}

	private async stopInternal(boxId: string): Promise<void> {
		const manifest = this.store.load(boxId);
		if (!manifest) return;
		const resident = this.resident.get(boxId);
		if (!resident) {
			try {
				await this.runtime.stop(manifest.sandboxName);
			} catch (error) {
				throw toSandboxError(error, `Could not stop sandbox ${boxId}`);
			}
			await this.updateManifest(boxId, (current) => this.stoppedManifest(current));
			this.evictionFailures.delete(boxId);
			return;
		}
		await this.schedulerLock.run(() => {
			if (resident.leases > 0) throw new SandboxError({ message: "Cannot stop a sandbox while it is in use" });
			resident.stopping = true;
		});
		await this.stopResident(boxId, resident);
	}

	private async stopResident(boxId: string, resident: Resident): Promise<void> {
		const manifest = this.store.load(boxId);
		try {
			if (manifest) await this.runtime.stop(manifest.sandboxName);
			if (manifest) await this.updateManifest(boxId, (current) => this.stoppedManifest(current));
			await this.schedulerLock.run(() => {
				this.resident.delete(boxId);
			});
			this.evictionFailures.delete(boxId);
		} catch (error) {
			await this.schedulerLock.run(() => {
				resident.stopping = false;
			});
			throw error;
		} finally {
			this.schedulePump();
		}
	}

	private async destroyInternal(boxId: string): Promise<void> {
		const manifest = this.store.load(boxId);
		if (!manifest) return;
		const resident = this.resident.get(boxId);
		if (resident) {
			await this.schedulerLock.run(() => {
				if (resident.leases > 0)
					throw new SandboxError({ message: "Cannot remove a sandbox while it is in use" });
				resident.stopping = true;
			});
		}
		try {
			await this.runtime.destroy(manifest.sandboxName);
			await this.withManifestLock(boxId, () => {
				const current = this.store.load(boxId);
				if (!current) return;
				this.store.trash(current);
			});
			await this.schedulerLock.run(() => {
				this.resident.delete(boxId);
			});
			this.evictionFailures.delete(boxId);
		} catch (error) {
			if (resident) {
				await this.schedulerLock.run(() => {
					resident.stopping = false;
				});
			}
			throw error;
		} finally {
			this.schedulePump();
		}
	}

	private async resizeInternal(boxId: string, request: Partial<SandboxResources>): Promise<SandboxStatus> {
		const manifest = this.requireManifest(boxId);
		const nextCpus = request.cpus ?? manifest.resources.cpus;
		const nextMemory = request.memoryMiB ?? manifest.resources.memoryMiB;
		const nextDisk = Math.max(
			manifest.resources.rootDiskMiB,
			request.rootDiskMiB ?? manifest.resources.rootDiskMiB,
		);
		if (!Number.isInteger(nextCpus) || nextCpus <= 0) {
			throw new SandboxError({ message: "cpus must be a positive integer" });
		}
		if (!Number.isInteger(nextMemory) || nextMemory <= 0) {
			throw new SandboxError({ message: "memoryMiB must be a positive integer" });
		}
		if (!Number.isInteger(nextDisk) || nextDisk <= 0) {
			throw new SandboxError({ message: "rootDiskMiB must be a positive integer" });
		}
		if (nextCpus > this.config.maxCpus || nextMemory > this.config.maxMemoryMiB) {
			throw new SandboxError({
				message: `Requested resources exceed the server limit (${this.config.maxCpus} vCPU, ${this.config.maxMemoryMiB} MiB)`,
			});
		}
		const resources: SandboxResources = { cpus: nextCpus, memoryMiB: nextMemory, rootDiskMiB: nextDisk };
		const resident = this.resident.get(boxId);
		if (!resident) {
			const updated = await this.updateManifest(boxId, (current) => ({ ...current, resources }));
			if (!updated) throw new SandboxError({ message: `Sandbox ${boxId} disappeared` });
			const status = await this.statusInternal(boxId, updated);
			if (!status) throw new SandboxError({ message: `Sandbox ${boxId} disappeared` });
			return status;
		}
		if (resident.state === "paused") throw new SandboxError({ message: "Resume the sandbox before resizing it" });
		if (resident.state === "starting") throw new SandboxError({ message: "The sandbox is still starting" });
		if (
			resident.resources.cpus === resources.cpus &&
			resident.resources.memoryMiB === resources.memoryMiB &&
			manifest.resources.rootDiskMiB === resources.rootDiskMiB
		) {
			const updated = await this.updateManifest(boxId, (current) => ({
				...current,
				resources,
				lastUsedAt: new Date().toISOString(),
			}));
			if (!updated) throw new SandboxError({ message: `Sandbox ${boxId} disappeared` });
			const status = await this.statusInternal(boxId, updated);
			if (!status) throw new SandboxError({ message: `Sandbox ${boxId} disappeared` });
			return status;
		}

		const deltaCpus = resources.cpus - resident.resources.cpus;
		const deltaMemory = resources.memoryMiB - resident.resources.memoryMiB;
		let reserved = false;
		if (deltaCpus > 0 || deltaMemory > 0) {
			const attempted = new Set<string>();
			while (!reserved) {
				await this.schedulerLock.run(() => {
					let cpus = 0;
					let memory = 0;
					for (const entry of this.resident.values()) {
						cpus += entry.resources.cpus;
						memory += entry.resources.memoryMiB + this.config.vmOverheadMiB;
					}
					if (
						cpus + Math.max(0, deltaCpus) <= this.config.maxCpus &&
						memory + Math.max(0, deltaMemory) <= this.config.maxMemoryMiB
					) {
						resident.resources = resources;
						reserved = true;
					}
				});
				if (reserved) break;
				const victim = await this.pickAndEvictVictim(boxId, attempted);
				if (!victim) {
					throw new SandboxError({
						message: `Not enough sandbox capacity for ${resources.cpus} vCPU / ${resources.memoryMiB} MiB; stop or shrink another sandbox first`,
					});
				}
			}
		} else {
			await this.schedulerLock.run(() => {
				resident.resources = resources;
			});
		}

		try {
			const result = await this.runtime.modify(manifest.sandboxName, {
				cpus: resources.cpus,
				memoryMiB: resources.memoryMiB,
				...(resources.rootDiskMiB > manifest.resources.rootDiskMiB
					? { rootDiskMiB: resources.rootDiskMiB }
					: {}),
			});
			this.assertResizeApplied(result);
			const updated = await this.updateManifest(boxId, (current) => ({
				...current,
				resources,
				lastUsedAt: new Date().toISOString(),
			}));
			if (!updated) throw new SandboxError({ message: `Sandbox ${boxId} disappeared` });
			await this.schedulerLock.run(() => {
				resident.resources = resources;
			});
			const status = await this.statusInternal(boxId, updated);
			if (!status) throw new SandboxError({ message: `Sandbox ${boxId} disappeared` });
			return status;
		} catch (error) {
			await this.schedulerLock.run(() => {
				resident.resources = { ...manifest.resources };
			});
			throw error;
		}
	}

	private assertResizeApplied(result: RuntimeResizeResult): void {
		const failed = result.resizeStatus.find(
			(status) => status.state === "failed" || status.state === "guest-refused",
		);
		if (failed) {
			throw new SandboxError({
				message: `Could not resize ${failed.resource} to ${failed.requested}: ${failed.state}`,
			});
		}
		if (!result.applied && result.resizeStatus.length > 0) {
			throw new SandboxError({ message: `Sandbox resize was not applied (status: ${result.status})` });
		}
	}

	private async pickAndEvictVictim(
		excludeBoxId?: string,
		attempted: Set<string> = new Set(),
	): Promise<string | null> {
		for (;;) {
			const victim = await this.schedulerLock.run(() => {
				const selected = this.pickVictim(excludeBoxId, attempted);
				if (selected) selected.stopping = true;
				return selected;
			});
			if (!victim) return null;
			if (await this.evict(victim.boxId)) return victim.boxId;
			attempted.add(victim.boxId);
		}
	}

	private async gcInternal(): Promise<GcResult> {
		const trashed = await this.collectExpiredInternal();
		const removed = this.store.removeTrash(TRASH_TTL_MS);
		return { removed, trashed };
	}

	private async collectExpiredInternal(): Promise<number> {
		if (this.config.retentionMs <= 0) return 0;
		const cutoff = Date.now() - this.config.retentionMs;
		let trashed = 0;
		for (const manifest of this.store.list()) {
			try {
				const removed = await this.withBoxLock(manifest.boxId, async () => {
					const resident = this.resident.get(manifest.boxId);
					if (resident && (resident.leases > 0 || resident.stopping)) return false;
					const current = this.store.load(manifest.boxId);
					if (!current) return false;
					const lastUsed = Date.parse(current.lastUsedAt);
					if (!Number.isFinite(lastUsed) || lastUsed > cutoff) return false;
					if (resident) await this.stopInternal(manifest.boxId);
					await this.destroyInternal(manifest.boxId);
					return true;
				});
				if (removed) trashed += 1;
			} catch (error) {
				console.warn(`sandbox: could not collect ${manifest.boxId}: ${toSandboxError(error).message}`);
			}
		}
		return trashed;
	}

	private async reconcileInternal(): Promise<void> {
		const failedStops = new Set<string>();
		let listed = false;
		try {
			const boxes = await this.runtime.list(this.labelsForList());
			listed = true;
			for (const box of boxes) {
				if (box.status === "stopped" || box.status === "absent" || box.status === "crashed") continue;
				try {
					await this.runtime.stop(box.name);
				} catch (error) {
					failedStops.add(box.name);
					console.warn(
						`sandbox: could not stop ${box.name} during reconcile: ${toSandboxError(error).message}`,
					);
				}
			}
		} catch (error) {
			console.warn(`sandbox: reconcile could not list sandboxes: ${toSandboxError(error).message}`);
		}
		await this.schedulerLock.run(() => {
			this.resident.clear();
		});
		this.evictionFailures.clear();
		if (listed) {
			for (const manifest of this.store.list()) {
				if (manifest.state === "error") continue;
				if (failedStops.has(manifest.sandboxName)) {
					await this.updateManifest(manifest.boxId, (current) => this.withState(current, "ready"));
					continue;
				}
				await this.updateManifest(manifest.boxId, (current) => this.stoppedManifest(current));
			}
		}
		this.schedulePump();
	}

	private async shutdownInternal(): Promise<void> {
		if (this.shuttingDown) return;
		this.shuttingDown = true;
		if (this.sweepTimer) clearInterval(this.sweepTimer);
		this.sweepTimer = null;
		for (const boxId of [...this.resident.keys()]) {
			const manifest = this.store.load(boxId);
			try {
				if (manifest) await this.runtime.stop(manifest.sandboxName);
				if (manifest) await this.updateManifest(boxId, (current) => this.stoppedManifest(current));
			} catch (error) {
				console.warn(`sandbox: could not stop ${boxId}: ${toSandboxError(error).message}`);
			}
			await this.schedulerLock.run(() => {
				this.resident.delete(boxId);
			});
		}
		this.releaseLock();
	}

	private async sweep(): Promise<void> {
		if (this.sweeping || this.shuttingDown) return;
		this.sweeping = true;
		try {
			const now = Date.now();
			const toPause: string[] = [];
			const toStop: string[] = [];
			await this.schedulerLock.run(() => {
				for (const [boxId, resident] of this.resident) {
					if (resident.leases > 0 || resident.stopping) continue;
					if (resident.state === "ready") {
						if (this.config.stopMs > 0 && now - resident.lastUsedAt >= this.config.stopMs)
							toStop.push(boxId);
						else if (this.config.pauseMs > 0 && now - resident.lastUsedAt >= this.config.pauseMs)
							toPause.push(boxId);
					} else if (resident.state === "paused" && resident.pausedAt !== null) {
						if (this.config.stopMs > 0 && now - resident.pausedAt >= this.config.stopMs) toStop.push(boxId);
					}
				}
			});
			for (const boxId of toPause) {
				try {
					await this.pauseInternal(boxId);
				} catch (error) {
					console.warn(`sandbox: idle pause failed for ${boxId}: ${toSandboxError(error).message}`);
				}
			}
			for (const boxId of toStop) {
				try {
					await this.stopInternal(boxId);
				} catch (error) {
					console.warn(`sandbox: idle stop failed for ${boxId}: ${toSandboxError(error).message}`);
				}
			}
			if (now - this.lastGcAt >= GC_INTERVAL_MS) {
				this.lastGcAt = now;
				try {
					const trashed = await this.collectExpiredInternal();
					const removed = this.store.removeTrash(TRASH_TTL_MS);
					if (trashed > 0 || removed > 0) {
						console.log(`sandbox GC: trashed ${trashed}, removed ${removed} expired sandbox(es).`);
					}
				} catch (error) {
					console.warn(`sandbox: periodic GC failed: ${toSandboxError(error).message}`);
				}
			}
		} finally {
			this.sweeping = false;
		}
	}

	private nextBoxId(): string {
		for (;;) {
			const boxId = createBoxId();
			if (
				!this.store.load(boxId) &&
				!this.resident.has(boxId) &&
				!existsSync(boxDir(this.config.dataDir, boxId))
			) {
				return boxId;
			}
		}
	}

	private requireManifest(boxId: string): SandboxManifest {
		const manifest = this.store.load(boxId);
		if (!manifest) throw new SandboxError({ message: `No sandbox found: ${boxId}` });
		return manifest;
	}

	private withManifestLock<T>(boxId: string, fn: () => T): Promise<T> {
		let mutex = this.manifestLocks.get(boxId);
		if (!mutex) {
			mutex = new Mutex();
			this.manifestLocks.set(boxId, mutex);
		}
		return mutex.run(fn);
	}

	private async updateManifest(
		boxId: string,
		mutate: (manifest: SandboxManifest) => SandboxManifest | null,
	): Promise<SandboxManifest | null> {
		return await this.withManifestLock(boxId, () => {
			const current = this.store.load(boxId);
			if (!current) return null;
			const next = mutate(current);
			if (!next) return current;
			this.store.write(next);
			return next;
		});
	}

	private async markBoxError(boxId: string, message: string): Promise<void> {
		await this.updateManifest(boxId, (current) => this.withState(current, "error", message));
	}

	private withBoxLock<T>(boxId: string, fn: () => Promise<T>): Promise<T> {
		let mutex = this.boxesLock.get(boxId);
		if (!mutex) {
			mutex = new Mutex();
			this.boxesLock.set(boxId, mutex);
		}
		return mutex.run(fn);
	}

	private withSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
		let mutex = this.sessionsLock.get(sessionId);
		if (!mutex) {
			mutex = new Mutex();
			this.sessionsLock.set(sessionId, mutex);
		}
		return mutex.run(fn);
	}

	private labels(boxId: string): Record<string, string> {
		return {
			"vvtxn.box": boxId,
			"vvtxn.dataDir": dataDirHash(this.config.dataDir),
		};
	}

	private labelsForList(): Record<string, string> {
		return { "sandbox.dataDir": dataDirHash(this.config.dataDir) };
	}

	private stoppedManifest(manifest: SandboxManifest): SandboxManifest {
		const next = {
			...manifest,
			state: "stopped" as const,
			lastUsedAt: new Date().toISOString(),
		};
		delete next.pausedAt;
		return next;
	}

	private withState(manifest: SandboxManifest, state: SandboxState, error?: string): SandboxManifest {
		const next: SandboxManifest = {
			...manifest,
			state,
			lastUsedAt: new Date().toISOString(),
		};
		if (state !== "paused") delete next.pausedAt;
		if (error) next.error = error;
		else delete next.error;
		return next;
	}
}

export function createSandboxManager(config: SandboxManagerConfig, runtime?: SandboxRuntime): SandboxManager {
	return new SandboxManagerImpl(config, runtime);
}
