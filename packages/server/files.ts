import { Effect } from "effect";
import type { HttpServerResponse } from "effect/http";
import { attempt } from "@vvtxn/relay/core/effect.ts";
import type { FileListResponse } from "@vvtxn/client/protocol.ts";
import type { RequestServices } from "./services.ts";
import { cachedProjectFiles } from "./file-cache.ts";
import { json, type NotFoundError } from "./http.ts";
import { openSessionHandle } from "./sessions.ts";

/** Returns the project file listing for the session's workspace (for the @-mention picker). */
export function handleListFiles(
	services: RequestServices,
	sessionId: string,
): Effect.Effect<HttpServerResponse.HttpServerResponse, NotFoundError> {
	return Effect.gen(function* () {
		const handle = yield* openSessionHandle(services, sessionId);
		const projectCwd = handle.getHeader().cwd;
		const workspace = services.workspaces.find({
			sessionId,
			ownerId: services.user.id,
			projectCwd,
		});
		const root = workspace?.hostPath ?? projectCwd;
		const files = yield* attempt(() => cachedProjectFiles(root));
		return json({ cwd: projectCwd, files } satisfies FileListResponse);
	});
}
