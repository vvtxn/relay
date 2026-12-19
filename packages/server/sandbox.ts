import { Effect } from "effect";
import type { SandboxDefinition } from "@vvtxn/sandbox";
import type { SandboxError } from "@vvtxn/sandbox/errors.ts";
import type { SandboxLease, SandboxManager, SandboxStatus } from "@vvtxn/sandbox/types.ts";
import { causeMessage } from "@vvtxn/relay/core/effect.ts";
import type { RunPhase } from "@vvtxn/client/protocol.ts";

/** The durable workspace a run edits. Boxes are leased lazily and pinned per run. */
export interface RunWorkspace {
	hostPath: string;
	execPath: string;
}

export interface SandboxPhaseInfo {
	boxId?: string;
	queuePosition?: number;
}

/**
 * Lazily leases a sandbox for one run. The first sandbox tool pins a lease for
 * the rest of the run so services, shells, and browser checks stay on one VM.
 */
export interface SandboxProvider {
	readonly workspace: RunWorkspace;
	withLease<T>(fn: (lease: SandboxLease) => Effect.Effect<T, SandboxError>): Effect.Effect<T, SandboxError>;
	/** Inspect the pinned box without provisioning one. */
	status(): Effect.Effect<SandboxStatus | null, SandboxError>;
	/** Release the pinned lease at the end of a run. */
	release(): Effect.Effect<void>;
}

export function createSandboxProvider(options: {
	boxes: SandboxManager;
	definition: SandboxDefinition;
	runId: string;
	sessionId: string;
	ownerId: string;
	scope: string;
	workspace: RunWorkspace;
	/** Host path for each logical mount source in the definition. */
	mounts: Record<string, string>;
	signal: AbortSignal;
	onPhase?: (phase: RunPhase, info?: SandboxPhaseInfo) => void;
}): SandboxProvider {
	const { boxes, definition, runId, sessionId, ownerId, scope, workspace, mounts, signal, onPhase } = options;
	let lease: SandboxLease | null = null;
	return {
		workspace,
		withLease<T>(fn: (lease: SandboxLease) => Effect.Effect<T, SandboxError>): Effect.Effect<T, SandboxError> {
			return Effect.gen(function* () {
				let current = lease;
				if (!current) {
					onPhase?.("starting-box");
					current = yield* boxes.acquire({
						ownerId,
						scope,
						definition,
						mounts,
						sessionId,
						runId,
						workspace: workspace.hostPath,
						execPath: workspace.execPath,
						signal,
						onQueued: (position) => onPhase?.("queued", { queuePosition: position }),
					});
					lease = current;
					onPhase?.("running", { boxId: current.boxId });
				}
				return yield* fn(current);
			});
		},
		status(): Effect.Effect<SandboxStatus | null, SandboxError> {
			const current = lease;
			return current ? boxes.status(current.boxId) : Effect.succeed(null);
		},
		release(): Effect.Effect<void> {
			return Effect.gen(function* () {
				const current = lease;
				lease = null;
				if (current) yield* current.release();
			}).pipe(
				Effect.catchCause((cause) =>
					Effect.sync(() => {
						console.warn(`relay box: could not release the run lease: ${causeMessage(cause)}`);
					}),
				),
			);
		},
	};
}
