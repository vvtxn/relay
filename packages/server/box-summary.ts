import { resourcePresetFor, type SandboxResources } from "@vvtxn/sandbox";
import type { SandboxStatus } from "@vvtxn/sandbox/types.ts";
import type { BoxSummary } from "@vvtxn/client/protocol.ts";

/** Project a manager status onto the public wire shape. */
export function boxSummary(status: SandboxStatus): BoxSummary {
	return {
		boxId: status.boxId,
		state: status.state,
		image: status.image,
		profile: resourcePresetFor(status.resources) as BoxSummary["profile"],
		cpus: status.resources.cpus,
		memoryMiB: status.resources.memoryMiB,
		rootDiskMiB: status.resources.rootDiskMiB,
		createdAt: status.createdAt,
		lastUsedAt: status.lastUsedAt,
		...(status.pausedAt ? { pausedAt: status.pausedAt } : {}),
		...(status.error ? { error: status.error } : {}),
		...(status.capacity ? { capacity: status.capacity } : {}),
	};
}

export function boxProfileName(resources: SandboxResources) {
	return resourcePresetFor(resources);
}
