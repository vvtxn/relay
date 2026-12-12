/** Server configuration — read once from the environment at startup. */

import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ProviderKind } from "@vvtxn/relay/api/types.ts";
import { homeDir, relayDir, serverBuild, type ServerBuild } from "@vvtxn/relay/core/paths.ts";
import { validateWorkspacePathSync } from "@vvtxn/relay/core/workspace.ts";
import { isBoxProfile, profileRank, profileResources } from "@vvtxn/box/profiles.ts";
import type { BoxManagerConfig, BoxProfile, BoxSecret } from "@vvtxn/box/types.ts";
import type { AuthMethod } from "@vvtxn/client/protocol.ts";

/** Product mode. Cloud is the primary deployment; local is the self-hosted desktop mode. */
export type RelayFlavor = "local" | "cloud";

/** Backend holding per-user settings (the LLM API key). */
export type SettingsStoreBackend = "file" | "database";

/** Local SQLite file or a remote Turso/libSQL database. */
export type DatabaseBackend =
	| { kind: "local"; path: string; url: string }
	| { kind: "turso"; url: string; authToken: string };

export interface ServerConfig {
	/** Product mode. */
	flavor: RelayFlavor;
	/** Build serving this process: source (`dev`) or the installed executable (`prod`). */
	build: ServerBuild;
	/** Port to listen on. */
	port: number;
	/** Hostname to bind. Localhost-only by default. */
	hostname: string;
	/** LLM API flavor the server talks to. */
	provider: ProviderKind;
	/** Base URL for the LLM provider. */
	baseURL: string;
	/** Model passed to the provider. */
	model: string;
	/** Sampling temperature. */
	temperature: number;
	/** Context window budget for trimming. */
	maxTokens: number;
	/** Turns to preserve when trimming context. */
	preserveRecentTurns: number;
	/** Max completion tokens per LLM message. */
	maxCompletionTokens: number;
	/** Allow users to point Relay at a custom LLM base URL. Local-only by default. */
	allowCustomLlm: boolean;
	/** Database backend and its connection details. */
	database: DatabaseBackend;
	/** Authentication methods this server offers. */
	authMethods: AuthMethod[];
	/** Allow visitors to create local accounts. */
	localSignup: boolean;
	/** GitHub App client id (empty in local mode). */
	githubClientId: string;
	/** GitHub App client secret (empty in local mode). */
	githubClientSecret: string;
	/** Public base URL of this server, used to build the OAuth redirect URI. */
	publicUrl: string;
	/** Session lifetime in days (sliding). */
	sessionTtlDays: number;
	/** Default workspace cwd when a client doesn't specify one (server's cwd). */
	defaultCwd: string;
	/** Absolute roots a session workspace must sit within (empty = allow any). */
	workspaceRoots: string[];
	/** Maximum persisted sessions kept per owner and workspace. `0` = unlimited. */
	maxSessionsPerWorkspace: number;
	/** Allowed GitHub logins or numeric ids (empty = allow any). */
	allowedGithub: string[];
	/** Backend storing per-user API keys: local files (default) or the database. */
	settingsStore: SettingsStoreBackend;
	/** Directory for local state: settings files and the generated master key. */
	dataDir: string;
	/** Master key (base64url/hex, 32 bytes) for encrypting per-user secrets. */
	secretKey: string | null;
	/** File holding the master key; used when `secretKey` is unset. */
	secretKeyFile: string | null;
	/** Directory containing the built web app to serve statically, when present. */
	staticDir: string | null;
	/** Isolated box runtime configuration. Disabled by default. The installed executable bundles the native Microsandbox
runtime; the host still needs KVM/hypervisor access. */
	box: BoxManagerConfig;
}

const DEFAULT_PORT = 7433;
/** Source runs default here so an installed binary can keep {@link DEFAULT_PORT} bound. */
const DEFAULT_DEV_PORT = 7444;
const DEFAULT_HOSTNAME = "127.0.0.1";
const DEFAULT_OPENAI_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com/v1";
const DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash";
const DEFAULT_SESSION_TTL_DAYS = 30;
const DEFAULT_CLOUD_SESSION_LIMIT = 10;

