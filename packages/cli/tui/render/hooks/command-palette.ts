import type { Signal } from "@preact/signals-core";
import { inputManager, type KeyEvent } from "../../core/input.ts";
import { fuzzyScore } from "../../core/primitives/fuzzy.ts";
import { getHookKey, hasCleanup, setCleanup, useLatest, useSignal } from "./signals.ts";

export interface CommandPaletteItem {
	id: string;
	title: string;
	description?: string;
	keywords?: string[];
}

export type VimMode = "NORMAL" | "INSERT";

export interface UseCommandPaletteOptions {
	items: CommandPaletteItem[];
	/** Key to open the palette. Set to `null` to disable keyboard-triggered open (use openPalette() instead). */
	openKey?: string | null;
	maxResults?: number;
	onSelect?: (item: CommandPaletteItem) => void;
	/** Called when the palette is dismissed via Escape */
	onDismiss?: () => void;
	/** If provided, the palette will only open when the text input is in NORMAL mode */
	mode?: Signal<VimMode>;
}

/** Precomputed lowercase search fields for one item. */
interface SearchEntry {
	item: CommandPaletteItem;
	title: string;
	description: string;
	keywords: string[];
}

/**
 * Search fields are derived once per items array identity: the app replaces
 * the array wholesale when its backing data changes, so a keystroke never
 * re-lowercases the whole list.
 */
const searchIndexCache = new WeakMap<readonly CommandPaletteItem[], SearchEntry[]>();

function searchEntries(items: readonly CommandPaletteItem[]): SearchEntry[] {
	const cached = searchIndexCache.get(items);
	if (cached) return cached;
	const entries = items.map((item) => ({
		item,
		title: item.title.toLowerCase(),
		description: item.description?.toLowerCase() ?? "",
		keywords: (item.keywords ?? []).map((keyword) => keyword.toLowerCase()),
	}));
	searchIndexCache.set(items, entries);
	return entries;
}

/** Best score across title/description/keywords; the title counts most. */
function scoreEntry(entry: SearchEntry, query: string): number | null {
	const title = fuzzyScore(entry.title, query);
	let best: number | null = title === null ? null : title + 30;
	// A title that contains the query is already the strongest signal; skip
	// scoring the other fields (the common case for short queries).
	if (best !== null && entry.title.includes(query)) return best;
	if (entry.description !== "") {
		const description = fuzzyScore(entry.description, query);
		if (description !== null && (best === null || description > best)) best = description;
	}
	for (const keyword of entry.keywords) {
		const keywordScore = fuzzyScore(keyword, query);
		if (keywordScore !== null) {
			const weighted = keywordScore + 10;
			if (best === null || weighted > best) best = weighted;
		}
	}
	return best;
}

/**
 * Ranked results are cached per items identity and query, so the key handler
 * (up/down/enter) reuses the pass the render just made instead of scoring the
 * whole list a second time. The backing data rarely changes, and a new items
 * array drops the whole map with it.
 */
const searchResultCache = new WeakMap<SearchEntry[], Map<string, CommandPaletteItem[]>>();

/** Bound per-list query cache; a palette session types far fewer queries. */
const MAX_CACHED_QUERIES = 64;

/**
 * Rank matches for a lowercase query. An empty query keeps source order;
 * otherwise higher scores win and source order breaks ties, so results do not
 * reshuffle as characters are typed.
 */
function searchItems(entries: SearchEntry[], query: string, maxResults: number): CommandPaletteItem[] {
	if (query === "") return entries.slice(0, maxResults).map((entry) => entry.item);

	let results = searchResultCache.get(entries);
	if (!results) {
		results = new Map();
		searchResultCache.set(entries, results);
	}
	const cacheKey = `${maxResults}:${query}`;
	const cached = results.get(cacheKey);
	if (cached) return cached;

	const scored: { item: CommandPaletteItem; score: number; index: number }[] = [];
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index];
		if (!entry) continue;
		const score = scoreEntry(entry, query);
		if (score !== null) scored.push({ item: entry.item, score, index });
	}
	scored.sort((a, b) => b.score - a.score || a.index - b.index);
	const matches = scored.slice(0, maxResults).map((match) => match.item);

	if (results.size >= MAX_CACHED_QUERIES) {
		const oldest = results.keys().next();
		if (!oldest.done) results.delete(oldest.value);
	}
	results.set(cacheKey, matches);
	return matches;
}

