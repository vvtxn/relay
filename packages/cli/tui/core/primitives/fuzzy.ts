/**
 * Ranked subsequence matching for command palettes and pickers.
 *
 * Pure and dependency-free (browser-safe). Case folding is the caller's job:
 * pass already-lowercased text and query so one lowercased copy can be scored
 * on every keystroke without re-allocating. Spaces in the query are treated as
 * word separators, so `pkg cli` and `pkgcli` behave the same.
 *
 * Scoring prefers, in order: exact/near matches, matches at a path-segment
 * boundary (`/`, `-`, `_`, `.`, space) or index 0, and runs of consecutive
 * characters. Ties are resolved by the caller (original order), which keeps
 * the ranking stable as the query grows.
 */

const SCORE_PER_CHAR = 1;
const BONUS_CONSECUTIVE = 8;
const BONUS_SEGMENT = 12;
const BONUS_START = 16;
const BONUS_EXACT = 60;
const BONUS_PREFIX = 40;
const BONUS_SUBSTRING = 20;
/** Later matches lose a little, without ever outweighing a structural bonus. */
const PENALTY_PER_POSITION = 0.1;
const MAX_POSITION_PENALTY = 20;

function isSegmentBoundary(char: string | undefined): boolean {
	return char === undefined || char === "/" || char === "-" || char === "_" || char === "." || char === " ";
}

/**
 * Score `text` against `query` using subsequence matching, or `null` when the
 * query is not a subsequence. Both arguments must already be lowercase; higher
 * scores are better. An empty query scores 0.
 */
export function fuzzyScore(text: string, query: string): number | null {
	if (query === "") return 0;

	let score = 0;
	let textIndex = 0;
	let lastMatch = -2;
	let consecutive = 0;
	let matched = 0;

	for (let queryIndex = 0; queryIndex < query.length; queryIndex++) {
		const char = query[queryIndex];
		if (char === undefined) continue;
		if (char === " ") continue;

		const found = text.indexOf(char, textIndex);
		if (found < 0) return null;

		matched++;
		score += SCORE_PER_CHAR;

		if (found === lastMatch + 1) {
			consecutive++;
			score += BONUS_CONSECUTIVE + consecutive;
		} else {
			consecutive = 0;
		}
		if (found === 0) score += BONUS_START;
		else if (isSegmentBoundary(text[found - 1])) score += BONUS_SEGMENT;
		score -= Math.min(found, MAX_POSITION_PENALTY) * PENALTY_PER_POSITION;

		lastMatch = found;
		textIndex = found + 1;
	}

	if (matched === 0) return 0;
	// Whole-string relationships are stronger signals than the alignment walk.
	if (text === query) score += BONUS_EXACT;
	else if (text.startsWith(query)) score += BONUS_PREFIX;
	else if (text.includes(query)) score += BONUS_SUBSTRING;

	return score;
}
