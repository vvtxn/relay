import { Cause, Effect, Layer, Option } from "effect";
import {
	Etag,
	Headers as HttpHeaders,
	HttpRouter,
	HttpServerError,
	HttpServerRequest,
	HttpServerResponse,
	HttpStaticServer,
} from "effect/http";
import { fileURLToPath } from "node:url";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { VERSION } from "@vvtxn/relay/version.ts";
import { causeMessage } from "@vvtxn/relay/core/effect.ts";
import type { HealthResponse } from "@vvtxn/client/protocol.ts";
import {
	handleCallback,
	handleCliHandoff,
	handleLocalLogin,
	handleLocalRegister,
	handleLogin,
	handleLogout,
	handOffBrowserSession,
} from "./auth-routes.ts";
import {
	handleCreateBox,
	handleGetBox,
	handleListBoxes,
	handlePauseBox,
	handleRemoveBox,
	handleResizeBox,
	handleResumeBox,
	handleStopBox,
} from "./boxes.ts";
import { resolveRequestUser } from "./identity.ts";
import {
	BadRequestError,
	error,
	ForbiddenError,
	json,
	NotFoundError,
	PayloadTooLargeError,
	requestUrl,
	UnauthorizedError,
} from "./http.ts";
import type { RequestServices, ServerServices } from "./services.ts";
import {
	handleConfig,
	handleCreateSession,
	handleListRuns,
	handleListSessions,
	handleListWorkspaces,
	handleMe,
	handleOpenSession,
	handleSendMessage,
} from "./sessions.ts";
import { handleEvents } from "./sse.ts";
import { handleListFiles } from "./files.ts";
import { handleGetArtifact, handleUploadAttachment } from "./artifacts.ts";
import { handleCancel } from "./cancel.ts";
import {
	handleRegisterWorkspace,
	handleUnregisterWorkspace,
	handleValidateWorkspace,
	handleWorkspace,
} from "./workspace.ts";
import { handleGetSettings, handleUpdateSettings } from "./settings.ts";
import {
	handleOAuthCancel,
	handleOAuthComplete,
	handleOAuthDisconnect,
	handleOAuthStart,
	handleRemoveConnection,
	handleSetConnection,
} from "./oauth-routes.ts";
import { handleListModels } from "./models.ts";
import { handleGetUsage } from "./usage.ts";
import { isLoopbackHost } from "./config.ts";

/** Route handlers may read the request service (and matched route context). */
type RouteEffect = Effect.Effect<
	HttpServerResponse.HttpServerResponse,
	unknown,
	HttpServerRequest.HttpServerRequest | HttpRouter.RouteContext
>;

/** Maps typed handler errors to status codes; anything else is a 500. */
function respond(effect: RouteEffect) {
	return effect.pipe(
		Effect.catchCause((cause) => {
			const failure = Cause.findErrorOption(cause);
			if (Option.isSome(failure)) {
				const err = failure.value;
				if (err instanceof UnauthorizedError) return Effect.succeed(error(401, err.message));
				if (err instanceof BadRequestError) return Effect.succeed(error(400, err.message));
				if (err instanceof ForbiddenError) return Effect.succeed(error(403, err.message));
				if (err instanceof NotFoundError) return Effect.succeed(error(404, err.message));
				if (err instanceof PayloadTooLargeError) return Effect.succeed(error(413, err.message));
			}
			return Effect.sync(() => {
				console.error("Unhandled server error:", causeMessage(cause));
				return error(500, "Internal server error");
			});
		}),
	);
}

function health(services: ServerServices): HttpServerResponse.HttpServerResponse {
	return json({
		status: "ok",
		version: VERSION,
		flavor: services.config.flavor,
		build: services.config.build,
		authMethods: services.config.authMethods,
		localSignup: services.config.localSignup,
	} satisfies HealthResponse);
}

function isStateChanging(method: string): boolean {
	return method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
}

/**
 * CSRF guard for browser requests: when an `Origin` header is present it must
 * match the configured public origin or the request's own origin. The CLI and
 * curl send no `Origin`, so they are unaffected.
 */
