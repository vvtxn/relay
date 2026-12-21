import { Data } from "effect";

/** Failure from sandbox provisioning, lifecycle, artifacts, or command execution. */
export class SandboxError extends Data.TaggedError("SandboxError")<{
	readonly message: string;
	readonly cause?: unknown;
}> {}

export function toSandboxError(error: unknown, fallback = "Sandbox operation failed"): SandboxError {
	if (error instanceof SandboxError) return error;
	const message = error instanceof Error && error.message ? error.message : String(error);
	return new SandboxError({ message: message || fallback, cause: error });
}
