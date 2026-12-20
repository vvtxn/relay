import { Effect } from "effect";
import type { HttpServerResponse } from "effect/http";
import type { RemoteResponse } from "@vvtxn/client/protocol.ts";
import { BadRequestError, json, type NotFoundError } from "./http.ts";
import { resolveRemoteTarget, type RemoteTarget } from "./remotes.ts";
import type { RequestServices } from "./services.ts";
import { openSessionHandle } from "./sessions.ts";

/** Resolves the session's project + durable workspace into a remote target. */
function targetFor(
	services: RequestServices,
	sessionId: string,
): Effect.Effect<RemoteTarget, NotFoundError | BadRequestError> {
	return Effect.gen(function* () {
		const handle = yield* openSessionHandle(services, sessionId);
		return yield* resolveRemoteTarget(
			{ config: services.config, workspaces: services.workspaces },
			{ sessionId, ownerId: services.user.id, projectCwd: handle.getHeader().cwd },
		).pipe(Effect.mapError((error) => new BadRequestError(error.message)));
	});
}

function requireBoxes(services: RequestServices): Effect.Effect<void, BadRequestError> {
	if (!services.boxes.enabled) {
		return Effect.fail(new BadRequestError("Boxes are disabled on this server"));
	}
	return Effect.void;
}

export function handleGetRemote(
	services: RequestServices,
	sessionId: string,
): Effect.Effect<HttpServerResponse.HttpServerResponse, NotFoundError> {
	return Effect.gen(function* () {
		yield* openSessionHandle(services, sessionId);
		const remote = yield* services.remotes.status(sessionId);
		return json({ remote } satisfies RemoteResponse);
	});
}

export function handleWakeRemote(
	services: RequestServices,
	sessionId: string,
): Effect.Effect<HttpServerResponse.HttpServerResponse, NotFoundError | BadRequestError> {
	return Effect.gen(function* () {
		yield* requireBoxes(services);
		const target = yield* targetFor(services, sessionId);
		const remote = yield* services.remotes
			.wake(target)
			.pipe(Effect.mapError((error) => new BadRequestError(error.message)));
		return json({ remote } satisfies RemoteResponse);
	});
}

export function handleSleepRemote(
	services: RequestServices,
	sessionId: string,
): Effect.Effect<HttpServerResponse.HttpServerResponse, NotFoundError | BadRequestError> {
	return Effect.gen(function* () {
		yield* requireBoxes(services);
		yield* openSessionHandle(services, sessionId);
		const remote = yield* services.remotes
			.sleep(sessionId)
			.pipe(Effect.mapError((error) => new BadRequestError(error.message)));
		return json({ remote } satisfies RemoteResponse);
	});
}

export function handleStopRemote(
	services: RequestServices,
	sessionId: string,
): Effect.Effect<HttpServerResponse.HttpServerResponse, NotFoundError | BadRequestError> {
	return Effect.gen(function* () {
		yield* requireBoxes(services);
		yield* openSessionHandle(services, sessionId);
		const remote = yield* services.remotes
			.stop(sessionId)
			.pipe(Effect.mapError((error) => new BadRequestError(error.message)));
		return json({ remote } satisfies RemoteResponse);
	});
}