function originAllowed(services: ServerServices, request: HttpServerRequest.HttpServerRequest): boolean {
	const origin = Option.getOrUndefined(HttpHeaders.get(request.headers, "origin"));
	if (!origin) return true;
	let publicOrigin = "";
	try {
		publicOrigin = new URL(services.config.publicUrl).origin;
	} catch {
		publicOrigin = "";
	}
	return origin === publicOrigin || origin === requestUrl(request).origin;
}

/**
 * Keep browser traffic on the configured public origin when it arrives through
 * another loopback alias.
 *
 * OAuth handshake cookies are host-only, while GitHub redirects to the callback
 * in `RELAY_PUBLIC_URL`. Starting the flow on `localhost` would store the state
 * and PKCE cookies there, and the callback on `127.0.0.1` would never see them.
 */
function canonicalLoopbackRedirect(
	services: ServerServices,
	request: HttpServerRequest.HttpServerRequest,
): HttpServerResponse.HttpServerResponse | null {
	const { config } = services;
	if (!config.authMethods.includes("github")) return null;
	if (request.method !== "GET" && request.method !== "HEAD") return null;

	const url = requestUrl(request);
	let publicUrl: URL;
	try {
		publicUrl = new URL(config.publicUrl);
	} catch {
		return null;
	}
	if (!isLoopbackHost(url.hostname) || !isLoopbackHost(publicUrl.hostname)) return null;
	if (url.origin === publicUrl.origin) return null;

	// Only browser navigations and the login entrypoint. API clients, asset
	// requests, and SSE streams stay on whatever origin they used.
	const accept = Option.getOrUndefined(HttpHeaders.get(request.headers, "accept")) ?? "";
	if (url.pathname !== "/api/auth/login" && !accept.includes("text/html")) return null;

	return HttpServerResponse.redirect(`${publicUrl.origin}${url.pathname}${url.search}`);
}

/** Rejects cross-origin state-changing requests (all routes here live under /api). */
function withCsrf(services: ServerServices, effect: RouteEffect): RouteEffect {
	return Effect.gen(function* () {
		const request = yield* HttpServerRequest.HttpServerRequest;
		if (isStateChanging(request.method) && !originAllowed(services, request)) {
			return error(403, "Cross-origin request rejected");
		}
		return yield* effect;
	});
}

/** Resolves the caller for this request (401 when unauthenticated) and runs the handler. */
function authenticated(services: ServerServices, build: (services: RequestServices) => RouteEffect): RouteEffect {
	return withCsrf(
		services,
		Effect.gen(function* () {
			const request = yield* HttpServerRequest.HttpServerRequest;
			// A loopback-bound server that offers no GitHub auth exists for this
			// machine only; reject foreign Host headers so a DNS-rebinding page
			// cannot drive the agent through 127.0.0.1.
			if (
				isLoopbackHost(services.config.hostname) &&
				!services.config.authMethods.includes("github") &&
				!isLoopbackHost(requestUrl(request).hostname)
			) {
				return error(403, "This Relay server only accepts loopback requests");
			}
			const user = yield* resolveRequestUser(services, request);
			if (!user) return error(401, "Unauthorized");
			yield* handOffBrowserSession(services, request).pipe(Effect.catchCause(() => Effect.void));
			return yield* build({ ...services, user });
		}),
	);
}

/** Binds a handler that reads the current request. */
function withRequest<E>(
	build: (request: HttpServerRequest.HttpServerRequest) => Effect.Effect<HttpServerResponse.HttpServerResponse, E>,
): Effect.Effect<HttpServerResponse.HttpServerResponse, E, HttpServerRequest.HttpServerRequest> {
	return Effect.gen(function* () {
		const request = yield* HttpServerRequest.HttpServerRequest;
		return yield* build(request);
	});
}

/** Reads the current route's `:id` path parameter. */
function withSessionId<E>(
	build: (id: string) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, HttpServerRequest.HttpServerRequest>,
) {
	return Effect.gen(function* () {
		const params = yield* HttpRouter.params;
		const id = params.id ?? "";
		if (!id) return error(404, "Not found");
		return yield* build(id);
	});
}

/** Reads the current route's `:provider` path parameter. */
function withProvider<E>(
	build: (
		provider: string,
	) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, HttpServerRequest.HttpServerRequest>,
) {
	return Effect.gen(function* () {
		const params = yield* HttpRouter.params;
		const provider = params.provider ?? "";
		if (!provider) return error(404, "Not found");
		return yield* build(provider);
	});
}