/** Trimmed, non-empty env value. Empty values count as unset. */
function envValue(env: Record<string, string | undefined>, key: string): string | undefined {
	const value = env[key]?.trim();
	return value ? value : undefined;
}

/** Resolve a path, expanding a leading `~` when the home directory is known. */
function expandHomePath(value: string): string {
	if (value === "~" || value.startsWith("~/")) {
		const home = homeDir();
		if (home) return resolve(home, value.slice(2));
	}
	return resolve(value);
}

/** Comma-separated list, trimmed and without empties. */
function parseList(value: string | undefined): string[] {
	if (!value) return [];
	return value
		.split(",")
		.map((part) => part.trim())
		.filter(Boolean);
}

/** Parse a positive integer env var, throwing on malformed values. */
function positiveInt(value: string | undefined, fallback: number, name: string, max: number): number {
	if (value === undefined || value === "") return fallback;
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed <= 0 || parsed > max) {
		throw new Error(`${name} must be a positive integer <= ${max} (got "${value}")`);
	}
	return parsed;
}

/** Parse a non-negative integer env var. Zero is meaningful for session limits. */
function nonNegativeInt(value: string | undefined, fallback: number, name: string, max: number): number {
	if (value === undefined || value === "") return fallback;
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < 0 || parsed > max) {
		throw new Error(`${name} must be a non-negative integer <= ${max} (got "${value}")`);
	}
	return parsed;
}

/** Parse a boolean env var, throwing on malformed values. */
function booleanEnv(value: string | undefined, fallback: boolean, name: string): boolean {
	if (value === undefined || value === "") return fallback;
	const normalized = value.toLowerCase();
	if (["1", "true", "yes", "on"].includes(normalized)) return true;
	if (["0", "false", "no", "off"].includes(normalized)) return false;
	throw new Error(`${name} must be a boolean (got "${value}")`);
}

function boxProfileEnv(value: string | undefined, fallback: BoxProfile, name: string): BoxProfile {
	if (value === undefined || value === "") return fallback;
	if (!isBoxProfile(value)) {
		throw new Error(`${name} must be "tiny", "small", or "medium" (got "${value}")`);
	}
	return value;
}

