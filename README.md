# Relay v0.10.0

A coding agent with a terminal UI, built with Node.js and TypeScript.

Relay is a monorepo (pnpm workspace) containing a terminal UI framework powered by a custom JSX runtime and Yoga flexbox
layout, a browser client built with SolidJS, a provider-neutral LLM API layer (OpenAI-compatible and Anthropic
Messages) with streaming support, and an agentic loop with built-in tools. One agent runtime runs on your machine and
serves both the terminal and web clients over a local HTTP + SSE server. Tooling (format, lint, type-check, builds) runs
through [Vite+](https://viteplus.dev/).

> **Local-first.** Relay runs the agent and its sandboxed boxes on your machine. Right after install, `relay` is fully
> usable with no accounts and no cloud services — sessions live in SQLite under `~/.relay`.
>
> **Session sync is optional.** The same binary can point at Turso so sessions follow you across devices, with GitHub
> (and/or local accounts) for identity. Cloud here means a database, not a computer: agent execution and boxes stay on
> the machine running Relay.
>
> **Releases:** `v0.9.0` is the first release with dual sign-in, `relay setup`, and the one-line installer (see
> Install).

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
- **Local sessions, optional sync** — SQLite under `~/.relay` by default; point the same binary at Turso to follow
  sessions across devices
- **Two sign-in methods** — GitHub App OAuth and local username/password accounts can be enabled on the same server;
  a local server auto-authenticates its own machine, so signing in is only needed when you share or sync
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
relay                # start the local server, then the terminal UI
relay setup          # optional: switch to Turso session sync (Turso + GitHub)
relay login          # sign in when a server requires it
relay connect <url>  # point this CLI at another Relay you run
relay remove         # uninstall (keeps ~/.relay data)
relay remove --purge # uninstall and delete ~/.relay
```

Overrides: `RELAY_VERSION=v0.9.0` pins a tag, `RELAY_INSTALL_DIR=~/bin` changes the target directory. The installer
builds nothing: it installs the prebuilt executable published by the release workflow.

### From source (all platforms)

Requires [Node.js](https://nodejs.org/) v26.11.1+ (see `.node-version`) and [pnpm](https://pnpm.io/) v11+
(`corepack enable` or the standalone installer). Clone the repository and run the same commands through pnpm:

```bash
git clone https://github.com/vvtxn/relay.git
cd relay
pnpm install
pnpm relay:local       # local: SQLite + this machine's identity (recommended)
pnpm relay             # sync: Turso + GitHub (configure .env first)
```

`pnpm relay:local` / `pnpm relay` build the bundled web app and CLI, start (or reuse) a background server on
`127.0.0.1:7433`, then run the terminal UI. Both backends use the same auth system; see
[Authentication](#authentication).

### Single executable (manual, Linux x64)

```bash
pnpm install
pnpm build:sea
./dist/relay
```

The executable needs no Node.js installation. It extracts its web/font/libSQL assets to `~/.relay/runtime/<version>` on
first launch, and defaults to the local backend. Point it at another Relay you run with `relay connect <url>`.

Server settings (`serverUrl` for the terminal client) are configured in `~/.relay/config.json`. The terminal palette
defaults to `auto`: it is derived from the terminal's foreground, background, and ANSI colors when the terminal
answers color queries, and falls back to the dark Graphite palette otherwise. Set `theme` to `dark` or `light` in the
config, or pass `relay --theme <auto|dark|light>` for one run (`RELAY_THEME` also works).

## Running it

### Everything local (default)

After `install.sh` (or `pnpm relay:local` from a checkout), the first `relay` is the whole setup:

- it starts a local server on `127.0.0.1:7433` and the terminal UI;
- sessions live in SQLite at `~/.relay/relay.db`;
- the local server auto-authenticates your machine, so there is no sign-in;
- boxes run in Microsandbox VMs on your machine (Linux KVM, Apple Silicon, or Windows WHP).

The web client is served by the same server: `relay web` opens it at the current workspace. The server keeps running
after the CLI exits, so the browser stays available.

### Sync sessions across devices (optional)

`relay setup --cloud` (or `relay setup` and choose 2) configures Turso + GitHub:

1. **Turso** database URL and token (create a database at [turso.tech](https://turso.tech)).
2. **GitHub App** client id and secret. The App needs the callback `http://127.0.0.1:7433/api/auth/callback` and
   Email addresses set to _Read-only_ under Account permissions. `relay setup` prints this recipe before prompting.

It writes `~/.relay/.env.prod`, restarts into cloud mode, and validates the result through `/api/health`. Sessions and
users then live in Turso, and GitHub (plus local accounts, if you enable them) provides identity. **The agent and its
boxes still run on this machine.** Switch back at any time with `relay setup --local`.

A source checkout picks the mode with the package script instead: `pnpm relay:local` (SQLite) or `pnpm relay` (cloud
sync). Both read the repo's `.env.dev`, and `pnpm relay setup --cloud` writes it for you.

### Manual configuration

The installed binary reads `~/.relay/.env.prod`; a source checkout reads the repo's `.env.dev` (`.env.example` documents
every key; process environment wins). Cloud sync needs:

