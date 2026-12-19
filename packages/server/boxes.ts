import { Effect } from "effect";
import type { HttpServerRequest } from "effect/http";
import type { HttpServerResponse } from "effect/http";
import { RESOURCE_PRESETS, isResourcePreset } from "@vvtxn/sandbox";
import type { SandboxStatus } from "@vvtxn/sandbox/types.ts";
import { validateWorkspacePath } from "@vvtxn/relay/core/workspace.ts";
import type {
	BoxListResponse,
	BoxProfileName,
	BoxResizeRequest,
	BoxResponse,
	CreateBoxRequest,
	StatusResponse,
} from "@vvtxn/client/protocol.ts";
import { buildRelayDefinition, readProjectConfig } from "./box-config.ts";
import { boxSummary } from "./box-summary.ts";
import { BadRequestError, error, ForbiddenError, json, NotFoundError, readJsonBody } from "./http.ts";
import type { RequestServices } from "./services.ts";
import { projectWorkspaceRoot } from "./workspaces/workspaces.ts";

function ownedBox(
	services: RequestServices,
	boxId: string,
): Effect.Effect<SandboxStatus, NotFoundError | ForbiddenError | Error> {
	return Effect.gen(function* () {
		const status = yield* services.boxes
			.status(boxId)
			.pipe(Effect.catchTag("SandboxError", (boxError) => Effect.fail(new Error(boxError.message))));
		if (!status) return yield* Effect.fail(new NotFoundError(`No box found: ${boxId}`));
		if (status.ownerId !== services.user.id) {
			return yield* Effect.fail(new ForbiddenError("This box belongs to another user"));
		}
		return status;
	});
}

function boxFailure(errorValue: { message: string }): HttpServerResponse.HttpServerResponse {
	return error(409, errorValue.message);
}

