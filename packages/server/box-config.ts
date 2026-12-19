import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
	RESOURCE_PRESETS,
	defineBox,
	isResourcePreset,
	packSpecFor,
	resourcePresetFor,
	type ResourcePreset,
	type SandboxDefinition,
	type SandboxResources,
} from "@vvtxn/sandbox";

export const RELAY_BOX_BASE = "debian-bookworm-slim";
export const RELAY_BOX_PACKS = ["browser", "core", "git-askpass", "node"] as const;

/** Environment every Relay box command starts from. */
export function relayBoxEnv(): Record<string, string> {
	return {
		HOME: "/root",
		LANG: "C.UTF-8",
		LC_ALL: "C.UTF-8",
		TERM: "dumb",
		CI: "1",
		PNPM_STORE_DIR: "/relay-cache/pnpm-store",
		PNPM_HOME: "/relay-cache/pnpm",
		COREPACK_HOME: "/relay-cache/corepack",
		npm_config_cache: "/relay-cache/npm",
		YARN_CACHE_FOLDER: "/relay-cache/yarn",
		PIP_CACHE_DIR: "/relay-cache/pip",
		XDG_CACHE_HOME: "/relay-cache/xdg",
		GIT_AUTHOR_NAME: "Relay Agent",
		GIT_AUTHOR_EMAIL: "agent@relay.local",
		GIT_COMMITTER_NAME: "Relay Agent",
		GIT_COMMITTER_EMAIL: "agent@relay.local",
		// The askpass helper reads the placeholder token; Microsandbox substitutes
		// the real value only for the configured git host.
		GIT_ASKPASS: "/usr/local/bin/sandbox-git-askpass",
		GIT_TERMINAL_PROMPT: "0",
	};
}

export const RELAY_BOX_MOUNTS = [
	{ source: "workspace", target: "/workspace" },
	{ source: "cache", target: "/relay-cache" },
] as const;

export interface RelayBoxDefaults {
	packs: readonly string[];
	resources: SandboxResources;
	env: Record<string, string>;
	exclude: string[];
}

export interface ProjectBoxConfig {
	version?: number;
	packs?: string[];
	profile?: ResourcePreset;
	maxProfile?: ResourcePreset;
	image?: string;
	cpus?: number;
	memoryMiB?: number;
	rootDiskMiB?: number;
	env?: Record<string, string>;
	exclude?: string[];
}

function positiveInteger(value: unknown, field: string): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
		throw new Error(`.relay/box.json: ${field} must be a positive integer`);
	}
	return value;
}

function optionalString(value: unknown, field: string): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(`.relay/box.json: ${field} must be a non-empty string`);
	}
	return value;
}

function optionalProfile(value: unknown, field: string): ResourcePreset | undefined {
	if (value === undefined) return undefined;
	if (!isResourcePreset(value)) {
		throw new Error(`.relay/box.json: ${field} must be one of ${Object.keys(RESOURCE_PRESETS).join(", ")}`);
	}
	return value;
}

function stringMap(value: unknown, field: string): Record<string, string> | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`.relay/box.json: ${field} must be an object of strings`);
	}
	const result: Record<string, string> = {};
	for (const [key, entry] of Object.entries(value)) {
		if (typeof entry !== "string") throw new Error(`.relay/box.json: ${field}.${key} must be a string`);
		result[key] = entry;
	}
	return result;
}

function stringList(value: unknown, field: string): string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
		throw new Error(`.relay/box.json: ${field} must be an array of strings`);
	}
	return value as string[];
}

