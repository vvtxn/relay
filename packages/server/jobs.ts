import { Effect } from "effect";
import { randomUUID } from "node:crypto";
import { readFile, readdir, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { SandboxError } from "@vvtxn/sandbox/errors.ts";
import type { SandboxStatus } from "@vvtxn/sandbox/types.ts";
import type { SandboxProvider } from "./sandbox.ts";

const JOBS_DIR = ".relay/jobs";
const MAX_LOG_BYTES = 64 * 1024;
const SAFE_JOB_ID = /^[a-z0-9][a-z0-9-]{0,40}$/;

export type JobStatus = "running" | "exited" | "stopped";

export interface JobSnapshot {
	id: string;
	name: string | null;
	command: string;
	startedAt: string;
	status: JobStatus;
	exitCode: number | null;
	/** Workspace-relative log path (`.relay/jobs/<id>.log`). */
	logFile: string;
}

export interface JobLogResult {
	job: JobSnapshot;
	text: string;
	truncated: boolean;
}

interface JobMetadata {
	version: 1;
	id: string;
	name?: string;
	command: string;
	startedAt: string;
	pid: number;
	bootId: string;
	logFile: string;
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function hostJobsDir(workspaceHostPath: string): string {
	return join(workspaceHostPath, JOBS_DIR);
}

function guestJobsDir(execPath: string): string {
	return `${execPath}/${JOBS_DIR}`;
}

function isMissing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function readText(path: string): Effect.Effect<string | null, SandboxError> {
	return Effect.tryPromise({
		try: async () => {
			try {
				return await readFile(path, "utf8");
			} catch (error) {
				if (isMissing(error)) return null;
				throw error;
			}
		},
		catch: (cause) =>
			new SandboxError({
				message: `Could not read ${path}: ${cause instanceof Error ? cause.message : String(cause)}`,
			}),
	});
}

function readMetadata(hostDir: string, id: string): Effect.Effect<JobMetadata | null, SandboxError> {
	return Effect.gen(function* () {
		const raw = yield* readText(join(hostDir, `${id}.json`));
		if (!raw) return null;
		try {
			const parsed = JSON.parse(raw) as Partial<JobMetadata>;
			if (
				parsed.version !== 1 ||
				typeof parsed.id !== "string" ||
				typeof parsed.command !== "string" ||
				typeof parsed.startedAt !== "string" ||
				typeof parsed.pid !== "number" ||
				!Number.isInteger(parsed.pid) ||
				parsed.pid <= 0 ||
				typeof parsed.bootId !== "string"
			) {
				return null;
			}
			return {
				version: 1,
				id: parsed.id,
				...(typeof parsed.name === "string" ? { name: parsed.name } : {}),
				command: parsed.command,
				startedAt: parsed.startedAt,
				pid: parsed.pid,
				bootId: parsed.bootId,
				logFile: typeof parsed.logFile === "string" ? parsed.logFile : `${JOBS_DIR}/${parsed.id}.log`,
			} satisfies JobMetadata;
		} catch {
			return null;
		}
	});
}

function parseExitCode(raw: string | null): number | null | undefined {
	if (raw === null) return undefined;
	const value = Number(raw.trim());
	return Number.isInteger(value) ? value : null;
}

function snapshotFromFiles(meta: JobMetadata, exitRaw: string | null, stopped: boolean, alive?: boolean): JobSnapshot {
	const exitCode = parseExitCode(exitRaw);
	let status: JobStatus = "running";
	let code: number | null = null;
	if (exitCode !== undefined) {
		status = "exited";
		code = exitCode;
	} else if (stopped) {
		status = "stopped";
	} else if (alive === false) {
		status = "exited";
	}
	return {
		id: meta.id,
		name: meta.name ?? null,
		command: meta.command,
		startedAt: meta.startedAt,
		status,
		exitCode: code,
		logFile: meta.logFile,
	};
}

function errorMessage(cause: unknown): string {
	return cause instanceof Error ? cause.message : String(cause);
}

/** The thread's box when it can still hold live processes (warm or paused). */
function liveBox(provider: SandboxProvider): Effect.Effect<SandboxStatus | null> {
	return provider.status().pipe(
		Effect.catchTag("SandboxError", () => Effect.succeed(null)),
		Effect.map((box) => (box && box.state !== "stopped" && box.state !== "error" ? box : null)),
	);
}

/**
 * Background jobs owned by one thread's remote. State lives in the durable
 * workspace (`.relay/jobs/<id>.{json,sh,log,exit,stopped}`) so logs survive
 * runs, sleeps, and server restarts; processes themselves only live as long as
 * the box (paused processes survive sleep, not a cold stop).
 */
export class Jobs {
	private readonly provider: SandboxProvider;

	constructor(provider: SandboxProvider) {
		this.provider = provider;
	}

	/** Starts `command` in the background; returns immediately with its id + log path. */
	start(input: { command: string; name?: string }): Effect.Effect<JobSnapshot, SandboxError> {
		const provider = this.provider;
		return Effect.gen(function* () {
			const command = input.command.trim();
			if (!command) return yield* Effect.fail(new SandboxError({ message: "A non-empty command is required." }));
			const id = `j-${randomUUID().slice(0, 8)}`;
			const hostDir = hostJobsDir(provider.workspace.hostPath);
			const guestDir = guestJobsDir(provider.workspace.execPath);
			const hostScript = join(hostDir, `${id}.sh`);
			const hostLog = join(hostDir, `${id}.log`);
			const guestScript = `${guestDir}/${id}.sh`;
			const guestLog = `${guestDir}/${id}.log`;
			const guestExit = `${guestDir}/${id}.exit`;
			const script = [
				"#!/bin/sh",
				"set +e",
				"(",
				command,
				")",
				"code=$?",
				`printf '%s\\n' "$code" > ${shellQuote(guestExit)}`,
				'exit "$code"',
				"",
			].join("\n");
			yield* Effect.tryPromise({
				try: async () => {
					await mkdir(hostDir, { recursive: true });
					await writeFile(hostScript, script, "utf8");
					await writeFile(hostLog, "", "utf8");
				},
				catch: (cause) => new SandboxError({ message: `Could not prepare the job: ${errorMessage(cause)}` }),
			});
			const launch =
				`boot=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || echo unknown); ` +
				`setsid sh ${shellQuote(guestScript)} > ${shellQuote(guestLog)} 2>&1 < /dev/null & ` +
				`pid=$!; printf '%s %s\\n' "$boot" "$pid"`;
			const result = yield* provider.withLease((lease) => lease.exec(launch, { timeoutMs: 15_000 }));
			if (result.code !== 0) {
				return yield* Effect.fail(
					new SandboxError({
						message: `Could not start the job (exit ${result.code}): ${(result.stderr || result.stdout).trim()}`,
					}),
				);
			}
			const line = result.stdout.trim().split("\n").at(-1)?.trim() ?? "";
			const match = /^(\S+)\s+(\d+)$/.exec(line);
			if (!match?.[1] || !match[2]) {
				return yield* Effect.fail(
					new SandboxError({ message: `Could not read the job pid from the box: ${line || result.stderr}` }),
				);
			}
			const meta: JobMetadata = {
				version: 1,
				id,
				...(input.name?.trim() ? { name: input.name.trim().slice(0, 80) } : {}),
				command,
				startedAt: new Date().toISOString(),
				pid: Number(match[2]),
				bootId: match[1],
				logFile: `${JOBS_DIR}/${id}.log`,
			};
			yield* Effect.tryPromise({
				try: () => writeFile(join(hostDir, `${id}.json`), `${JSON.stringify(meta, null, "\t")}\n`, "utf8"),
				catch: (cause) => new SandboxError({ message: `Could not record the job: ${errorMessage(cause)}` }),
			});
			return snapshotFromFiles(meta, null, false, true);
		});
	}

	/** Lists known jobs (newest last), checking liveness against the current box when running. */
	list(): Effect.Effect<JobSnapshot[], SandboxError> {
		const provider = this.provider;
		return Effect.gen(function* () {
			const hostDir = hostJobsDir(provider.workspace.hostPath);
			const entries = yield* Effect.tryPromise({
				try: async () => {
					try {
						return await readdir(hostDir);
					} catch (error) {
						if (isMissing(error)) return [];
						throw error;
					}
				},
				catch: (cause) => new SandboxError({ message: `Could not list jobs: ${errorMessage(cause)}` }),
			});
			const ids = entries
				.filter((entry) => entry.endsWith(".json"))
				.map((entry) => entry.slice(0, -".json".length))
				.filter((id) => SAFE_JOB_ID.test(id));
			if (ids.length === 0) return [];
			const metas: JobMetadata[] = [];
			for (const id of ids) {
				const meta = yield* readMetadata(hostDir, id);
				if (meta) metas.push(meta);
			}
			metas.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
			const exitByJob = new Map<string, string | null>();
			const stoppedByJob = new Map<string, boolean>();
			for (const meta of metas) {
				exitByJob.set(meta.id, yield* readText(join(hostDir, `${meta.id}.exit`)));
				const stopped = yield* readText(join(hostDir, `${meta.id}.stopped`));
				stoppedByJob.set(meta.id, stopped !== null);
			}
			const pending = metas.filter((meta) => exitByJob.get(meta.id) === null && !stoppedByJob.get(meta.id));
			const aliveByJob = new Map<string, boolean>();
			if (pending.length > 0) {
				// A cold/stopped remote has no live processes. If the box is running
				// or paused, check the recorded pids against the current guest boot.
				const remoteBox = yield* liveBox(provider);
				if (!remoteBox) {
					for (const meta of pending) aliveByJob.set(meta.id, false);
				} else if (remoteBox.state !== "paused") {
					const list = pending
						.map((meta) => meta.pid)
						.filter((pid) => Number.isInteger(pid) && pid > 0)
						.join(" ");
					const probe =
						`boot=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || echo unknown); ` +
						`printf 'boot %s\\n' "$boot"; ` +
						`for p in ${list}; do if kill -0 "$p" 2>/dev/null; then printf 'pid %s 1\\n' "$p"; else printf 'pid %s 0\\n' "$p"; fi; done`;
					const result = yield* provider.withLease((lease) => lease.exec(probe, { timeoutMs: 10_000 }));
					let guestBoot = "";
					const seen = new Set<number>();
					for (const line of result.stdout.split("\n")) {
						const parts = line.trim().split(/\s+/);
						if (parts[0] === "boot" && parts[1]) guestBoot = parts[1];
						if (parts[0] === "pid" && parts[1] && parts[2]) {
							const pid = Number(parts[1]);
							seen.add(pid);
							const alive = parts[2] === "1";
							for (const meta of pending) {
								if (meta.pid === pid) aliveByJob.set(meta.id, alive && meta.bootId === guestBoot);
							}
						}
					}
					for (const meta of pending) {
						if (!seen.has(meta.pid)) aliveByJob.set(meta.id, false);
					}
				}
			}
			return metas.map((meta) =>
				snapshotFromFiles(
					meta,
					exitByJob.get(meta.id) ?? null,
					stoppedByJob.get(meta.id) ?? false,
					aliveByJob.get(meta.id),
				),
			);
		});
	}

	/** Reads the tail of a job's captured output (host-side, never wakes the box). */
	logs(id: string, options: { tail?: number } = {}): Effect.Effect<JobLogResult, SandboxError> {
		const hostDir = hostJobsDir(this.provider.workspace.hostPath);
		return Effect.gen(function* () {
			if (!SAFE_JOB_ID.test(id)) {
				return yield* Effect.fail(new SandboxError({ message: `Invalid job id: ${id}` }));
			}
			const meta = yield* readMetadata(hostDir, id);
			if (!meta) return yield* Effect.fail(new SandboxError({ message: `No job found: ${id}` }));
			const raw = (yield* readText(join(hostDir, `${id}.log`))) ?? "";
			const exitRaw = yield* readText(join(hostDir, `${id}.exit`));
			const stopped = (yield* readText(join(hostDir, `${id}.stopped`))) !== null;
			let text = raw;
			let truncated = false;
			if (Buffer.byteLength(text, "utf8") > MAX_LOG_BYTES) {
				text = Buffer.from(text, "utf8").subarray(-MAX_LOG_BYTES).toString("utf8");
				truncated = true;
			}
			const lines = options.tail;
			if (lines !== undefined && lines > 0) {
				const split = text.split("\n");
				if (split.length > lines) {
					text = split.slice(-lines).join("\n");
					truncated = true;
				}
			}
			return {
				job: snapshotFromFiles(meta, exitRaw, stopped),
				text,
				truncated,
			};
		});
	}

	/** Stops a running job's process group and records it as stopped. */
	stop(id: string): Effect.Effect<JobSnapshot, SandboxError> {
		const provider = this.provider;
		const hostDir = hostJobsDir(provider.workspace.hostPath);
		return Effect.gen(function* () {
			if (!SAFE_JOB_ID.test(id)) {
				return yield* Effect.fail(new SandboxError({ message: `Invalid job id: ${id}` }));
			}
			const meta = yield* readMetadata(hostDir, id);
			if (!meta) return yield* Effect.fail(new SandboxError({ message: `No job found: ${id}` }));
			const exitRaw = yield* readText(join(hostDir, `${id}.exit`));
			const alreadyStopped = (yield* readText(join(hostDir, `${id}.stopped`))) !== null;
			if (exitRaw !== null || alreadyStopped) {
				return snapshotFromFiles(meta, exitRaw, alreadyStopped);
			}
			const box = yield* liveBox(provider);
			if (box) {
				const pid = meta.pid;
				const kill =
					`boot=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || echo unknown); ` +
					`if [ "$boot" = ${shellQuote(meta.bootId)} ]; then ` +
					`kill -TERM -- -${pid} 2>/dev/null || kill -TERM ${pid} 2>/dev/null || true; ` +
					`sleep 0.4; ` +
					`if kill -0 ${pid} 2>/dev/null; then kill -KILL -- -${pid} 2>/dev/null || kill -KILL ${pid} 2>/dev/null || true; fi; ` +
					`fi`;
				yield* provider.withLease((lease) => lease.exec(kill, { timeoutMs: 10_000 }));
			}
			yield* Effect.tryPromise({
				try: () => writeFile(join(hostDir, `${id}.stopped`), `${new Date().toISOString()}\n`, "utf8"),
				catch: (cause) =>
					new SandboxError({ message: `Could not record the stopped job: ${errorMessage(cause)}` }),
			});
			return snapshotFromFiles(meta, null, true);
		});
	}
}
