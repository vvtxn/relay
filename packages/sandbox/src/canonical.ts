import { createHash } from "node:crypto";

function canonicalValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalValue);
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, entry]) => entry !== undefined)
			.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
		return Object.fromEntries(entries.map(([key, entry]) => [key, canonicalValue(entry)]));
	}
	return value;
}

/** Stable JSON used for content hashing. */
export function canonicalJson(value: unknown): string {
	return JSON.stringify(canonicalValue(value));
}

export function sha256Hex(text: string | Buffer): string {
	return createHash("sha256").update(text).digest("hex");
}
