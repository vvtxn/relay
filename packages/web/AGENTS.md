# AGENTS.md - Web

SolidJS SPA served by the Relay server. Built with Vite+ (Vite); REST server state via TanStack Query; routing via TanStack
Router; the SSE stream and domain fold via Effect; shared tokens and display helpers from `@vvtxn/relay`.

## Architecture

```
web/
├── package.json     # @vvtxn/web; deps + #/ imports (JSX/lib config lives in tsconfig.json)
├── tsconfig.json    # solid JSX settings, DOM libs
├── vite.config.ts   # solid plugin and @vvtxn/* aliases
├── index.html       # Vite entry
├── dist/            # Build output (gitignored) — served by the server in production
└── src/
    ├── main.tsx     # render + apply theme + QueryClientProvider + RouterProvider
    ├── router.tsx   # Code-based routes: "/" overview, "/w/$token" workspace, "/s/$sessionId" chat (+ settings)
    ├── theme.ts     # applyTheme(mode): palette + color-scheme → --relay-* CSS variables
    ├── version.ts   # Display version
    ├── styles.css   # Layout + components, all colors via var(--relay-*)
    ├── api/
    │   ├── client.ts      # RelayClient singleton (server URL from localStorage)
    │   ├── storage.ts     # localStorage helpers (server URL, cwd, session id)
    │   ├── runtime.ts     # ManagedRuntime over @vvtxn/client's appLayer + runApi/fork/interrupt helpers
    │   ├── query-client.ts# QueryClient + query key helpers
    │   ├── queries.ts     # queryOptions for config/workspace/workspaces/sessions/session/files/models catalog
    │   ├── mutations.ts   # createSession/sendMessage/cancel/register/unregister/connections/OAuth (Effect-backed)
    │   ├── open-chat.ts   # startChat()/startChatWithMessage(): create + seed a session, return its id
    │   ├── workspaces.ts  # addWorkspace(): validate + register + invalidate
    │   └── bootstrap.ts   # Effect program: health → config + workspace picker (no session)
    ├── state/
    │   ├── session.ts     # Live stream store (survives navigation) + reconnect fiber + query invalidation
    │   ├── workspace.ts   # Workspace path helpers + last-visited memory (route-derived active workspace)
    │   ├── diff-preview.ts # Diff open in the review modal (module-level; survives chat re-renders)
    │   ├── confirm.ts     # Pending confirmation for the shared centered ConfirmDialog
    │   ├── inspector.ts   # Stats panel open/closed preference (persisted)
    │   ├── stats.ts       # Inspector derivations: changed files, durations, compact counts
    │   ├── format.ts      # Relative/exact timestamps, thread previews, run-phase labels
    │   └── theme.ts       # Palette preference (persisted; dark default)
    ├── pages/
    │   ├── OnboardingPage.tsx # First-run setup: welcome → connect provider → ready (gated until configured)
    │   ├── OverviewPage.tsx # Root command hub: hero composer, continue card + recent threads, workspace cards
    │   ├── WorkspacePage.tsx# One workspace's threads; new chat; missing/unknown states
    │   ├── SessionPage.tsx# Hydrates session, starts stream, composes the shell
    │   └── SettingsPage.tsx # Connections + model (incl. custom endpoint) + usage; overlay and standalone
    └── components/
        ├── AppShell.tsx        # Shared sidebar + main-pane frame for all pages
        ├── Sidebar.tsx         # Workspace switcher, session list, new chat, footer (status/usage/settings/theme)
        ├── ProviderConnections.tsx # Provider cards + OAuth/API-key flows, shared by onboarding and Settings
        ├── CustomEndpointCard.tsx  # Custom OpenAI/Anthropic endpoint form, shared by onboarding and Settings
        ├── ChatView.tsx        # Message list + in-flight draft + auto-scroll
        ├── MessageView.tsx     # Turn with an `info` (user) or `brand` (agent) left border, tool panel below
        ├── Markdown.tsx        # markdown-it token stream → Solid vnodes (no innerHTML)
        ├── CodeBlock.tsx       # Fenced code block as plain mono text with a language chip (no highlighter)
        ├── ToolBundle.tsx      # One collapsed row per run of tool calls; expanding lists every call
        ├── ToolCallRow.tsx     # Per-call row inside a bundle: tool accents, grep matches, output, diff
        ├── DiffBlock.tsx       # Unified diffs from prettyDiff() (same model + tokens as the TUI)
        ├── DiffModal.tsx       # Review modal (native dialog, showModal) for one edit/write diff, scrollable
        ├── ConfirmDialog.tsx   # Shared confirmation modal (centered, two buttons) driven by state/confirm.ts
        ├── Composer.tsx        # Textarea + @-mention picker + model selector + send/stop
        ├── ModelSelector.tsx   # Thread model popover grouped by connected subscription
        ├── StatusBar.tsx       # Branch, cost glance + the stats-panel toggle
        ├── SessionInspector.tsx # Right-side stats panel: run/box state, tokens, cost, changed files
        ├── RelayAnimation.tsx  # Decorative canvas signal orb (theme-aware, reduced-motion aware)
        └── BootScreen.tsx      # Loading / error screens
```

