import { Effect } from "effect";
import type { HttpServerResponse } from "effect/http";
import type { UsageResponse } from "@vvtxn/client/protocol.ts";
import type { StoreError } from "@vvtxn/relay/core/effect.ts";
import type { RequestServices } from "./services.ts";
import { json } from "./http.ts";

/**
 * `GET /api/usage`: the caller's recorded tokens per model. Usage rows are
 * owner-scoped and independent of session retention, so totals survive the
 * per-workspace session prune.
 */
export function handleGetUsage(
	services: RequestServices,
): Effect.Effect<HttpServerResponse.HttpServerResponse, StoreError> {
	return Effect.map(services.sessionStore.summarizeUsage(services.user.id), (usage) =>
		json(usage satisfies UsageResponse),
	);
}
