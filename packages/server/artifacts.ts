import { Effect, Option } from "effect";
import { stat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Headers as HttpHeaders, type HttpServerRequest, HttpServerResponse } from "effect/http";
import { attempt } from "@vvtxn/relay/core/effect.ts";
import type { UploadAttachmentResponse } from "@vvtxn/client/protocol.ts";
import { BadRequestError, json, NotFoundError, readBinaryBody, requestUrl } from "./http.ts";
import type { PayloadTooLargeError } from "./http.ts";
import type { RequestServices } from "./services.ts";
import { openSessionHandle } from "./sessions.ts";
import {
	MAX_ATTACHMENT_BYTES,
	contentTypeFor,
	isSafeSegment,
	storeUpload,
	uploadsDir,
	workspaceArtifactPath,
} from "./artifact-store.ts";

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
		const attachment = yield* attempt(() =>
			storeUpload(services.config.dataDir, sessionId, name, mime, bytes),
		).pipe(Effect.catchCause(() => Effect.fail(new BadRequestError("Could not store the attachment on disk"))));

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
		if (!isSafeSegment(name)) {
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
			path = workspaceArtifactPath(workspace?.hostPath ?? projectCwd, name);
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
