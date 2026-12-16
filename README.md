# Relay v0.11.0

A coding agent with a terminal UI, built with Node.js and TypeScript.

Relay is a monorepo (pnpm workspace) containing a terminal UI framework powered by a custom JSX runtime and Yoga flexbox
layout, a browser client built with SolidJS, a provider-neutral LLM API layer (OpenAI-compatible and Anthropic
Messages) with streaming support, and an agentic loop with built-in tools. One agent runtime runs on your machine and
serves both the terminal and web clients over a local HTTP + SSE server. Tooling (format, lint, type-check, builds) runs
through [Vite+](https://viteplus.dev/).

> **Fully local.** Relay runs the agent and its sandboxed boxes on your machine. There are no accounts and no cloud
> services: sessions live in SQLite under `~/.relay`, and both the terminal and the web client talk to a background
> server on loopback.

## Features

- **Terminal client** — TUI that connects to the server for shared sessions
- **Web client** — SolidJS SPA (TanStack Query/Router + Effect) served by the same server
- **Custom JSX-based TUI framework** — Flexbox layout via Yoga, double-buffered rendering, reactive signals, vim-mode
  text input
- **Streaming chat** — Real-time message rendering with live drafts and tool call cards
- **Provider-neutral LLM API layer** — OpenAI-compatible `/chat/completions` endpoints (OpenRouter, OpenAI, local
  models, etc.) or the Anthropic Messages API, selected with `LLM_PROVIDER`
- **Per-user provider & model selection** — OpenCode Go (API key), Claude and ChatGPT (subscription sign-in), or a
  custom endpoint, chosen in the web Settings page. Each credential is bound to its preset, and the server resolves the
  rest per run
- **Streaming agent loop** — Async generator that yields events for real-time UI updates as the LLM thinks and uses
  tools
- **Built-in tools** — Bash, file read/write/edit, and grep for filesystem interaction
- **Managed boxes (experimental)** — Pooled Microsandbox microVMs with durable session workspaces, live agent-driven
  resizing, pause/wake, and VM-isolated bash
- **Local sessions** — SQLite under `~/.relay`; one background server serves the terminal and the browser
- **Single-user, loopback-only** — no accounts; every request runs as the machine's local identity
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
relay remove         # uninstall (keeps ~/.relay data)
relay remove --purge # uninstall and delete ~/.relay
```

Overrides: `RELAY_VERSION=v0.11.0` pins a tag, `RELAY_INSTALL_DIR=~/bin` changes the target directory. The installer
builds nothing: it installs the prebuilt executable published by the release workflow.

### From source (all platforms)

Requires [Node.js](https://nodejs.org/) v26.11.1+ (see `.node-version`) and [pnpm](https://pnpm.io/) v12+ (the
workspace pins `pnpm@12.15.0`; `corepack enable` picks it up automatically). Clone the repository and run the same commands through pnpm:

```bash
git clone https://github.com/vvtxn/relay.git
cd relay
pnpm install
pnpm relay             # build the web app + CLI, start the server, run the TUI
```

`pnpm relay` builds the bundled web app and CLI, starts (or reuses) this checkout's background server (its first start
prefers `127.0.0.1:7444`; the recorded URL lives in the instance data root), then runs the terminal UI. There is no cloud
mode or auth configuration.

### Single executable (manual, Linux x64)

```bash
pnpm install
pnpm build:sea
./dist/relay
```

The executable needs no Node.js installation. It extracts its web/font assets and the Microsandbox runtime to
`~/.relay/runtime/<version>` on first launch and runs the same fully local server as the CLI.

Each server instance keeps its own data root: the installed executable uses `~/.relay`, and a source checkout uses
`~/.relay/dev/<checkout-id>`. The terminal's palette preference (`theme`) lives in that root's `config.json`;
`RELAY_SERVER_URL` overrides the server origin the terminal attaches to. The palette defaults to `auto`: it is derived
from the terminal's foreground,
background, and ANSI colors when the terminal answers color queries, and falls back to the built-in dark palette (light
when `COLORFGBG` reports a light background) otherwise. Set `theme` to `dark` or `light` in the config, or pass
`relay --theme <auto|dark|light>` for one run (`RELAY_THEME` also works).

## Running it

### Everything local

After `install.sh` (or `pnpm relay` from a checkout), the first `relay` is the whole setup:

- it starts a local server (installed binary prefers `127.0.0.1:7433`; source runs prefer `7444`) and the terminal UI;
- sessions live in SQLite in the instance root (`~/.relay/relay.db` installed, `~/.relay/dev/<checkout-id>/relay.db` for
  source runs);
- every request runs as this machine's single local identity — there is no sign-in;
- boxes run in Microsandbox VMs on your machine (Linux KVM, Apple Silicon, or Windows WHP).

The web client is served by the same server: `relay web` opens it at the current workspace. The server keeps running
after the CLI exits, so the browser stays available.

### Manual configuration

The installed binary reads `~/.relay/.env.prod`; a source checkout reads the repo's `.env.dev`. Every supported key
is documented in the server environment reference ([`packages/server/AGENTS.md`](packages/server/AGENTS.md#environment));
unset keys keep their defaults, and the process environment always wins. Relay needs no cloud configuration: the
database is always local SQLite in the instance root (`~/.relay/relay.db` for the installed binary), and there are no
accounts. Set LLM provider defaults and box settings here; credentials themselves (an API key or a subscription sign-in)
are entered in the web Settings page.

### Environments and databases

Relay selects an env profile with `RELAY_ENV=dev|prod`, defaulting to the build: source runs (`pnpm relay`) are `dev`,
the installed executable is `prod`. Each profile loads `.env.<profile>`; a shared `.env` holds cross-environment
defaults and is overridden per key. Source runs search the main worktree, the current worktree, then the working
directory (later wins); the installed binary searches the working directory, then `~/.relay` (the working directory
wins). Profiles choose configuration only — the server instance separately owns its data root: the installed executable
keeps `~/.relay`, while each source checkout uses `~/.relay/dev/<checkout-id>` with its own SQLite DB, settings, boxes,
workspaces, config, server state/log, and port lease. `RELAY_DATA_DIR` overrides the root for every process of an
instance. A managed dev server whose source code stamp changed is restarted automatically by the next `pnpm relay` (and a
rebuilt installed binary replaces its old managed server), so edits are visible without changing a port. The server's
startup banner and `relay status` print the instance, code stamp, and active profile; `/api/health` advertises the same
identity.

### Everyday commands

```bash
relay                  # start (or reuse) the server, then the TUI
relay web              # open the web client at this workspace
relay threads [--all]  # list threads across workspaces
relay attach <id>      # open the TUI on an existing thread
relay stop | status    # manage the background server
relay fonts install    # install the shared terminal font
relay remove           # uninstall
```

From source, use `pnpm relay <command>`.

Every checkout has its own dev server instance and data root (`~/.relay/dev/<checkout-hash>`), separate from the
installed binary's `~/.relay`; `stop`, `status`, `web`, `serve`, and `workspace` operate on the instance for the
build/checkout you run them from, and a source run never attaches to or stops the installed binary's server. Ports are
just addresses: the installed binary prefers `7433`, a source instance prefers `7444`, and each instance remembers its
actual port as a lease so the browser origin stays stable across restarts. If a preferred port is occupied, the CLI picks
a free loopback port instead of failing; `RELAY_PORT` pins a port for that run.

The terminal and the browser use the same font. The browser loads it automatically; for the terminal run
`relay fonts install` and select the printed family in your terminal settings. `relay fonts status` reports whether it
is installed.

Foreground server:

```bash
relay serve            # foreground server (configuration from .env.prod)
pnpm relay serve       # foreground server from a source checkout
```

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
`pnpm build:sea` embeds it, the web app, fonts, and the Microsandbox runtime in `dist/relay`.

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
- **Sessions** — create/open/list against local SQLite; per-session workspace cwd (file tools are confined to it)
- **Single local identity** — every request resolves to the machine's seeded local user; no accounts, cookies, or
  session tokens
- **Static serving** — serves the bundled web app by default; `RELAY_STATIC_DIR` overrides its location

### `packages/box/` — Managed Microsandbox VMs

Default isolated execution. Boxes are pooled Microsandbox compute workers per owner and project; sessions own
durable workspaces and runs lease a box lazily only while a sandbox tool executes. The agent can resize the leased
box live; idle boxes pause first (services stay warm), then stop after a longer idle window.

- `manager.ts` — pooled box lifecycle, leases, live resize, pause/stop, budgets, queue, reconciliation, GC
- `profiles.ts` — `tiny` (1 vCPU / 2 GB), `small` (2 / 4 GB), `medium` (4 / 8 GB) with disk bundles
- `workspace.ts` — reflink clone of the project working tree (including dirty/untracked state), linked-worktree handling
- `workspaces.ts` — durable per-session workspaces, markers, and orphan cleanup
- `sanitize.ts` — removes secret `.env*` files (keeping the `.env.example`/`.env.sample`/`.env.template` templates),
  `.npmrc`, SSH/cloud credential files and directories, and git URL credentials before the workspace is used
- `manifest.ts` — versioned `box.json` per pooled worker under `RELAY_BOX_DATA_DIR`; box identity never contains a session id
- `microsandbox.ts` — the only module that imports the native Microsandbox SDK

Boxes are enabled by default; set `RELAY_BOX=0` for explicitly unsandboxed host execution. The server environment
reference ([`packages/server/AGENTS.md`](packages/server/AGENTS.md#environment)) lists the profile, budget, idle-timer,
and image settings. The runtime prompt requires browser verification of rendered UI
changes and exposes a `browser` tool that runs Playwright inside the managed box. A project can add
`.relay/box.json` for its image, profile ceiling, and resource overrides. The agent starts at `tiny` and uses the `box`
tool to resize before Playwright/browser tests, large builds, or multiple services. The default ceiling is `small`;
set `RELAY_BOX_MAX_PROFILE=medium` and raise `RELAY_BOX_MEMORY_BUDGET_MIB` to at least 8320 MiB (the 8 GiB profile plus
the 128 MiB VM overhead) to enable `medium`.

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

The host's GitHub CLI session is mirrored into the box automatically: the server reads `gh auth token` on every box
lease (so a fresh `gh auth login` applies without restarting), keeps the token on the host, and Microsandbox substitutes
it only for the project's git host and the GitHub API (defaults to the origin host, then `github.com`). Set
`RELAY_BOX_GITHUB_TOKEN` (or `GITHUB_TOKEN`/`GH_TOKEN`) to override it. Without a token, commits work but pushes
fail.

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

**Single local identity** — Relay seeds one stable user row (the operator's machine) and resolves every request to it.
There are no accounts, sign-in flows, cookies, or session tokens; the owner id keeps settings and usage columns
consistent with existing databases.

**Session persistence** — Conversations live in `~/.relay/relay.db` and are shared by the terminal and web clients.

- **Create** — New sessions with unique IDs and timestamps
- **Continue** — Resume the most recent session for a workspace
- **Open** — Load a specific session by opaque session ID
- **List** — Browse all sessions with summaries (first user message preview)
- **Bounded or unlimited** — Every session is kept by default (`RELAY_MAX_SESSIONS_PER_WORKSPACE=0`). Set a positive
  number to enable pruning; pruned sessions and their entries are removed automatically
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

- **TanStack Query** owns REST server state (config, settings and models, workspaces, sessions, files, usage) and
  mutations
- **TanStack Router** puts the root overview (`/`), a workspace pane (`/w/<token>`), and the active session
  (`/s/:sessionId`) in the URL for deep links and history
- **Effect** owns the live run: `Api` + `SessionStream` services, a reconnect loop with exponential backoff, and typed
  errors; events fold into Solid state via the shared `session-state.ts` reducer
- Chat with live drafts and tool cards (rendered diffs), `@`-mention picker, box status, cost status bar, and cancel
- **Workspaces** — `/` is the root overview (workspace cards plus a "continue last chat" shortcut), `/w/<token>` is a
  workspace pane listing every thread for that directory with a search box, and chats stay at `/s/:id`. The sidebar
  renders workspaces as a collapsible tree showing the latest three threads each (with a `+N more…` link to the pane).
  New chats go to the active workspace, falling back to the last visited one (the server reuses an idle empty session).
  "Add workspace" accepts an absolute path, validates it against the server (with an inline error when the path is
  relative, missing, or not a directory), and registers it immediately. "Hide" tombstones a workspace — its threads stay
  reachable and re-adding it or starting a chat there restores it. Workspaces whose directory has since been deleted
  are flagged as `missing`. Projects can also be added from the terminal with `relay workspace add [path]`, which
  attaches to the running server without opening the TUI.
- Shares the Graphite/Silver theme tokens with the terminal client (applied as CSS variables)
- No sign-in panel: every request runs as the machine's local identity

## Development

```bash
pnpm fmt               # Format code (Oxfmt via Vite+)
pnpm fmt:check         # Check formatting
pnpm lint              # Lint (Oxlint via Vite+)
pnpm check             # Format, lint, and type-check (tsgo via Vite+)
pnpm relay             # Build web + CLI, start the server, run the TUI
pnpm relay web         # Open the web client (server starts in the background)
pnpm relay remove      # Uninstall the executable (installed builds only)
pnpm relay stop        # Stop the background server
pnpm relay status      # Show the background server
pnpm relay workspace list          # List registered workspaces
pnpm relay workspace add <path>    # Register a project directory (default: cwd)
pnpm relay workspace remove <path> # Hide a workspace (sessions are kept; re-add restores it)
pnpm relay fonts status  # Check whether the shared terminal font is installed
pnpm relay serve       # Run a foreground server
pnpm web:build         # Build the web app to packages/web/dist
pnpm build             # Build the web app and the CLI bundle
pnpm build:sea         # Build the Linux x64 single executable (dist/relay)
pnpm run version         # Show current version
pnpm run version:bump <patch|minor|major>  # Bump version
```

The toolchain is pinned in `.node-version` and `package.json` (`engines`, `packageManager`). `vp` comes from the
project-local `vite-plus` dev dependency; run it directly as `pnpm exec vp …` or through the scripts above.

## Releasing

Tag-based releases via GitHub Actions (`.github/workflows/release.yml`):

1. `pnpm run version:bump <patch|minor|major>`
2. Commit and push to `main`
3. `git tag v<version> && git push --tags`
4. CI verifies checks, builds `dist/relay`, and attaches the executable + checksum to the GitHub Release

Relay reads its configuration from the runtime environment (loaded from `.env.<profile>`: `.env.dev` for source runs,
`~/.relay/.env.prod` for the release). The server-wide `LLM_PROVIDER`/`LLM_BASE_URL`/`LLM_MODEL` are the fallback
("Server default"). Each user picks a provider preset and model in the web Settings page. Credentials are per preset —
an API key, or OAuth tokens for Claude/ChatGPT — encrypted at rest (AES-256-GCM under a master key) and kept in local
files by default. `RELAY_SETTINGS_STORE=database` stores them in the database instead and requires `RELAY_SECRET_KEY` or
`RELAY_SECRET_KEY_FILE`; the server refuses to start without one.

## License

MIT
