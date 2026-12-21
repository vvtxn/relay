import type { Effect } from "effect";
import type { SandboxDefinition, SandboxResources } from "./definition.ts";
import type { SandboxError } from "./errors.ts";

export type SandboxState = "provisioning" | "starting" | "ready" | "busy" | "paused" | "stopped" | "error";

/** Resolved host mount supplied by a caller, bound to the declared guest target. */
export interface ResolvedMount {
	guestPath: string;
	hostPath: string;
}

/** A host-held secret exposed to the guest as a placeholder for allowed hosts. */
export interface SandboxSecret {
	envVar: string;
	value: string;
	allowedHosts: string[];
}

export interface ExecOptions {
	cwd?: string;
	env?: Record<string, string>;
	timeoutMs?: number;
	signal?: AbortSignal;
}

export interface ExecResult {
	code: number;
	stdout: string;
	stderr: string;
	durationMs: number;
	truncated: boolean;
}

export interface SandboxSpec {
	ownerId: string;
	/** Pooling scope within an owner (Relay: the project directory). */
	scope: string;
	definition: SandboxDefinition;
	/** Host path for each logical mount source named in the definition. */
	mounts?: Record<string, string>;
	/** Host path of the active session workspace, reported by the lease. */
	workspace?: string;
	/** Default working directory inside the guest for exec. */
	execPath?: string;
	sessionId?: string;
	runId?: string;
	signal?: AbortSignal;
	onQueued?: (position: number) => void;
}

export interface SandboxStatus {
	boxId: string;
	ownerId: string;
	scope: string;
	/** Host path mounted as the workspace root, when declared. */
	workspace: string;
	/** Session (thread) that owns this box, when it is dedicated rather than pooled. */
	sessionId?: string;
	state: SandboxState;
	definition: SandboxDefinition;
	/** Current allocation; may differ from the definition after a live resize. */
	resources: SandboxResources;
	image: string;
	createdAt: string;
	lastUsedAt: string;
	pausedAt?: string;
	error?: string;
	capacity?: {
		maxRunning: number;
		running: number;
		queued: number;
		maxCpus: number;
		usedCpus: number;
		maxMemoryMiB: number;
		usedMemoryMiB: number;
	};
}

export interface SandboxLease {
	readonly boxId: string;
	readonly status: SandboxStatus;
	/** Session workspace host path used by file tools. */
	readonly workspace: string;
	/** Default working directory inside the box for exec. */
	readonly execPath: string;
	exec(command: string, options?: ExecOptions): Effect.Effect<ExecResult, SandboxError>;
	release(): Effect.Effect<void>;
}

export interface GcResult {
	trashed: number;
	removed: number;
}

export interface SandboxManager {
	readonly enabled: boolean;
	create(spec: SandboxSpec): Effect.Effect<SandboxStatus, SandboxError>;
	acquire(spec: SandboxSpec): Effect.Effect<SandboxLease, SandboxError>;
	status(boxId: string): Effect.Effect<SandboxStatus | null, SandboxError>;
	list(ownerId?: string): Effect.Effect<SandboxStatus[], SandboxError>;
	resize(
		boxId: string,
		resources: Partial<Omit<SandboxResources, "rootDiskMiB">> & { rootDiskMiB?: number },
	): Effect.Effect<SandboxStatus, SandboxError>;
	pause(boxId: string): Effect.Effect<void, SandboxError>;
	resume(boxId: string): Effect.Effect<void, SandboxError>;
	stop(boxId: string): Effect.Effect<void, SandboxError>;
	destroy(boxId: string): Effect.Effect<void, SandboxError>;
	gc(): Effect.Effect<GcResult, SandboxError>;
	reconcile(): Effect.Effect<void, SandboxError>;
	shutdown(): Effect.Effect<void, SandboxError>;
}

export type RuntimeStatus =
	| "absent"
	| "created"
	| "starting"
	| "running"
	| "draining"
	| "paused"
	| "stopped"
	| "crashed";

export interface RuntimeBoxInfo {
	name: string;
	status: RuntimeStatus;
}

export interface RuntimeCreateInput {
	name: string;
	image: string;
	resources: SandboxResources;
	env: Record<string, string>;
	mounts: readonly ResolvedMount[];
	labels: Record<string, string>;
	secrets: readonly SandboxSecret[];
	maxCpus: number;
	maxMemoryMiB: number;
}

export interface RuntimeResizeInput {
	cpus: number;
	memoryMiB: number;
	rootDiskMiB?: number;
}

export interface RuntimeResizeResult {
	applied: boolean;
	status: string;
	resizeStatus: Array<{
		resource: string;
		requested: string;
		actual: string;
		state: string;
	}>;
}

export interface RuntimeExecOptions {
	cwd: string;
	env: Record<string, string>;
	timeoutMs: number;
	signal?: AbortSignal;
}

/** Runtime seam: the manager owns scheduling/manifests; this owns VMs. */
export interface SandboxRuntime {
	readonly kind: string;
	create(input: RuntimeCreateInput): Promise<void>;
	start(name: string): Promise<void>;
	pause(name: string): Promise<void>;
	resume(name: string): Promise<void>;
	modify(name: string, input: RuntimeResizeInput): Promise<RuntimeResizeResult>;
	stop(name: string): Promise<void>;
	destroy(name: string): Promise<void>;
	status(name: string): Promise<RuntimeStatus>;
	exec(name: string, command: string, options: RuntimeExecOptions): Promise<ExecResult>;
	list(labels: Record<string, string>): Promise<RuntimeBoxInfo[]>;
	listImages(): Promise<string[]>;
}

export interface SandboxManagerConfig {
	dataDir: string;
	/** Cache directory mounted into guests when a definition asks for it. */
	cacheDir: string;
	/** Artifact/pack store root. */
	storeDir: string;
	maxRunning: number;
	maxCpus: number;
	maxMemoryMiB: number;
	vmOverheadMiB: number;
	pauseMs: number;
	stopMs: number;
	acquireTimeoutMs: number;
	retentionMs: number;
	/** Host secrets injected at creation; never persisted in manifests. */
	secrets: () => readonly SandboxSecret[];
	/** Ensure artifacts exist and return the image reference for a definition. */
	ensureImage: (definition: SandboxDefinition) => Effect.Effect<string, SandboxError>;
}