## Key Concepts

### Effect owns the stream, TanStack owns the request cache

- `@vvtxn/client/services.ts` wraps `RelayClient` in two Effect services: `Api` (REST as `Effect<A, RelayError>`) and
  `SessionStream` (SSE as `Stream<ServerEvent, RelayError>`). `appLayer(client)` provides both; the web's
  `api/runtime.ts` installs it (with the browser-configured client) into the single `ManagedRuntime`.
- `api/queries.ts` / `api/mutations.ts` run those Effect programs into Promise-returning TanStack functions. Query owns
  caching, dedup, retries, and invalidation for REST; it does **not** cache the live stream.
- `state/session.ts` forks a reconnect loop onto the runtime: consume the stream, and on end/failure back off (500ms →
  5s) and resubscribe. Every event is folded with `applyServerEvent` from `@vvtxn/client/session-state.ts` into a
  module-level Solid signal; that state now carries the server run phase, box id, and queue position so the composer
  can show workspace/box phases instead of a generic "Thinking…".
- The session route's loader (`router.tsx`) `ensureQueryData`s the persisted snapshot before rendering; with
  `defaultPreload: "intent"` link hovers warm it. `ensureSession(id, snapshot)` seeds the store whenever the live
  stream for that session is not active, and `startStream(id)` is idempotent — refetches and re-renders never reset
  live state or restart the stream. The fiber is interrupted only when the session route unmounts.
- `run_finished` invalidates the session + sessions queries so persisted entries replace the live view.

### Navigation performance

TanStack Router commits navigation inside a Solid transition, and Solid holds a transition open until every query
resource created during it settles — an eagerly fetching `useQuery` on mount therefore delays *any* navigation by a
round trip. Keep these rules in mind:

- The session route's loader (`router.tsx`) fetches a **fresh** snapshot (`fetchQuery` +
  `staleReloadMode: "blocking"`), so a stale router/query cache never paints; a just-created or still-streamed session
  resolves from cache with no request.
- The chat route's component is code-split (`lazyRouteComponent`): `markdown-it` and the chat components load with
  `SessionPage`, not at boot. `defaultPreload: "intent"` warms the chunk on link hover and the router awaits it before
  committing, so new work must not statically import `SessionPage` from `router.tsx`.
