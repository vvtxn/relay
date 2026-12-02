/**
 * Media artifact references shared by every layer (server, clients, tools).
 *
 * Bytes never travel through message payloads: entries carry a small reference
 * and clients fetch the file from the authenticated artifact route. This module
 * is deliberately dependency-free (browser bundles import it).
 */

/** Tool artifacts live in this directory inside a session workspace. */
export const ARTIFACTS_DIR = ".relay/artifacts";

/** A stored media file (user upload or a tool-produced artifact). */
export interface AttachmentRef {
	/** Opaque storage id, `<kind>/<name>` (for example `uploads/abc.png`). */
	id: string;
	/** Display filename shown to the user. */
	name: string;
	/** MIME type of the stored bytes. */
	mime: string;
	/** Size in bytes. */
	size: number;
	/** Optional poster frame for videos and animated images. */
	thumbnail?: AttachmentRef;
}

/** Server-relative URL that streams an artifact for one session. */
export function attachmentUrl(sessionId: string, ref: AttachmentRef): string {
	return `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${ref.id}`;
}

/** True when the artifact is rendered as a video rather than an image. */
export function isVideoAttachment(ref: AttachmentRef): boolean {
	return ref.mime.startsWith("video/");
}