/** Reads the current route's `:preset` path parameter. */
function withPreset<E>(
	build: (
		preset: string,
	) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, HttpServerRequest.HttpServerRequest>,
) {
	return Effect.gen(function* () {
		const params = yield* HttpRouter.params;
		const preset = params.preset ?? "";
		if (!preset) return error(404, "Not found");
		return yield* build(preset);
	});
}

/** Reads an artifact route's `:id`, `:kind`, and `:name` path parameters. */
function withArtifactRoute<E>(
	build: (
		id: string,
		kind: string,
		name: string,
	) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, HttpServerRequest.HttpServerRequest>,
) {
	return Effect.gen(function* () {
		const params = yield* HttpRouter.params;
		const id = params.id ?? "";
		const kind = params.kind ?? "";
		const name = params.name ?? "";
		if (!id || !kind || !name) return error(404, "Not found");
		return yield* build(id, kind, name);
	});
}

/** The static root: an explicit override, or the built web app next to the source. */
function staticRoot(services: ServerServices): string {
	return services.config.staticDir ?? fileURLToPath(new URL("../web/dist/", import.meta.url));
}

/**
 * `HttpStaticServer` reports a miss as `RouteNotFound` (so an enclosing router
 * can fall through); standing alone it means a plain 404.
 */
function isRouteNotFound(error: unknown): boolean {
	return error instanceof HttpServerError.HttpServerError && error.reason._tag === "RouteNotFound";
}

const platformLive = Layer.mergeAll(NodeServices.layer, NodeHttpPlatform.layer, Etag.layer);

/**
 * Builds the HTTP application: routes, auth gate, CSRF guard, error mapping,
 * and the static SPA fallback for non-API GET requests.
 *
 * Composed as a Layer so the same definition serves production
 * (`HttpRouter.serve`) and in-process (`HttpRouter.toWebHandler`) consumers.
 */
