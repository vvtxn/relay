# AGENTS.md - Server

HTTP + SSE server hosting the Relay agent runtime, built on `effect/http` and
`@effect/platform-node`. Routing, handlers, streaming, and persistence all speak Effect from the edge inward.

## Architecture

```
server/
├── package.json     # @vvtxn/server; exports "./main" for the CLI serve subcommand
├── mod.ts           # Public exports (startServer, createServices, handleRequest, RunManager)
├── main.ts          # startServer(): config from env → createServices → HttpRouter.serve + Layer.launch
├── entry.ts         # Direct executable entry; imports main.ts so importing it has no side effects
├── config.ts        # serverConfigFromEnv: port, LLM key/model, SQLite DB, boxes, static dir
├── services.ts      # ServerServices + serverLayer — the composition seam
├── router.ts        # HttpRouter app: routes, CSRF/Host guards, error mapping, SPA fallback, handleRequest
├── identity.ts      # Resolves every request to the single seeded local user
├── http.ts          # json()/error() helpers, requestUrl, readJsonBody, HTTP error classes
├── sessions.ts      # /api/config, session CRUD, message submission, /api/runs
├── run.ts           # RunManager: one fiber per run, SSE fan-out, box/host execution
├── remotes.ts       # one logical remote per thread: pinned lease, idle sleep/stop, status
├── remote-routes.ts # /api/sessions/:id/remote routes (status/wake/sleep/stop)
├── sandbox.ts       # run-scoped provider over the thread's remote lease
├── box-tools.ts     # box bash executor + model-facing status/resize tool
├── jobs.ts          # durable background jobs (.relay/jobs logs, metadata, liveness)
├── job-tools.ts     # model-facing jobs tool (start/list/logs/stop)
├── browser-tool.ts  # one-shot Playwright check (actions/diagnostics/artifacts) in the remote
├── boxes.ts         # /api/boxes routes (create/list/resize/pause/resume/stop/rm)
├── box-summary.ts   # BoxStatus -> wire BoxSummary projection
├── cancel.ts        # /api/sessions/:id/cancel handler
├── sse.ts           # GET /api/sessions/:id/events (snapshot + live stream + heartbeat)
├── files.ts         # GET /api/sessions/:id/files (project file listing for @-mentions)
├── artifacts.ts     # Upload + artifact streaming routes
├── artifact-store.ts # Upload/artifact storage paths, vision image loading
├── workspace.ts     # /api/workspace(s) routes
├── llm.ts           # selection resolution, provider construction, custom-URL validation
├── models.ts        # GET /api/models (cached live catalog + curated fallback)
├── oauth.ts         # Claude/ChatGPT PKCE flows, token exchange/refresh, Codex loopback
├── oauth-routes.ts  # /api/oauth/* and /api/connections/* handlers
└── settings.ts      # Per-user default selection, credential status, settings routes
```

## Key Concepts

### Composition seam (`services.ts`)

`serverLayer(config)` composes tagged services (`Config`, `UserStore`, `UserSettings`, `SessionStore`, `Boxes`,
`Workspaces`, `Remotes`, `Runs`) as Effect Layers; the SQL client is an untagged layer. Acquisition is sequential
(config → database client → stores → boxes → workspaces → remotes → RunManager); only the settings store's `ready` is
awaited, since the
whole schema arrives in one `SqliteMigrator` migration. `UserSettings` is built by
`createUserSettingsStore`: the file backend or the encrypted database store. `createServices(config)` materializes
the bundle once for `main.ts`, building the layers inside a `Scope` it owns and exposing `shutdown()` to close it. The
shared SQL client is Effect's `node:sqlite` driver (`@effect/sql-sqlite-node`) against one embedded SQLite file, with
the schema applied by `SqliteMigrator` in `packages/relay/core/database.ts`. `main.ts` calls `services.shutdown()` on
SIGTERM/SIGINT, so the connection closes and SQLite checkpoints its WAL.

### HTTP (`router.ts`, `main.ts`)

`createAppLayer(services)` builds the `HttpRouter` application; `main.ts` serves it through `NodeHttpServer.layer` +
`HttpRouter.serve` + `Layer.launch`, and a `Layer.tap` writes the CLI state file **after** the listener binds.
`startServer()` keeps its signature. `handleRequest(services, request)` is an in-process `toWebHandler` adapter for
`mod.ts` consumers.