export function parseProjectConfig(raw: unknown): ProjectBoxConfig {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new Error(".relay/box.json must contain an object");
	}
	const value = raw as Record<string, unknown>;
	if (value.version !== undefined && value.version !== 1 && value.version !== 2) {
		throw new Error(`Unsupported .relay/box.json version: ${JSON.stringify(value.version)}`);
	}
	const known = new Set([
		"version",
		"packs",
		"image",
		"profile",
		"maxProfile",
		"cpus",
		"memoryMiB",
		"rootDiskMiB",
		"env",
		"exclude",
	]);
	for (const key of Object.keys(value)) {
		if (!known.has(key)) throw new Error(`Unknown .relay/box.json field: ${key}`);
	}
	const config: ProjectBoxConfig = { version: 2 };
	const packs = stringList(value.packs, "packs");
	const image = optionalString(value.image, "image");
	const profile = optionalProfile(value.profile, "profile");
	const maxProfile = optionalProfile(value.maxProfile, "maxProfile");
	const cpus = positiveInteger(value.cpus, "cpus");
	const memoryMiB = positiveInteger(value.memoryMiB, "memoryMiB");
	const rootDiskMiB = positiveInteger(value.rootDiskMiB, "rootDiskMiB");
	const env = stringMap(value.env, "env");
	const exclude = stringList(value.exclude, "exclude");
	if (packs !== undefined) config.packs = packs;
	if (image !== undefined) config.image = image;
	if (profile !== undefined) config.profile = profile;
	if (maxProfile !== undefined) config.maxProfile = maxProfile;
	if (cpus !== undefined) config.cpus = cpus;
	if (memoryMiB !== undefined) config.memoryMiB = memoryMiB;
	if (rootDiskMiB !== undefined) config.rootDiskMiB = rootDiskMiB;
	if (env !== undefined) config.env = env;
	if (exclude !== undefined) config.exclude = exclude;
	return config;
}

export async function readProjectConfig(projectCwd: string): Promise<ProjectBoxConfig | null> {
	const path = join(projectCwd, ".relay", "box.json");
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new Error(`Could not read ${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text) as unknown;
	} catch (error) {
		throw new Error(`Could not parse ${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
	return parseProjectConfig(raw);
}

function resolveResources(defaults: RelayBoxDefaults, project: ProjectBoxConfig | null): SandboxResources {
	const base = project?.profile ? { ...RESOURCE_PRESETS[project.profile] } : { ...defaults.resources };
	const requested = {
		cpus: project?.cpus ?? base.cpus,
		memoryMiB: project?.memoryMiB ?? base.memoryMiB,
		rootDiskMiB: project?.rootDiskMiB ?? base.rootDiskMiB,
	};
	return {
		cpus: requested.cpus,
		memoryMiB: requested.memoryMiB,
		rootDiskMiB: Math.max(requested.rootDiskMiB, base.rootDiskMiB),
	};
}

export function buildRelayDefinition(
	defaults: RelayBoxDefaults,
	project: ProjectBoxConfig | null = null,
): { definition: SandboxDefinition; exclude: string[] } {
	const packs = project?.packs ?? defaults.packs;
	for (const pack of packs) packSpecFor(pack);
	const resources = resolveResources(defaults, project);
	const definition = defineBox({
		name: "relay-box",
		base: RELAY_BOX_BASE,
		packs,
		resources,
		env: { ...relayBoxEnv(), ...defaults.env, ...project?.env },
		mounts: RELAY_BOX_MOUNTS.map((mount) => ({ ...mount })),
	});
	return { definition, exclude: project?.exclude ?? defaults.exclude };
}

/** Resolve the effective Relay box declaration for a project directory. */
export async function resolveProjectBox(
	projectCwd: string,
	defaults: RelayBoxDefaults,
): Promise<{ definition: SandboxDefinition; exclude: string[] }> {
	return buildRelayDefinition(defaults, await readProjectConfig(projectCwd));
}

export function defaultRelayDefinition(defaults: RelayBoxDefaults): SandboxDefinition {
	return buildRelayDefinition(defaults, null).definition;
}

export function boxProfileName(resources: Pick<SandboxResources, "cpus" | "memoryMiB">) {
	return resourcePresetFor(resources);
}
