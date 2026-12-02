import { Effect, Option } from "effect";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { Headers as HttpHeaders, type HttpServerRequest, HttpServerResponse } from "effect/http";
import { ARTIFACTS_DIR, type AttachmentRef } from "@vvtxn/relay/core/artifacts.ts";
import { attempt } from "@vvtxn/relay/core/effect.ts";
import type { UploadAttachmentResponse } from "@vvtxn/client/protocol.ts";
import { BadRequestError, json, NotFoundError, readBinaryBody, requestUrl } from "./http.ts";
import type { PayloadTooLargeError } from "./http.ts";
import type { RequestServices } from "./services.ts";
import { openSessionHandle } from "./sessions.ts";

/** Upload cap for one media file (25 MiB). */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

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

function digestSession(sessionId: string): string {
	return createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
}

function sessionArtifactsRoot(dataDir: string, sessionId: string): string {
	return join(dataDir, "artifacts", digestSession(sessionId));
}

function uploadsDir(dataDir: string, sessionId: string): string {
	return join(sessionArtifactsRoot(dataDir, sessionId), "uploads");
}

/** Removes a pruned session's uploaded artifacts (tool artifacts live in its workspace). */
export function removeSessionArtifacts(dataDir: string, sessionId: string): void {
	try {
		rmSync(sessionArtifactsRoot(dataDir, sessionId), { recursive: true, force: true });
	} catch {
		// Best effort: orphaned uploads are harmless and can be cleaned manually.
	}
}

/** Picks the stored extension from the display name when it is media-safe. */
function extensionFor(name: string, mime: string): string {
	const candidate = extname(name).toLowerCase();
	if (SAFE_EXTENSION.test(candidate) && MIME_BY_EXTENSION[candidate]) return candidate;
	return EXTENSION_BY_MIME[mime] ?? ".bin";
}

function contentTypeFor(name: string): string {
	return MIME_BY_EXTENSION[extname(name).toLowerCase()] ?? "application/octet-stream";
}

function sanitizeDisplayName(raw: string): string {
	const name = raw
		.trim()
		.replace(/[^\w.\- ]+/g, "_")
		.slice(0, 200);
	return name || "upload";
}

/**
 * `POST /api/sessions/:id/attachments?name=<file>` — stores raw media bytes for
 * one session. The body is the file; `Content-Type` carries the MIME type.
 */
export function handleUploadAttachment(
	services: RequestServices,
	sessionId: string,
	request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<HttpServerResponse.HttpServerResponse, NotFoundError | BadRequestError | PayloadTooLargeError> {
	return Effect.gen(function* () {
		// Ownership check: the session must exist for this user.
		yield* openSessionHandle(services, sessionId);

		const url = requestUrl(request);
		const name = sanitizeDisplayName(url.searchParams.get("name") ?? "upload");
		const mime = (Option.getOrUndefined(HttpHeaders.get(request.headers, "content-type")) ?? "")
			.split(";")[0]
			?.trim()
			.toLowerCase();
		if (!mime || (!mime.startsWith("image/") && !mime.startsWith("video/"))) {
			return yield* Effect.fail(new BadRequestError("Only image and video attachments are supported"));
		}

		const bytes = yield* readBinaryBody(request, MAX_ATTACHMENT_BYTES, "Attachment is too large (25 MiB max)");
		const id = `uploads/${crypto.randomUUID()}${extensionFor(name, mime)}`;
		const dir = uploadsDir(services.config.dataDir, sessionId);
		const path = join(dir, id.slice("uploads/".length));
		yield* attempt(async () => {
			await mkdir(dir, { recursive: true, mode: 0o700 });
			await writeFile(path, bytes);
		}).pipe(
			Effect.catchCause(() =>
				Effect.fail(new BadRequestError(`Could not store the attachment on disk (${path})`)),
			),
		);

		const attachment: AttachmentRef = { id, name, mime, size: bytes.byteLength };
		return json({ attachment } satisfies UploadAttachmentResponse, 201);
	});
}

/**
 * `GET /api/sessions/:id/artifacts/:kind/:name` — streams one stored artifact.
 * `kind` is `uploads` (user attachments) or `workspace` (tool output written to
 * the session workspace's `.relay/artifacts` directory).
 */
export function handleGetArtifact(
	services: RequestServices,
	sessionId: string,
	kind: string,
	name: string,
): Effect.Effect<HttpServerResponse.HttpServerResponse, NotFoundError> {
	return Effect.gen(function* () {
		const handle = yield* openSessionHandle(services, sessionId);
		if (!SAFE_SEGMENT.test(name)) {
			return yield* Effect.fail(new NotFoundError("Artifact not found"));
		}

		let path: string | null = null;
		if (kind === "uploads") {
			path = join(uploadsDir(services.config.dataDir, sessionId), name);
		} else if (kind === "workspace") {
			const projectCwd = handle.getHeader().cwd;
			const workspace = services.workspaces.find({
				sessionId,
				ownerId: services.user.id,
				projectCwd,
			});
			const root = workspace?.hostPath ?? projectCwd;
			path = join(root, ARTIFACTS_DIR, name);
		}
		if (!path) return yield* Effect.fail(new NotFoundError("Artifact not found"));

		const info = yield* attempt(() => stat(path)).pipe(Effect.catchCause(() => Effect.succeed(null)));
		if (!info?.isFile()) return yield* Effect.fail(new NotFoundError("Artifact not found"));
		const bytes = yield* attempt(() => readFile(path)).pipe(
			Effect.catchCause(() => Effect.fail(new NotFoundError("Artifact not found"))),
		);

		return HttpServerResponse.setHeader(
			HttpServerResponse.uint8Array(bytes, { contentType: contentTypeFor(name) }),
			"cache-control",
			"private, max-age=3600",
		);
	});
}
