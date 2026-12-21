# AGENTS.md - Sandbox

Declarative local sandboxes: pinned, content-addressed pack layers composed into Microsandbox (libkrun) microVMs, with
an Effect runtime and Alchemy resources for definitions.

## Layout

```
sandbox/
├── mod.ts              # public exports
├── definition.ts       # SandboxDefinition, resources, env/mount declarations, hashes
├── canonical.ts        # deterministic JSON + SHA-256 helpers
├── types.ts            # manager/runtime SPI contracts
├── manager.ts          # pooling, leases, budgets, queue, resize, idle stop/pause, GC
├── manifest.ts         # versioned per-box manifest file store
├── paths.ts            # ids, data-dir lock, runtime names
├── images.ts           # derived image orchestration over the pack store
├── packs/spec.ts       # pinned base image + pack inputs (Debian snapshot, archives)
├── packs/builder.ts    # verified fetch, deterministic layers, OCI composition
├── runtime/microsandbox.ts # the only native Microsandbox SDK import (lazy)
├── service.ts          # Effect Context.Service + Layer
└── alchemy.ts          # optional Alchemy `Box` resource/provider
```

## Rules

- Definitions are pure data. Runtime leases, pool state, and resize state never live in a definition or Alchemy state.
- Pack inputs must stay pinned by digest/SHA-256; bump `PACK_BUILDER_VERSION` when layer construction changes.
- Debian package extraction must fold merged-usr paths (`bin`, `sbin`, `lib`, `lib64`) into `usr/` so pack layers do
  not mask the base image's symlinks.
- The server is the only writer. Manifests are self-describing; no second registry database.
- Capacity is reserved atomically before runtime calls; failed starts/resizes must release the reservation.
- Keep `MicrosandboxRuntime` lazily loaded so a missing native package/KVM never prevents Relay from starting.
- Server runtime reachable code uses relative imports, not `#/` (native Node type stripping).

## Commands

Run from the Relay repo root:

```bash
pnpm exec vp fmt
pnpm check
pnpm build        # includes build-sea's Microsandbox runtime packaging when building the SEA
```
