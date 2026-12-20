import { Effect } from "effect";
import type { SandboxError } from "@vvtxn/sandbox/errors.ts";
import { Jobs, type JobSnapshot } from "./jobs.ts";
import type { SandboxProvider } from "./sandbox.ts";
import type { Tool, ToolResult } from "@vvtxn/relay/core/tools/types.ts";

function describeJob(job: JobSnapshot): string {
	const name = job.name ? ` ${job.name}` : "";
	const code = job.status === "exited" && job.exitCode !== null ? ` (exit ${job.exitCode})` : "";
	return `${job.id}${name}  ${job.status}${code}  ${job.command.length > 120 ? `${job.command.slice(0, 117)}...` : job.command}`;
}

function failure(message: string): ToolResult {
	return { content: message, isError: true };
}

function attemptJob<T>(effect: Effect.Effect<T, SandboxError>) {
	return effect.pipe(
		Effect.map((result) => ({ ok: true as const, result })),
		Effect.catchTag("SandboxError", (error) => Effect.succeed({ ok: false as const, message: error.message })),
	);
}

/**
 * Model-facing background process tool. `start` launches a detached shell job
 * whose stdout/stderr stream to a host-visible log; `logs` tails it from the
 * host without waking a sleeping box.
 */
export function createJobsTool(provider: SandboxProvider): Tool {
	const jobs = new Jobs(provider);
	return {
		definition: {
			name: "jobs",
			description:
				"Manage background processes in the thread's remote: dev servers, watchers, long test runs. " +
				"Use `start` with a command and optional name; it returns a job id and log path immediately. " +
				"Poll `logs` to wait for readiness or read failures instead of sleeping blindly. " +
				"`list` shows known jobs and `stop` terminates a job's process group. " +
				"Processes survive between runs while the remote is warm or asleep, but a cold stop loses them; " +
				"logs persist in `.relay/jobs/`. Services listening on a port are reachable in the box at " +
				"http://127.0.0.1:<port> from bash and browser checks.",
			parameters: {
				type: "object",
				properties: {
					action: {
						type: "string",
						enum: ["start", "list", "logs", "stop"],
						description: "The job operation to run.",
					},
					command: {
						type: "string",
						description: "Shell command to run in the background (start).",
					},
					name: {
						type: "string",
						description: "Optional short label for the job (start).",
					},
					id: {
						type: "string",
						description: "Job id, as returned by start or list (logs, stop).",
					},
					tail: {
						type: "number",
						description: "Number of trailing lines to return for logs (default 200).",
					},
				},
				required: ["action"],
				additionalProperties: false,
			},
		},
		execute: (input): Effect.Effect<ToolResult> =>
			Effect.gen(function* () {
				const value = (input ?? {}) as {
					action?: unknown;
					command?: unknown;
					name?: unknown;
					id?: unknown;
					tail?: unknown;
				};
				const action = typeof value.action === "string" ? value.action : "";
				if (action === "start") {
					if (typeof value.command !== "string" || !value.command.trim()) {
						return failure("The start action needs a non-empty command.");
					}
					const outcome = yield* attemptJob(
						jobs.start({
							command: value.command,
							...(typeof value.name === "string" && value.name.trim() ? { name: value.name } : {}),
						}),
					);
					if (!outcome.ok) return failure(outcome.message);
					const job = outcome.result;
					return {
						content: [
							`Started ${job.id}${job.name ? ` (${job.name})` : ""}.`,
							`Status: ${job.status}`,
							`Log: ${job.logFile}`,
							'Use the jobs tool with action "logs" and this id to follow output.',
						].join("\n"),
					};
				}
				if (action === "list") {
					const outcome = yield* attemptJob(jobs.list());
					if (!outcome.ok) return failure(outcome.message);
					if (outcome.result.length === 0) return { content: "No background jobs." };
					const lines = ["Jobs (oldest first):", ...outcome.result.map((job) => `- ${describeJob(job)}`)];
					return { content: lines.join("\n") };
				}
				if (action === "logs") {
					const id = typeof value.id === "string" ? value.id.trim() : "";
					if (!id) return failure("The logs action needs a job id.");
					const tail =
						typeof value.tail === "number" && Number.isFinite(value.tail) && value.tail > 0
							? Math.min(Math.floor(value.tail), 2000)
							: 200;
					const outcome = yield* attemptJob(jobs.logs(id, { tail }));
					if (!outcome.ok) return failure(outcome.message);
					const { job, text, truncated } = outcome.result;
					const header = `${describeJob(job)}`;
					const body = text.trim().length > 0 ? text : "(no output yet)";
					return {
						content: [header, `Log: ${job.logFile}${truncated ? " (truncated)" : ""}`, "", body].join("\n"),
					};
				}
				if (action === "stop") {
					const id = typeof value.id === "string" ? value.id.trim() : "";
					if (!id) return failure("The stop action needs a job id.");
					const outcome = yield* attemptJob(jobs.stop(id));
					if (!outcome.ok) return failure(outcome.message);
					return { content: `Stopped ${id}.\n${describeJob(outcome.result)}` };
				}
				return failure(`Unknown jobs action "${action}". Use start, list, logs, or stop.`);
			}),
	};
}
