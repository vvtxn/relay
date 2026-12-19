/** Server configuration — read once from the environment at startup. */

import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { ProviderKind } from "@vvtxn/relay/api/types.ts";
import { expandHomePath, relayInstance, serverBuild, type ServerBuild } from "@vvtxn/relay/core/paths.ts";
import { serverStamp } from "@vvtxn/relay/core/server-stamp.ts";
import { validateWorkspacePathSync } from "@vvtxn/relay/core/workspace.ts";
import { RESOURCE_PRESETS, isResourcePreset, type ResourcePreset, type SandboxResources } from "@vvtxn/sandbox";
import type { SandboxManagerConfig, SandboxSecret } from "@vvtxn/sandbox/types.ts";
import { RELAY_BOX_PACKS, type RelayBoxDefaults } from "./box-config.ts";

/** Backend holding per-user settings (the LLM API key). */
export type SettingsStoreBackend = "file" | "database";

/** Embedded SQLite database backing sessions, workspaces, and usage. */
export interface DatabaseBackend {
	path: string;
}

/** Relay's box configuration plus the generic sandbox manager configuration. */
export interface RelayBoxConfig {
	enabled: boolean;
	/** Directory containing per-project workspace roots mounted at /workspace. */
	workspaceRoot: string;
	/** Content-addressed pack/image store. */
	storeDir: string;
	/** Host directory mounted at /relay-cache. */
	cacheDir: string;
	defaults: RelayBoxDefaults;
	manager: Omit<SandboxManagerConfig, "ensureImage">;
}

export interface ServerConfig {
	/** Build serving this process: source (`dev`) or the installed executable (`prod`). */
	build: ServerBuild;
	/** Instance identity (`prod`, or `dev-<checkout hash>`). */
	instance: string;
	/** Stamp of the code serving this process; changes when the source/binary changes. */
	stamp: string;
	/** Port to listen on. */
	port: number;
	/** Hostname to bind; Relay is loopback-only. */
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
	/** Allow users to point Relay at a custom LLM base URL. */
	allowCustomLlm: boolean;
	/** Embedded SQLite database and its connection URL. */
	database: DatabaseBackend;
	/** Browser-facing origin of this server (always loopback). */
	publicUrl: string;
	/** Default workspace cwd when a client doesn't specify one (server's cwd). */
	defaultCwd: string;
	/** Absolute roots a session workspace must sit within (empty = allow any). */
	workspaceRoots: string[];
	/** Maximum persisted sessions kept per owner and workspace. `0` = unlimited. */
	maxSessionsPerWorkspace: number;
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
	box: RelayBoxConfig;
}

const DEFAULT_PORT = 7433;
/** Source runs default here so an installed binary can keep {@link DEFAULT_PORT} bound. */
const DEFAULT_DEV_PORT = 7444;
const DEFAULT_HOSTNAME = "127.0.0.1";
const DEFAULT_OPENAI_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com/v1";
const DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash";