export function handleCreateBox(
	services: RequestServices,
	request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<HttpServerResponse.HttpServerResponse, BadRequestError | ForbiddenError | Error> {
	return Effect.gen(function* () {
		const body = (yield* readJsonBody<CreateBoxRequest>(request)) ?? {};
		const rawCwd = typeof body.cwd === "string" && body.cwd.trim() ? body.cwd : services.config.defaultCwd;
		const workspace = yield* Effect.tryPromise({
			try: () => validateWorkspacePath(rawCwd, services.config.workspaceRoots),
			catch: (cause) => new Error(cause instanceof Error ? cause.message : String(cause)),
		});
		if (!workspace.ok) {
			const ErrorClass = workspace.reason === "outside-roots" ? ForbiddenError : BadRequestError;
			return yield* Effect.fail(new ErrorClass(workspace.message));
		}
		const requested = body.profile;
		if (requested !== undefined && !isResourcePreset(requested)) {
			return yield* Effect.fail(
				new BadRequestError(`"profile" must be one of ${Object.keys(RESOURCE_PRESETS).join(", ")}`),
			);
		}
		const resolved = yield* Effect.tryPromise({
			try: async () => {
				const config = await readProjectConfig(workspace.path);
				return buildRelayDefinition(
					services.config.box.defaults,
					requested !== undefined ? { ...(config ?? {}), profile: requested } : config,
				);
			},
			catch: (cause) => new BadRequestError(cause instanceof Error ? cause.message : String(cause)),
		});
		const mounts = {
			workspace: projectWorkspaceRoot(services.config.box.workspaceRoot, services.user.id, workspace.path),
			cache: services.config.box.cacheDir,
		};
		const status = yield* services.boxes
			.create({
				ownerId: services.user.id,
				scope: workspace.path,
				definition: resolved.definition,
				mounts,
			})
			.pipe(Effect.catchTag("SandboxError", (boxError) => Effect.fail(new BadRequestError(boxError.message))));
		return json({ box: boxSummary(status) } satisfies BoxResponse, 201);
	});
}

export function handleListBoxes(
	services: RequestServices,
): Effect.Effect<HttpServerResponse.HttpServerResponse, Error> {
	return Effect.gen(function* () {
		const boxes = yield* services.boxes
			.list(services.user.id)
			.pipe(Effect.catchTag("SandboxError", (boxError) => Effect.fail(new Error(boxError.message))));
		return json({
			boxes: boxes.map((box) => boxSummary(box)),
		} satisfies BoxListResponse);
	});
}

export function handleGetBox(
	services: RequestServices,
	boxId: string,
): Effect.Effect<HttpServerResponse.HttpServerResponse, NotFoundError | ForbiddenError | Error> {
	return Effect.gen(function* () {
		const box = yield* ownedBox(services, boxId);
		return json({ box: boxSummary(box) } satisfies BoxResponse);
	});
}

export function handleResizeBox(
	services: RequestServices,
	boxId: string,
	request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<HttpServerResponse.HttpServerResponse, BadRequestError | NotFoundError | ForbiddenError | Error> {
	return Effect.gen(function* () {
		yield* ownedBox(services, boxId);
		const body = yield* readJsonBody<BoxResizeRequest>(request);
		if (!body || !isResourcePreset(body.profile)) {
			return yield* Effect.fail(
				new BadRequestError(`"profile" must be one of ${Object.keys(RESOURCE_PRESETS).join(", ")}`),
			);
		}
		const profile: BoxProfileName = body.profile;
		return yield* services.boxes.resize(boxId, RESOURCE_PRESETS[profile]).pipe(
			Effect.map((box) => json({ box: boxSummary(box) } satisfies BoxResponse)),
			Effect.catchTag("SandboxError", (boxError) => Effect.succeed(boxFailure(boxError))),
		);
	});
}

export function handlePauseBox(
	services: RequestServices,
	boxId: string,
): Effect.Effect<HttpServerResponse.HttpServerResponse, NotFoundError | ForbiddenError | Error> {
	return Effect.gen(function* () {
		yield* ownedBox(services, boxId);
		return yield* services.boxes.pause(boxId).pipe(
			Effect.map(() => json({ status: "ok" } satisfies StatusResponse)),
			Effect.catchTag("SandboxError", (boxError) => Effect.succeed(boxFailure(boxError))),
		);
	});
}

export function handleResumeBox(
	services: RequestServices,
	boxId: string,
): Effect.Effect<HttpServerResponse.HttpServerResponse, NotFoundError | ForbiddenError | Error> {
	return Effect.gen(function* () {
		yield* ownedBox(services, boxId);
		return yield* services.boxes.resume(boxId).pipe(
			Effect.map(() => json({ status: "ok" } satisfies StatusResponse)),
			Effect.catchTag("SandboxError", (boxError) => Effect.succeed(boxFailure(boxError))),
		);
	});
}

export function handleStopBox(
	services: RequestServices,
	boxId: string,
): Effect.Effect<HttpServerResponse.HttpServerResponse, NotFoundError | ForbiddenError | Error> {
	return Effect.gen(function* () {
		yield* ownedBox(services, boxId);
		return yield* services.boxes.stop(boxId).pipe(
			Effect.map(() => json({ status: "ok" } satisfies StatusResponse)),
			Effect.catchTag("SandboxError", (boxError) => Effect.succeed(boxFailure(boxError))),
		);
	});
}

export function handleRemoveBox(
	services: RequestServices,
	boxId: string,
): Effect.Effect<HttpServerResponse.HttpServerResponse, NotFoundError | ForbiddenError | Error> {
	return Effect.gen(function* () {
		yield* ownedBox(services, boxId);
		return yield* services.boxes.destroy(boxId).pipe(
			Effect.map(() => json({ status: "ok" } satisfies StatusResponse)),
			Effect.catchTag("SandboxError", (boxError) => Effect.succeed(boxFailure(boxError))),
		);
	});
}
