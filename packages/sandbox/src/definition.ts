import { canonicalJson, sha256Hex } from "./canonical.ts";
import { SandboxError } from "./errors.ts";
import { baseImageFor, packSpecFor } from "./packs/spec.ts";

/** Resolved CPU / memory / disk allocation. Disk may only grow at runtime. */
export interface SandboxResources {
	cpus: number;
	memoryMiB: number;
	rootDiskMiB: number;
}

/** Bind a named source to a path inside the guest. Host paths come from the spec. */
export interface SandboxMount {
	source: string;
	target: string;
}

/** Everything that determines the derived rootfs image for a box. */
export interface SandboxImageDefinition {
	version: 1;
	/** Pinned base image key from `BASE_IMAGES`. */
	base: string;
	/** Pack names composed in order onto the base rootfs. */
	packs: readonly string[];
	env?: Readonly<Record<string, string>>;
}

/**
 * A declarative box definition. Pure data: the same declaration always hashes
 * to the same derivation and artifact references. Named resources (pools,
 * leases, idle transitions) are runtime state and never live here.
 */
export interface SandboxDefinition extends SandboxImageDefinition {
	name: string;
	/** Initial allocation. The agent can resize live up to the server ceiling. */
	resources: SandboxResources;
	mounts?: readonly SandboxMount[];
}

export const RESOURCE_PRESETS = {
	tiny: { cpus: 1, memoryMiB: 512, rootDiskMiB: 2048 },
	small: { cpus: 1, memoryMiB: 1024, rootDiskMiB: 4096 },
	medium: { cpus: 2, memoryMiB: 2048, rootDiskMiB: 8192 },
	large: { cpus: 4, memoryMiB: 4096, rootDiskMiB: 16384 },
} as const satisfies Record<string, SandboxResources>;

export type ResourcePreset = keyof typeof RESOURCE_PRESETS;

export function isResourcePreset(value: unknown): value is ResourcePreset {
	return typeof value === "string" && value in RESOURCE_PRESETS;
}

/** Preset whose CPU/memory match the allocation, or "custom". */
export function resourcePresetFor(resources: Pick<SandboxResources, "cpus" | "memoryMiB">): ResourcePreset | "custom" {
	for (const name of Object.keys(RESOURCE_PRESETS) as ResourcePreset[]) {
		const preset = RESOURCE_PRESETS[name];
		if (preset.cpus === resources.cpus && preset.memoryMiB === resources.memoryMiB) return name;
	}
	return "custom";
}

function normalizeResources(resources: SandboxResources, fallback: SandboxResources): SandboxResources {
	const cpus = Number.isInteger(resources.cpus) && resources.cpus > 0 ? resources.cpus : fallback.cpus;
	const memoryMiB =
		Number.isInteger(resources.memoryMiB) && resources.memoryMiB > 0 ? resources.memoryMiB : fallback.memoryMiB;
	const rootDiskMiB =
		Number.isInteger(resources.rootDiskMiB) && resources.rootDiskMiB > 0
			? resources.rootDiskMiB
			: fallback.rootDiskMiB;
	return { cpus, memoryMiB, rootDiskMiB };
}

/** Validate and default a declaration without touching the filesystem. */
export function defineBox(input: {
	name: string;
	base: string;
	packs?: readonly string[];
	resources?: SandboxResources;
	env?: Readonly<Record<string, string>>;
	mounts?: readonly SandboxMount[];
}): SandboxDefinition {
	if (!input.name.trim()) throw new SandboxError({ message: "A sandbox definition needs a non-empty name" });
	baseImageFor(input.base);
	const packs = [...(input.packs ?? [])].sort();
	for (const pack of packs) packSpecFor(pack);
	const resources = normalizeResources(input.resources ?? RESOURCE_PRESETS.tiny, RESOURCE_PRESETS.tiny);
	return {
		version: 1,
		name: input.name,
		base: input.base,
		packs,
		...(input.env ? { env: { ...input.env } } : {}),
		resources,
		...(input.mounts ? { mounts: input.mounts.map((mount) => ({ ...mount })) } : {}),
	};
}

/** Content hash of the derived rootfs image inputs (base + packs). */
export function imageHash(definition: SandboxImageDefinition): string {
	const base = baseImageFor(definition.base);
	const packs = [...new Set(definition.packs)].sort().map((name) => ({ name, hash: packSpecFor(name).hash }));
	return sha256Hex(
		canonicalJson({
			version: 1,
			base: { id: base.id, digest: base.manifestDigest },
			packs,
		}),
	);
}

/** Content hash of the full declaration, used for pooling and manifests. */
export function definitionHash(definition: SandboxDefinition): string {
	return sha256Hex(
		canonicalJson({
			version: definition.version,
			name: definition.name,
			image: imageHash(definition),
			resources: definition.resources,
			env: definition.env ?? {},
			mounts: definition.mounts ?? [],
		}),
	);
}

export function imageTagFor(definition: SandboxImageDefinition): string {
	return `sandbox:${imageHash(definition).slice(0, 16)}`;
}

/** Environment contributed by the selected pack manifests. */
export function packEnvFor(definition: SandboxImageDefinition): Record<string, string> {
	const env: Record<string, string> = {};
	for (const name of [...definition.packs].sort()) {
		Object.assign(env, packSpecFor(name).env ?? {});
	}
	return env;
}

/** Environment passed to every guest command: definition env plus pack env. */
export function guestEnv(definition: SandboxDefinition, extra: Record<string, string> = {}): Record<string, string> {
	return { ...packEnvFor(definition), ...(definition.env ?? {}), ...extra };
}