- Route handlers are Effects returning `HttpServerResponse`; `authenticated` wraps the CSRF origin check and the
  per-request identity resolution (always the single local user), `withCsrf` covers public state-changing routes.
- `respond()` maps typed errors to 400/403/404/413; anything else logs and returns a 500. Unknown `/api/*` paths
  return JSON 404s, and the `/api/sessions/*` pattern keeps the historical 405 for known paths with wrong methods.
- Non-API GETs fall through to `HttpStaticServer` (`spa: true`): the SPA shell is served for extension-less paths that
  accept `text/html`, everything else 404s. `RELAY_STATIC_DIR` overrides the built `packages/web/dist`.
- Request bodies go through `readJsonBody` (streamed, 1 MiB cap).

### RunManager (`run.ts`)

Owns active runs, one per session:

- `startMessage()` claims the slot synchronously (409-equivalent via `RunConflictError`), assigns a stable `runId`,
  then forks the run fiber
- The fiber consumes the agent `run()` stream and mirrors events onto a run `Ref` and per-subscriber `Queue`s
  (registered synchronously, so the SSE snapshot-then-subscribe sequence cannot drop events)
- `cancel()` interrupts the fiber; a single uninterruptible finalizer aborts the provider call, flushes the session
  handle, publishes `run_finished`, and releases the session when idle and unwatched
- Runs publish a `run_status` phase (`preparing-workspace`, `queued`, `starting-box`, `running`) and the
  catch-up `run_state` snapshot carries the phase, box id, and queue position
- With boxes enabled, a thread owns a durable session workspace: a self-contained clone of the project. File tools run
  on the host against it; `remotes.ts` owns one logical remote per session and leases its box lazily on the first
  sandbox tool call. The lease stays pinned across runs, so background servers, browser sessions, and debugger state
  survive between messages; a run with no sandbox tool never holds a box. The remote lifecycle is `cold → starting →
  warm → asleep → stopped` (plus `error`): sleep releases the lease and pauses the VM, stop releases it and stops the
  VM (workspace and `.relay/jobs` logs persist; processes do not). Idle transitions follow
  `RELAY_BOX_PAUSE_MS`/`RELAY_BOX_STOP_MS`; a queued acquire cold-stops idle warm remotes to free capacity. `@vvtxn/sandbox`
  manifests record the owning `sessionId`, so a thread's box (including a live resize) is reused only by that thread.
  The original checkout is never modified; the agent commits and pushes to `main` from the workspace using git/gh (no
  pull requests), after the user green-lights the push with proof of work shown in the session. The server mirrors the host's
  `gh auth token` into the box's secret environment (the guest sees a placeholder
  substituted only for the allowed git host). The token is
  re-read per lease, so `gh auth login` applies without a restart, and `main.ts` warns at startup when no git
  credential is available. SSH remotes are rewritten to HTTPS inside the clone so the token-based askpass helper
  works. A changed secret set recreates pooled VMs on their next lease.
- Host runs (`RELAY_BOX=0`) execute directly on the host with no sandbox and no approval prompts; `main.ts` logs a
  warning at startup. In both modes the system prompt adds a one-line safety policy telling the agent to ask before
  actions that leave the box or are hard to undo
- Runs leave `maxToolRounds` unset, so the agent loop has no arbitrary round cap and continues until the model stops
  calling tools. The loop emits a convergence note every 8 rounds; an explicit cap remains available to library
  consumers, and the loop emits budget notes when one is set. Agent error events are logged with the session id for
  diagnosis.
- Each run registers a `delegate` subagent tool (relay core) with the read-only workspace tools, and builds a compact
  system prompt with the run's box/host context (`buildSystemPrompt`); subagent cost rides on the tool result's
  `meta.cost` and is added to the session total. The prompt tells the agent to verify work in the thread's remote
  (job logs, browser proof, diffs) and that sleep preserves processes while a cold stop does not. The `jobs` tool runs
  background commands, stores metadata/logs in `.relay/jobs`, polls readiness from logs, and kills process groups; the
  `browser` tool runs one-shot Playwright checks with interaction actions, console/failed-request diagnostics, and
  screenshots/video artifacts. Both use the same remote lease through `sandbox.ts`; neither may spawn a second sandbox.
