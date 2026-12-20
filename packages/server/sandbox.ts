import { Effect } from "effect";
import type { SandboxError } from "@vvtxn/sandbox/errors.ts";
import type { SandboxLease, SandboxStatus } from "@vvtxn/sandbox/types.ts";
import type { RunPhase } from "@vvtxn/client/protocol.ts";
import type { RemoteManager, RemoteTarget, RunWorkspace } from "./remotes.ts";

export type { RunWorkspace } from "./remotes.ts";

export interface SandboxPhaseInfo {
	boxId?: string;
	queuePosition?: number;
}

/**
 * One run's view of its thread-scoped remote. The lease is pinned by the
 * RemoteManager across runs; this provider only reports run phases and keeps
 * the remote warm when the run finishes. Boxes are provisioned lazily on the
 * first sandbox tool call.
 */
export interface SandboxProvider {
	readonly workspace: RunWorkspace;
	withLease<T>(fn: (lease: SandboxLease) => Effect.Effect<T, SandboxError>): Effect.Effect<T, SandboxError>;
	/** Inspect the thread's box without provisioning one. */
	status(): Effect.Effect<SandboxStatus | null, SandboxError>;
	/** Run teardown: keep the thread's remote warm and restart its idle timer. */
	release(): Effect.Effect<void>;
}

export function createSandboxProvider(options: {
	remotes: RemoteManager;
	target: RemoteTarget;
	runId: string;
	sessionId: string;
	signal: AbortSignal;
	onPhase?: (phase: RunPhase, info?: SandboxPhaseInfo) => void;
}): SandboxProvider {
	const { remotes, target, runId, sessionId, signal, onPhase } = options;
	return {
		workspace: target.workspace,
		withLease<T>(fn: (lease: SandboxLease) => Effect.Effect<T, SandboxError>): Effect.Effect<T, SandboxError> {
			return remotes.withLease(
				target,
				{
					runId,
					signal,
					...(onPhase
						? {
								hooks: {
									onPhase: (phase, info) => onPhase(phase, info),
								},
							}
						: {}),
				},
				fn,
			);
		},
		status(): Effect.Effect<SandboxStatus | null, SandboxError> {
			return remotes.boxStatus(sessionId);
		},
		release(): Effect.Effect<void> {
			return Effect.sync(() => {
				try {
					remotes.touch(sessionId);
				} catch (error) {
					console.warn(
						`relay box: could not keep the remote warm: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			});
		},
	};
}