export function useCommandPalette(options: UseCommandPaletteOptions) {
	const open = useSignal(false);
	const query = useSignal("");
	const cursor = useSignal(0);
	const selectedIndex = useSignal(0);
	const optionsRef = useLatest(options);

	const maxResults = options.maxResults ?? 10;
	const entries = searchEntries(options.items);
	const matches = searchItems(entries, query.value.toLowerCase(), maxResults);

	const key = getHookKey();

	if (!hasCleanup(key)) {
		const cleanup = inputManager.onKeyGlobal((event: KeyEvent) => {
			const opts = optionsRef.value;
			const openKey = opts.openKey === undefined ? "/" : opts.openKey;
			const max = opts.maxResults ?? 10;

			if (!open.value) {
				if (openKey !== null && event.key === openKey && !event.ctrl && !event.meta) {
					// Only open palette if mode is not provided (no vim mode) or if in NORMAL mode
					if (opts.mode && opts.mode.value !== "NORMAL") {
						return false;
					}
					open.value = true;
					query.value = "";
					cursor.value = 0;
					selectedIndex.value = 0;
					return true;
				}
				return false;
			}

			if (event.key === "escape") {
				open.value = false;
				query.value = "";
				cursor.value = 0;
				selectedIndex.value = 0;
				opts.onDismiss?.();
				return true;
			}

			// Matching is only needed to navigate/accept a result; plain typing
			// skips it and lets the render pass own the single filter.
			const currentMatches = () => searchItems(searchEntries(opts.items), query.value.toLowerCase(), max);

			if (event.key === "up") {
				selectedIndex.value = Math.max(0, selectedIndex.value - 1);
				return true;
			}

			if (event.key === "down") {
				selectedIndex.value = Math.min(currentMatches().length - 1, selectedIndex.value + 1);
				return true;
			}

			if (event.key === "enter") {
				const selected = currentMatches()[selectedIndex.value];
				if (selected) {
					open.value = false;
					query.value = "";
					cursor.value = 0;
					selectedIndex.value = 0;
					opts.onSelect?.(selected);
				}
				return true;
			}

			if (event.key === "backspace") {
				if (cursor.value > 0) {
					query.value = query.value.slice(0, cursor.value - 1) + query.value.slice(cursor.value);
					cursor.value = cursor.value - 1;
					selectedIndex.value = 0;
				}
				return true;
			}

			if (event.key === "left") {
				cursor.value = Math.max(0, cursor.value - 1);
				return true;
			}

			if (event.key === "right") {
				cursor.value = Math.min(query.value.length, cursor.value + 1);
				return true;
			}

			if (event.ctrl && event.key === "w") {
				const before = query.value.slice(0, cursor.value);
				const match = before.match(/\s*\S*$/);
				const deleteCount = match ? match[0].length : 0;
				if (deleteCount > 0) {
					query.value = query.value.slice(0, cursor.value - deleteCount) + query.value.slice(cursor.value);
					cursor.value = cursor.value - deleteCount;
					selectedIndex.value = 0;
				}
				return true;
			}

			if (event.ctrl && event.key === "u") {
				query.value = query.value.slice(cursor.value);
				cursor.value = 0;
				selectedIndex.value = 0;
				return true;
			}

			if (event.key.length === 1 && !event.ctrl && !event.meta) {
				query.value = query.value.slice(0, cursor.value) + event.key + query.value.slice(cursor.value);
				cursor.value = cursor.value + 1;
				selectedIndex.value = 0;
				return true;
			}

			return true;
		});

		setCleanup(key, cleanup);
	}

	const openPalette = () => {
		open.value = true;
		query.value = "";
		cursor.value = 0;
		selectedIndex.value = 0;
	};

	const closePalette = () => {
		open.value = false;
		query.value = "";
		cursor.value = 0;
		selectedIndex.value = 0;
	};

	return {
		open,
		query,
		cursor,
		selectedIndex,
		matches,
		openPalette,
		closePalette,
	};
}
