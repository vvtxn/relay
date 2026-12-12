# AGENTS.md - Root (Monorepo)

Terminal-based coding agent with custom TUI framework.

## Repository Structure (pnpm Workspace)

```
├── packages/
│   ├── relay/              # Core agent library (@vvtxn/relay)
│   │   ├── api/            # Provider-neutral LLM types + OpenAI/Anthropic adapters
│   │   └── core/           # Agent loop, runner, tools, sessions, context, display
│   ├── client/             # Wire protocol + RelayClient + Effect service layer (@vvtxn/client)
│   ├── server/             # HTTP + SSE server hosting the runtime (@vvtxn/server)
│   ├── box/                # Per-session Microsandbox runtime (@vvtxn/box)
│   ├── cli/                # TUI client + serve subcommand (@vvtxn/cli)
│   │   ├── agent/          # App entry point, config, components, hooks
│   │   └── tui/            # Terminal UI framework (JSX runtime, Yoga layout)
│   ├── local/              # Linux x64 single-executable packaging (@vvtxn/local)
│   └── web/                # Solid + Vite SPA client (@vvtxn/web)
│       └── src/            # Effect API layer, TanStack Query/Router, components
├── scripts/                # Env loading and version bump scripts
├── install.sh              # curl installer (release executable → ~/.local/bin)
├── pnpm-workspace.yaml     # Workspace definition
├── vite.config.ts          # Workspace-wide Vite+ tooling (fmt/lint/check)
└── tsconfig.base.json      # Shared strict TypeScript options
```

## Package Dependencies

```
packages/relay  (leaf — no internal deps)
       ↑
packages/client  (protocol + transport + shared session-state reducer)
       ↑                    ↑
       ↑                    ↑
packages/server       packages/cli / packages/web
(HTTP + SSE runtime)  (clients — TUI and browser)
       ↑
packages/local        (Linux x64 single executable; packages cli + server)
```

All clients (CLI, web) talk to the server over the shared protocol in `packages/client`; the agent runtime executes only
in the server. `packages/relay` powers the server and provides display + theme utilities to clients. Both clients fold
`ServerEvent`s with the same reducer (`packages/client/session-state.ts`). `packages/box` is the optional Microsandbox
runtime consumed by the server.

## Effect Runtime Boundaries

Effect (v4) is the runtime for asynchronous, concurrent, and resourceful code. The wire protocol and browser-pure
modules stay Effect-free on purpose.

- **One runtime per long-lived process**: the web app owns a `ManagedRuntime`
  (`packages/web/src/api/runtime.ts`); the server composes its Layers in `main.ts` (`HttpRouter.serve` +
  `Layer.launch`). Libraries (`@vvtxn/relay`, `@vvtxn/client`) expose Effects, Layers, and Streams — they never run
  them.
- **Where Effect lives**: `packages/server` (routing, handlers, RunManager, stores), node-side `packages/relay` (agent
  loop, tools, store contracts), `packages/web`, and `packages/client/services.ts` (the Effect layer over the promise
  transport).
- **Where it must not**: `@vvtxn/client/protocol.ts`, the `RelayClient`/SSE transport, the `session-state.ts` reducer,
  and the browser-pure relay modules (`core/display.ts`, `core/theme.ts`, `core/fonts.ts`). The web bundle imports
  those directly, so they must never gain an `effect` or `node:` dependency.
- The CLI's async layer is still being designed; its TUI signal store is independent of Effect.
- Prefer `Effect.gen`, `Ref`, `Deferred`, `Queue`, `Stream`, and `Schedule` over hand-rolled promise/callback
  bookkeeping in server-side code.

## Build/Run Commands

- **Format code**: `pnpm fmt`
- **Check formatting**: `pnpm fmt:check`
- **Lint**: `pnpm lint`
- **Type-check**: `pnpm check` (strict; checks every entrypoint)
- **Run CLI (cloud, primary)**: `pnpm relay` (builds the bundled web app + CLI, starts/reuses the cloud server, then
  the TUI; lifecycle-only subcommands skip builds — see `scripts/relay.ts`)
- **Run CLI (local self-host)**: `pnpm relay:local` (SQLite + local auth; same subcommands)
- **Open web client**: `pnpm relay web` / `pnpm relay:local web`
- **List/attach threads**: `pnpm relay threads [--all]` and `pnpm relay attach <sessionId>`; one background server
  can serve several CLI processes, and runs continue after a CLI exits
- **Choose the run mode**: `pnpm relay setup` (installed binary: `relay setup`) — fully local, or Turso session sync
  with GitHub sign-in; writes `.env` and validates by restarting the background server
- **Sign in / out**: `pnpm relay login` opens the sign-in panel (GitHub and/or local accounts) and waits for the
  handoff; `pnpm relay logout` revokes this CLI's session
- **Connect to a hosted server**: `pnpm relay connect <url>` writes `serverUrl` to `~/.relay/config.json`; `--local`
  resets to the built-in local origin