- `subscribe`/`subscribeStream` register SSE consumers; `getRunState` serves the catch-up snapshot, and
  `listActive`/`GET /api/runs` expose owner-scoped run state to every client.
- Each run resolves a model from the explicit per-message override, the session header's sticky `model`, or the
  account default (in that order). A changed selection is written to the header, appended as a `model_change` entry,
  and published as `model_changed` so every client's selector follows. `SendMessageRequest.model: null` clears the
  sticky selection (back to the account default). The transcript entry is written after the user's message, matching
  the optimistic order clients render while the run streams.
- User image attachments are hydrated from the session's upload store into base64 image parts for vision input before
  each provider call (max 20 distinct images, 4 MiB each, png/jpeg/gif/webp). Videos and unsupported or oversized
  images are replaced by transcript notes, because no provider accepts video input; tool-produced screenshots stay
  display-only for now.

### Sessions

Store contracts are Effect-native (`SessionHandle`/`SessionStore`, `StoreError`); synchronous in-memory reads
(`getEntries`, `getHeader`, tokens/cost) stay synchronous. Database stores insert sessions lazily (on first append), so
sessions created in-process are not yet visible to `store.open()`; all session routes go through `openSessionHandle()`
(sessions.ts), which prefers the live RunManager handle while a run is active and otherwise falls back to the store.
`attachHandle` never swaps an active run's handle or resets unflushed tokens/cost, so multiple viewers and reconnects
are safe.

The database store keeps at most `RELAY_MAX_SESSIONS_PER_WORKSPACE` sessions per owner/workspace. `0` means unlimited
(the default). When a user message is persisted with a finite limit, the
insert/update and the delete of older sessions plus their entries run in one atomic batch. `pruneAll()` trims
pre-existing overflow on startup, before any runs are active. `DatabaseSessionStore.onPruned` reports removed session
ids; `createServices` wires it to `workspaces.removeSessions` so pruned threads do not keep workspace clones alive.
Active runs are never removed.

The per-session project cwd comes from the client (CLI sends its terminal cwd); the durable session workspace is
created lazily under `RELAY_SESSION_WORKSPACE_ROOT`; its session box mounts the project workspace root and runs in the session's subdirectory. File tools are confined to
that workspace; bash is not (documented in relay core AGENTS.md). The server reads
`gh auth token` for the project's origin host, re-resolved on every lease so the box can push `main`;
`RELAY_BOX_GITHUB_TOKEN` overrides it.

Workspace creation and registration run through `validateWorkspacePath` (core): the path must be an absolute, existing
directory whose canonical (symlink-resolved) path sits within `config.workspaceRoots`. `handleCreateSession` stores the
canonical path and registers it; read paths (`?cwd=` on session lists) and unregistration canonicalize the same way, so
a symlinked path matches the stored workspace. `handleListWorkspaces` marks deleted directories with `exists: false` and
only injects the server default when nothing else is known; a removed workspace is tombstoned (`hidden_workspaces`) and
comes back when it is re-registered or a new session is created in it. Because empty sessions are not persisted until
their first message, `handleCreateSession` reuses an idle empty session from the RunManager instead of creating a new
one, unless the request sets `forceNew` or the empty session already has a live subscriber. `RunManager` re-validates
the cwd before every run.

### Identity

Relay is single-user and loopback-only. `createServices()` seeds one stable local identity through `DatabaseUserStore` and
returns it as `localUser`; `resolveRequestUser` (`identity.ts`) returns that user for every request. There are no
accounts, cookies, bearer tokens, or `/api/auth/*` routes.

`authenticated()` in the router rejects requests whose `Host` is not loopback (DNS-rebinding guard) and enforces the CSRF
origin check. It passes `RequestServices = ServerServices & { user }` to handlers. `/api/health` is public; every other
`/api/*` route runs as the local user.

### LLM selection

`LLM_PROVIDER`/`LLM_BASE_URL`/`LLM_MODEL` are server-wide defaults ("Server default"). Each user stores a default
selection (`llm_preset`, `llm_model`, optional custom provider/base URL/context) plus per-preset credentials. Presets
live in `@vvtxn/relay/core/llm-presets.ts` (browser-pure): **OpenCode Go** (API key), **Claude** (OAuth subscription),
**ChatGPT** (OAuth subscription, Responses wire format), and `custom`. Adding a provider is a preset entry, not a new
code path.