```dotenv
RELAY_FLAVOR=cloud
TURSO_DB_URL=libsql://...
TURSO_DB_TOKEN=...
GITHUB_APP_CLIENT_ID=...
GITHUB_APP_CLIENT_SECRET=...
```

Everything else has safe defaults.

### Environments and databases

Relay selects an env profile with `RELAY_ENV=dev|prod`, defaulting to the build: source runs (`pnpm relay`) are `dev`,
the installed executable is `prod`. Each profile loads `.env.<profile>`; a shared `.env` holds cross-environment
defaults and is overridden per key. Source runs search the main worktree, the current worktree, then the working
directory (later wins); the installed binary searches the working directory, then `~/.relay` (the working directory
wins).

Keep `TURSO_DB_URL` pointing at a different database per profile — for example `relay` in `.env.dev` and `relay-prod` in
`.env.prod` — so development cannot write production data. Setting `RELAY_ENV` in the process environment overrides the
build default, e.g. to run the source build against the production database on purpose. The server's startup banner and
`relay status` print the active profile.

### Everyday commands

```bash
relay                  # start (or reuse) the server, then the TUI
relay web              # open the web client at this workspace
relay setup            # local vs Turso session sync
relay login | logout   # manage the CLI session when the server requires it
relay connect <url>    # attach to another Relay you run; --local resets
relay threads [--all]  # list threads across workspaces
relay attach <id>      # open the TUI on an existing thread
relay stop | status    # manage the background server
relay fonts install    # install the shared terminal font
relay remove [--purge] # uninstall
```

From source, use `pnpm relay:local <command>` or `pnpm relay <command>` for the same subcommands.

Local and cloud modes track their servers separately (`~/.relay/server-local.json` and `~/.relay/server-cloud.json`),
and so do the two builds: source runs use a `-dev` suffix (`server-local-dev.json`, `server-cloud-dev.json`), so
`stop`, `status`, `web`, `serve`, `workspace`, and `fonts` work for both, and a source run never attaches to or stops
the installed binary's server. The installed binary listens on `RELAY_PORT` (default `7433`); source runs default to
`7444`, so both can run side by side. A taken port is a startup error unless `RELAY_PORT` is set.

The terminal and the browser use the same font. The browser loads it automatically; for the terminal run
`relay fonts install` and select the printed family in your terminal settings. `relay fonts status` reports whether it
is installed.

Sign-in happens on the server's own origin (`127.0.0.1:7433` for the installed binary, `127.0.0.1:7444` for source
runs); there is no separate web dev server. Opening the web app through another loopback host such as `localhost`
redirects to that origin, so OAuth cookies stay on the host GitHub redirects back to. When the server requires a login,
`relay login` completes it in the browser and hands the token back to the terminal; a local server skips that entirely.

Foreground servers:

```bash
relay serve              # foreground server (mode comes from setup / .env.prod)
pnpm relay:local serve   # source checkout, local mode
pnpm relay serve         # source checkout, cloud sync mode
```

## Authentication

Signing in only matters when the server is not auto-authenticated — that is, when you enable Turso sync or run a
shared deployment. A server offers one or both methods, decided at startup:

- **GitHub** — enabled whenever `GITHUB_APP_CLIENT_ID` and `GITHUB_APP_CLIENT_SECRET` are set. The browser completes a
  GitHub App code + PKCE flow; the server issues an opaque session token (hashed at rest). Each account gets its own
  sessions, workspaces, boxes, and settings.
- **Local accounts** — username/password accounts in the same database. Enabled automatically on a loopback server in
  local mode or when GitHub is not configured; when GitHub credentials are set, GitHub is the default identity on
  loopback too, and `RELAY_LOCAL_AUTH=1` offers both. A shared host always opts in with `RELAY_LOCAL_AUTH=1`.
  Passwords are hashed with scrypt and never stored in plaintext. Visitors can create an account from the sign-in panel
  when `RELAY_LOCAL_SIGNUP=1` (default: on for loopback, off for a shared host).

Both methods mint the same session token, so the CLI, the web client, and the agent behave identically. The sign-in
panel offers exactly what the server advertises through `GET /api/health`, and the CLI's `relay login` opens it and
waits for the handoff. The handoff uses a one-time redirect to a loopback listener the CLI owns, so it also works
against a Relay running on another machine.

A loopback server in local mode (or one without GitHub credentials) auto-authenticates its own machine as the seeded
`local` user without a login, so plain local mode works immediately. Once GitHub is configured that auto-auth is off by
default, so the browser shows the GitHub sign-in panel; `relay login` forces the GitHub handoff even when local accounts
are also enabled. Tokenless requests from another host are always rejected (DNS-rebinding guard); a remote visitor must
sign in with GitHub or a local account.

### Backends