- **Uninstall the installed executable**: `relay remove [--purge]` (stops servers, removes the binary + assets; keeps
  `~/.relay` unless `--purge`)
- **Stop/status the background server**: `pnpm relay stop|status` / `pnpm relay:local stop|status` (mode-specific
  state files)
- **Manage workspaces**: `pnpm relay workspace add|list|remove [path]` or `pnpm relay:local workspace …`
- **Install the shared terminal font**: `pnpm relay fonts install|status` or `pnpm relay:local fonts …`
- **Run cloud server (foreground)**: `pnpm relay serve`
- **Run local server (foreground)**: `pnpm relay:local serve`
- **Build web app**: `pnpm web:build` (Vite → `packages/web/dist`; served by the relay commands)
- **Build web app + CLI bundle**: `pnpm build`
- **Build Linux x64 single executable**: `pnpm build:sea` (outputs `dist/relay`)

## Task Completion Checklist

After concluding that a task is complete, always run these commands in order:

1. `pnpm exec vp fmt` — auto-format all code
2. `pnpm check` — format, lint, and type-check (Oxfmt, Oxlint, tsgo via Vite+)
3. Show proof of work and get the user's explicit green light before pushing (see [Workflow](#workflow))

If any command fails, fix the issues and re-run until they pass cleanly. Do not report the task as done until they pass
cleanly. Do not push until the user has approved the proof.

### Testing

Do not add low-signal test suites to the repository. Verify changes end-to-end when possible (run the CLI/server, exercise
the API or UI). If a focused unit check is necessary, write a temporary test for that specific feature, use it to verify
the change, and remove it before finishing. There is no permanent test suite; CI runs checks and builds only.

### Type Checking

The root `tsconfig.base.json` `compilerOptions` apply to every workspace package and enable strict settings beyond
TypeScript's defaults: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`,
`noFallthroughCasesInSwitch`, `allowUnreachableCode: false`, and `allowUnusedLabels: false`. Type-checking runs through
`vp check` (tsgo), and Oxlint is the linter (configured in the root `vite.config.ts`); linting does not type-check.
Prefer real guards over `!`; use `!` only where an invariant is already guaranteed.

Code must also run under Node's native TypeScript type stripping: no enums, namespaces, parameter properties, or other
syntax that requires transformation. The CLI and the single-executable entry are bundled (for JSX).

### Environment

Relay reads a per-build env profile selected by `RELAY_ENV=dev|prod` (default: the build — `dev` for source runs, `prod`
for the installed executable). Each profile loads `.env.<profile>`; a shared `.env` supplies cross-environment defaults
and is overridden per key. Process env always wins. `scripts/run-env.ts` searches the main worktree, the current
worktree root, then the working directory (later wins), so linked worktrees pick up the main checkout's secrets; the SEA
entry searches the working directory, then `~/.relay`. Keep the two profiles on different Turso databases (for example
`relay` for `dev`, `relay-prod` for `prod`). `packages/relay/core/env-file.ts` owns the resolution.

- `pnpm relay` — cloud backend (Turso) under the `dev` profile; needs `TURSO_DB_URL`/`TURSO_DB_TOKEN`. GitHub sign-in is
  enabled by `GITHUB_APP_CLIENT_ID`/`GITHUB_APP_CLIENT_SECRET`.
- `pnpm relay:local` — local backend (SQLite); ignores Turso/GitHub credentials and auto-authenticates loopback.
- `.env.example` — template for every key; copy to `.env.dev` (source) or `~/.relay/.env.prod` (installed binary).

### Skills

Skills are reusable Markdown instructions the agent advertises and loads on demand (OpenCode/Pi-style). Put one in
`.relay/skills/<id>/SKILL.md` (or a flat `.relay/skills/<id>.md`) with frontmatter `name` and `description`; supporting
files live beside `SKILL.md` and are read through the `skill` tool's `path` argument.

- Also discovered: `~/.relay/skills`, compat `~/.claude/skills`, `~/.agents/skills`, and project `.claude/skills` /
  `.agents/skills` (ancestor walk). A later source overrides an earlier one with the same id.
- `.relay/skills.json` adds extra sources: `{ "version": 1, "sources": ["./team-skills"], "catalogs": ["https://…/"] }`.
  Catalog URLs serve an `index.json` of `{ name, version, files }`; downloads are cached under the server data dir.
- Hide a skill from the model (still loadable by id) with `metadata: { relay/autoinvoke: false }`.
- Skills are read from the original checkout, so they work inside box sessions even though clones exclude `.relay/`.

### Build & Version

- **Build web app + CLI bundle**: `pnpm build`
- **Build Linux x64 single executable**: `pnpm build:sea` (outputs `dist/relay`)
- **Show version**: `pnpm run version`
- **Bump version**: `pnpm run version:bump <patch|minor|major>`