/** Trimmed, non-empty env value. Empty values count as unset. */
function envValue(env: Record<string, string | undefined>, key: string): string | undefined {
	const value = env[key]?.trim();
	return value ? value : undefined;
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

function boxProfileEnv(value: string | undefined, fallback: ResourcePreset, name: string): ResourcePreset {
	if (value === undefined || value === "") return fallback;
	if (!isResourcePreset(value)) {
		throw new Error(`${name} must be one of ${Object.keys(RESOURCE_PRESETS).join(", ")} (got "${value}")`);
	}
	return value;
}

function boxPacksEnv(value: string | undefined): readonly string[] {
	if (value === undefined || value.trim() === "") return RELAY_BOX_PACKS;
	const packs = value
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean);
	return packs.length > 0 ? packs : RELAY_BOX_PACKS;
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

function boxConfigFromEnv(env: Record<string, string | undefined>, defaultCwd: string, root: string): RelayBoxConfig {
	const dataDir = expandHomePath(envValue(env, "RELAY_BOX_DATA_DIR") ?? join(root, "boxes"), env);
	const cacheDir = expandHomePath(envValue(env, "RELAY_BOX_CACHE_DIR") ?? join(root, "box-cache"), env);
	const storeDir = expandHomePath(envValue(env, "RELAY_BOX_STORE_DIR") ?? join(root, "sandbox-store"), env);
	const workspaceRoot = expandHomePath(
		envValue(env, "RELAY_SESSION_WORKSPACE_ROOT") ?? join(root, "workspaces"),
		env,
	);
	const requestedProfile = boxProfileEnv(env.RELAY_BOX_PROFILE, "tiny", "RELAY_BOX_PROFILE");
	const base = RESOURCE_PRESETS[requestedProfile];
	const resources: SandboxResources = {
		cpus: positiveInt(env.RELAY_BOX_CPUS, base.cpus, "RELAY_BOX_CPUS", 64),
		memoryMiB: positiveInt(env.RELAY_BOX_MEMORY_MIB, base.memoryMiB, "RELAY_BOX_MEMORY_MIB", 65_536),
		rootDiskMiB: positiveInt(env.RELAY_BOX_ROOT_DISK_MIB, base.rootDiskMiB, "RELAY_BOX_ROOT_DISK_MIB", 1_048_576),
	};
	const explicitToken =
		envValue(env, "RELAY_BOX_GITHUB_TOKEN") ?? envValue(env, "GITHUB_TOKEN") ?? envValue(env, "GH_TOKEN");
	// A single-user local server mirrors the operator's own `gh` session into the
	// box pool. The token stays on the host and is substituted only for the git
	// host.
	const gitHost = envValue(env, "RELAY_BOX_GIT_HOST") ?? projectGitHost(defaultCwd) ?? "github.com";
	// `gh` talks to api.github.com; git push uses github.com. Both must be
	// allowed for the placeholder to be substituted.
	const gitHosts = gitHost === "github.com" ? ["github.com", "api.github.com", "uploads.github.com"] : [gitHost];
	// Resolved per lease: `gh auth login` or a rotated token applies to the next
	// box instead of requiring a server restart. A changed set recreates the VM.
	const resolveSecrets = (): readonly SandboxSecret[] => {
		const token = explicitToken ?? hostGitHubToken(gitHost);
		return token ? [{ envVar: "GITHUB_TOKEN", value: token, allowedHosts: gitHosts }] : [];
	};
	// Pause/stop/retention accept zero to disable that transition. Pausing keeps
	// RAM charged, so default to stopping directly and keep pauses opt-in.
	const pauseMs = nonNegativeInt(env.RELAY_BOX_PAUSE_MS, 0, "RELAY_BOX_PAUSE_MS", 24 * 60 * 60_000);
	const stopMs = nonNegativeInt(env.RELAY_BOX_STOP_MS, 60 * 60_000, "RELAY_BOX_STOP_MS", 7 * 24 * 60 * 60_000);
	const defaults: RelayBoxDefaults = {
		packs: boxPacksEnv(env.RELAY_BOX_PACKS),
		resources,
		env: {},
		exclude: [],
	};
	const manager: Omit<SandboxManagerConfig, "ensureImage"> = {
		dataDir,
		cacheDir,
		storeDir,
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
		secrets: resolveSecrets,
	};
	return {
		enabled: booleanEnv(env.RELAY_BOX, true, "RELAY_BOX"),
		workspaceRoot,
		storeDir,
		cacheDir,
		defaults,
		manager,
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

function parseProvider(env: Record<string, string | undefined>): ProviderKind {
	const value = envValue(env, "LLM_PROVIDER") ?? "openai";
	if (value !== "openai" && value !== "anthropic") {
		throw new Error(`LLM_PROVIDER must be "openai" or "anthropic" (got "${value}")`);
	}
	return value;
}

function resolveDatabase(env: Record<string, string | undefined>, dataDir: string): DatabaseBackend {
	const rawPath = envValue(env, "RELAY_DB_PATH") ?? join(dataDir, "relay.db");
	return { path: rawPath === ":memory:" ? rawPath : expandHomePath(rawPath, env) };
}

export function serverConfigFromEnv(env: Record<string, string | undefined> = { ...process.env }): ServerConfig {
	const build = serverBuild();
	const port = positiveInt(env.RELAY_PORT, build === "dev" ? DEFAULT_DEV_PORT : DEFAULT_PORT, "RELAY_PORT", 65_535);
	const hostname = DEFAULT_HOSTNAME;
	const provider = parseProvider(env);
	const configuredModel = envValue(env, "LLM_MODEL");
	if (!configuredModel && provider === "anthropic") {
		throw new Error("LLM_MODEL is required when LLM_PROVIDER=anthropic");
	}
	const model = configuredModel ?? DEFAULT_MODEL;
	const baseURL =
		envValue(env, "LLM_BASE_URL") ??
		(provider === "anthropic" ? DEFAULT_ANTHROPIC_BASE_URL : DEFAULT_OPENAI_BASE_URL);

	const resolvedInstance = relayInstance(env);
	const dataDir = resolvedInstance.root;
	const database = resolveDatabase(env, dataDir);
	const publicUrl = `http://${hostname}:${port}`;
	// The operator owns this machine, so a session workspace may live anywhere.
	const workspaceRoots: string[] = [];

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

	// Canonicalize the default workspace so the server never advertises a path
	// it would refuse to create.
	const candidateCwd = envValue(env, "RELAY_WORKSPACE") ?? process.cwd();
	const defaultWorkspace = validateWorkspacePathSync(candidateCwd, workspaceRoots);
	if (!defaultWorkspace.ok) {
		throw new Error(
			`Default workspace "${candidateCwd}" is not usable: ${defaultWorkspace.message}. ` +
				`Set RELAY_WORKSPACE to an existing directory.`,
		);
	}

	return {
		build,
		instance: resolvedInstance.id,
		stamp: serverStamp(resolvedInstance),
		port,
		hostname,
		provider,
		baseURL,
		model,
		temperature: Number(env.LLM_TEMPERATURE ?? 0.1),
		maxTokens: Number(env.LLM_MAX_TOKENS ?? 350_000),
		preserveRecentTurns: Number(env.LLM_PRESERVE_RECENT_TURNS ?? 6),
		maxCompletionTokens: Number(env.LLM_MAX_COMPLETION_TOKENS ?? 16_384),
		allowCustomLlm: booleanEnv(env.RELAY_LLM_ALLOW_CUSTOM, true, "RELAY_LLM_ALLOW_CUSTOM"),
		database,
		publicUrl,
		defaultCwd: defaultWorkspace.path,
		workspaceRoots,
		maxSessionsPerWorkspace: nonNegativeInt(
			env.RELAY_MAX_SESSIONS_PER_WORKSPACE,
			0,
			"RELAY_MAX_SESSIONS_PER_WORKSPACE",
			10_000,
		),
		settingsStore,
		dataDir,
		secretKey,
		secretKeyFile,
		staticDir: envValue(env, "RELAY_STATIC_DIR") ?? null,
		box: boxConfigFromEnv(env, defaultWorkspace.path, dataDir),
	};
}