- **Local backend** (`RELAY_FLAVOR=local`, `pnpm relay:local`, and the installed executable's default) — SQLite at
  `~/.relay/relay.db`; no cloud credentials required. This is the default experience.
- **Cloud sync** (`RELAY_FLAVOR=cloud`, `pnpm relay`) — sessions and identity in Turso with GitHub sign-in; still
  executed on the machine running Relay. Use `relay setup --cloud` to configure it.

### GitHub App setup

`relay setup --cloud` walks through this; the manual steps are:

1. Create a **GitHub App** (Settings → Developer settings → GitHub Apps → New GitHub App).
   - **Callback URL**:
     - `http://127.0.0.1:7433/api/auth/callback`

     Set `RELAY_PUBLIC_URL` to the same origin when sharing a server behind a hostname.
   - Under **Permissions → Account permissions**, set **Email addresses** to _Read-only_ (used to resolve a verified
     email; the profile itself needs no permission).
   - Optionally enable **Request user authorization (OAuth) during installation**.
   - GitHub Apps use fine-grained permissions, so no OAuth `scope` is requested.
2. Put the App's **client ID** and **client secret** (not the App ID or private key) in `~/.relay/.env.prod` for the
   installed binary, or the repo's `.env.dev` for a source checkout:

   ```dotenv
   GITHUB_APP_CLIENT_ID="..."
   GITHUB_APP_CLIENT_SECRET="..."
   ```

   `AUTH_SESSION_TTL_DAYS` defaults to 30.

3. Start the server and sign in with two accounts to verify isolation.

### Hardening

These are user-specific, so put them in `~/.relay/.env.prod` (installed binary) or the repo's `.env.dev` (source). When
the server binds a non-loopback `RELAY_HOST`, **it refuses to start unless the public URL and workspace roots are set**,
and GitHub auth additionally requires an allowlist. On loopback they are optional.

- `RELAY_PUBLIC_URL` — the HTTPS origin GitHub redirects back to (must match the GitHub App callback URL).
- `AUTH_ALLOWED_GITHUB` — comma-separated GitHub logins or numeric ids allowed to sign in (empty = any GitHub account).
  Required when binding a non-loopback host with GitHub auth.
- `RELAY_WORKSPACE_ROOTS` — comma-separated absolute directories a session workspace may use. A loopback server allows
  any directory by default; a non-loopback server defaults to the server user's home. Set it to `*` to allow any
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
- **Sessions** — create/open/list against local SQLite (default) or Turso (optional sync); per-session workspace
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

Boxes require Linux KVM, macOS Apple Silicon, or Windows WHP. The installed executable bundles the native Microsandbox
runtime (a source checkout uses the workspace's `node_modules`); either way the host needs hypervisor access. The
manager enforces a memory/CPU budget in addition to the running-box count, so paused boxes and concurrent sessions
cannot oversubscribe the host.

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

**Session persistence** — Local mode stores conversations in `~/.relay/relay.db` and needs no cloud credentials. Cloud
sync stores them in Turso behind GitHub auth while execution stays local. Both are shared by the terminal and web
clients.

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
pnpm relay:local       # Local: SQLite + this machine's identity (default experience)
pnpm relay             # Sync: Turso + GitHub; execution and boxes stay local
pnpm relay:local web   # Open the local web client (server starts in the background)
pnpm relay web         # Open the web client in cloud-sync mode
pnpm relay setup       # Choose local vs Turso session sync (installed binary: relay setup)
pnpm relay login       # Sign in through the browser
pnpm relay logout      # Sign out this CLI
pnpm relay connect <url>  # Point at another Relay you run; `--local` resets
pnpm relay remove      # Uninstall the executable (installed builds only)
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

> **Current status:** `v0.9.0` is the first release with dual sign-in, `relay setup`, and the installer. The steps below
> apply to subsequent releases.

Tag-based releases via GitHub Actions (`.github/workflows/release.yml`):

1. `pnpm run version:bump <patch|minor|major>`
2. Commit and push to `main`
3. `git tag v<version> && git push --tags`
4. CI verifies checks, builds `dist/relay`, and attaches the executable + checksum to the GitHub Release

Relay reads its configuration from the runtime environment (loaded from `.env.<profile>`: `.env.dev` for source runs,
`~/.relay/.env.prod` for the release). Local mode needs no cloud variables; Turso session sync adds
`TURSO_DB_URL`/`TURSO_DB_TOKEN` and `GITHUB_APP_CLIENT_ID`/`GITHUB_APP_CLIENT_SECRET`. The
server-wide `LLM_PROVIDER`/`LLM_BASE_URL`/`LLM_MODEL` are the fallback ("Server default"). Each user picks a provider
preset and model in the web Settings page; the LLM API key is per user, encrypted at rest, kept in local files by
default, and bound to the selected preset. `RELAY_SETTINGS_STORE=database` keeps it in the database instead, while
`RELAY_LLM_ALLOW_CUSTOM=1` enables custom base URLs outside local mode.

## License

MIT