- Both route loaders also **warm every query the shell reads before the route commits** (`config`, the workspace
  picker, and the target workspace's session list). This is not just speed: Solid's resource-backed queries suspend the
  nearest Suspense boundary while their data is undefined, and the router's root/match boundaries fall back to the
  full-screen `BootScreen`. A query whose first read happens after commit would flash the boot screen.
- `OverviewPage` seeds config/workspace/workspaces into the query cache from its boot payload, prefetches settings,
  and warms the recent session lists, so the first shell render needs no fetches.
- Queries not needed for first paint stay lazy: the mention file list is only enabled while the picker is open
  (prefetched on composer focus).
- Leaving a session stops its stream and invalidates that snapshot, so returning to it always refetches — the stream is
  the only witness of events while detached. The previous view stays on screen while the loader resolves.
- `defaultPreload: "intent"` warms session loaders and workspace session lists on hover.

**Query reads must stay inside their own Suspense boundary.** Solid attributes a suspended resource to the owner that
created the reading memo/resource, not the JSX location — so a boundary must wrap the *component invocation* whose memos
read query data. `AppShell` wraps `<Sidebar>` and `ModelSelector` renders `<ModelPickerBody>` inside a Suspense; both
keep a first fetch (workspace expansion, model catalog) from suspending the route and flashing `BootScreen`. The
composer's mention list avoids the problem by not reading `.data` while the query is loading. Any new component that
reads a lazily-enabled query must follow one of these patterns — or warm the query before it can suspend.

### Boot flow

`api/bootstrap.ts` is an Effect program: health-check (`Cannot reach the Relay server at ...`), then fetch
config + the default workspace + the workspace picker in parallel. It never creates or opens a session. `OverviewPage`
runs it via `createResource`, seeds the Query cache, and renders the root overview.

### Identity

There is no sign-in UI or auth state: the server resolves every request to the machine's single local identity, so the
app boots straight into the overview and every API call is unauthenticated from the browser's point of view. Route
loaders never redirect on 401; genuine connectivity failures render `BootError` in place.

### Onboarding (`/onboarding`)

The app is hard-gated on a usable model connection: the shared `hasSelectedCredential` rule
(`@vvtxn/relay/core/llm-presets.ts`) drives both `isLlmConfigured` in `api/settings.ts` and the CLI's `apiKeyStatus`.
Every app route loader (`/`, `/w/$token`, `/s/$sessionId`, settings) calls `ensureConfigured`, which redirects
unconfigured visitors to `/onboarding` with `?next=<path>`; `RootLayout` repeats the check reactively so disconnecting
the last provider in Settings sends the tab back to onboarding. Fetch failures fall through so pages can show their own
connectivity errors.

`pages/OnboardingPage.tsx` is a full-screen flow outside `AppShell`: **Welcome → Connect → Ready**. `Connect` reuses
`ProviderConnections` (subscription OAuth/paste flows and API-key cards) plus `CustomEndpointCard` under a disclosure;
a successful connection auto-advances to `Ready`, which shows the effective default model and an **Open Relay** action
(or, for `?from=cli`, the "return to your terminal" message). Steps replace the single onboarding history entry — the
in-page Back button moves steps, browser Back never re-enters an old step — and the completion navigation replaces
history to `next` or `/`. The CLI's `ensureApiKey` opens `/onboarding?from=cli` and still resumes the TUI as soon as the
credential is saved.

### Theming

`packages/relay/core/theme.ts` is the single source of tokens; the CLI keeps a mutable CLI-local copy in
`#/tui/theme.ts` (the palette is patched in place once at startup). It exports
`lightTheme` alongside the dark default plus a `themes` map. `theme.ts` here calls `themeToCssVariables(themes[mode])`,
applies `--relay-*` custom properties and `color-scheme` to `document.documentElement`, and tags `data-theme`.
`state/theme.ts` holds the persisted preference (localStorage key `relay.theme`, dark default) and is applied before the
first render in `main.tsx`; `styles.css` only references those variables — never hardcode colors.

Typography self-hosts **Ioskeley Mono** (`packages/web/src/fonts/`, OFL 1.1) through `@font-face` in `styles.css`
(Regular/Medium/SemiBold/Bold + Italic) with the system monospace stack as fallback (`--relay-font-mono`). Ligatures
stay enabled. The TUI renders with the terminal's configured font; the README recommends Ioskeley Mono there too.

### Settings (`/s/:sessionId/settings` and `/settings`)

`pages/SettingsPage.tsx` renders one `SettingsPanel` with three nav sections: **Connections** (provider cards),
**Model** (default model plus the custom-endpoint card, shown only when custom base URLs are allowed), and **Usage**.
A fresh install with no connections opens on Connections; everyone else starts on Model. Both settings routes accept
`?section=connections|model|usage` to deep-link a tab (the sidebar footer's rows use it). Sections are
self-contained components that read the shared TanStack queries. Both settings route loaders — and the sidebar footer's
hover/focus — warm settings and model-catalog queries, so the panel paints without its Suspense fallback; that fallback
is a progress bar rather than a text placeholder.

Appearance is no longer a settings section: the sidebar footer (AmpCode-style) carries a connection-status row
(dot + count + version, opens Connections), a Usage row (recorded token total, opens Usage), a Settings row, and a
one-click dark/light toggle persisted through `state/theme.ts`. The footer's token total reads `usageFooterQuery`
(same cache key as `usageQuery`, `deferStream: true`) so a cold first read can never suspend the shell into BootScreen.

Connections are per preset, not one global key: **OpenCode Go** stores an API key, while **Claude** and **ChatGPT** use
subscription OAuth (`GET /api/oauth/:provider/start`). Claude uses a paste flow (the provider displays `code#state`,
submitted to `/api/oauth/claude/complete`); ChatGPT uses the Codex loopback redirect on `localhost:1455`, and the page
polls settings until the credential appears. Cancelling a pending sign-in calls `DELETE /api/oauth/:provider/pending`
so the server's loopback listener closes instead of holding the port until its timeout.
`PUT/DELETE /api/connections/:preset` manage API-key presets without
touching the default selection. Credentials are encrypted server-side per user; the settings payload exposes only
`connections: { preset, kind, hint, expiresAt, accountId }[]` and never the secret. The cards and OAuth/key state live
in `components/ProviderConnections.tsx` and the custom endpoint form in `components/CustomEndpointCard.tsx`, shared by
Settings and onboarding.

The default-model section reads `GET /api/models` (no preset), which returns one group per connected subscription.
Saving writes the preset/model/context through `PUT /api/settings`. The form re-hydrates only when the saved payload
actually changes, so background refetches never clobber unsaved edits.

In-app entry point (the sidebar footer's Settings row) opens the **nested overlay** `/s/:sessionId/settings`: the chat stays
mounted and its stream connected behind it, so opening/closing settings is instant and nothing is lost. The standalone
`/settings` route serves overview/workspace entry points (and requires a configured connection); its **Back** button
returns through router history when the page was opened inside the app, otherwise the overview. It never guesses at a
stored session id (the old `relay.sessionId` fallback could open a pruned thread and strand the user on the session
error page). Route-loader failures render an in-place error state instead of redirecting to `/`, so a transient refetch
(or a pruned session) can never eject an open settings overlay.

### Thread model selector

`components/ModelSelector.tsx` sits in the composer's action row and opens a grouped popover of every connected
subscription's models. Selecting a model calls `setThreadModel` (optimistic state) and the composer sends the choice
with the next message (`SendMessageRequest.model`). The selection is sticky for the thread: the server persists it on
the session header and emits `model_changed`, which the shared reducer folds into a transcript notice and the selector
state. Choosing **Account default** sends `model: null`, which drops the sticky override (instead of pinning today's
default) so the thread keeps following the account default as it changes.

### Markdown and code blocks

`Markdown.tsx` lexes with `markdown-it` (`html: false`) and walks the token stream into Solid elements — raw HTML is
rendered as text and links use `rel="noreferrer noopener"`, because LLM output is untrusted and is never injected via
`innerHTML`. A small core rule adds GFM task-list checkboxes, and fenced blocks become `CodeBlock.tsx` components.

`CodeBlock.tsx` renders fenced code as plain mono text with a language chip. The web app deliberately ships no syntax
highlighter: Shiki and `@pierre/diffs` were removed because they dominated the bundle (every grammar/theme chunk plus a
WASM engine) and could not be shared with the terminal client. Diffs are not highlighted either; see below.

### Messages and tool calls

Turn rendering follows the terminal client: `ChatView` folds the message list through the shared
`bundleTranscript()` (`@vvtxn/relay/core/transcript.ts`), so prose turns become rows and tool calls from consecutive
tool-only agent turns merge into one `tools` block. That is the same fold the TUI uses, so both clients always agree on
where a run starts and ends (`bundleSummary()` renders `2 reads · 1 write` in first-seen tool order).

Prose rows keep the web-native styling: user turns sit on a `surfaceElevated` band (the terminal's surface block),
agent turns are plain prose marked by a `brand` left stripe, and turns are separated by the chat gap. Tool activity is
the only other element on a background (`surface`) panel. `ToolBundle.tsx` renders each run
as one collapsed row — chevron, `bundleSummary()`, plus `running…`, `N media`, and `N errors` hints. Expanding it lists
every call through `ToolCallRow.tsx`, with call rows already open (like the terminal): per-tool colored display name
(from the shared theme's `toolRead`, `toolWrite`, … tokens), argument, and a short result stat (`3 matches in 2 files`,
`+4 −3`, `40 lines`, `error`, or a pulsing `running…`). Edit/write diffs render through `DiffBlock.tsx` (the shared
`prettyDiff` rows the TUI uses: hunk headers, line-number gutter, per-file sections, add/remove coloring; the `+`/`-`
prefixes are never printed), grep output is split into colored file/line/text, and other results show as preformatted
text. Collapsing a bundle is deliberate — long outputs stay out of the transcript until the reader asks. Edit and write
rows also keep a **View diff** button. It opens `DiffModal.tsx`, a native modal `<dialog>` with the full diff in a
scrollable body; Escape, the Close button, or a backdrop click dismisses it. Its state lives in
`state/diff-preview.ts`, outside the message list, so streamed deltas cannot close it.

Destructive actions confirm through `confirmAction()` from `state/confirm.ts`: it returns a `Promise<boolean>` resolved
by the single `ConfirmDialog.tsx` mounted in the router root — a compact, centered native `<dialog>` with just Cancel
and Confirm. Never use `window.confirm`/`globalThis.confirm` (unstylable browser popup).

Media produced by a run (screenshots, recordings) is hoisted to the bundle itself and stays visible whether or not the
bundle is expanded — it is proof of work, not a detail. The gallery dedupes artifacts by id across the run's calls.

### Session stats panel

`SessionInspector.tsx` is the collapsible right-hand panel on a thread (`stats` in the status bar, or its own `×`).
It answers "what is this session costing me right now": run state and phase, elapsed run and session time, tokens and
cost, branch and per-file change churn, and the leased box's lifecycle plus the pool's `used / max` cpu, memory and
slots. Clicking a changed file opens the same `DiffModal` the transcript uses.

Data sources matter here:

- Everything about the run, tokens, cost and changed files comes from the **stream store** (`state/session.ts`), so the
  panel reads the identical folded state the transcript renders and cannot drift from it. `state/stats.ts` derives
  changed files from the `diff` on tool calls (draft calls included), reusing `diffStats` from `@vvtxn/relay`.
- The box pool and the run list are the exceptions: `boxesQuery`/`runsQuery` are **enabled only while the panel is
  mounted**, poll at 5s/3s, and the component never reads `.data` while `isPending` — reading it would suspend the
  session route and flash `BootScreen` (see the Suspense rule above). The run list supplies the exact `startedAt`; the
  box is resolved from `streamState().boxId` first, then the run's `boxId`, and finally the most recently used box, so an
  idle thread still shows where it last ran.
- Open/closed is a persisted preference (`state/inspector.ts`, localStorage `relay.inspector`), module-level so it
  survives navigation between threads. The panel is closed by default; under 900px it overlays instead of shrinking the
  conversation.

### File mentions

Typing `@` in the composer opens a picker backed by `GET /api/sessions/:id/files` (TanStack query, enabled only while
the picker is open; the composer prefetches it on focus). Selecting a file inserts `@path`; the server expands mentions
into `<attached_context>` blocks before the run.

### Workspaces

A workspace is a project directory, and it has a URL: `/` is the root overview (hero composer + recent activity +
workspace cards), `/w/<token>` is one workspace's thread list, and chats stay at flat `/s/:id` — the workspace is
derived from the session header. `<token>` is `base64url` of the canonical cwd via
`encodeWorkspaceToken`/`decodeWorkspaceToken`
(`@vvtxn/relay/core/workspace-token.ts`), a single path segment shared with the CLI's `relay web` deep links.

The overview is a command hub: the hero composer picks a workspace and model, then `startChatWithMessage()` creates the
thread, sends the first message, seeds the cache with the optimistic user entry, and lands on `/s/:id` with no loading
flash. Below it, a **Continue** card (the last opened thread, else the newest) and a **recent threads** feed read the
session lists of the most recently active workspaces plus the last visited one; workspace cards show thread counts,
relative activity, and live run badges. Those session queries are created inside the dashboard and every `.data` read
is guarded by `isPending`, so first fetches never suspend the route into `BootScreen`.

The sidebar renders workspaces as an expandable **tree**: each row has a chevron, session count, a `missing` flag when
its directory is gone, and a hide button; its sessions nest underneath, capped at the latest three with a `+N more…`
link to the pane (the pane owns the full list and its search box, and its header shows the server's per-workspace
thread cap as `N / limit` with a warning once full). Session summaries carry `running`/`runPhase`; the tree shows a
green dot and title for active threads, and the sessions query polls every 10s so another client's run is visible
without opening the thread. Only expanded workspaces are fetched
(`useQueries` over `sessionsQuery(cwd)` per open cwd); the active workspace starts expanded (and re-expands when it
becomes active), while the chevron collapses any workspace — including the active one. "New chat" targets the active
workspace, falling back to the last visited one
(`relay.cwd` in localStorage), then the first listed workspace, then the server default. Sessions are created through
`startChat()`, which seeds the cache; explicit "New chat" requests set `forceNew` so another client's blank thread is
never reused.

"Add workspace" (sidebar form and the workspace pane's unknown-workspace state) validates via
`GET /api/workspaces/validate` (inline error when missing/outside roots) and registers the canonical path via
`POST /api/workspaces`. Hiding a workspace (`DELETE /api/workspaces`) tombstones it server-side: it leaves the picker
until it is re-added or a new session is created in it, while its threads stay reachable by URL.

## Building & Running

```bash
pnpm web:build   # vite build → packages/web/dist
pnpm relay       # the local server serves the bundled SPA on 127.0.0.1:7444 (source; installed binary uses 7433)
```

The browser client is always same-origin (`baseUrl: ""`): the relay commands build and serve the SPA themselves, and
in dev Vite proxies `/api` to the server. There is no runtime override — a different server means opening the app from
that server.

## Dependencies

- `solid-js` (1.x), `@tanstack/solid-query`, `@tanstack/solid-router` (npm)
- `effect` (v4) — services, layers, streams, runtime, typed errors
- `markdown-it` — markdown lexer (rendered safely to vnodes)
- `vite-plugin-solid` — Solid compiler plugin; Vite itself comes from `vite-plus`
- `@vvtxn/client` — protocol, RelayClient, shared session-state reducer
- `@vvtxn/relay` — `display.ts`/`diff-view.ts`/`transcript.ts` helpers (including `parseDiff`/`prettyDiff` and
  `bundleTranscript`) and `theme.ts` tokens (browser-pure)

## Task Completion Checklist

After concluding that a task is complete, always run these commands from the repo root:

1. `pnpm exec vp fmt` — auto-format all code
2. `pnpm check` — format, lint, and type-check (Oxfmt, Oxlint, tsgo via Vite+)
3. `pnpm web:build` — verify the bundle builds
4. Show proof of work and get the user's explicit green light before pushing (see root `AGENTS.md` Workflow)

## Code Patterns

- REST server state belongs in TanStack Query; live run state belongs in the session stream store
- Extend `@vvtxn/client` first when a new server capability is needed, then the Effect `Api`, then components
- Fold logic lives in `@vvtxn/client/session-state.ts` — never reimplement draft handling in the web app
- Buttons always declare `type="button"` (`react/button-has-type` in Oxlint)
- Prefer `globalThis.location` over `window` for consistency
- `vp check` runs on this package too — keep TSX lint-clean and type-clean
