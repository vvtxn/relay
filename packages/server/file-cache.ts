import { listProjectFiles } from "@vvtxn/relay/core/workspace.ts";

/**
 * Short-lived cache of `listProjectFiles` results, so the @-mention picker does
 * not pay a full `git ls-files`/recursive walk on every open.
 *
 * Entries are keyed by workspace root, expire after a minute as a safety net,
 * and are invalidated eagerly when a run's mutating tool (write/edit/bash/
 * delegate) completes. The stored value is the in-flight promise, so concurrent
 * opens share one listing instead of racing separate walks.
 */

const TTL_MS = 60_000;
/** Bound the map; a session list is workspace-scoped, so real usage stays tiny. */
const MAX_ROOTS = 32;

interface CacheEntry {
	files: Promise<string[]>;
	expires: number;
}

const cache = new Map<string, CacheEntry>();

/** Cached project file listing for `root` (order preserved, paths relative). */
export function cachedProjectFiles(root: string): Promise<string[]> {
	const now = Date.now();
	const cached = cache.get(root);
	if (cached && cached.expires > now) return cached.files;

	const entry: CacheEntry = { files: listProjectFiles(root), expires: now + TTL_MS };
	cache.set(root, entry);
	if (cache.size > MAX_ROOTS) {
		const oldest = cache.keys().next();
		if (!oldest.done) cache.delete(oldest.value);
	}

	// Never cache a failure: the next open should retry instead of replaying
	// the rejection for the rest of the TTL.
	entry.files.catch(() => {
		if (cache.get(root) === entry) cache.delete(root);
	});
	return entry.files;
}

/** Drop one root's listing, or every cached listing when `root` is omitted. */
export function invalidateProjectFiles(root?: string): void {
	if (root === undefined) cache.clear();
	else cache.delete(root);
}

/** Mutating tools whose completion can change the project file listing. */
const MUTATING_TOOLS = new Set(["write_file", "edit_file", "bash", "delegate"]);

export function toolMutatesFiles(name: string): boolean {
	return MUTATING_TOOLS.has(name);
}
