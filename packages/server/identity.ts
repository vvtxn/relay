import { Effect, Option } from "effect";
import { Headers as HttpHeaders, type HttpServerRequest } from "effect/http";
import type { AuthenticatedUser } from "@vvtxn/relay/core/index.ts";
import type { StoreError } from "@vvtxn/relay/core/effect.ts";
import { isLoopbackHost } from "./config.ts";
import type { ServerServices } from "./services.ts";
import { requestUrl } from "./http.ts";

/** Session cookie issued by GitHub or local-account sign-in. */
export const SESSION_COOKIE = "relay_cloud_session";
/** Short-lived OAuth handshake cookies. */
export const OAUTH_STATE_COOKIE = "relay_oauth_state";
export const OAUTH_VERIFIER_COOKIE = "relay_oauth_verifier";
export const OAUTH_RETURN_COOKIE = "relay_oauth_return";

export function sessionTtlMs(services: ServerServices): number {
	return services.config.sessionTtlDays * 24 * 60 * 60 * 1000;
}

export function readBearerToken(request: HttpServerRequest.HttpServerRequest): string | null {
	const header = Option.getOrUndefined(HttpHeaders.get(request.headers, "authorization"));
	if (!header?.startsWith("Bearer ")) return null;
	const token = header.slice("Bearer ".length).trim();
	return token.length > 0 ? token : null;
}

/** Session token from an `Authorization: Bearer` header or the cookie. */
export function readSessionToken(request: HttpServerRequest.HttpServerRequest): string | null {
	return readBearerToken(request) ?? request.cookies[SESSION_COOKIE] ?? null;
}

/** The seeded identity a loopback request resolves to without a token, if enabled. */
function loopbackLocalUser(
	services: ServerServices,
	request: HttpServerRequest.HttpServerRequest,
): AuthenticatedUser | null {
	if (!services.config.authMethods.includes("local")) return null;
	// Auto-auth is for this machine only: any other host must present a token.
	if (!isLoopbackHost(requestUrl(request).hostname)) return null;
	return services.localUser;
}

/**
 * Resolve the caller: a session token wins (GitHub or a local account),
 * otherwise a loopback request may act as the server's own local identity.
 */
export function resolveRequestUser(
	services: ServerServices,
	request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<AuthenticatedUser | null, StoreError> {
	const token = readSessionToken(request);
	if (!token) return Effect.succeed(loopbackLocalUser(services, request));
	return Effect.gen(function* () {
		const session = yield* services.authSessions.resolve(token, sessionTtlMs(services));
		// A stale token from another server/mode falls back to loopback auth.
		if (!session) return loopbackLocalUser(services, request);
		return yield* services.userStore.getById(session.userId);
	});
}
