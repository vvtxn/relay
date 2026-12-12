# AGENTS.md - Local Executable

Builds the Linux x64 single executable (`dist/relay`). The package is packaging-only: it does not reimplement the
server, CLI, or database.

## Layout

```
local/
├── main.ts         # SEA entry: extract assets, apply local defaults, import the CLI
├── vite.config.ts  # bundles the CLI/server/TUI and asks Vite+ Pack for a SEA
└── .sea-assets.json # generated build manifest (gitignored)
```

## How it works

- `scripts/build-sea.ts` builds the web app, copies the native runtime tree (libSQL and Microsandbox) into a temporary
  directory, writes an asset manifest, and runs `vp -C packages/local pack`. Vite+ Pack's `exe` mode bundles everything
  into one SEA.
- The JS bundle is minified (`pack.minify`): the executable carries the whole server/CLI graph, and nothing reads the
  bundle text at runtime, so readability buys nothing there.
- Assets are keyed `web/…`, `fonts/…`, and `runtime/…`. On first launch `main.ts` extracts them under
  `~/.relay/runtime/<version>/`.
- Native addons cannot be loaded from SEA assets. `runtime/` contains the JS packages plus the linux-x64 addons
  (`@libsql/linux-x64-gnu`, `@superradcompany/microsandbox-linux-x64-gnu`); `RELAY_DB_MODULE` points `createRequire` at
  the extracted runtime and `RELAY_RUNTIME_ROOT` is the directory the box runtime imports from.
- `RELAY_STATIC_DIR` points at the extracted web build; `RELAY_FONT_DIR` points at the extracted fonts.
- The binary defaults to local mode; `RELAY_FLAVOR=cloud` in the environment or `.env.prod` runs the same executable
  against Turso and GitHub. It reads the `prod` profile by default (`RELAY_ENV` overrides), loading `.env.prod` from the
  working directory, then `~/.relay`.
- The binary re-executes itself with `serve` for the background server, so source entry paths are never used in SEA.

## Rules

- Keep the package packaging-only. Server/auth/database behavior belongs in `packages/server`, `packages/relay`, etc.
- Never statically import native packages (`@libsql/client`, `microsandbox`) anywhere the bundler can see them; they load
  from the extracted runtime at runtime.
- Keep new runtime dependencies in the asset tree (the build script copies the dependency closure and the target
  platform's optional native packages).
- The target is Linux x64 only for now. macOS/Windows would need their own native platform packages and SEA job.
- Run `pnpm build:sea` after changes.

## Commands

```bash
pnpm build:sea
```

## Task Completion Checklist

After concluding that a task is complete:

1. `pnpm build:sea` — verify the single executable still builds
2. Show proof of work (build output, checksums, or a run of `dist/relay`) and get the user's explicit green light before
   pushing (see root `AGENTS.md` Workflow)
