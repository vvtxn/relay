import { existsSync, mkdirSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import { Effect } from "effect";
import { boxExecEnv } from "./env.ts";
import { BoxError, toBoxError } from "./errors.ts";
import { FileBoxStore, MANIFEST_VERSION, type BoxManifest } from "./manifest.ts";
import { MicrosandboxRuntime } from "./microsandbox.ts";
import { acquireDataDirLock, boxDir, createBoxId, dataDirHash, sandboxNameFor } from "./paths.ts";
import { isPreparedBoxImage, PREPARED_BOX_IMAGE } from "./images.ts";
import { clampBoxSettings, profileRank, profileResources } from "./profiles.ts";
import { cleanupTempWorkspaces } from "./workspace.ts";
import { projectWorkspaceRoot } from "./workspaces.ts";
import type {
	BoxLease,
	BoxManager,
	BoxManagerConfig,
	BoxProfile,
	BoxRuntime,
	BoxSecret,
	BoxSettings,
	BoxSpec,
	BoxState,
	BoxStatus,
	ExecOptions,
	ExecResult,
	GcResult,
	RuntimeResizeResult,
	RuntimeStatus,
} from "./types.ts";

const SWEEP_INTERVAL_MS = 30_000;
const GC_INTERVAL_MS = 5 * 60_000;
const EVICTION_RETRY_MS = 30_000;
const TRASH_TTL_MS = 7 * 24 * 60 * 60_000;
const MICROSANDBOX_VERSION = "0.7.8";

interface BoxResources {
	cpus: number;
	memoryMiB: number;
}

interface Resident {
	boxId: string;
	resources: BoxResources;
	leases: number;
	state: "starting" | "ready" | "busy" | "paused";
	lastUsedAt: number;
	pausedAt: number | null;
	stopping: boolean;
}

interface Grant {
	boxId: string;
	isNew: boolean;
	/** True when the grant created the resident entry, so an abort must drop the reservation. */
	removeOnAbort: boolean;
}

function sameEnv(left: Record<string, string> | undefined, right: Record<string, string> | undefined): boolean {
	const a = left ?? {};
	const b = right ?? {};
	const keys = Object.keys(a);
	if (keys.length !== Object.keys(b).length) return false;
	return keys.every((key) => b[key] === a[key]);
}

/** Fingerprint runtime secrets so a credential change recreates stale VMs. */
function secretHash(secrets: readonly { envVar: string; value: string; allowedHosts: string[] }[]): string {
	return createHash("sha256").update(JSON.stringify(secrets)).digest("hex");
}

const EMPTY_SECRET_HASH = secretHash([]);

interface PendingAcquire {
	boxId: string;
	spec: BoxSpec;
	/** Normalized project settings, used when the candidate is taken and a fresh worker is needed. */
	requestedSettings: BoxSettings;
	resources: BoxResources;
	ownerId: string;
	projectCwd: string;
	isNew: boolean;
	signal?: AbortSignal;
	lastQueuedPosition: number | null;
	resolve: (grant: Grant) => void;
	reject: (error: BoxError) => void;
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

class Lease implements BoxLease {
	private released = false;
	private readonly manager: BoxManagerImpl;
	readonly boxId: string;
	readonly status: BoxStatus;
	readonly workspace: string;
	readonly execPath: string;

	constructor(manager: BoxManagerImpl, status: BoxStatus, workspace: string, execPath: string) {
		this.manager = manager;
		this.boxId = status.boxId;
		this.status = status;
		this.workspace = workspace;
		this.execPath = execPath;
	}

	exec(command: string, options?: ExecOptions): Effect.Effect<ExecResult, BoxError> {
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

/** Boxes are disabled: runs keep using the host workspace. */
export class DisabledBoxManager implements BoxManager {
	readonly enabled = false;

	create(): Effect.Effect<BoxStatus, BoxError> {
		return Effect.fail(new BoxError({ message: "Boxes are disabled (set RELAY_BOX=1 to enable)" }));
	}

	acquire(): Effect.Effect<BoxLease, BoxError> {
		return Effect.fail(new BoxError({ message: "Boxes are disabled (set RELAY_BOX=1 to enable)" }));
	}

	status(): Effect.Effect<BoxStatus | null, BoxError> {
		return Effect.succeed(null);
	}

	list(_ownerId?: string): Effect.Effect<BoxStatus[], BoxError> {
		return Effect.succeed([]);
	}

	resize(): Effect.Effect<BoxStatus, BoxError> {
		return Effect.fail(new BoxError({ message: "Boxes are disabled (set RELAY_BOX=1 to enable)" }));
	}

	pause(): Effect.Effect<void, BoxError> {
		return Effect.void;
	}

	resume(): Effect.Effect<void, BoxError> {
		return Effect.void;
	}

	stop(): Effect.Effect<void, BoxError> {
		return Effect.void;
	}

	destroy(): Effect.Effect<void, BoxError> {
		return Effect.void;
	}

	resolveImage(): Effect.Effect<string, BoxError> {
		return Effect.fail(new BoxError({ message: "Boxes are disabled (set RELAY_BOX=1 to enable)" }));
	}

	gc(): Effect.Effect<GcResult, BoxError> {
		return Effect.succeed({ removed: 0, trashed: 0 });
	}

	reconcile(): Effect.Effect<void, BoxError> {
		return Effect.void;
	}

	shutdown(): Effect.Effect<void, BoxError> {
		return Effect.void;
	}
}

export class BoxManagerImpl implements BoxManager {
	readonly enabled = true;
	private readonly config: BoxManagerConfig;
	private readonly store: FileBoxStore;
	private readonly runtime: BoxRuntime;
	private readonly releaseLock: () => void;
	/** Resident VMs (starting, ready, busy, or paused); these consume budget. */
	private readonly resident = new Map<string, Resident>();
	private readonly boxesLock = new Map<string, Mutex>();
	private readonly sessionsLock = new Map<string, Mutex>();
	private readonly manifestLocks = new Map<string, Mutex>();
	/** Last failed eviction per box; used to avoid retrying the same victim in a tight loop. */
	private readonly evictionFailures = new Map<string, number>();
	private readonly schedulerLock = new Mutex();
	private readonly queue: PendingAcquire[] = [];
	private sweepTimer: NodeJS.Timeout | null = null;
	private sweeping = false;
	private shuttingDown = false;
	private pumpScheduled = false;
	private queuePositionsScheduled = false;
	private imageFallbackWarned = false;
	private lastGcAt = 0;

	constructor(config: BoxManagerConfig, runtime?: BoxRuntime) {
		this.config = config;
		mkdirSync(config.cacheDir, { recursive: true, mode: 0o700 });
		this.store = new FileBoxStore(config.dataDir);
		this.releaseLock = acquireDataDirLock(config.dataDir);
		this.runtime = runtime ?? new MicrosandboxRuntime(config.cacheDir);
		this.sweepTimer = setInterval(() => {
			void this.sweep();
		}, SWEEP_INTERVAL_MS);
		this.sweepTimer.unref();
	}

	create(spec: BoxSpec): Effect.Effect<BoxStatus, BoxError> {
		return Effect.tryPromise({
			try: async () => {
				const boxId = this.nextBoxId();
				const normalized: BoxSpec = { ...spec, settings: this.normalizeSettings(spec.settings) };
				const secrets = this.config.secrets();
				const manifest = await this.withBoxLock(boxId, () => this.createManifest(normalized, boxId, secrets));
				const status = await this.statusInternal(boxId, manifest);
				if (!status) throw new BoxError({ message: `Box ${boxId} disappeared after creation` });
				return status;
			},
			catch: (error) => toBoxError(error, "Could not create box"),
		});
	}

	acquire(spec: BoxSpec): Effect.Effect<BoxLease, BoxError> {
		return Effect.tryPromise({
			try: (signal) => this.acquireInternal(spec, signal),
			catch: (error) => toBoxError(error, "Could not acquire box"),
		});
	}

	status(boxId: string): Effect.Effect<BoxStatus | null, BoxError> {
		return Effect.tryPromise({
			try: () => this.statusInternal(boxId),
			catch: (error) => toBoxError(error, "Could not inspect box"),
		});
	}

	list(ownerId?: string): Effect.Effect<BoxStatus[], BoxError> {
		return Effect.tryPromise({
			try: async () => {
				const statuses: BoxStatus[] = [];
				for (const manifest of this.store.list()) {
					if (ownerId !== undefined && manifest.ownerId !== ownerId) continue;
					const status = await this.statusInternal(manifest.boxId, manifest);
					if (status) statuses.push(status);
				}
				return statuses.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
			},
			catch: (error) => toBoxError(error, "Could not list boxes"),
		});
	}

	resize(boxId: string, profile: BoxProfile): Effect.Effect<BoxStatus, BoxError> {
		return Effect.tryPromise({
			try: () => this.withBoxLock(boxId, () => this.resizeInternal(boxId, profile)),
			catch: (error) => toBoxError(error, "Could not resize box"),
		});
	}

	pause(boxId: string): Effect.Effect<void, BoxError> {
		return Effect.tryPromise({
			try: () => this.pauseInternal(boxId),
			catch: (error) => toBoxError(error, "Could not pause box"),
		});
	}

	resume(boxId: string): Effect.Effect<void, BoxError> {
		return Effect.tryPromise({
			try: () => this.resumeInternal(boxId),
			catch: (error) => toBoxError(error, "Could not resume box"),
		});
	}

	stop(boxId: string): Effect.Effect<void, BoxError> {
		return Effect.tryPromise({
			try: () => this.stopInternal(boxId),
			catch: (error) => toBoxError(error, "Could not stop box"),
		});
	}

	destroy(boxId: string): Effect.Effect<void, BoxError> {
		return Effect.tryPromise({
			try: () => this.destroyInternal(boxId),
			catch: (error) => toBoxError(error, "Could not remove box"),
		});
	}

	gc(): Effect.Effect<GcResult, BoxError> {
		return Effect.tryPromise({
			try: () => this.gcInternal(),
			catch: (error) => toBoxError(error, "Could not collect boxes"),
		});
	}

	reconcile(): Effect.Effect<void, BoxError> {
		return Effect.tryPromise({
			try: () => this.reconcileInternal(),
			catch: (error) => toBoxError(error, "Could not reconcile boxes"),
		});
	}

	shutdown(): Effect.Effect<void, BoxError> {
		return Effect.tryPromise({
			try: () => this.shutdownInternal(),
			catch: (error) => toBoxError(error, "Could not stop boxes"),
		});
	}

	exec(boxId: string, command: string, options: ExecOptions = {}): Effect.Effect<ExecResult, BoxError> {
		return Effect.tryPromise({
			try: async (interruptSignal) => {
				const manifest = this.store.load(boxId);
				if (!manifest) throw new BoxError({ message: `No box found: ${boxId}` });
				const resident = this.resident.get(boxId);
				if (!resident || resident.state === "paused") {
					throw new BoxError({ message: `Box ${boxId} is not running` });
				}
				const signal = combineSignals(options.signal, interruptSignal);
				return await this.runtime.exec(manifest.sandboxName, command, {
					cwd: options.cwd ?? "/workspace",
					env: boxExecEnv(manifest.settings, options.env),
					timeoutMs: options.timeoutMs ?? 30_000,
					...(signal ? { signal } : {}),
				});
			},
			catch: (error) => toBoxError(error, "Command failed"),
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

	private async acquireInternal(spec: BoxSpec, interruptSignal: AbortSignal): Promise<BoxLease> {
		const signal = combineSignals(spec.signal, interruptSignal);
		const key = spec.sessionId ?? `standalone:${createBoxId()}`;
		return await this.withSessionLock(key, async () => {
			if (signal?.aborted) throw new BoxError({ message: "Box acquisition was cancelled" });
			let requestedSettings = this.normalizeSettings(spec.settings);
			if (requestedSettings.image === "auto") {
				requestedSettings = { ...requestedSettings, image: await this.resolveImageValue() };
			}
			const candidate = this.findFreeBox(spec.ownerId, spec.projectCwd, requestedSettings);
			// A resident box is already consuming its configured resources, so
			// reserve what is actually running. A stopped/new box uses the
			// settings clamped to the current server ceiling.
			const settings =
				candidate && this.resident.has(candidate.boxId)
					? candidate.settings
					: this.normalizeSettings(candidate?.settings ?? requestedSettings);
			const resources = { cpus: settings.cpus, memoryMiB: settings.memoryMiB };
			const boxId = candidate?.boxId ?? this.nextBoxId();

			const grant = await this.waitForGrant({
				boxId,
				spec: { ...spec, settings },
				requestedSettings,
				resources,
				ownerId: spec.ownerId,
				projectCwd: spec.projectCwd,
				isNew: candidate === null,
				...(signal ? { signal } : {}),
			});
			if (signal?.aborted) {
				await this.releaseReservation(grant.boxId, grant.removeOnAbort);
				throw new BoxError({ message: "Box acquisition was cancelled" });
			}

			const grantedBoxId = grant.boxId;
			// Snapshot after the queue wait: a host `gh auth login` that happened
			// while this request queued should be picked up by the lease.
			const secrets = this.config.secrets();
			try {
				let manifest = this.store.load(grantedBoxId);
				if (!manifest) {
					const created = grant.isNew ? requestedSettings : settings;
					manifest = await this.withBoxLock(grantedBoxId, () =>
						this.createManifest({ ...spec, settings: created }, grantedBoxId, secrets),
					);
				}
				const started = await this.withBoxLock(grantedBoxId, () =>
					this.startBox(manifest as BoxManifest, secrets, signal),
				);
				if (signal?.aborted) throw new BoxError({ message: "Box acquisition was cancelled" });
				const status = await this.statusInternal(grantedBoxId, started);
				if (!status) throw new BoxError({ message: `Box ${grantedBoxId} disappeared during startup` });
				if (signal?.aborted) throw new BoxError({ message: "Box acquisition was cancelled" });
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
							: { ...current, state: "error", error: toBoxError(error).message },
					);
				}
				await this.releaseReservation(grantedBoxId, true);
				if (cancelled) throw new BoxError({ message: "Box acquisition was cancelled" });
				throw toBoxError(error, "Could not start box");
			}
		});
	}

	/** A stopped or idle box for this project that can be leased again. */
	private findFreeBox(ownerId: string, projectCwd: string, settings: BoxSettings): BoxManifest | null {
		const workspace = projectWorkspaceRoot(this.config.workspaceRoot, ownerId, projectCwd);
		let best: BoxManifest | null = null;
		for (const manifest of this.store.list()) {
			if (manifest.ownerId !== ownerId || manifest.projectCwd !== projectCwd) continue;
			if (manifest.workspacePath !== workspace) continue;
			if (manifest.settings.image !== settings.image) continue;
			if (manifest.settings.maxProfile !== settings.maxProfile) continue;
			if (manifest.settings.cpus !== settings.cpus || manifest.settings.memoryMiB !== settings.memoryMiB)
				continue;
			if (manifest.settings.rootDiskMiB !== settings.rootDiskMiB) continue;
			if (!sameEnv(manifest.settings.env, settings.env)) continue;
			if (manifest.state === "error") continue;
			const resident = this.resident.get(manifest.boxId);
			if (resident && (resident.leases > 0 || resident.stopping || resident.state === "starting")) continue;
			if (!best || manifest.lastUsedAt < best.lastUsedAt) best = manifest;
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
			const fail = (error: BoxError): void => {
				if (pending.settled) return;
				pending.settled = true;
				cleanup();
				const index = this.queue.indexOf(pending);
				if (index >= 0) this.queue.splice(index, 1);
				this.publishQueuePositions();
				// A cancelled/timed-out head waiter must not leave later
				// requests blocked behind it.
				this.schedulePump();
				rejectPromise(error);
			};
			const onAbort = (): void => fail(new BoxError({ message: "Box acquisition was cancelled" }));
			pending.cleanup = cleanup;
			pending.timer = setTimeout(
				() => fail(new BoxError({ message: "Timed out waiting for box capacity" })),
				this.config.acquireTimeoutMs,
			);
			pending.timer.unref();
			pending.signal?.addEventListener("abort", onAbort, { once: true });
			// The signal may have aborted between the caller's check and the
			// listener registration.
			if (pending.signal?.aborted) {
				fail(new BoxError({ message: "Box acquisition was cancelled" }));
				return;
			}
			this.queue.push(pending);
			this.publishQueuePositions();
			void this.pump();
		});
	}

	/**
	 * Publish 1-based queue positions after the queue changes. Deferred so a
	 * request that is granted immediately never flickers through "queued", and
	 * deduplicated so a request only hears about its position when it changes.
	 */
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
				const free = this.findFreeResident(
					pending.ownerId,
					pending.projectCwd,
					pending.boxId,
					pending.requestedSettings,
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
				// The candidate was re-used by another acquisition. Allocate a fresh
				// worker instead of overwriting its resident entry; never grant one
				// box to two leases.
				const fresh = exact !== undefined;
				const resources = fresh
					? { cpus: pending.requestedSettings.cpus, memoryMiB: pending.requestedSettings.memoryMiB }
					: pending.resources;
				if (!this.canFit(resources)) {
					const victim = this.pickVictim();
					if (victim) {
						victim.stopping = true;
						evictions.push(victim.boxId);
					}
					// Preserve FIFO: a large request blocks later requests until the
					// capacity situation changes.
					break;
				}
				if (fresh) {
					pending.boxId = this.nextBoxId();
					pending.spec = { ...pending.spec, settings: pending.requestedSettings };
					pending.resources = resources;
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

	/** An idle resident box for the same project that is not the request's first choice. */
	private findFreeResident(
		ownerId: string,
		projectCwd: string,
		excludeBoxId: string,
		settings: BoxSettings,
	): Resident | null {
		const workspace = projectWorkspaceRoot(this.config.workspaceRoot, ownerId, projectCwd);
		for (const resident of this.resident.values()) {
			if (resident.boxId === excludeBoxId) continue;
			if (resident.leases > 0 || resident.stopping || resident.state === "starting") continue;
			const manifest = this.store.load(resident.boxId);
			if (!manifest) continue;
			if (manifest.state === "error") continue;
			if (manifest.ownerId !== ownerId || manifest.projectCwd !== projectCwd) continue;
			if (manifest.workspacePath !== workspace) continue;
			if (manifest.settings.image !== settings.image) continue;
			if (manifest.settings.maxProfile !== settings.maxProfile) continue;
			if (manifest.settings.cpus !== settings.cpus || manifest.settings.memoryMiB !== settings.memoryMiB)
				continue;
			if (manifest.settings.rootDiskMiB !== settings.rootDiskMiB) continue;
			if (!sameEnv(manifest.settings.env, settings.env)) continue;
			return resident;
		}
		return null;
	}

	private canFit(resources: BoxResources): boolean {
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
			if (manifest) {
				await this.updateManifest(boxId, (current) => this.stoppedManifest(current));
			}
			await this.schedulerLock.run(() => {
				this.resident.delete(boxId);
			});
			this.evictionFailures.delete(boxId);
			evicted = true;
			return true;
		} catch (error) {
			this.evictionFailures.set(boxId, Date.now());
			console.warn(`relay box: could not evict ${boxId}: ${toBoxError(error).message}`);
			await this.schedulerLock.run(() => {
				const resident = this.resident.get(boxId);
				if (resident) resident.stopping = false;
			});
			return false;
		} finally {
			if (evicted) {
				this.schedulePump();
			} else {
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

	private async createManifest(spec: BoxSpec, boxId: string, secrets: readonly BoxSecret[]): Promise<BoxManifest> {
		const normalized = this.normalizeSettings(spec.settings);
		const dir = boxDir(this.config.dataDir, boxId);
		const workspace = projectWorkspaceRoot(this.config.workspaceRoot, spec.ownerId, spec.projectCwd);
		if (isPathInside(spec.projectCwd, this.config.dataDir)) {
			throw new BoxError({ message: "The project directory must not be inside the box data directory" });
		}
		if (isPathInside(this.config.dataDir, spec.projectCwd)) {
			throw new BoxError({ message: "The box data directory must not be inside the project directory" });
		}
		if (
			isPathInside(this.config.workspaceRoot, spec.projectCwd) ||
			isPathInside(spec.projectCwd, this.config.workspaceRoot)
		) {
			throw new BoxError({
				message: "The session workspace root and project directory must not contain one another",
			});
		}
		const settings =
			normalized.image === "auto" ? { ...normalized, image: await this.resolveImageValue() } : normalized;
		let wrote = false;
		try {
			cleanupTempWorkspaces(dir);
			// Pooled v3 boxes mount the project workspace root; the per-session
			// clone is materialized by the workspace manager on first run.
			mkdirSync(workspace, { recursive: true, mode: 0o700 });
			const now = new Date().toISOString();
			const hash = secretHash(secrets);
			const manifest: BoxManifest = {
				version: MANIFEST_VERSION,
				boxId,
				ownerId: spec.ownerId,
				projectCwd: spec.projectCwd,
				workspacePath: workspace,
				sandboxName: sandboxNameFor(this.config.dataDir, boxId),
				runtime: { kind: this.runtime.kind, version: MICROSANDBOX_VERSION },
				settings,
				state: "provisioning",
				...(hash !== EMPTY_SECRET_HASH ? { secretHash: hash } : {}),
				createdAt: now,
				lastUsedAt: now,
			};
			this.store.write(manifest);
			wrote = true;
			console.log(`relay box: created ${boxId} at ${workspace}`);
			return manifest;
		} catch (error) {
			if (!wrote) {
				try {
					rmSync(dir, { recursive: true, force: true });
				} catch {
					// The failed box is behind a random id; leave it for a later cleanup.
				}
			}
			throw error;
		}
	}

	private async startBox(
		initial: BoxManifest,
		secrets: readonly BoxSecret[],
		signal?: AbortSignal,
	): Promise<BoxManifest> {
		const checkAborted = (): void => {
			if (signal?.aborted) throw new BoxError({ message: "Box start was cancelled" });
		};
		checkAborted();
		let manifest = initial;
		if (manifest.settings.image === "auto") {
			manifest = { ...manifest, settings: { ...manifest.settings, image: await this.resolveImageValue() } };
			checkAborted();
		}
		// Credentials are baked into a Microsandbox VM at creation. When the
		// configured secret set changes (for example the host gh login), rebuild
		// the VM so pushes can authenticate.
		const hash = secretHash(secrets);
		if ((manifest.secretHash ?? EMPTY_SECRET_HASH) !== hash) {
			await this.runtime.destroy(manifest.sandboxName).catch(() => {});
			const remaining = await this.runtime.status(manifest.sandboxName).catch(() => "absent" as const);
			if (remaining !== "absent") {
				throw new BoxError({
					message: `Could not recreate box ${manifest.boxId} to apply updated credentials`,
				});
			}
			const refreshed = await this.updateManifest(manifest.boxId, (current) => {
				const next = { ...current };
				if (hash === EMPTY_SECRET_HASH) delete next.secretHash;
				else next.secretHash = hash;
				return next;
			});
			if (!refreshed) throw new BoxError({ message: `Box ${manifest.boxId} disappeared during startup` });
			manifest = refreshed;
		}
		// Persist the effective settings before the runtime sees them.
		const persisted = await this.updateManifest(manifest.boxId, (current) => ({
			...current,
			settings: manifest.settings,
		}));
		if (!persisted) throw new BoxError({ message: `Box ${manifest.boxId} disappeared during startup` });
		manifest = persisted;
		checkAborted();

		if (!existsSync(manifest.workspacePath)) {
			// The project workspace root can be removed once every session in
			// the project is gone. Recreate the empty root; the session
			// workspace is materialized by the run path.
			mkdirSync(manifest.workspacePath, { recursive: true, mode: 0o700 });
		}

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
						settings: manifest.settings,
						workspace: manifest.workspacePath,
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
						await this.markBoxError(manifest.boxId, toBoxError(error).message);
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
							settings: manifest.settings,
							workspace: manifest.workspacePath,
							labels: this.labels(manifest.boxId),
							secrets,
							maxCpus: this.config.maxCpus,
							maxMemoryMiB: this.config.maxMemoryMiB,
						});
						checkAborted();
					} else {
						await this.markBoxError(manifest.boxId, toBoxError(error).message);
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
		if (!busy) throw new BoxError({ message: `Box ${manifest.boxId} disappeared during startup` });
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

	private async statusInternal(boxId: string, known?: BoxManifest): Promise<BoxStatus | null> {
		const manifest = known ?? this.store.load(boxId);
		if (!manifest) return null;
		const resident = this.resident.get(boxId);
		// The manager is the only lifecycle writer. A resident box reports from
		// the scheduler, and a terminal stopped box does not need a runtime probe.
		let runtimeStatus: RuntimeStatus = "absent";
		if (!resident && manifest.state !== "stopped" && manifest.state !== "provisioning") {
			try {
				runtimeStatus = await this.runtime.status(manifest.sandboxName);
			} catch {
				runtimeStatus = manifest.state === "error" ? "crashed" : "absent";
			}
		}
		let state: BoxState;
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

	private capacity(): NonNullable<BoxStatus["capacity"]> {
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

	private mapRuntimeState(manifest: BoxManifest, status: RuntimeStatus): BoxState {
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

	private statusFromManifest(manifest: BoxManifest, state: BoxState): BoxStatus {
		return {
			boxId: manifest.boxId,
			ownerId: manifest.ownerId,
			projectCwd: manifest.projectCwd,
			workspace: manifest.workspacePath,
			state,
			settings: manifest.settings,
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
			if (resident.leases > 0) throw new BoxError({ message: "Cannot pause a box while a run is using it" });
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
				lastUsedAt: current.lastUsedAt,
			}));
		} catch (error) {
			console.warn(`relay box: pause failed for ${boxId}; stopping instead: ${toBoxError(error).message}`);
			await this.stopResident(boxId, resident);
		} finally {
			this.schedulePump();
		}
	}

	private async resumeInternal(boxId: string): Promise<void> {
		const manifest = this.requireManifest(boxId);
		const resident = this.resident.get(boxId);
		if (!resident || resident.state !== "paused") {
			throw new BoxError({ message: "Box is not paused" });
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
				throw toBoxError(error, `Could not stop box ${boxId}`);
			}
			await this.updateManifest(boxId, (current) => this.stoppedManifest(current));
			this.evictionFailures.delete(boxId);
			return;
		}
		await this.schedulerLock.run(() => {
			if (resident.leases > 0) throw new BoxError({ message: "Cannot stop a box while a run is using it" });
			resident.stopping = true;
		});
		await this.stopResident(boxId, resident);
	}

	private async stopResident(boxId: string, resident: Resident): Promise<void> {
		const manifest = this.store.load(boxId);
		try {
			if (manifest) await this.runtime.stop(manifest.sandboxName);
			if (manifest) {
				await this.updateManifest(boxId, (current) => this.stoppedManifest(current));
			}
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
				if (resident.leases > 0) throw new BoxError({ message: "Cannot remove a box while a run is using it" });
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

	private async resizeInternal(boxId: string, profile: BoxProfile): Promise<BoxStatus> {
		const manifest = this.requireManifest(boxId);
		if (profileRank(profile) > profileRank(manifest.settings.maxProfile)) {
			throw new BoxError({ message: `This box is limited to the ${manifest.settings.maxProfile} profile` });
		}
		if (profileRank(profile) > profileRank(this.config.maxProfile)) {
			throw new BoxError({ message: `The server allows at most the ${this.config.maxProfile} profile` });
		}
		const resources = profileResources(profile);
		const rootDiskMiB = Math.max(manifest.settings.rootDiskMiB, resources.rootDiskMiB);
		const settings: BoxSettings = {
			...manifest.settings,
			profile,
			cpus: resources.cpus,
			memoryMiB: resources.memoryMiB,
			rootDiskMiB,
		};
		const resident = this.resident.get(boxId);
		if (!resident) {
			const updated = await this.updateManifest(boxId, (current) => ({ ...current, settings }));
			if (!updated) throw new BoxError({ message: `Box ${boxId} disappeared` });
			const status = await this.statusInternal(boxId, updated);
			if (!status) throw new BoxError({ message: `Box ${boxId} disappeared` });
			return status;
		}
		if (resident.state === "paused") {
			throw new BoxError({ message: "Resume the box before resizing it" });
		}
		if (resident.state === "starting") {
			throw new BoxError({ message: "The box is still starting" });
		}

		const nextResources = { cpus: resources.cpus, memoryMiB: resources.memoryMiB };
		const unchanged =
			resident.resources.cpus === nextResources.cpus &&
			resident.resources.memoryMiB === nextResources.memoryMiB &&
			manifest.settings.rootDiskMiB === rootDiskMiB;
		if (unchanged) {
			const updated = await this.updateManifest(boxId, (current) => ({
				...current,
				settings,
				lastUsedAt: new Date().toISOString(),
			}));
			if (!updated) throw new BoxError({ message: `Box ${boxId} disappeared` });
			const status = await this.statusInternal(boxId, updated);
			if (!status) throw new BoxError({ message: `Box ${boxId} disappeared` });
			return status;
		}

		const deltaCpus = nextResources.cpus - resident.resources.cpus;
		const deltaMemory = nextResources.memoryMiB - resident.resources.memoryMiB;
		let reserved = false;
		if (deltaCpus > 0 || deltaMemory > 0) {
			// Evict idle boxes one at a time until the resize fits or nothing else
			// can be reclaimed. Never evict the box being resized, and never retry
			// a victim whose stop just failed.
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
						resident.resources = nextResources;
						reserved = true;
					}
				});
				if (reserved) break;
				const victim = await this.pickAndEvictVictim(boxId, attempted);
				if (!victim) {
					throw new BoxError({
						message: `Not enough box capacity for ${profile}; stop or shrink another box first`,
					});
				}
			}
		} else {
			await this.schedulerLock.run(() => {
				resident.resources = nextResources;
			});
		}

		try {
			const result = await this.runtime.modify(manifest.sandboxName, {
				cpus: resources.cpus,
				memoryMiB: resources.memoryMiB,
				// Disk is grow-only and the manifest tracks the current size; omit
				// it unless this resize actually grows it.
				...(rootDiskMiB > manifest.settings.rootDiskMiB ? { rootDiskMiB } : {}),
			});
			this.assertResizeApplied(result);
			const updated = await this.updateManifest(boxId, (current) => ({
				...current,
				settings,
				lastUsedAt: new Date().toISOString(),
			}));
			if (!updated) throw new BoxError({ message: `Box ${boxId} disappeared` });
			await this.schedulerLock.run(() => {
				resident.resources = nextResources;
			});
			const status = await this.statusInternal(boxId, updated);
			if (!status) throw new BoxError({ message: `Box ${boxId} disappeared` });
			return status;
		} catch (error) {
			await this.schedulerLock.run(() => {
				resident.resources = { cpus: manifest.settings.cpus, memoryMiB: manifest.settings.memoryMiB };
			});
			throw error;
		}
	}

	private assertResizeApplied(result: RuntimeResizeResult): void {
		const failed = result.resizeStatus.find(
			(status) => status.state === "failed" || status.state === "guest-refused",
		);
		if (failed) {
			throw new BoxError({
				message: `Could not resize ${failed.resource} to ${failed.requested}: ${failed.state}`,
			});
		}
		if (!result.applied && result.resizeStatus.length > 0) {
			throw new BoxError({ message: `Box resize was not applied (status: ${result.status})` });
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

	/**
	 * Trash boxes whose retention elapsed. A stopped box is kept warm for a
	 * while, then the next run creates a fresh one. Active leases are never
	 * collected.
	 */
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
				console.warn(`relay box: could not collect ${manifest.boxId}: ${toBoxError(error).message}`);
			}
		}
		return trashed;
	}

	private async reconcileInternal(): Promise<void> {
		for (const manifest of this.store.list()) {
			cleanupTempWorkspaces(this.store.dir(manifest.boxId));
		}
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
						`relay box: could not stop ${box.name} during reconcile: ${toBoxError(error).message}`,
					);
				}
			}
		} catch (error) {
			console.warn(`relay box: reconcile could not list sandboxes: ${toBoxError(error).message}`);
		}
		await this.schedulerLock.run(() => {
			this.resident.clear();
		});
		this.evictionFailures.clear();
		if (listed) {
			for (const manifest of this.store.list()) {
				if (manifest.state === "error") continue;
				if (failedStops.has(manifest.sandboxName)) {
					// Keep the state non-terminal so status still probes the runtime
					// instead of claiming a VM we failed to stop is stopped.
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
				if (manifest) {
					await this.updateManifest(boxId, (current) => this.stoppedManifest(current));
				}
			} catch (error) {
				console.warn(`relay box: could not stop ${boxId}: ${toBoxError(error).message}`);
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
					console.warn(`relay box: idle pause failed for ${boxId}: ${toBoxError(error).message}`);
				}
			}
			for (const boxId of toStop) {
				try {
					await this.stopInternal(boxId);
				} catch (error) {
					console.warn(`relay box: idle stop failed for ${boxId}: ${toBoxError(error).message}`);
				}
			}

			if (now - this.lastGcAt >= GC_INTERVAL_MS) {
				this.lastGcAt = now;
				try {
					const trashed = await this.collectExpiredInternal();
					const removed = this.store.removeTrash(TRASH_TTL_MS);
					if (trashed > 0 || removed > 0) {
						console.log(`Box GC: trashed ${trashed}, removed ${removed} expired workspace(s).`);
					}
				} catch (error) {
					console.warn(`relay box: periodic GC failed: ${toBoxError(error).message}`);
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

	/** Clamp a requested profile and its exact overrides to the server ceiling. */
	private normalizeSettings(settings: BoxSettings): BoxSettings {
		return clampBoxSettings(settings, this.config.maxProfile);
	}

	/**
	 * Pick the prepared tool image when it is loaded, otherwise the plain Node
	 * image. `RELAY_BOX_IMAGE` bypasses this by setting a concrete reference.
	 */
	resolveImage(): Effect.Effect<string, BoxError> {
		return Effect.tryPromise({
			try: () => this.resolveImageValue(),
			catch: (error) => toBoxError(error, "Could not resolve the box image"),
		});
	}

	private async resolveImageValue(): Promise<string> {
		try {
			const images = await this.runtime.listImages();
			if (images.includes(PREPARED_BOX_IMAGE)) return PREPARED_BOX_IMAGE;
			const prepared = images.filter((reference) => isPreparedBoxImage(reference)).sort();
			if (prepared.length > 0) return prepared[prepared.length - 1] as string;
		} catch {
			// Missing runtime/KVM must not prevent the fallback image from working.
			return "node:26-bookworm";
		}
		if (!this.imageFallbackWarned) {
			this.imageFallbackWarned = true;
			console.warn(
				"relay box: prepared relay-box:local is not loaded; using node:26-bookworm. " +
					"Run `pnpm box:image` to enable embedded Playwright/browser tools.",
			);
		}
		return "node:26-bookworm";
	}

	private requireManifest(boxId: string): BoxManifest {
		const manifest = this.store.load(boxId);
		if (!manifest) throw new BoxError({ message: `No box found: ${boxId}` });
		return manifest;
	}

	/**
	 * Serializes whole-manifest read-modify-write cycles. Runtime calls must stay
	 * outside this lock; it is a leaf lock so it can be taken after the box and
	 * scheduler locks without inverting their order.
	 */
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
		mutate: (manifest: BoxManifest) => BoxManifest | null,
	): Promise<BoxManifest | null> {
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
			"relay.box": boxId,
			"relay.dataDir": dataDirHash(this.config.dataDir),
		};
	}

	private labelsForList(): Record<string, string> {
		return { "relay.dataDir": dataDirHash(this.config.dataDir) };
	}

	private stoppedManifest(manifest: BoxManifest): BoxManifest {
		const next = {
			...manifest,
			state: "stopped" as const,
			lastUsedAt: new Date().toISOString(),
		};
		delete next.pausedAt;
		return next;
	}

	private withState(manifest: BoxManifest, state: BoxState, error?: string): BoxManifest {
		const next: BoxManifest = {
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

function isPathInside(child: string, parent: string): boolean {
	const rel = relative(resolve(parent), resolve(child));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function createBoxManager(config: BoxManagerConfig, runtime?: BoxRuntime): BoxManager {
	if (!config.enabled) return new DisabledBoxManager();
	return new BoxManagerImpl(config, runtime);
}