Credentials are per preset, not a single global key: `UserSettingsStore.getCredential(userId, preset)` returns an API
key or OAuth tokens (encrypted at rest, owner-bound AES-GCM). The settings store keeps them in local files by default
or in the `llm_credentials` column of the database backend, with legacy single-key rows still read as a fallback.
Both backends serialize per-user writes (a whole-document read-modify-write), so a token refresh racing a Settings save
cannot drop the other change. OAuth subscriptions are connected through `GET /api/oauth/:provider/start` (+
`POST /api/oauth/:provider/complete` for Claude's paste flow; ChatGPT's Codex loopback callback on `localhost:1455`
completes in the background). Expired access tokens refresh lazily before a run and the rotated tokens are written
back; a failed refresh is logged because the provider call then fails with an opaque 401. API-key presets connect
through `/api/connections/:preset` without changing the default selection. Connecting a preset the first time makes it
the default when the current default has no credential; disconnecting the default falls back to another connected
preset so runs are not blocked by a stale selection. `DELETE /api/oauth/:provider/pending` abandons a pending sign-in
and closes the ChatGPT loopback listener.

Selections are validated on save (`PUT /api/settings`): model ids must be well-formed for every preset and, for
plan-scoped presets (`allowAnyModel: false`, today OpenCode Go), must come from the preset's curated list. Custom
endpoints additionally require provider, https base URL (http only for local loopback), and a model id; a stored custom
selection stops resolving when `RELAY_LLM_ALLOW_CUSTOM` is off and falls back to the server default.

`createRunLlm` (`llm.ts`) resolves the selection and builds the provider per run (Anthropic `x-api-key` vs. OAuth
`Authorization: Bearer`, OpenAI chat-completions vs. Responses). `RunManager` resolves the thread's sticky model from
the session header (or the explicit per-message override), loads that preset's credential, and refreshes it when
expired. A model change is persisted on the session header and recorded as a `model_change` transcript entry, and
subscribers receive `model_changed`.

The key/secrets are encrypted at rest under a master key (`RELAY_SECRET_KEY`/`RELAY_SECRET_KEY_FILE`, or a generated
`RELAY_DATA_DIR/secret.key`). The default backend keeps them in local files
(`RELAY_DATA_DIR/settings/<userId>.json`, mode `0600`, AES-GCM with owner-bound AAD); the database backend stores them
encrypted in `user_settings` instead. A missing credential fails the run with a clear message, and
`handleSendMessage` returns 400 before a doomed run begins.

OpenCode Go requires a stable `x-opencode-session` header. `resolveLlmSelection` sets `sessionHeader` for the Go preset
(and for any Go base URL), the provider adapters forward the request's `sessionId`, and `RunManager` passes the session
id into the main and subagent loops. Requests also carry `User-Agent: relay/<version>`.

### Background state

When the CLI supervisor starts the server it sets `RELAY_STATE_FILE` to `<instance root>/server.json`; once the
listener is bound `main.ts` writes `{ url, port, pid, cwd, webUrl, build, instance, stamp, dataDir }` (mode `0600`,
write-then-rename so readers never see a partial file) so `relay stop`/`relay status` can find it. A plain
`relay serve` leaves no state behind, though `/api/health` still advertises its build/instance/stamp so the CLI can
adopt a matching foreground server.

The configured port is bound strictly: when it is taken the server prints the conflict and exits with code 75
(`EX_TEMPFAIL`). The CLI chooses the port (explicit `RELAY_PORT`, remembered lease, build default, or a free loopback
port when the preferred one is occupied) and treats code 75 as "another server may be starting": it adopts a matching
winner or retries on another free port. The server never chooses a random port itself.

## API Surface

