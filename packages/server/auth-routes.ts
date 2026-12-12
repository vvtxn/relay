import { Duration, Effect, Option, Result } from "effect";
import { Headers as HttpHeaders, HttpServerResponse, type HttpServerRequest } from "effect/http";
import {
	authenticate,
	clearStoredSession,
	GitHubAuthProvider,
	type GitHubProfile,
	LocalAuthProvider,
	readStoredSession,
	writeStoredSession,
} from "@vvtxn/relay/core/index.ts";
import { attempt, causeMessage, type StoreError } from "@vvtxn/relay/core/effect.ts";
import type { StatusResponse } from "@vvtxn/client/protocol.ts";
import type { ServerServices } from "./services.ts";
import { error, json, readJsonBody, requestUrl } from "./http.ts";
import { isSecureOrigin } from "./cookies.ts";
import { isLoopbackHost } from "./config.ts";
import { readBearerToken, readSessionToken, resolveRequestUser, SESSION_COOKIE, sessionTtlMs } from "./identity.ts";
import { OAUTH_RETURN_COOKIE, OAUTH_STATE_COOKIE, OAUTH_VERIFIER_COOKIE } from "./identity.ts";
import { buildAuthorizeUrl, createPkce, createState, exchangeCode, fetchGitHubProfile } from "./github-oauth.ts";

const OAUTH_COOKIE_MAX_AGE_SECONDS = 600;
const SECONDS_PER_DAY = 86_400;

function cookieOptions(services: ServerServices) {
	return {
		httpOnly: true,
		sameSite: "lax" as const,
		secure: isSecureOrigin(services.config.publicUrl),
		path: "/",
	};
}

/** Attach the signed-in session cookie to a response. */
function withSessionCookie(
	services: ServerServices,
	token: string,
	response: HttpServerResponse.HttpServerResponse,
): HttpServerResponse.HttpServerResponse {
	return HttpServerResponse.setCookieUnsafe(response, SESSION_COOKIE, token, {
		...cookieOptions(services),
		maxAge: Duration.seconds(services.config.sessionTtlDays * SECONDS_PER_DAY),
	});
}

/**
 * Hand a session to the local CLI so it acts as the same user. Browsers and the
 * terminal don't share cookies; this only applies when the server is on this
 * machine. It works for every sign-in method.
 */
function handOffSession(services: ServerServices, token: string): void {
	if (!isLoopbackHost(services.config.hostname)) return;
	writeStoredSession({ serverUrl: services.config.publicUrl, token, createdAt: new Date().toISOString() });
}

/**
 * Only allow same-origin relative paths as post-login destinations.
 *
 * Rejects protocol-relative (`//evil`), backslash-normalized (`/\evil`, which
 * browsers treat as `//evil`), control characters, and absurdly long values.
 */
export function safeReturnTo(value: string | null | undefined): string {
	if (!value || value.length > 2048 || !value.startsWith("/")) return "/";
	if (value.length > 1 && (value[1] === "/" || value[1] === "\\")) return "/";
	// oxlint-disable-next-line no-control-regex -- reject control chars in redirect targets
	if (/[\u0000-\u001f\u007f\\]/.test(value)) return "/";
	return value;
}

/** Match a GitHub profile against the allowlist of logins or numeric ids. */
export function isGithubAllowed(allowed: string[], profile: GitHubProfile): boolean {
	if (allowed.length === 0) return true;
	const id = profile.id === undefined || profile.id === null ? "" : String(profile.id);
	const login = (profile.login ?? "").toLowerCase();
	return allowed.some((entry) => entry === id || entry === login);
}

