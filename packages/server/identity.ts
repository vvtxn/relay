import { Effect } from "effect";
import type { AuthenticatedUser } from "@vvtxn/relay/core/index.ts";
import type { ServerServices } from "./services.ts";

/**
 * Resolve the caller for a request.
 *
 * Relay is a single-user, loopback-only app: every request acts as the one
 * seeded local identity. The router's Host guard still rejects foreign hosts so
 * a DNS-rebinding page cannot drive the agent through 127.0.0.1.
 */
export function resolveRequestUser(services: ServerServices): Effect.Effect<AuthenticatedUser> {
	return Effect.succeed(services.localUser);
}