| Endpoint                     | Method | Purpose                                               |
| ---------------------------- | ------ | ----------------------------------------------------- |
| `/api/health`                | GET    | Liveness + version + build + instance + stamp         |
| `/api/config`                | GET    | Effective model + context window                      |
| `/api/usage`                 | GET    | Recorded token usage per preset/model and day         |
| `/api/settings`              | GET    | Per-user default selection + connection status        |
| `/api/settings`              | PUT    | Save the caller's default provider/model/key          |
| `/api/models`                | GET    | Model picker options (all connections, or `?preset=`) |
| `/api/oauth/:provider/start` | GET    | Begin Claude/ChatGPT subscription sign-in             |
| `/api/oauth/:provider/complete` | POST | Finish Claude's paste flow                          |
| `/api/oauth/:provider/pending` | DELETE | Abandon a pending sign-in (closes the loopback listener) |
| `/api/oauth/:provider`       | DELETE | Disconnect a subscription                             |
| `/api/connections/:preset`   | PUT    | Store an API key for one preset (no default change)   |
| `/api/connections/:preset`   | DELETE | Remove a preset's stored credential                   |
| `/api/workspace`             | GET    | Server default cwd                                    |
| `/api/workspaces`            | GET    | Distinct workspaces (cwds) with session counts        |
| `/api/workspaces`            | POST   | Validate + register a workspace                       |
| `/api/workspaces`            | DELETE | Hide a workspace (sessions kept; re-add or a new session restores it) |
| `/api/workspaces/validate`   | GET    | Validate a candidate cwd without registering it       |
| `/api/runs`                  | GET    | Active runs for the caller (phase, box, queue)        |
| `/api/sessions?cwd=`         | GET    | Session summaries for a workspace                     |
| `/api/sessions`              | POST   | Create session (`forceNew` skips empty reuse)         |
| `/api/sessions/:id`          | GET    | Open (header, entries, tokens, cost, branch, running) |
| `/api/sessions/:id/messages` | POST   | Submit user message (starts a run)                    |
| `/api/sessions/:id/attachments` | POST | Upload one image/video for the session (raw body)   |
| `/api/sessions/:id/artifacts/:kind/:name` | GET | Stream a stored upload or workspace artifact  |
| `/api/sessions/:id/cancel`   | POST   | Abort active run                                      |
| `/api/sessions/:id/events`   | GET    | SSE stream                                            |
| `/api/sessions/:id/files`    | GET    | Project file listing                                  |
| `/api/sessions/:id/remote`   | GET    | Thread remote lifecycle + box summary                 |
| `/api/sessions/:id/remote/wake` | POST | Acquire/resume the thread's remote                    |
| `/api/sessions/:id/remote/sleep` | POST | Release lease and pause the VM (processes survive)    |
| `/api/sessions/:id/remote/stop` | POST | Release lease and stop the VM (cold)                  |
| `/api/boxes`                 | GET    | List the caller's boxes + capacity                    |
| `/api/boxes`                 | POST   | Create a standalone box (optional cwd/profile)        |
| `/api/boxes/:id`             | GET    | Box status                                            |
| `/api/boxes/:id/resize`      | POST   | Live-resize to tiny/small/medium                      |
| `/api/boxes/:id/pause`       | POST   | Pause an idle box (services stay warm)                |
| `/api/boxes/:id/resume`      | POST   | Resume a paused box                                   |
| `/api/boxes/:id/stop`        | POST   | Stop an idle box                                      |
| `/api/boxes/:id`             | DELETE | Remove the box                                        |

Payload types live in `@vvtxn/client/protocol.ts` — never redeclare them here. Box routes are owner-checked through
`ownedBox`; only the box owner may inspect or control it. `GET /api/sessions/:id` includes the thread's `remote`
summary (lifecycle state + backing box) when boxes are enabled, and lifecycle transitions are published as
`remote_status` SSE events.

## Environment

- `LLM_PROVIDER` (`openai` default, or `anthropic`), `LLM_BASE_URL`, `LLM_MODEL`, `LLM_TEMPERATURE`, `LLM_MAX_TOKENS`,
  `LLM_MAX_COMPLETION_TOKENS`, `LLM_PRESERVE_RECENT_TURNS` (6). `LLM_MODEL` is required for Anthropic; the base URL
  defaults to
  `https://api.anthropic.com/v1` (OpenAI keeps `https://openrouter.ai/api/v1`). These are the "Server default"
  selection; users can override provider/model in Settings.
- `RELAY_LLM_ALLOW_CUSTOM=1` enables user-supplied base URLs (SSRF surface; defaults to on for this single-user server).
- Env profile: `RELAY_ENV=dev|prod` (default: the build) selects which `.env.<profile>` the launchers load; the server
  itself only reads the resulting process environment. Startup prints `Environment: <profile>`.
