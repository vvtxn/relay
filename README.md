# Relay v0.13.3

A local coding agent with a terminal UI and a browser client.

Relay runs one agent runtime on your machine and serves both clients over a local HTTP + SSE server. There are no
accounts or cloud services: sessions live in SQLite under `~/.relay`, and everything talks to a background server on
loopback.

## Features

- **Terminal and web clients** — a custom JSX TUI and a SolidJS SPA, both backed by the same server and sessions
- **Streaming chat** — live drafts, markdown, tool call cards, and inline diffs
- **Provider presets** — OpenCode Go (API key), Claude, and ChatGPT (subscription sign-in); pick a model per thread from
  the composer
- **Agent loop with tools** — bash, read, write, edit, and grep, with no default round cap
- **Managed boxes (experimental)** — pooled Microsandbox VMs with durable session workspaces, live resize, and
  pause/wake
- **Single-user, loopback-only** — every request runs as the machine's local identity

## Install

Linux x64:

```bash
curl -fsSL https://raw.githubusercontent.com/vvtxn/relay/main/install.sh | sh
```

```bash
relay                  # start the local server and terminal UI
relay web              # open the browser client
relay update           # update to the latest release
relay remove           # uninstall (keeps ~/.relay; --purge deletes it)
```

The installer puts `relay` in `~/.local/bin` and needs `curl` and `sha256sum`. `RELAY_VERSION` pins a tag and
`RELAY_INSTALL_DIR` changes the target directory.

From source (Node.js v26.11.1+ and pnpm v12+; see `.node-version` and `package.json`):

```bash
git clone https://github.com/vvtxn/relay.git
cd relay
pnpm install
pnpm relay
```

`pnpm relay` builds the web app and CLI, starts or reuses this checkout's background server, and launches the TUI.
`relay serve` (or `pnpm relay serve`) runs the server in the foreground.

## Configuration

Relay reads `.env.dev` for source runs and `~/.relay/.env.prod` for the installed binary; process environment always
wins. `.env` provides shared defaults. Set `LLM_PROVIDER`, `LLM_BASE_URL`, and `LLM_MODEL` for the server default
connection; credentials are entered in the web setup/settings screens. The full environment reference lives in
[`packages/server/AGENTS.md`](packages/server/AGENTS.md#environment).

Each server instance has its own data root: `~/.relay` for the installed binary and `~/.relay/dev/<checkout-id>` for a
source checkout (`RELAY_DATA_DIR` overrides it). Ports are leases remembered per instance; `RELAY_PORT` pins one.

Other commands:

```bash
relay threads [--all]  # list threads across workspaces
relay attach <id>      # open the TUI on an existing thread
relay stop | status    # manage the background server
relay workspace list | add | remove
```

## Architecture

```
packages/
├── relay/    # Core agent library: LLM adapters, agent loop, tools, sessions, display/theme
├── client/   # Wire protocol, RelayClient, shared session-state reducer
├── server/   # HTTP + SSE server hosting the runtime and SQLite stores
├── sandbox/  # Declarative Microsandbox runtime for isolated execution
├── cli/      # Terminal UI framework + client app + serve subcommand
├── local/    # Linux x64 single-executable packaging
└── web/      # Solid + Vite SPA client
```

The CLI and web app are thin clients over the protocol in `packages/client`; all agent execution happens in
`packages/server`. `packages/relay` is browser-pure where clients import it. See the package `AGENTS.md` files for
design details.

## Development

```bash
pnpm fmt         # format
pnpm check       # format, lint, and type-check
pnpm web:build   # build the web app
pnpm build       # build web app + CLI bundle
pnpm verify      # full local gate: check + builds + single executable
pnpm relay       # run from source
```

The toolchain is pinned in `.node-version` and `package.json`; Vite+ provides formatting, linting, type-checking, and
builds. `pnpm build:sea` produces `dist/relay` for Linux x64.

## Releasing

Pushes to `main` trigger `.github/workflows/release.yml`, which bumps the version and publishes the executable when
conventional commits warrant a release. `.githooks/pre-push` runs `pnpm verify`.

## License

MIT