export function createAppLayer(services: ServerServices) {
	return HttpRouter.use((router) =>
		Effect.gen(function* () {
			const staticApp = yield* HttpStaticServer.make({
				root: staticRoot(services),
				index: "index.html",
				spa: true,
			});

			// Cloud OAuth cookies are host-only. Send browser traffic that reaches
			// us through another loopback alias to the configured public origin.
			yield* router.addGlobalMiddleware((handler) =>
				Effect.gen(function* () {
					const request = yield* HttpServerRequest.HttpServerRequest;
					const redirect = canonicalLoopbackRedirect(services, request);
					if (redirect) return redirect;
					return yield* handler;
				}),
			);

			// Health is always public. Each enabled method mounts its own sign-in
			// routes; logout is shared because it simply revokes the caller's
			// session, whichever method issued it.
			yield* router.add("GET", "/api/health", respond(Effect.succeed(health(services))));
			if (services.config.authMethods.includes("github")) {
				yield* router.add(
					"GET",
					"/api/auth/login",
					respond(
						withCsrf(
							services,
							withRequest((request) => handleLogin(services, request)),
						),
					),
				);
				yield* router.add(
					"GET",
					"/api/auth/callback",
					respond(
						withCsrf(
							services,
							withRequest((request) => handleCallback(services, request)),
						),
					),
				);
			}
			if (services.config.authMethods.includes("local")) {
				yield* router.add(
					"POST",
					"/api/auth/local/login",
					respond(
						withCsrf(
							services,
							withRequest((request) => handleLocalLogin(services, request)),
						),
					),
				);
				yield* router.add(
					"POST",
					"/api/auth/local/register",
					respond(
						withCsrf(
							services,
							withRequest((request) => handleLocalRegister(services, request)),
						),
					),
				);
			}
			yield* router.add(
				"POST",
				"/api/auth/logout",
				respond(
					withCsrf(
						services,
						withRequest((request) => handleLogout(services, request)),
					),
				),
			);
			// Browser → CLI handoff. Public in the route table because it resolves
			// the caller itself and needs to redirect unauthenticated browsers to
			// the sign-in panel instead of returning JSON 401.
			yield* router.add(
				"GET",
				"/api/auth/cli",
				respond(withRequest((request) => handleCliHandoff(services, request))),
			);

			// Account and settings
			yield* router.add("GET", "/api/me", respond(authenticated(services, (rs) => handleMe(rs))));
			yield* router.add("GET", "/api/config", respond(authenticated(services, (rs) => handleConfig(rs))));
			yield* router.add("GET", "/api/settings", respond(authenticated(services, (rs) => handleGetSettings(rs))));
			yield* router.add(
				"PUT",
				"/api/settings",
				respond(authenticated(services, (rs) => withRequest((request) => handleUpdateSettings(rs, request)))),
			);
			yield* router.add(
				"GET",
				"/api/models",
				respond(authenticated(services, (rs) => withRequest((request) => handleListModels(rs, request)))),
			);

			// Token usage per model, recorded by each run.
			yield* router.add("GET", "/api/usage", respond(authenticated(services, (rs) => handleGetUsage(rs))));

			// Subscription sign-in (Claude / ChatGPT OAuth)
			yield* router.add(
				"GET",
				"/api/oauth/:provider/start",
				respond(authenticated(services, (rs) => withProvider((provider) => handleOAuthStart(rs, provider)))),
			);
			yield* router.add(
				"POST",
				"/api/oauth/:provider/complete",
				respond(
					authenticated(services, (rs) =>
						withProvider((provider) =>
							withRequest((request) => handleOAuthComplete(rs, provider, request)),
						),
					),
				),
			);
			yield* router.add(
				"DELETE",
				"/api/oauth/:provider/pending",
				respond(authenticated(services, (rs) => withProvider((provider) => handleOAuthCancel(rs, provider)))),
			);
			yield* router.add(
				"DELETE",
				"/api/oauth/:provider",
				respond(
					authenticated(services, (rs) => withProvider((provider) => handleOAuthDisconnect(rs, provider))),
				),
			);

			// Connections: per-preset API keys (OAuth credentials use the routes above)
			yield* router.add(
				"PUT",
				"/api/connections/:preset",
				respond(
					authenticated(services, (rs) =>
						withPreset((preset) => withRequest((request) => handleSetConnection(rs, preset, request))),
					),
				),
			);
			yield* router.add(
				"DELETE",
				"/api/connections/:preset",
				respond(authenticated(services, (rs) => withPreset((preset) => handleRemoveConnection(rs, preset)))),
			);

			// Workspaces
			yield* router.add("GET", "/api/workspace", respond(authenticated(services, (rs) => handleWorkspace(rs))));
			yield* router.add(
				"GET",
				"/api/workspaces",
				respond(authenticated(services, (rs) => handleListWorkspaces(rs))),
			);
			yield* router.add(
				"GET",
				"/api/workspaces/validate",
				respond(
					authenticated(services, (rs) => withRequest((request) => handleValidateWorkspace(rs, request))),
				),
			);
			yield* router.add(
				"POST",
				"/api/workspaces",
				respond(
					authenticated(services, (rs) => withRequest((request) => handleRegisterWorkspace(rs, request))),
				),
			);
			yield* router.add(
				"DELETE",
				"/api/workspaces",
				respond(
					authenticated(services, (rs) => withRequest((request) => handleUnregisterWorkspace(rs, request))),
				),
			);

			// Runs are server-owned; clients attach to their sessions.
			yield* router.add("GET", "/api/runs", respond(authenticated(services, (rs) => handleListRuns(rs))));

			// Sessions
			yield* router.add(
				"GET",
				"/api/sessions",
				respond(authenticated(services, (rs) => withRequest((request) => handleListSessions(rs, request)))),
			);
			yield* router.add(
				"POST",
				"/api/sessions",
				respond(authenticated(services, (rs) => withRequest((request) => handleCreateSession(rs, request)))),
			);
			yield* router.add(
				"GET",
				"/api/sessions/:id",
				respond(authenticated(services, (rs) => withSessionId((id) => handleOpenSession(rs, id)))),
			);
			yield* router.add(
				"POST",
				"/api/sessions/:id/messages",
				respond(
					authenticated(services, (rs) =>
						withSessionId((id) => withRequest((request) => handleSendMessage(rs, id, request))),
					),
				),
			);
			yield* router.add(
				"POST",
				"/api/sessions/:id/cancel",
				respond(authenticated(services, (rs) => withSessionId((id) => handleCancel(rs, id)))),
			);
			yield* router.add(
				"GET",
				"/api/sessions/:id/events",
				respond(authenticated(services, (rs) => withSessionId((id) => handleEvents(rs, id)))),
			);
			yield* router.add(
				"GET",
				"/api/sessions/:id/files",
				respond(authenticated(services, (rs) => withSessionId((id) => handleListFiles(rs, id)))),
			);
			yield* router.add(
				"POST",
				"/api/sessions/:id/attachments",
				respond(
					authenticated(services, (rs) =>
						withSessionId((id) => withRequest((request) => handleUploadAttachment(rs, id, request))),
					),
				),
			);
			yield* router.add(
				"GET",
				"/api/sessions/:id/artifacts/:kind/:name",
				respond(
					authenticated(services, (rs) =>
						withArtifactRoute((id, kind, name) => handleGetArtifact(rs, id, kind, name)),
					),
				),
			);

			// Boxes are first-class pooled compute workers; their lifecycle is
			// independent of any thread.
			yield* router.add("GET", "/api/boxes", respond(authenticated(services, (rs) => handleListBoxes(rs))));
			yield* router.add(
				"POST",
				"/api/boxes",
				respond(authenticated(services, (rs) => withRequest((request) => handleCreateBox(rs, request)))),
			);
			yield* router.add(
				"GET",
				"/api/boxes/:id",
				respond(authenticated(services, (rs) => withSessionId((id) => handleGetBox(rs, id)))),
			);
			yield* router.add(
				"POST",
				"/api/boxes/:id/resize",
				respond(
					authenticated(services, (rs) =>
						withSessionId((id) => withRequest((request) => handleResizeBox(rs, id, request))),
					),
				),
			);
			yield* router.add(
				"POST",
				"/api/boxes/:id/pause",
				respond(authenticated(services, (rs) => withSessionId((id) => handlePauseBox(rs, id)))),
			);
			yield* router.add(
				"POST",
				"/api/boxes/:id/resume",
				respond(authenticated(services, (rs) => withSessionId((id) => handleResumeBox(rs, id)))),
			);
			yield* router.add(
				"POST",
				"/api/boxes/:id/stop",
				respond(authenticated(services, (rs) => withSessionId((id) => handleStopBox(rs, id)))),
			);
			yield* router.add(
				"DELETE",
				"/api/boxes/:id",
				respond(authenticated(services, (rs) => withSessionId((id) => handleRemoveBox(rs, id)))),
			);

			// Everything else: API fallbacks (JSON 404/405) and the static SPA for
			// non-API GET requests.
			yield* router.add(
				"*",
				"/*",
				respond(
					Effect.gen(function* () {
						const request = yield* HttpServerRequest.HttpServerRequest;
						const url = requestUrl(request);
						if (url.pathname.startsWith("/api/")) {
							// The old central dispatcher checked CSRF before routing, so
							// unknown state-changing API paths need it too.
							if (isStateChanging(request.method) && !originAllowed(services, request)) {
								return error(403, "Cross-origin request rejected");
							}
							const sessionMatch = url.pathname.match(
								/^\/api\/sessions\/([^/]+)(?:\/(messages|cancel|events|files|attachments|artifacts))?/,
							);
							if (sessionMatch) return error(405, "Method not allowed");
							return error(404, "Not found");
						}
						if (request.method === "GET") {
							return yield* staticApp.pipe(
								Effect.catchIf(isRouteNotFound, () => Effect.succeed(error(404, "Not found"))),
							);
						}
						return error(404, "Not found");
					}),
				),
			);
		}),
	);
}

// ---------------------------------------------------------------------------
// In-process adapter (mod.ts consumers)
// ---------------------------------------------------------------------------

type WebHandler = (request: Request) => Promise<Response>;

const webHandlers = new WeakMap<ServerServices, WebHandler>();

/**
 * Runs a request through the app without binding a socket for `mod.ts`
 * consumers. The web handler is built once per services instance.
 */
export async function handleRequest(services: ServerServices, request: Request): Promise<Response> {
	let handler = webHandlers.get(services);
	if (!handler) {
		const app = createAppLayer(services).pipe(Layer.provide(platformLive));
		handler = HttpRouter.toWebHandler(app, { disableLogger: true }).handler;
		webHandlers.set(services, handler);
	}
	return await handler(request);
}
