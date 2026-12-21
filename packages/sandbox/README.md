# @vvtxn/sandbox

Declarative local sandboxes: pinned, content-addressed pack layers composed into
Microsandbox (libkrun) microVMs, with an Effect v4 runtime and an Alchemy v2
provider for box definitions.

The package is a Relay workspace package (`@vvtxn/sandbox`). Relay wires its own
workspace, credential, and tool policy in `packages/server`.

## Concepts

- **`SandboxDefinition`** — pure declaration: `name`, pinned `base` image key,
  ordered `packs`, initial `resources`, `env`, and logical `mounts`.
- **Derivation** — `imageHash(definition)` selects the content-addressed rootfs
  image (`base + packs`); `definitionHash(definition)` covers the full
  declaration. Identical declarations always resolve to the same image tag.
- **Packs** — immutable rootfs layers built from pinned inputs:
  - Debian packages resolved from a pinned snapshot `Packages.xz` (dependency
    closure computed locally; `.deb` data archives extracted without root).
  - Pinned archives (Node, pnpm native binary, gh, Playwright/Chromium archives).
  - Small generated files and symlinks.
  All inputs are verified by SHA-256 before use. Layers are deterministic
  (`tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner`).
- **OCI composition** — pack layers are appended to the pinned base image's
  OCI config and manifest; the resulting OCI layout is loaded into Microsandbox
  through `Image.load`. No Docker, Podman, or container engine is required; the
  only build-time host tools are `tar`, `xz` (via tar), and `unzip`.

## Runtime

`createSandboxManager` owns pooling, exclusive leases, live resize, idle
stop/pause, queueing, capacity budgets, manifests, and GC. Definitions start tiny
(`1 vCPU / 512 MiB / 2 GiB` sparse disk) and the agent can resize live up to the
configured ceiling; spare hotplug memory is backed only when touched.

```ts
import { Effect } from "effect";
import { defineBox, RESOURCE_PRESETS, SandboxImages } from "@vvtxn/sandbox";
import { createSandboxManager } from "@vvtxn/sandbox/manager.ts";

const definition = defineBox({
  name: "dev",
  base: "debian-bookworm-slim",
  packs: ["core", "node", "gdb", "browser", "git-askpass"],
  resources: RESOURCE_PRESETS.tiny,
  env: { HOME: "/root", LANG: "C.UTF-8" },
  mounts: [
    { source: "workspace", target: "/workspace" },
    { source: "cache", target: "/relay-cache" },
  ],
});

const images = new SandboxImages({ storeDir: "/path/to/store" });
const manager = createSandboxManager({
  // dataDir, cacheDir, storeDir, budgets, idle policy, secrets ...
  ensureImage: (def) =>
    Effect.tryPromise({ try: () => images.ensureImage(def), catch: (e) => e as never }),
});
```

`Runtime` is a seam (`src/types.ts`); `MicrosandboxRuntime` is the current
adapter. Artifacts live in a shared store: packs are built once, images are
composed per definition hash, and image builds are skipped when Microsandbox
already caches the tag.

## Alchemy

`@vvtxn/sandbox/alchemy` declares a `Sandbox.Box` resource with a local
provider. Reconcile ensures packs/images exist and records derivation attributes;
diff replaces on image change and updates on definition-only change. Runtime
leases and scheduling are intentionally not Alchemy resources — they are
ephemeral execution state owned by the Effect manager.

```ts
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import { Box, sandboxProviders } from "@vvtxn/sandbox/alchemy";

export default Alchemy.Stack(
  "Sandbox",
  {
    providers: sandboxProviders({ storeDir: ".sandbox-store" }),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const dev = yield* Box("Dev", {
      name: "dev",
      base: "debian-bookworm-slim",
      packs: ["core", "node", "gdb", "browser", "git-askpass"],
      resources: { cpus: 1, memoryMiB: 512, rootDiskMiB: 2048 },
    });
    return { image: dev.image };
  }),
);
```

## Development

Run from the Relay repo root:

```sh
pnpm exec vp fmt
pnpm check
```
