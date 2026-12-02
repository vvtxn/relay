# AGENTS.md - Client

Typed wire protocol + HTTP/SSE client used by the Relay terminal client (CLI in Node).

## Architecture

```
client/
├── package.json        # @vvtxn/client, relay display + theme deps, #/ imports
├── mod.ts              # Public exports
├── protocol.ts         # REST payloads + ServerEvent union (plain JSON types only)
├── sse.ts              # readSSEStream (fetch-based parser), encodeSSEFrame (server side)
├── client.ts           # RelayClient + RelayApiError
├── services.ts         # Effect layer over RelayClient (Api + SessionStream, RelayError)
└── session-state.ts    # Pure ServerEvent fold reducer shared by all clients
```

## Key Concepts

### Protocol (`protocol.ts`)

Box payloads (`BoxSummary`, `BoxListResponse`, `CreateBoxRequest`, `BoxResizeRequest`) are plain JSON too;
`OpenSessionResponse.box` is optional and additive so older clients keep working.

The single source of truth for the server↔client contract. All types are plain JSON so any runtime can consume them.
REST payloads cover health (version, flavor, build — dev vs. installed — advertised `authMethods` + `localSignup`), auth
info, identity
(`MeResponse` includes an optional `avatarUrl`), per-user settings
(`SettingsResponse` carries the default selection plus masked `connections`), model/config info (`ConfigResponse`
exposes the server's `provider` and `model`), workspace, sessions CRUD, files, boxes, and subscription OAuth
(`OAuthStartResponse`, paste completion, connection management). `SendMessageRequest` accepts an optional
`model: LlmModelSelection | null` that overrides the thread's model for that message and sticks to the session;
`null` clears the override so the account default applies again. It also accepts optional `attachments:
AttachmentRef[]` (`{ id, name, mime, size }`) referencing files uploaded through
`POST /api/sessions/:id/attachments`; the bytes stay server-side and clients render them from
`GET /api/sessions/:id/artifacts/:kind/:name`.
`ServerEvent` mirrors the agent runner callbacks 1:1 plus server lifecycle events: `run_state` snapshots (run id,
phase, draft, box id, queue position), `run_status` phase transitions, `model_changed` (sticky model switch),
`run_finished`. `RunSummary`/`RunListResponse` back `GET /api/runs`, and `SessionSummary` carries optional
`running`/`runPhase` flags.

### SSE (`sse.ts`)

- `readSSEStream<T>(response)` — parses `data: {json}\n\n` frames from a fetch Response into an async iterable.
  Deliberately not EventSource-based so Node and browsers share one implementation. Stops at `data: [DONE]`, skips
  malformed frames, tolerates SSE comments (heartbeats).
- `encodeSSEFrame(data)` — server-side encoder for the same framing.

### RelayClient (`client.ts`)

Pure fetch. Methods map 1:1 to endpoints. `subscribe(sessionId, { signal, onOpen })` yields `ServerEvent`s; `onOpen`
fires when the stream response is established (clients use it to know events can flow). Non-2xx responses throw
`RelayApiError` with the server's `error` message and status.

### Effect service layer (`services.ts`)

`ApiLive(client)` wraps a configured `RelayClient` in the `Api` service (REST as `Effect<A, RelayError>`);
`SessionStreamLive` adds the SSE subscription as `Stream<ServerEvent, RelayError>`. `appLayer(client)` provides both,
and `RelayError`/`isUnauthorized` are the shared failure vocabulary. The transport below it stays Promise-based on
purpose: environments without an Effect runtime (the TUI bundle) use `RelayClient` directly.

### Session state (`session-state.ts`)

The shared event fold: `applyServerEvent(state, event)` is a pure reducer over `ServerEvent` producing display-ready
state (draft text, tool calls, running flag, status, run phase, box id, queue position, sticky model, tokens/cost).
`viewMessages()` merges the in-flight draft into the message list, and `flushDraft()` finalizes it. System notices
(model switches, transcript markers) use `UIMessage.role: "system"`. Both the CLI and web clients hold this state in
their own reactive primitive, so their run rendering can never drift.

## Dependencies

- `@vvtxn/relay` — protocol types (type-only) and `display.ts` runtime helpers used by the fold reducer
- `effect` (v4) — only in `services.ts`; the protocol, transport, and reducer stay Effect-free

## Task Completion Checklist

After concluding that a task is complete, always run these commands from the repo root:

1. `pnpm exec vp fmt` — auto-format all code
2. `pnpm check` — format, lint, and type-check (Oxfmt, Oxlint, tsgo via Vite+)
3. Show proof of work and get the user's explicit green light before pushing (see root `AGENTS.md` Workflow)

## Code Patterns

- Protocol changes always land here first; server and client consume the same types
- Keep protocol types JSON-serializable (no class instances, no functions)
- Error bodies always use `{ error: string }` so clients can render them directly
- New endpoints: add payload types to `protocol.ts` and a method to `RelayClient`