export function handleLogin(
	services: ServerServices,
	request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<HttpServerResponse.HttpServerResponse, Error> {
	return Effect.gen(function* () {
		const { config } = services;
		const returnTo = safeReturnTo(requestUrl(request).searchParams.get("returnTo"));

		const { verifier, challenge } = yield* attempt(() => createPkce());
		const state = createState();
		const redirectUri = `${config.publicUrl}/api/auth/callback`;
		const authorizeUrl = buildAuthorizeUrl({
			clientId: config.githubClientId,
			redirectUri,
			state,
			challenge,
		});

		const options = { ...cookieOptions(services), maxAge: Duration.seconds(OAUTH_COOKIE_MAX_AGE_SECONDS) };
		let response = HttpServerResponse.redirect(authorizeUrl);
		response = HttpServerResponse.setCookieUnsafe(response, OAUTH_STATE_COOKIE, state, options);
		response = HttpServerResponse.setCookieUnsafe(response, OAUTH_VERIFIER_COOKIE, verifier, options);
		response = HttpServerResponse.setCookieUnsafe(response, OAUTH_RETURN_COOKIE, returnTo, options);
		return response;
	});
}

export function handleCallback(
	services: ServerServices,
	request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<HttpServerResponse.HttpServerResponse> {
	const run = Effect.gen(function* () {
		const { config } = services;
		const url = requestUrl(request);

		const oauthError = url.searchParams.get("error");
		if (oauthError) return error(400, url.searchParams.get("error_description") ?? oauthError);

		const expectedState = request.cookies[OAUTH_STATE_COOKIE];
		const verifier = request.cookies[OAUTH_VERIFIER_COOKIE];
		const returnTo = safeReturnTo(request.cookies[OAUTH_RETURN_COOKIE]);
		const code = url.searchParams.get("code");
		const state = url.searchParams.get("state");

		if (!code || !state || !expectedState || state !== expectedState || !verifier) {
			return error(400, "Invalid OAuth callback");
		}

		const accessToken = yield* attempt(() =>
			exchangeCode({
				clientId: config.githubClientId,
				clientSecret: config.githubClientSecret,
				code,
				redirectUri: `${config.publicUrl}/api/auth/callback`,
				verifier,
			}),
		);
		const profile = yield* attempt(() => fetchGitHubProfile(accessToken));
		if (!isGithubAllowed(config.allowedGithub, profile)) {
			return error(403, "GitHub account is not authorized");
		}
		const user = yield* authenticate(new GitHubAuthProvider(), profile, services.userStore);
		const { token } = yield* services.authSessions.create(user.id, sessionTtlMs(services));
		handOffSession(services, token);

		let response = HttpServerResponse.redirect(returnTo);
		response = withSessionCookie(services, token, response);
		response = HttpServerResponse.expireCookieUnsafe(response, OAUTH_STATE_COOKIE, cookieOptions(services));
		response = HttpServerResponse.expireCookieUnsafe(response, OAUTH_VERIFIER_COOKIE, cookieOptions(services));
		response = HttpServerResponse.expireCookieUnsafe(response, OAUTH_RETURN_COOKIE, cookieOptions(services));
		return response;
	});

	return run.pipe(
		Effect.catchCause((cause) => Effect.succeed(error(400, causeMessage(cause) || "GitHub authentication failed"))),
	);
}

export function handleLogout(
	services: ServerServices,
	request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<HttpServerResponse.HttpServerResponse, StoreError> {
	return Effect.gen(function* () {
		const token = readSessionToken(request);
		if (token) {
			yield* services.authSessions.revoke(token);
			if (readStoredSession()?.token === token) clearStoredSession();
		}
		const response = json({ status: "ok" } satisfies StatusResponse);
		return HttpServerResponse.expireCookieUnsafe(response, SESSION_COOKIE, cookieOptions(services));
	});
}

/**
 * GET /api/auth/cli?port=<port>&state=<state> — hand a session to a CLI.
 *
 * The CLI listens on its own loopback port and opens this URL. When the browser
 * is not signed in yet, it is sent to the app with `returnTo` pointing back
 * here; the sign-in panel forwards it after a successful login. This is what
 * makes `relay login` work against a hosted server, where the loopback-only
 * `~/.relay/session.json` handoff cannot apply.
 */
export function handleCliHandoff(services: ServerServices, request: HttpServerRequest.HttpServerRequest) {
	return Effect.gen(function* () {
		// A handoff is a browser navigation, not an API call. Reject one that a
		// different site initiated so a hostile page cannot drive a signed-in
		// browser into minting a CLI session. Browsers that omit the header (and
		// non-browser clients) are unaffected, mirroring the Origin-based CSRF guard.
		const site = Option.getOrUndefined(HttpHeaders.get(request.headers, "sec-fetch-site"));
		if (site === "cross-site") return error(403, "Cross-site sign-in handoff rejected");

		const url = requestUrl(request);
		// `force=github` skips an existing session or loopback auto-auth so the
		// terminal can deliberately sign in with GitHub even when local auth is
		// enabled and would otherwise shadow the sign-in panel.
		if (url.searchParams.get("force") === "github" && services.config.authMethods.includes("github")) {
			const handoff = new URL(url.pathname, services.config.publicUrl);
			for (const [key, value] of url.searchParams) {
				if (key !== "force") handoff.searchParams.set(key, value);
			}
			const login = new URL("/api/auth/login", services.config.publicUrl);
			login.searchParams.set("returnTo", `${handoff.pathname}${handoff.search}`);
			return HttpServerResponse.redirect(login.toString());
		}
		const returnTo = `${url.pathname}${url.search}`;
		const user = yield* resolveRequestUser(services, request);
		if (!user) {
			return HttpServerResponse.redirect(`/?returnTo=${encodeURIComponent(returnTo)}`);
		}

		const port = Number(url.searchParams.get("port"));
		const state = url.searchParams.get("state") ?? "";
		if (!Number.isInteger(port) || port < 1 || port > 65_535 || state.length === 0) {
			return error(400, "Invalid CLI sign-in request");
		}

		const { token } = yield* services.authSessions.create(user.id, sessionTtlMs(services));
		const target = new URL(`http://127.0.0.1:${port}/`);
		target.searchParams.set("token", token);
		target.searchParams.set("state", state);
		return HttpServerResponse.redirect(target.toString());
	});
}

interface LocalAuthBody {
	username?: unknown;
	password?: unknown;
	name?: unknown;
}

function readLocalCredentials(body: LocalAuthBody): { username: string; password: string } | null {
	const username = typeof body.username === "string" ? body.username.trim() : "";
	const password = typeof body.password === "string" ? body.password : "";
	return username.length > 0 && password.length > 0 ? { username, password } : null;
}

/** POST /api/auth/local/login — username/password sign-in with a real local account. */
export function handleLocalLogin(services: ServerServices, request: HttpServerRequest.HttpServerRequest) {
	return Effect.gen(function* () {
		if (!services.config.authMethods.includes("local")) return error(404, "Local sign-in is not available");
		const body = yield* readJsonBody<LocalAuthBody>(request);
		const credentials = readLocalCredentials(body);
		if (!credentials) return error(400, "Username and password are required");

		const user = yield* Effect.result(
			authenticate(new LocalAuthProvider(services.localCredentials), credentials, services.userStore),
		);
		if (Result.isFailure(user)) {
			// Wrong credentials are a normal 401. A storage failure is not a
			// credential problem; surface it as a server error and log the cause
			// instead of telling the user their password is wrong.
			if (user.failure.message === "Invalid username or password") {
				return error(401, "Invalid username or password");
			}
			console.error("relay auth: local sign-in failed:", user.failure.message);
			return error(500, "Could not sign in right now");
		}

		const { token } = yield* services.authSessions.create(user.success.id, sessionTtlMs(services));
		handOffSession(services, token);
		return withSessionCookie(services, token, json({ status: "ok" } satisfies StatusResponse));
	});
}

/** POST /api/auth/local/register — create a local account when sign-up is enabled. */
export function handleLocalRegister(services: ServerServices, request: HttpServerRequest.HttpServerRequest) {
	return Effect.gen(function* () {
		if (!services.config.authMethods.includes("local")) return error(404, "Local sign-in is not available");
		if (!services.config.localSignup) return error(403, "Local account sign-up is disabled");

		const body = yield* readJsonBody<LocalAuthBody>(request);
		const credentials = readLocalCredentials(body);
		if (!credentials) return error(400, "Username and password are required");
		const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : undefined;

		const created = yield* Effect.result(
			services.localCredentials.create({ ...credentials, ...(name ? { name } : {}) }),
		);
		if (Result.isFailure(created)) return error(400, created.failure.message);

		const account = created.success;
		const user = yield* services.userStore.resolve({
			provider: "local",
			subject: account.username,
			...(account.name ? { name: account.name } : {}),
		});
		const { token } = yield* services.authSessions.create(user.id, sessionTtlMs(services));
		handOffSession(services, token);
		return withSessionCookie(services, token, json({ status: "ok" } satisfies StatusResponse));
	});
}

/**
 * Hand a signed-in browser's session to the CLI. The callback writes the handoff
 * only at login, so a browser that was already signed in left the terminal
 * unauthorized. This runs on cookie-authenticated requests and replaces the
 * handoff only when it is missing or no longer resolves, so a live token for
 * another session (another browser) keeps the terminal's identity.
 */
export function handOffBrowserSession(
	services: ServerServices,
	request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<void, StoreError> {
	return Effect.gen(function* () {
		const token = request.cookies[SESSION_COOKIE];
		if (!token || readBearerToken(request)) return;
		if (!isLoopbackHost(services.config.hostname)) return;
		const stored = readStoredSession();
		if (stored?.token === token) return;
		if (stored && (yield* services.authSessions.resolve(stored.token))) return;
		writeStoredSession({ serverUrl: services.config.publicUrl, token, createdAt: new Date().toISOString() });
	});
}
