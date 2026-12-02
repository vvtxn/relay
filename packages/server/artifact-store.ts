import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { ARTIFACTS_DIR, type AttachmentRef } from "@vvtxn/relay/core/artifacts.ts";
import type { ImagePart } from "@vvtxn/relay/api/types.ts";

/** Upload cap for one media file (25 MiB). */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/** Largest image sent to a model (providers cap per-image payloads near 5 MiB). */
export const MAX_MODEL_IMAGE_BYTES = 4 * 1024 * 1024;

/** Most distinct images included in one model request. */
export const MAX_MODEL_IMAGES = 20;

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_EXTENSION = /^\.[A-Za-z0-9]{1,8}$/;

const EXTENSION_BY_MIME: Record<string, string> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/gif": ".gif",
	"image/webp": ".webp",
	"image/avif": ".avif",
	"video/mp4": ".mp4",
	"video/webm": ".webm",
	"video/quicktime": ".mov",
};

const MIME_BY_EXTENSION: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".avif": "image/avif",
	".mp4": "video/mp4",
	".webm": "video/webm",
	".mov": "video/quicktime",
};

export function digestSession(sessionId: string): string {
	return createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
}

export function sessionArtifactsRoot(dataDir: string, sessionId: string): string {
	return join(dataDir, "artifacts", digestSession(sessionId));
}

export function uploadsDir(dataDir: string, sessionId: string): string {
	return join(sessionArtifactsRoot(dataDir, sessionId), "uploads");
}

/** Picks the stored extension from the display name when it is media-safe. */
export function extensionFor(name: string, mime: string): string {
	const candidate = extname(name).toLowerCase();
	if (SAFE_EXTENSION.test(candidate) && MIME_BY_EXTENSION[candidate]) return candidate;
	return EXTENSION_BY_MIME[mime] ?? ".bin";
}

export function contentTypeFor(name: string): string {
	return MIME_BY_EXTENSION[extname(name).toLowerCase()] ?? "application/octet-stream";
}

export function isSafeSegment(name: string): boolean {
	return SAFE_SEGMENT.test(name);
}

/** Removes a pruned session's uploaded artifacts (tool artifacts live in its workspace). */
export function removeSessionArtifacts(dataDir: string, sessionId: string): void {
	try {
		rmSync(sessionArtifactsRoot(dataDir, sessionId), { recursive: true, force: true });
	} catch {
		// Best effort: orphaned uploads are harmless and can be cleaned manually.
	}
}

/** Writes one uploaded media file and returns its stored id. */
export async function storeUpload(
	dataDir: string,
	sessionId: string,
	name: string,
	mime: string,
	bytes: Uint8Array,
): Promise<AttachmentRef> {
	const id = `uploads/${crypto.randomUUID()}${extensionFor(name, mime)}`;
	const dir = uploadsDir(dataDir, sessionId);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await writeFile(join(dir, id.slice("uploads/".length)), bytes);
	return { id, name, mime, size: bytes.byteLength };
}

/** Image types every supported provider accepts for vision input. */
const MODEL_IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/**
 * Reads an uploaded image for vision input. Returns null for videos, foreign
 * ids, unsupported image types, missing files, and images over the model
 * payload cap.
 */
export async function loadUploadImage(
	dataDir: string,
	sessionId: string,
	ref: AttachmentRef,
): Promise<ImagePart | null> {
	if (!MODEL_IMAGE_MIME.has(ref.mime)) return null;
	if (!ref.id.startsWith("uploads/")) return null;
	const name = ref.id.slice("uploads/".length);
	if (!SAFE_SEGMENT.test(name)) return null;
	try {
		const bytes = await readFile(join(uploadsDir(dataDir, sessionId), name));
		if (bytes.byteLength === 0 || bytes.byteLength > MAX_MODEL_IMAGE_BYTES) return null;
		return { mime: ref.mime, data: bytes.toString("base64") };
	} catch {
		return null;
	}
}

/** Resolves a workspace-relative tool artifact path (for the artifact route). */
export function workspaceArtifactPath(workspaceRoot: string, name: string): string | null {
	if (!SAFE_SEGMENT.test(name)) return null;
	return join(workspaceRoot, ARTIFACTS_DIR, name);
}