/** GitHub host from a project's origin remote, for mirroring local gh auth. */
function projectGitHost(cwd: string): string | undefined {
	try {
		const remote = execFileSync("git", ["-C", cwd, "remote", "get-url", "origin"], {
			encoding: "utf8",
			timeout: 2_000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		const scp = /^[^@/\s]+@([^:/\s]+):/.exec(remote);
		if (scp?.[1]) return scp[1];
		const url = new URL(remote);
		return url.protocol === "ssh:" ||
			url.protocol === "git:" ||
			url.protocol === "https:" ||
			url.protocol === "http:"
			? url.hostname
			: undefined;
	} catch {
		return undefined;
	}
}

/** Read the signed-in host token from the GitHub CLI, when available. */
function hostGitHubToken(host: string): string | undefined {
	try {
		const token = execFileSync("gh", ["auth", "token", "--hostname", host], {
			encoding: "utf8",
			timeout: 5_000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return token || undefined;
	} catch {
		return undefined;
	}
}

function boxConfigFromEnv(
	env: Record<string, string | undefined>,
	options: { flavor: RelayFlavor; defaultCwd: string; mirrorHostGit: boolean },
): BoxManagerConfig {
	const dataDir = expandHomePath(envValue(env, "RELAY_BOX_DATA_DIR") ?? join(relayDir(), "boxes"));
	const cacheDir = expandHomePath(envValue(env, "RELAY_BOX_CACHE_DIR") ?? join(relayDir(), "box-cache"));
	const workspaceRoot = expandHomePath(
		envValue(env, "RELAY_SESSION_WORKSPACE_ROOT") ?? join(relayDir(), "workspaces"),
	);
	// `small` is the default ceiling so every selectable profile fits the
	// default memory budget. Raise both to enable `medium`.
	const maxProfile = boxProfileEnv(env.RELAY_BOX_MAX_PROFILE, "small", "RELAY_BOX_MAX_PROFILE");
	const requestedProfile = boxProfileEnv(env.RELAY_BOX_PROFILE, "tiny", "RELAY_BOX_PROFILE");
	const explicitToken =
		envValue(env, "RELAY_BOX_GITHUB_TOKEN") ?? envValue(env, "GITHUB_TOKEN") ?? envValue(env, "GH_TOKEN");
	// A single-user server mirrors the operator's own `gh` session into the box
	// pool: local mode always, and cloud mode while it is bound to loopback. The
	// token stays on the host and is substituted only for the git host. A
	// network-exposed server belongs to many users, so it never reads the host's
	// login and needs an explicit token instead.
	const gitHost =
		envValue(env, "RELAY_BOX_GIT_HOST") ??
		(options.mirrorHostGit ? projectGitHost(options.defaultCwd) : undefined) ??
		"github.com";
	// `gh` talks to api.github.com; git push uses github.com. Both must be
	// allowed for the placeholder to be substituted.
	const gitHosts = gitHost === "github.com" ? ["github.com", "api.github.com", "uploads.github.com"] : [gitHost];
	// Resolved per lease: `gh auth login` or a rotated token applies to the next
	// box instead of requiring a server restart. A changed set recreates the VM.
	const resolveSecrets = (): readonly BoxSecret[] => {
		const token = explicitToken ?? (options.mirrorHostGit ? hostGitHubToken(gitHost) : undefined);
		return token ? [{ envVar: "GITHUB_TOKEN", value: token, allowedHosts: gitHosts }] : [];
	};
	const profile = profileRank(requestedProfile) > profileRank(maxProfile) ? maxProfile : requestedProfile;
	const resources = profileResources(profile);
	// Pause/stop/retention accept zero to disable that transition.
	const pauseMs = nonNegativeInt(env.RELAY_BOX_PAUSE_MS, 5 * 60_000, "RELAY_BOX_PAUSE_MS", 24 * 60 * 60_000);
	const stopMs = nonNegativeInt(env.RELAY_BOX_STOP_MS, 60 * 60_000, "RELAY_BOX_STOP_MS", 7 * 24 * 60 * 60_000);
	return {
		enabled: booleanEnv(env.RELAY_BOX, true, "RELAY_BOX"),
		dataDir,
		cacheDir,
		workspaceRoot,
		maxRunning: positiveInt(env.RELAY_BOX_MAX_RUNNING, 4, "RELAY_BOX_MAX_RUNNING", 64),
		maxCpus: positiveInt(env.RELAY_BOX_MAX_CPUS, 8, "RELAY_BOX_MAX_CPUS", 64),
		maxMemoryMiB: positiveInt(env.RELAY_BOX_MEMORY_BUDGET_MIB, 6144, "RELAY_BOX_MEMORY_BUDGET_MIB", 1_048_576),
		vmOverheadMiB: positiveInt(env.RELAY_BOX_VM_OVERHEAD_MIB, 128, "RELAY_BOX_VM_OVERHEAD_MIB", 65_536),
		pauseMs,
		stopMs,
		acquireTimeoutMs: positiveInt(
			env.RELAY_BOX_ACQUIRE_TIMEOUT_MS,
			10 * 60_000,
			"RELAY_BOX_ACQUIRE_TIMEOUT_MS",
			60 * 60_000,
		),
		retentionMs: nonNegativeInt(
			env.RELAY_BOX_RETENTION_MS,
			24 * 60 * 60_000,
			"RELAY_BOX_RETENTION_MS",
			365 * 24 * 60 * 60_000,
		),
		maxProfile,
		secrets: resolveSecrets,
		defaults: {
			image: env.RELAY_BOX_IMAGE?.trim() || "auto",
			profile,
			maxProfile,
			cpus: positiveInt(env.RELAY_BOX_CPUS, resources.cpus, "RELAY_BOX_CPUS", 64),
			memoryMiB: positiveInt(env.RELAY_BOX_MEMORY_MIB, resources.memoryMiB, "RELAY_BOX_MEMORY_MIB", 65_536),
			rootDiskMiB: positiveInt(
				env.RELAY_BOX_ROOT_DISK_MIB,
				resources.rootDiskMiB,
				"RELAY_BOX_ROOT_DISK_MIB",
				1_048_576,
			),
			env: {},
			exclude: [],
		},
	};
}

/** True for hostnames that only accept local connections. */
export function isLoopbackHost(host: string): boolean {
	const normalized = host.trim().toLowerCase().replace(/\.$/, "");
	if (normalized === "localhost" || normalized === "::1" || normalized === "[::1]") return true;
	// Only accept a full 127.0.0.0/8 IPv4 literal. A prefix check would treat
	// attacker-controlled names like `127.evil` as loopback.
	const parts = normalized.split(".");
	if (parts.length !== 4 || parts[0] !== "127") return false;
	return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

/** Bracket an IPv6 literal for use in an origin. */
function originHost(host: string): string {
	return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/** Validate the public origin used for OAuth callbacks and secure cookies. */
function resolvePublicUrl(env: Record<string, string | undefined>, hostname: string, port: number): string {
	const value = envValue(env, "RELAY_PUBLIC_URL") ?? `http://${originHost(hostname)}:${port}`;
	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		throw new Error("RELAY_PUBLIC_URL must be a valid absolute URL");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("RELAY_PUBLIC_URL must use http or https");
	}
	if (parsed.search || parsed.hash) {
		throw new Error("RELAY_PUBLIC_URL must not include a query string or fragment");
	}
	return `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, "");
}

function parseFlavor(env: Record<string, string | undefined>): RelayFlavor {
	const value = envValue(env, "RELAY_FLAVOR");
	if (!value) return "cloud";
	if (value !== "local" && value !== "cloud") {
		throw new Error(`RELAY_FLAVOR must be "local" or "cloud" (got "${value}")`);
	}
	return value;
}

function parseProvider(env: Record<string, string | undefined>): ProviderKind {
	const value = envValue(env, "LLM_PROVIDER") ?? "openai";
	if (value !== "openai" && value !== "anthropic") {
		throw new Error(`LLM_PROVIDER must be "openai" or "anthropic" (got "${value}")`);
	}
	return value;
}

function resolveDatabase(
	flavor: RelayFlavor,
	env: Record<string, string | undefined>,
	dataDir: string,
): DatabaseBackend {
	if (flavor === "local") {
		const rawPath = envValue(env, "RELAY_DB_PATH") ?? join(dataDir, "relay.db");
		const path = rawPath === ":memory:" ? rawPath : expandHomePath(rawPath);
		return {
			kind: "local",
			path,
			url: path === ":memory:" ? "file::memory:" : pathToFileURL(path).href,
		};
	}

	const url = envValue(env, "TURSO_DB_URL");
	const authToken = envValue(env, "TURSO_DB_TOKEN");
	if (!url) throw new Error("TURSO_DB_URL is required in cloud mode");
	if (!authToken) throw new Error("TURSO_DB_TOKEN is required in cloud mode");
	if (!/^(?:libsql|turso|https):\/\//i.test(url)) {
		throw new Error("TURSO_DB_URL must be a libsql://, turso://, or https:// URL in cloud mode");
	}
	return { kind: "turso", url, authToken };
}

export function serverConfigFromEnv(env: Record<string, string | undefined> = { ...process.env }): ServerConfig {
	const build = serverBuild();
	const port = positiveInt(env.RELAY_PORT, build === "dev" ? DEFAULT_DEV_PORT : DEFAULT_PORT, "RELAY_PORT", 65_535);
	const hostname = envValue(env, "RELAY_HOST") ?? DEFAULT_HOSTNAME;
	const flavor = parseFlavor(env);
	const provider = parseProvider(env);
	const configuredModel = envValue(env, "LLM_MODEL");
	if (!configuredModel && provider === "anthropic") {
		throw new Error("LLM_MODEL is required when LLM_PROVIDER=anthropic");
	}
	const model = configuredModel ?? DEFAULT_MODEL;
	const baseURL =
		envValue(env, "LLM_BASE_URL") ??
		(provider === "anthropic" ? DEFAULT_ANTHROPIC_BASE_URL : DEFAULT_OPENAI_BASE_URL);

	const dataDir = expandHomePath(envValue(env, "RELAY_DATA_DIR") ?? relayDir());
	const database = resolveDatabase(flavor, env, dataDir);
	const publicUrl = resolvePublicUrl(env, hostname, port);

	// Authentication is a set of methods, not a single mode: a server can offer
	// GitHub, local accounts, or both. On loopback, local auto-auth is the
	// default only when GitHub identity is not configured: a cloud server with
	// GitHub should sign in as GitHub, otherwise the auto-seeded local user
	// shadows the sign-in panel and owns the data. Explicit RELAY_LOCAL_AUTH
	// still enables local accounts alongside GitHub; a non-loopback host always
	// opts in.
	const githubClientId = envValue(env, "GITHUB_APP_CLIENT_ID") ?? "";
	const githubClientSecret = envValue(env, "GITHUB_APP_CLIENT_SECRET") ?? "";
	const hasGithubCredentials = githubClientId !== "" && githubClientSecret !== "";
	const loopbackHost = isLoopbackHost(hostname);
	const localAuthDefault = loopbackHost && (flavor === "local" || !hasGithubCredentials);
	const localAuthEnabled = booleanEnv(env.RELAY_LOCAL_AUTH, localAuthDefault, "RELAY_LOCAL_AUTH");
	const authMethods: AuthMethod[] = [];
	if (hasGithubCredentials) authMethods.push("github");
	if (localAuthEnabled) authMethods.push("local");
	if (authMethods.length === 0) {
		throw new Error(
			"No authentication method is enabled. Configure GITHUB_APP_CLIENT_ID and GITHUB_APP_CLIENT_SECRET, " +
				"or set RELAY_LOCAL_AUTH=1 to accept local accounts.",
		);
	}
	// Self-signup defaults to on for a loopback server (the operator's own
	// machine) and off for a shared host, where accounts must be provisioned.
	const localSignup = localAuthEnabled && booleanEnv(env.RELAY_LOCAL_SIGNUP, loopbackHost, "RELAY_LOCAL_SIGNUP");

	const rawRoots = parseList(env.RELAY_WORKSPACE_ROOTS);
	// A loopback server runs as this user on this machine, so it may work in any
	// directory. A non-loopback server defaults to the server user's home; the
	// hardening block below requires explicit roots for it anyway.
	const defaultRoots = isLoopbackHost(hostname) ? [] : homeRoots();
	const workspaceRoots = rawRoots.includes("*")
		? []
		: (rawRoots.length > 0 ? rawRoots : defaultRoots).map((root) => resolve(root));
	const allowedGithub = parseList(env.AUTH_ALLOWED_GITHUB).map((entry) => entry.toLowerCase());

	// Exposing a server beyond loopback requires an explicit HTTPS origin (OAuth
	// and the session cookie both need it) and explicit allowlists.
	if (!loopbackHost) {
		if (!envValue(env, "RELAY_PUBLIC_URL")) {
			throw new Error("RELAY_PUBLIC_URL is required when binding a non-loopback host");
		}
		if (!publicUrl.startsWith("https://")) {
			throw new Error("RELAY_PUBLIC_URL must be https when binding a non-loopback host");
		}
		if (authMethods.includes("github") && allowedGithub.length === 0) {
			throw new Error("AUTH_ALLOWED_GITHUB is required when binding a non-loopback host with GitHub auth");
		}
		if (rawRoots.length === 0) {
			throw new Error("RELAY_WORKSPACE_ROOTS is required when binding a non-loopback host");
		}
		if (rawRoots.includes("*")) {
			throw new Error("RELAY_WORKSPACE_ROOTS=* is not allowed when binding a non-loopback host");
		}
	}

	// Per-user settings: local files by default so API keys never reach the
	// database; the database backend requires an explicit master key.
	const settingsStore = envValue(env, "RELAY_SETTINGS_STORE") ?? "file";
	if (settingsStore !== "file" && settingsStore !== "database") {
		throw new Error(`RELAY_SETTINGS_STORE must be "file" or "database" (got "${settingsStore}")`);
	}
	const secretKey = envValue(env, "RELAY_SECRET_KEY") ?? null;
	const secretKeyFile = envValue(env, "RELAY_SECRET_KEY_FILE") ?? null;
	if (settingsStore === "database" && !secretKey && !secretKeyFile) {
		throw new Error("RELAY_SECRET_KEY (or RELAY_SECRET_KEY_FILE) is required when RELAY_SETTINGS_STORE=database");
	}

	// Canonicalize the default workspace and require it to satisfy the same
	// rules as a client-supplied path, so the server never advertises a
	// workspace it would refuse to create.
	const candidateCwd = envValue(env, "RELAY_WORKSPACE") ?? process.cwd();
	const defaultWorkspace = validateWorkspacePathSync(candidateCwd, workspaceRoots);
	if (!defaultWorkspace.ok) {
		throw new Error(
			`Default workspace "${candidateCwd}" is not usable: ${defaultWorkspace.message}. ` +
				`Set RELAY_WORKSPACE, or allow more roots via RELAY_WORKSPACE_ROOTS ` +
				`(use RELAY_WORKSPACE_ROOTS=* to allow any directory).`,
		);
	}

	return {
		flavor,
		build,
		port,
		hostname,
		provider,
		baseURL,
		model,
		temperature: Number(env.LLM_TEMPERATURE ?? 0.1),
		maxTokens: Number(env.LLM_MAX_TOKENS ?? 350_000),
		preserveRecentTurns: Number(env.LLM_PRESERVE_RECENT_TURNS ?? 6),
		maxCompletionTokens: Number(env.LLM_MAX_COMPLETION_TOKENS ?? 16_384),
		// Custom endpoints let a user pick any URL the server can reach, which is
		// an SSRF surface for shared deployments. Enable explicitly in cloud mode.
		allowCustomLlm: booleanEnv(env.RELAY_LLM_ALLOW_CUSTOM, flavor === "local", "RELAY_LLM_ALLOW_CUSTOM"),
		database,
		authMethods,
		localSignup,
		githubClientId,
		githubClientSecret,
		publicUrl,
		sessionTtlDays: positiveInt(env.AUTH_SESSION_TTL_DAYS, DEFAULT_SESSION_TTL_DAYS, "AUTH_SESSION_TTL_DAYS", 365),
		defaultCwd: defaultWorkspace.path,
		workspaceRoots,
		maxSessionsPerWorkspace: nonNegativeInt(
			env.RELAY_MAX_SESSIONS_PER_WORKSPACE,
			flavor === "local" ? 0 : DEFAULT_CLOUD_SESSION_LIMIT,
			"RELAY_MAX_SESSIONS_PER_WORKSPACE",
			10_000,
		),
		allowedGithub,
		settingsStore,
		dataDir,
		secretKey,
		secretKeyFile,
		staticDir: envValue(env, "RELAY_STATIC_DIR") ?? null,
		box: boxConfigFromEnv(env, {
			flavor,
			defaultCwd: defaultWorkspace.path,
			// A loopback server runs as this user on this machine, so its boxes may
			// use the operator's own `gh` login even in cloud mode.
			mirrorHostGit: flavor === "local" || loopbackHost,
		}),
	};
}

/** The default workspace roots: the server user's home, or none when unknown. */
function homeRoots(): string[] {
	const home = homeDir();
	return home ? [home] : [];
}