### Releasing

Tag-based releases via GitHub Actions (`.github/workflows/release.yml`):

1. `pnpm run version:bump <patch|minor|major>`
2. Commit and push to `main` (the push needs the user's green light)
3. `git tag v<version> && git push --tags` (also green-lit by the user)
4. CI verifies checks, builds `dist/relay`, and creates the GitHub Release with the Linux x64 executable and its
   checksum

## Import Aliases

Within each package, use `#/` for intra-package imports (Node package imports, declared in each package's `package.json`):

```typescript
// Inside packages/relay/core/agent.ts
import type { Message } from "#/api/types.ts";

// Inside packages/cli/agent/app.tsx
import { Box, Text } from "#/tui/render/components.tsx";
```

> **Native-Node caveat**: `#/` specifiers are only resolved by bundlers (Vite / `vp pack`). Node's native ESM
> loader rejects `#/` (`ERR_INVALID_MODULE_SPECIFIER`), and the server runs unbundled (`node packages/server/entry.ts`).
> Files reachable at runtime by the server (or any `node` entry) must use **relative** imports for runtime bindings;
> `import type` is fine either way since it is erased. The bundled CLI and web clients can keep using `#/`.

Cross-package imports use the `@vvtxn/` prefix with subpaths:

```typescript
// Server runtime (executes the agent)
import { startServer } from "@vvtxn/server/main.ts";

// Protocol + transport (shared by CLI and web)
import { RelayClient } from "@vvtxn/client/client.ts";

// Display utilities (browser-pure)
import { entriesToUIMessages } from "@vvtxn/relay/core/display.ts";

// Shared session event reducer (browser-pure)
import { applyServerEvent } from "@vvtxn/client/session-state.ts";

// Shared Graphite/Silver design tokens (browser-pure)
import { themeToCssVariables } from "@vvtxn/relay/core/theme.ts";
```

## Code Style Guidelines

- **Language**: TypeScript with strict mode
- **Runtime**: Node.js 26+ (native TypeScript; only the CLI is bundled)
- **Formatting**: Oxfmt via Vite+ (tabs, 120 line width, double quotes)
- **Imports**: ES modules with `.ts` extensions and the `#/` package-import alias
- **Naming**: camelCase for variables/functions, PascalCase for types/classes, UPPER_CASE for constants

## Sub-package Guidelines

Each sub-package has its own AGENTS.md with package-specific details:

- `packages/relay/api/AGENTS.md` - LLM providers and API types
- `packages/relay/core/AGENTS.md` - Agent loop, runner, tools, sessions
- `packages/client/AGENTS.md` - Wire protocol and HTTP/SSE client
- `packages/server/AGENTS.md` - HTTP + SSE server hosting the agent runtime
- `packages/box/AGENTS.md` - Per-session Microsandbox microVMs and workspace manifests
- `packages/cli/agent/AGENTS.md` - CLI application and TUI components
- `packages/cli/tui/AGENTS.md` - Terminal UI framework
- `packages/local/AGENTS.md` - Linux x64 single-executable packaging
- `packages/web/AGENTS.md` - Solid + Vite web client (TanStack Query/Router + Effect)

## Git Conventions

### Commit Messages

Follow [Conventional Commits](https://www.conventionalcommits.org/) with these types:

- `feat` - New feature or behavior
- `fix` - Bug fix
- `refactor` - Code restructuring without behavior change
- `style` - Formatting only (e.g., `style: run vp fmt`)
- `style(lint)` - Lint fixes
- `docs` - Documentation or README updates
- `chore` - Maintenance tasks (e.g., `chore: version bump`)

Use scopes when relevant: `feat(agent):`, `fix(tui):`, `refactor(core):`, `feat(diffs):`, `fix(command-palette):`, etc.

Keep the subject line concise. Use the body for additional context when needed.

### Workflow

1. Commit directly on `main` with focused, clear messages — no branches and no pull requests
2. **Never push without the user's explicit green light.** Ask first, every time, even for small fixes
3. Show proof of work in the chat response when asking for the green light (never commit proof artifacts):
   - **UI changes** — screenshots, GIFs, or short videos of the rendered result
   - **Non-UI changes** — graphs, tables, benchmark numbers, command output, before/after diffs, or other verifiable
     evidence
4. Push only after the user approves, and push exactly the work they saw; if the work changes afterward, show the new
   proof and ask again

### Versioning & Releases

- Use [Semantic Versioning](https://semver.org/): `MAJOR.MINOR.PATCH`
- Tag releases with a `v` prefix: `git tag v0.5.0`
- Version bumps are separate commits: `chore: version bump`
- `packages/relay/version.ts` is the single source; `packages/cli/version.ts` and `packages/web/src/version.ts`
  re-export it, and `scripts/bump.ts` updates it
- After bumping, commit to `main`, then tag and push tags to trigger the release CI (both pushes need the user's green
  light)
