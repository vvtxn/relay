import { signal } from "@preact/signals-core";
import type { AttachmentRef } from "@vvtxn/relay/core/artifacts.ts";
import { getClient } from "./client.ts";

export type ImageState =
	| { status: "loading" }
	| { status: "ready"; data: string }
	| { status: "error" }
	| { status: "unsupported" };

const cache = new Map<string, ImageState>();

/** Bumped when a fetch settles so mounted image blocks repaint. */
export const imageRevision = signal(0);

/**
 * The displayable PNG for an attachment. Videos use their poster frame when it
 * is a PNG (the browser tool emits PNG posters); JPEG/GIF uploads have no
 * in-terminal decoder and fall back to a caption.
 */
export function imageSource(attachment: AttachmentRef): AttachmentRef | null {
	if (attachment.mime === "image/png") return attachment;
	const thumbnail = attachment.thumbnail;
	return thumbnail?.mime === "image/png" ? thumbnail : null;
}

/**
 * Base64 PNG for an attachment, fetching it once per session+artifact. Returns
 * null while loading and for unsupported formats. Safe to call during render:
 * the fetch is async and only writes the cache plus the revision signal.
 */
export function imageFor(sessionId: string, attachment: AttachmentRef): string | null {
	const source = imageSource(attachment);
	if (!source || !sessionId) return null;
	const key = `${sessionId}:${source.id}`;
	let entry = cache.get(key);
	if (!entry) {
		entry = { status: "loading" };
		cache.set(key, entry);
		void getClient()
			.fetchArtifact(sessionId, source)
			.then((bytes) => {
				cache.set(key, { status: "ready", data: Buffer.from(bytes).toString("base64") });
				imageRevision.value += 1;
			})
			.catch(() => {
				cache.set(key, { status: "error" });
				imageRevision.value += 1;
			});
	}
	return entry.status === "ready" ? entry.data : null;
}
