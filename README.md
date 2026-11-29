# Relay v0.8.0

A coding agent with a terminal UI, built with Node.js and TypeScript.

Relay is a monorepo (pnpm workspace) containing a terminal UI framework powered by a custom JSX runtime and Yoga flexbox
layout, a browser client built with SolidJS, a provider-neutral LLM API layer (OpenAI-compatible and Anthropic
Messages) with streaming support, and an agentic loop with built-in tools. One agent runtime is hosted by an HTTP + SSE server; the terminal and web clients talk to it
over the same wire protocol. Tooling (format, lint, type-check, builds) runs through [Vite+](https://viteplus.dev/).

> **Note — Project Transition**
>
> Relay hosts one agent runtime for its terminal UI and web client. A server can offer **two sign-in methods at the
> same time**: GitHub (shared/cloud identity) and local username/password accounts (self-hosted and visitor access).
> A loopback server also auto-authenticates the machine it runs on, so `relay` on your own computer needs no sign-in.
>
> **The latest published release predates this work.** The installer downloads the Linux x64 executable from tagged
> GitHub Releases; until the next tag, run the current version from source (see Install).

## Features

- **Terminal client** — TUI that connects to the server for shared sessions
- **Web client** — SolidJS SPA (TanStack Query/Router + Effect) served by the same server
- **Custom JSX-based TUI framework** — Flexbox layout via Yoga, double-buffered rendering, reactive signals, vim-mode
  text input
- **Streaming chat** — Real-time message rendering with live drafts and tool call cards
- **Provider-neutral LLM API layer** — OpenAI-compatible `/chat/completions` endpoints (OpenRouter, OpenAI, local
  models, etc.) or the Anthropic Messages API, selected with `LLM_PROVIDER`
- **Per-user provider & model selection** — OpenCode Go, OpenCode Console, OpenRouter, Anthropic, or a custom endpoint,
  chosen in the web Settings page. Each API key is bound to its provider, and the server resolves the rest per run
- **Streaming agent loop** — Async generator that yields events for real-time UI updates as the LLM thinks and uses
  tools
- **Built-in tools** — Bash, file read/write/edit, and grep for filesystem interaction
- **Managed boxes (experimental)** — Pooled Microsandbox microVMs with durable session workspaces, live agent-driven
  resizing, pause/wake, and VM-isolated bash
- **Shared sessions** — Conversations persist in Turso for multi-machine deployments or SQLite for self-hosting
- **Two sign-in methods** — GitHub App OAuth and local username/password accounts can be enabled on the same server;
  loopback servers auto-authenticate their own machine
- **Agent-initiated confirmation** — The agent stops and asks before actions that leave the box or are hard to undo
- **Inline diffs** — File write and edit operations display colored unified diffs with line numbers
- **Markdown rendering** — Inline markdown display in the terminal
- **Command palette** — Fuzzy-searchable command menu in the terminal

## Install

### One-line install (Linux x64)

```bash
curl -fsSL https://raw.githubusercontent.com/vvtxn/relay/main/install.sh | sh
```

The installer downloads the latest release executable, verifies its SHA-256 checksum, and installs `relay` to
`~/.local/bin` (add that directory to `PATH` when prompted). It needs `curl` and `sha256sum`.

```bash
relay               # start the local server, then the terminal UI
relay login         # sign in through the browser (GitHub or a local account)
relay connect <url> # point this CLI at a hosted Relay server instead
relay remove        # uninstall (keeps ~/.relay data)
relay remove --purge # uninstall and delete ~/.relay
```

Overrides: `RELAY_VERSION=v0.9.0` pins a tag, `RELAY_INSTALL_DIR=~/bin` changes the target directory. The installer
builds nothing: it installs the prebuilt executable published by the release workflow.

### From source (all platforms)

Clone the repository and run the same commands through pnpm:

```bash
git clone https://github.com/vvtxn/relay.git
cd relay
pnpm install
cp .env.example .env   # optional: cloud/GitHub credentials
pnpm relay             # cloud backend by default
pnpm relay:local       # local backend (SQLite)
```

`pnpm relay` builds the bundled web app and CLI, starts (or reuses) a background server on `127.0.0.1:7433`, then runs
the terminal UI. Both backends use the same auth system; see [Authentication](#authentication).

### Single executable (manual, Linux x64)

```bash
pnpm install
pnpm build:sea
./dist/relay
```

The executable needs no Node.js installation. It extracts its web/font/libSQL assets to `~/.relay/runtime/<version>` on
first launch, and defaults to the local backend. Point it at a hosted server with `relay connect https://relay.example.com`.

Server settings (`serverUrl` for the terminal client) are configured in `~/.relay/config.json`. The terminal palette
defaults to `auto`: it is derived from the terminal's foreground, background, and ANSI colors when the terminal
answers color queries, and falls back to the dark Graphite palette otherwise. Set `theme` to `dark` or `light` in the
config, or pass `relay --theme <auto|dark|light>` for one run (`RELAY_THEME` also works).

## Quick Start

### Prerequisites

- [Node.js](https://nodejs.org/) v26.11.1+ (see `.node-version`)
- [pnpm](https://pnpm.io/) v11+ (`corepack enable` or the standalone installer)

### Setup

```bash
git clone https://github.com/vvtxn/relay.git
cd relay
```

Relay uses one gitignored `.env`; `.env.example` documents every key. Process environment values win, and linked
worktrees fall back to the main checkout's `.env`. There are no development/production env files.

Cloud mode needs the Turso and GitHub credentials in `.env`:

```bash
cp .env.example .env
# fill in TURSO_DB_URL / TURSO_DB_TOKEN / GITHUB_APP_* (GitHub enables its sign-in method)
```

Local mode needs no cloud credentials. GitHub sign-in is optional in both: the server advertises whichever methods it
has, and the sign-in panel only shows those.

### Run

The CLI is the entry point: it builds the bundled web app and CLI, starts (or reuses) a background server, then runs
the TUI. The server keeps running after the CLI exits, so you can hop into the browser anytime.

```bash
pnpm relay           # cloud backend, bundled SPA on 127.0.0.1:7433
pnpm relay:local     # local backend (SQLite), same port
pnpm relay web       # open the cloud web client
pnpm relay:local web # open the local web client
pnpm relay login     # sign in through the browser
pnpm relay logout    # clear this CLI's session
pnpm relay connect https://relay.example.com  # attach to a hosted server
pnpm relay stop      # stop the cloud background server
pnpm relay:local stop # stop the local background server
pnpm relay remove --purge  # uninstall and delete data (installed executable only)
```

Local and cloud track their servers separately (`~/.relay/server-local.json` and `~/.relay/server-cloud.json`), so
`stop`, `status`, `web`, `serve`, `workspace`, and `fonts` work for both. The server listens on `RELAY_PORT` (default
`7433`); a taken port is a startup error unless you set a different `RELAY_PORT` explicitly.

The terminal and the browser use the same font. The browser loads it automatically; for the terminal run
`pnpm relay fonts install` and select the printed family in your terminal settings. `pnpm relay fonts status` reports
whether it is installed.

Sign-in happens on the server origin (`127.0.0.1:7433`); there is no separate dev server. Opening the web app through
another loopback host such as `localhost` redirects to that origin, so OAuth cookies stay on the host GitHub redirects
back to. A loopback server hands the CLI session token over locally, so the terminal and browser act as the same user.
Sign out only affects the current client.

Lower-level tasks remain for running a server in the foreground:

```bash
pnpm relay serve         # foreground cloud server
pnpm relay:local serve   # foreground local server
```

Both entry points build the bundled web app + CLI for `relay`, `web`, and `serve`, then run the same subcommands.
Use `pnpm relay <command>` for cloud mode and `pnpm relay:local <command>` for local mode:
`web`, `serve`, `stop`, `status`, `login`, `logout`, `connect`, `fonts`, `workspace`, and `version`.

## Authentication

A server offers one or both sign-in methods, decided at startup:

- **GitHub** — enabled whenever `GITHUB_APP_CLIENT_ID` and `GITHUB_APP_CLIENT_SECRET` are set. The browser completes a
  GitHub App code + PKCE flow; the server issues an opaque session token (hashed at rest). Each account gets its own
  sessions, workspaces, boxes, and settings.
- **Local accounts** — username/password accounts in the same database. Enabled automatically on a loopback server and
  on a shared host with `RELAY_LOCAL_AUTH=1`. Passwords are hashed with scrypt and never stored in plaintext.
  Visitors can create an account from the sign-in panel when `RELAY_LOCAL_SIGNUP=1` (default: on for loopback, off for
  a shared host).

Both methods mint the same session token, so the CLI, the web client, and the agent behave identically. The sign-in
panel offers exactly what the server advertises through `GET /api/health`, and the CLI's `relay login` opens it and
waits for the handoff. The handoff uses a one-time redirect to a loopback listener the CLI owns, so it works against a
hosted server as well as `127.0.0.1`.

A loopback server also auto-authenticates its own machine as the seeded `local` user without a login, so
`pnpm relay:local` works immediately. Tokenless requests from another host are rejected (DNS-rebinding guard); a
remote visitor must sign in with GitHub or a local account.

### Backends

- **Local backend** (`RELAY_FLAVOR=local`, `pnpm relay:local`, and the installed executable's default) — SQLite at
  `~/.relay/relay.db`; no cloud credentials required.
- **Cloud backend** (`RELAY_FLAVOR=cloud`, `pnpm relay`) — Turso for shared sessions across machines; typically deployed
  with GitHub sign-in.

### GitHub App setup

1. Create a **GitHub App** (Settings → Developer settings → GitHub Apps → New GitHub App).
   - **Callback URL**:
     - `http://127.0.0.1:7433/api/auth/callback`

     Set `RELAY_PUBLIC_URL` to the same origin when deploying behind a hostname.
   - Under **Permissions → Account permissions**, set **Email addresses** to _Read-only_ (used to resolve a verified
     email; the profile itself needs no permission).
   - Optionally enable **Request user authorization (OAuth) during installation**.
   - GitHub Apps use fine-grained permissions, so no OAuth `scope` is requested.
2. Put the App's **client ID** and **client secret** (not the App ID or private key) in the single gitignored `.env`:

   ```dotenv
   GITHUB_APP_CLIENT_ID="..."
   GITHUB_APP_CLIENT_SECRET="..."
   ```

   `AUTH_SESSION_TTL_DAYS` defaults to 30.

3. Start the server and sign in with two accounts to verify isolation.

### Hardening

These are user-specific, so put them in the gitignored `.env` file. When the server binds a non-loopback `RELAY_HOST`,
**it refuses to start unless the public URL and workspace roots are set**, and GitHub auth additionally requires an
allowlist. On loopback they are optional.

- `RELAY_PUBLIC_URL` — the HTTPS origin GitHub redirects back to (must match the GitHub App callback URL).
- `AUTH_ALLOWED_GITHUB` — comma-separated GitHub logins or numeric ids allowed to sign in (empty = any GitHub account).
  Required when binding a non-loopback host with GitHub auth.
- `RELAY_WORKSPACE_ROOTS` — comma-separated absolute directories a session workspace may use. Local auth allows any
  directory by default; shared mode defaults to the server user's home directory. Set it to `*` to allow any
  directory (or list one or more roots). Cannot be `*` when binding a non-loopback host.
- `RELAY_LOCAL_AUTH=1` — accept local accounts on a non-loopback host. Without GitHub credentials the server then relies
  on local accounts alone.
- `RELAY_LOCAL_SIGNUP=1` — let visitors create local accounts (off by default on a shared host).

A workspace path is validated when it is created or registered: it must be an absolute, existing directory, and its
canonical (symlink-resolved) path must sit within an allowed root.

## Architecture

```
├── packages/
│   ├── relay/              # Core agent library (@vvtxn/relay)
│   │   ├── api/            # Provider-neutral LLM types + OpenAI/Anthropic adapters
│   │   └── core/           # Agent loop, runner, tools, sessions, context, display
│   ├── client/             # Wire protocol + RelayClient (@vvtxn/client)
│   ├── server/             # HTTP + SSE server hosting the runtime (@vvtxn/server)
│   ├── box/                # Pooled Microsandbox VMs + session workspaces (@vvtxn/box)
│   ├── cli/                # TUI client + serve subcommand (@vvtxn/cli)
│   │   ├── agent/          # App entry point, config, components, hooks
│   │   └── tui/            # Terminal UI framework (JSX runtime, Yoga layout)
│   ├── local/              # Linux x64 single-executable packaging (@vvtxn/local)
│   └── web/                # Solid + Vite SPA client (@vvtxn/web)
│       └── src/            # Effect API layer, TanStack Query/Router, components
├── scripts/                # Env loading and version bump scripts
├── pnpm-workspace.yaml     # Workspace definition
├── vite.config.ts          # Workspace-wide Vite+ tooling (fmt/lint/check)
└── tsconfig.base.json      # Shared strict TypeScript options
```

Only the CLI and the `packages/local` SEA entry need bundling (Node cannot run TSX); everything else runs as native
TypeScript under Node 26. The CLI bundle lives in `packages/cli/dist` and is produced by `pnpm relay` / `pnpm build`.
`pnpm build:sea` embeds it, the web app, fonts, and the libSQL runtime in `dist/relay`.

### Package Dependency Graph

```
packages/relay  (leaf — no internal deps)
       ↑
packages/client  (protocol + transport + shared session-state reducer)
       ↑
packages/server  (HTTP + SSE runtime host) ←── packages/box  (Microsandbox runtime, leaf)
       ↑
packages/cli  (TUI client + serve subcommand)   packages/web  (Solid SPA client)
       ↑
packages/local  (Linux x64 single executable; packages cli + server)
```

The terminal and web clients talk to the server over the shared protocol in `packages/client`. The agent loop, tools,
and session stores execute only in `packages/server`; `packages/relay` powers it and provides display utilities (message
mapping, diffs) and the shared Graphite/Silver theme tokens to both clients. The server optionally uses `packages/box`
for VM-isolated sessions.

### `packages/client/` — Wire Protocol + Client

The single source of truth for the server↔client contract, used by the CLI (Node) and web (browser):

- `protocol.ts` — REST payloads + SSE `ServerEvent` union (plain JSON types)
- `sse.ts` — fetch-based SSE parser (no EventSource; works in Node and browsers) + server-side frame encoder
- `client.ts` — `RelayClient` (typed methods for every endpoint, `subscribe()` for event streams)
- `session-state.ts` — pure `applyServerEvent` reducer shared by both clients so run rendering cannot drift

### `packages/server/` — Agent Runtime Host

An HTTP + SSE server built on `effect/http` and `@effect/platform-node`:

- **RunManager** — one active run per session; bridges agent events onto per-session SSE streams; boxed runs are
  unrestricted inside the VM and edit a durable session workspace, while host mode is explicitly unsandboxed
- **Sessions** — create/open/list against Turso (cloud, primary) or local SQLite (self-hosted); per-session workspace
  cwd (file tools are confined to it)
- **Auth** — GitHub App OAuth and/or local username/password accounts on one server, with per-request identity
  resolution, opaque hashed sessions, an optional GitHub allowlist, and loopback auto-auth for the operator's machine
- **Static serving** — serves the bundled web app by default; `RELAY_STATIC_DIR` overrides its location

### `packages/box/` — Managed Microsandbox VMs

Default isolated execution. Boxes are pooled Microsandbox compute workers per owner and project; sessions own
durable workspaces and runs lease a box lazily only while a sandbox tool executes. The agent can resize the leased
box live; idle boxes pause first (services stay warm), then stop after a longer idle window.

- `manager.ts` — pooled box lifecycle, leases, live resize, pause/stop, budgets, queue, reconciliation, GC
- `profiles.ts` — `tiny` (1 vCPU / 2 GB), `small` (2 / 4 GB), `medium` (4 / 8 GB) with disk bundles
- `workspace.ts` — reflink clone of the project working tree (including dirty/untracked state), linked-worktree handling
- `workspaces.ts` — durable per-session workspaces, markers, and orphan cleanup
- `sanitize.ts` — removes `.env*`, `.npmrc`, SSH/cloud credentials, and git URL credentials before the workspace is used
- `manifest.ts` — versioned `box.json` per pooled worker under `RELAY_BOX_DATA_DIR`; box identity never contains a session id
- `microsandbox.ts` — the only module that imports the native Microsandbox SDK

Boxes are enabled by default; set `RELAY_BOX=0` for explicitly unsandboxed host execution. See `.env.example` for
profiles, budgets, idle timers, and image settings. The runtime prompt requires browser verification of rendered UI
changes and exposes a `browser` tool that runs Playwright inside the managed box. A project can add
`.relay/box.json` for its image, profile ceiling, and resource overrides. The agent starts at `tiny` and uses the `box`
tool to resize before Playwright/browser tests, large builds, or multiple services. The default ceiling is `small`;
set `RELAY_BOX_MAX_PROFILE=medium` and raise `RELAY_BOX_MEMORY_BUDGET_MIB` above 8 GiB to enable `medium`.

Build the prepared toolchain image once (Node 26, pnpm, Playwright + Chromium, Playwright's ffmpeg recorder, system
`ffmpeg`, git, GitHub CLI, ripgrep, build tools, databases):

```bash
pnpm box:image
```

With the default `RELAY_BOX_IMAGE=auto`, new boxes use `relay-box:local` when it is loaded and fall back to
`node:26-bookworm` otherwise. Playwright browsers are embedded at `/opt/playwright`, so the agent can run browser tests
without downloading Chromium inside every box. The image also includes Playwright's ffmpeg recorder and the system
`ffmpeg` command, so the agent can record and process videos of rendered flows. When the prepared image is active, the
agent's system prompt requires real-browser verification of rendered UI changes.

Boxed runs are unrestricted inside the VM: it is the execution boundary. Host mode runs directly on the host with no
sandbox and no approval prompts; the server logs a warning at startup. In both modes the agent is instructed to stop
and ask before actions that leave the box or are hard to undo.

Boxes require Linux KVM, macOS Apple Silicon, or Windows WHP. The manager enforces a memory/CPU budget in addition to
the running-box count, so paused boxes and concurrent sessions cannot oversubscribe the host.

Use `relay box list|new|resize|pause|resume|stop|rm` to manage boxes; `relay box new [path]` creates a pooled worker
without starting a thread.

Sessions are the working copies. Each session gets a durable clone of the project workspace under
`RELAY_SESSION_WORKSPACE_ROOT`; the agent edits, commits, and pushes to `main` there (no pull requests) once the user
approves the proof of work, and the user's local checkout is never modified. Sanitization removes host credentials from
the clone, then SSH remotes are rewritten to HTTPS so the box's token-based git authentication works.

In local mode the host's GitHub CLI session is mirrored into the box automatically: the server reads
`gh auth token` at startup, keeps the token on the host, and Microsandbox substitutes it only for the project's git
host and the GitHub API (defaults to the origin host, then `github.com`). Set `RELAY_BOX_GITHUB_TOKEN` (or
`GITHUB_TOKEN`/`GH_TOKEN`) to override it. Cloud mode never reads the host's gh login; configure the token explicitly
there. Without a token, local commits work but pushes fail.

### `packages/relay/api/` — LLM Provider Layer

Provides a provider-neutral streaming client. The core only sees neutral message, tool-call, usage, and stream-event
types; each adapter translates its own wire format at the boundary.

- `types.ts` — Neutral types (`Message`, `CompletionRequest`, `LLMStreamEvent`, `ToolDefinition`, etc.)
- `providers/openai.ts` — OpenAI-compatible `/chat/completions` adapter (OpenRouter cost tracking included)
- `providers/anthropic.ts` — Anthropic Messages adapter (`/v1/messages`)
- `streaming/sse.ts` — Shared SSE event reader; `streaming/openai.ts` / `streaming/anthropic.ts` translate events

### `packages/relay/core/` — Agent Loop & Tools

The agent loop is an async generator (`run()`) that streams `AgentEvent`s:

1. Build context (system prompt + history + tool definitions)
2. Stream LLM response, yielding `text_delta`, `tool_call_start`, `tool_call_args_delta`, `tool_call_end` events
3. Execute tool calls, yield `tool_result` events
4. Repeat until the LLM responds without tool calls (no default round cap)

**Built-in tools:**

| Tool (internal) | Display Name | Description                      |
| --------------- | ------------ | -------------------------------- |
| `bash`          | Run          | Execute shell commands           |
| `read_file`     | Read         | Read file contents               |
| `write_file`    | Write        | Write/create files (with diff)   |
| `edit_file`     | Edit         | Edit files with diff output      |
| `grep`          | Grep         | Search files with regex patterns |

**Authentication** — Provider identities are resolved to internal user IDs before they reach application storage. GitHub
profiles map through `GitHubAuthProvider`; local accounts verify scrypt-hashed credentials through
`LocalAuthProvider`. Every request then resolves the same session token to its user.

**Session persistence** — Cloud mode stores conversations in Turso behind GitHub auth. Local mode uses
`~/.relay/relay.db` and needs no cloud credentials. Both are shared by the terminal and web clients.

- **Create** — New sessions with unique IDs and timestamps
- **Continue** — Resume the most recent session for a workspace
- **Open** — Load a specific session by opaque session ID
- **List** — Browse all sessions with summaries (first user message preview)
- **Bounded or unlimited** — Local mode keeps every session by default; Turso defaults to the 10 most recently active
  sessions per workspace. Set `RELAY_MAX_SESSIONS_PER_WORKSPACE` to a positive number to enable pruning, or `0` to keep
  everything. Pruned sessions and their entries are removed automatically
- **Cross-client** — A session started in the terminal can be continued on another terminal, and vice versa
- **Token tracking** — Per-session token and cost counts persisted in session metadata

Sessions store metadata plus ordered entries: user/assistant messages and tool results. The workspace path is part of
the session scope, so sessions from different projects remain separate.

### `packages/cli/tui/` — Terminal UI Framework

A custom terminal UI framework with:

- `theme.ts` — Centralized color theme
- **Custom JSX runtime** — Compiles JSX to VNodes, reconciles instance trees
- **Yoga layout** — Full flexbox support (direction, justify, align, wrap, gap, padding, absolute positioning)
- **Double-buffered rendering** — Flicker-free differential updates
- **Signals reactivity** — `@preact/signals-core` for automatic re-renders

**Components:**

| Component          | Description                                                 |
| ------------------ | ----------------------------------------------------------- |
| `<Box>`            | Flexbox container with borders, padding, background color   |
| `<Text>`           | Styled text (color, bold, italic, underline, strikethrough) |
| `<TextInput>`      | Text input with cursor and vim mode support                 |
| `<Spinner>`        | Animated spinner                                            |
| `<ScrollArea>`     | Scrollable container with scrollbar and auto-scroll         |
| `<Markdown>`       | Renders markdown as styled terminal text                    |
| `<CommandPalette>` | Fuzzy-searchable command menu overlay                       |

**Hooks:**

| Hook                      | Description                         |
| ------------------------- | ----------------------------------- |
| `useSignal(value)`        | Persistent reactive signal          |
| `useSignalEffect(fn)`     | Reactive side effect with cleanup   |
| `useTextInput(opts)`      | Text input state with vim mode      |
| `useScrollArea(opts)`     | Scroll state with keyboard control  |
| `useCommandPalette(opts)` | Command palette state and filtering |

### `packages/cli/agent/` — Terminal Application

A thin TUI client of the server:

- Status bar with model, git branch, token usage progress bar, and cost tracking
- Scrollable chat history with markdown rendering
- Streaming tool call display
- Vim-mode text input
- Command palette (`/`) for actions like "New Chat", "Threads", "Open in Browser", and "Quit"
- Agent-initiated confirmation: risky actions are raised as ordinary chat messages, with no modal approval layer
- Double Esc to cancel in-progress generation
- `@` file mentions backed by the server's project file listing
- Ensures (or reuses) the background server, so `relay` works without a separate `serve`

### `packages/web/` — Browser Application

A SolidJS single-page app served by the server (bundled `packages/web/dist`, or `RELAY_STATIC_DIR`):

- **TanStack Query** owns REST server state (identity, workspaces, sessions, files) and mutations
- **TanStack Router** puts the root overview (`/`), a workspace pane (`/w/<token>`), and the active session
  (`/s/:sessionId`) in the URL for deep links and history
- **Effect** owns the live run: `Api` + `SessionStream` services, a reconnect loop with exponential backoff, and typed
  errors; events fold into Solid state via the shared `session-state.ts` reducer
- Chat with live drafts and tool cards (rendered diffs), `@`-mention picker, box status, cost status bar, and cancel
- **Workspaces** — `/` is the root overview (workspace cards plus a "continue last chat" shortcut), `/w/<token>` is a
  workspace pane listing every thread for that directory with a search box, and chats stay at `/s/:id`. The sidebar
  renders workspaces as a collapsible tree showing the latest three threads each (with a `+N more…` link to the pane).
  New chats go to the active workspace, falling back to the last visited one (the server reuses an idle empty session).
  "Add workspace" accepts an absolute path, validates it against the server (with an inline error when the directory is
  missing or outside the allowed roots), and registers it immediately. "Hide" tombstones a workspace — its threads stay
  reachable and re-adding it or starting a chat there restores it. Workspaces whose directory has since been deleted
  are flagged as `missing`. Projects can also be added from the terminal with `relay workspace add [path]`, which
  attaches to the running server without opening the TUI.
- Shares the Graphite/Silver theme tokens with the terminal client (applied as CSS variables)
- Auth offers GitHub and/or local accounts on the same server: credentialed fetches, a method chooser on the sign-in
  panel driven by `/api/health`, and 401 handling

## Development

```bash
pnpm fmt               # Format code (Oxfmt via Vite+)
pnpm fmt:check         # Check formatting
pnpm lint              # Lint (Oxlint via Vite+)
pnpm check             # Format, lint, and type-check (tsgo via Vite+)
pnpm relay             # Cloud: build bundles, then start/reuse the server + terminal UI
pnpm relay:local       # Local self-host: SQLite + local auth
pnpm relay web         # Open the cloud web client (server starts in the background)
pnpm relay:local web   # Open the local web client
pnpm relay login       # Sign in through the browser
pnpm relay logout      # Sign out this CLI
pnpm relay connect <url>  # Point at a hosted server; `--local` resets
pnpm relay remove      # Uninstall the executable (installed builds only)
pnpm relay stop        # Stop the cloud background server
pnpm relay:local stop  # Stop the local background server
pnpm relay status      # Show the cloud background server
pnpm relay workspace list          # List registered workspaces
pnpm relay workspace add <path>    # Register a project directory (default: cwd)
pnpm relay workspace remove <path> # Hide a workspace (sessions are kept; re-add restores it)
pnpm relay fonts status  # Check whether the shared terminal font is installed
pnpm relay serve       # Run a foreground cloud server
pnpm relay:local serve # Run a foreground local server
pnpm web:build         # Build the web app to packages/web/dist
pnpm build             # Build the web app and the CLI bundle
pnpm build:sea         # Build the Linux x64 single executable (dist/relay)
pnpm run version         # Show current version
pnpm run version:bump <patch|minor|major>  # Bump version
```

The toolchain is pinned in `.node-version` and `package.json` (`engines`, `packageManager`). `vp` comes from the
project-local `vite-plus` dev dependency; run it directly as `pnpm exec vp …` or through the scripts above.

## Releasing

> **Current status:** the two-auth-method work is not in a tagged release yet. `v0.8.0` remains the latest published
> release and predates it, so the one-line installer resolves to that older build. The steps below apply once releases
> resume.

Tag-based releases via GitHub Actions (`.github/workflows/release.yml`):

1. `pnpm run version:bump <patch|minor|major>`
2. Commit and push to `main`
3. `git tag v<version> && git push --tags`
4. CI verifies checks, builds `dist/relay`, and attaches the executable + checksum to the GitHub Release

Relay reads its configuration from the runtime environment (loaded from the single `.env`). Cloud mode requires
`TURSO_DB_URL`/`TURSO_DB_TOKEN` and `GITHUB_APP_CLIENT_ID`/`GITHUB_APP_CLIENT_SECRET`; local mode needs no cloud
variables. The server-wide `LLM_PROVIDER`/`LLM_BASE_URL`/`LLM_MODEL` are the fallback ("Server default"). Each user picks
a provider preset and model in the web Settings page; the LLM API key is per user, encrypted at rest, kept in local files
by default, and bound to the selected preset. `RELAY_SETTINGS_STORE=database` keeps it in the database instead, while
`RELAY_LLM_ALLOW_CUSTOM=1` enables custom base URLs outside local mode.

## License

MIT