- Local database: `RELAY_DB_PATH` (default `RELAY_DATA_DIR/relay.db`).
- `RELAY_DATA_DIR`: instance root for all persistent state. Defaults to `~/.relay` for the installed executable and
  `~/.relay/dev/<checkout-hash>` for a source checkout; box/workspace/skills/artifact paths derive from it unless their
  own `RELAY_BOX_*`/`RELAY_SESSION_WORKSPACE_ROOT` overrides are set.
- `RELAY_PORT`: preferred listen port (default 7433 installed, 7444 for a source instance's first start); the CLI
  persists a lease per instance and falls back to a free loopback port when the preference is occupied. Explicit
  `RELAY_PORT` pins the port for that run. Also `RELAY_WORKSPACE`, `RELAY_STATIC_DIR`.
- `RELAY_MAX_SESSIONS_PER_WORKSPACE`: persisted sessions kept per owner/workspace; `0` = unlimited (the default).
- Settings storage: `RELAY_SETTINGS_STORE` (`file` default, or `database`), `RELAY_SECRET_KEY` /
  `RELAY_SECRET_KEY_FILE` (master key; required with the database backend)
- Boxes (on by default; `RELAY_BOX=0` selects unsandboxed host execution with a startup warning):
  `RELAY_BOX_DATA_DIR`, `RELAY_BOX_CACHE_DIR` (mounted at `/relay-cache`), `RELAY_BOX_STORE_DIR`
  (`RELAY_DATA_DIR/sandbox-store`; pinned pack layers + derived OCI images), `RELAY_SESSION_WORKSPACE_ROOT`,
  `RELAY_BOX_PACKS` (default `browser,core,git-askpass,node`; browser is cached on disk and costs no RAM until run),
  `RELAY_BOX_PROFILE` (`tiny` default start: 1 vCPU / 512 MiB / 2 GiB), `RELAY_BOX_CPUS`,
  `RELAY_BOX_MEMORY_MIB`, `RELAY_BOX_ROOT_DISK_MIB`, `RELAY_BOX_MAX_RUNNING`, `RELAY_BOX_MAX_CPUS`,
  `RELAY_BOX_MEMORY_BUDGET_MIB`, `RELAY_BOX_VM_OVERHEAD_MIB`, `RELAY_BOX_PAUSE_MS` (0 = pause disabled; stop is the
  default idle transition), `RELAY_BOX_STOP_MS`, `RELAY_BOX_RETENTION_MS`, `RELAY_BOX_ACQUIRE_TIMEOUT_MS`,
  `RELAY_BOX_GITHUB_TOKEN` (falls back to `GITHUB_TOKEN`/`GH_TOKEN`), `RELAY_BOX_GIT_HOST`.
- The manager counts current allocations against the CPU/memory budget, not boot-time hotplug ceilings. Agents start
  tiny and call the `box` tool (`tiny`/`small`/`medium`/`large`) to resize live; capacity growth may evict idle boxes.
- `.relay/box.json` (v1 or v2) can override `packs`, starting resources (`profile`/`cpus`/`memoryMiB`/`rootDiskMiB`),
  `env`, and `exclude`. Legacy `image`/`maxProfile` fields are accepted for compatibility.
- Pack/image artifacts are built by `@vvtxn/sandbox` from pinned inputs (Debian snapshot index + archives by SHA-256);
  there is no container engine or `box:image` step. First use of a definition builds missing packs into the store.

## Running

```bash
pnpm relay serve        # foreground local server
```

## Task Completion Checklist

After concluding that a task is complete, always run these commands from the repo root:

1. `pnpm exec vp fmt` — auto-format all code
2. `pnpm check` — format, lint, and type-check (Oxfmt, Oxlint, tsgo via Vite+)
3. Show proof of work and get the user's explicit green light before pushing (see root `AGENTS.md` Workflow)

## Code Patterns

- Handlers are Effects returning `HttpServerResponse` (never `async`); route them through `authenticated`/`withCsrf`
- Route handlers fail with `BadRequestError`/`ForbiddenError`/`NotFoundError`/`PayloadTooLargeError`; `respond()` maps
- SSE frames via `encodeSSEFrame` from `@vvtxn/client`; heartbeats via a `Stream.tick`
- Prefer Effect primitives for new server code: `Effect.gen`, `Ref`, `Deferred`, `Queue`, `Stream`, `Schedule`
- `oxlint-disable-next-line` is rarely needed — prefer extracting non-async generators
