import { Context, Effect, Layer } from "effect";
import type { SandboxManager, SandboxManagerConfig } from "./types.ts";
import { createSandboxManager } from "./manager.ts";

/** Effect service wrapping the process-wide sandbox manager. */
export class Sandboxes extends Context.Service<Sandboxes, SandboxManager>()("sandbox/Sandboxes") {}

/** Materialize the manager (and its data-dir lock) once for the process. */
export function sandboxesLayer(config: SandboxManagerConfig): Layer.Layer<Sandboxes> {
	return Layer.effect(
		Sandboxes,
		Effect.sync(() => createSandboxManager(config)),
	);
}
