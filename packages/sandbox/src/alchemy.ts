import { Resource } from "alchemy";
import * as Provider from "alchemy/Provider";
import { isResolved } from "alchemy/Diff";
import * as Effect from "effect/Effect";
import {
	defineBox,
	definitionHash,
	imageHash,
	imageTagFor,
	type SandboxDefinition,
	type SandboxMount,
	type SandboxResources,
} from "./definition.ts";
import { SandboxError, toSandboxError } from "./errors.ts";
import { SandboxImages } from "./images.ts";

/** Declarative box inputs. Pure data; the same props always select the same artifact. */
export interface BoxProps {
	name: string;
	base: string;
	packs?: readonly string[];
	resources?: SandboxResources;
	env?: Readonly<Record<string, string>>;
	mounts?: readonly SandboxMount[];
}

/** Resolved derivation attributes persisted in Alchemy state. */
export interface BoxAttributes {
	definitionHash: string;
	imageHash: string;
	image: string;
	packs: readonly string[];
	resources: SandboxResources;
}

export type Box = Resource<"Sandbox.Box", BoxProps, BoxAttributes>;

/** Alchemy resource constructor: `yield* Box("Dev", { base, packs, resources })`. */
export const Box = Resource<Box>("Sandbox.Box");

function normalize(props: BoxProps): SandboxDefinition {
	return defineBox({
		name: props.name,
		base: props.base,
		...(props.packs ? { packs: props.packs } : {}),
		...(props.resources ? { resources: props.resources } : {}),
		...(props.env ? { env: props.env } : {}),
		...(props.mounts ? { mounts: props.mounts } : {}),
	});
}

function attributesFor(definition: SandboxDefinition, image: string): BoxAttributes {
	return {
		definitionHash: definitionHash(definition),
		imageHash: imageHash(definition),
		image,
		packs: [...definition.packs],
		resources: { ...definition.resources },
	};
}

export interface SandboxProviderOptions {
	/** Root of the pinned pack/artifact store. */
	storeDir: string;
	log?: (message: string) => void;
}

/**
 * Alchemy provider for declarative `Sandbox.Box` resources. Reconcile builds
 * and registers the derived image for the box definition. Runtime leases and
 * scheduling stay in the Effect manager, never in Alchemy state.
 */
export function sandboxProviders(options: SandboxProviderOptions) {
	const images = new SandboxImages({
		storeDir: options.storeDir,
		...(options.log ? { log: options.log } : {}),
	});
	return Provider.succeed(Box, {
		diff: ({ news, olds }) => {
			if (!isResolved(news)) return Effect.undefined;
			const next = normalize(news);
			const previous = normalize(olds);
			if (imageHash(next) !== imageHash(previous)) {
				return Effect.succeed({ action: "replace" as const });
			}
			if (definitionHash(next) !== definitionHash(previous)) {
				return Effect.succeed({ action: "update" as const });
			}
			return Effect.succeed({ action: "noop" as const });
		},
		reconcile: ({ news }) =>
			Effect.gen(function* () {
				const definition = normalize(news);
				const image = yield* Effect.tryPromise({
					try: () => images.ensureImage(definition),
					catch: (error) => toSandboxError(error, `Could not build sandbox image for ${definition.name}`),
				});
				return attributesFor(definition, image);
			}),
		delete: () =>
			Effect.sync(() => {
				// Artifacts are content-addressed and shared; retain them in the store.
			}),
		read: ({ output }) => Effect.succeed(output),
		list: () => Effect.succeed([]),
	});
}

/** Convenience: derive the image reference without building it. */
export function boxImageTag(props: BoxProps): string {
	return imageTagFor(normalize(props));
}

export function boxDefinition(props: BoxProps): SandboxDefinition {
	return normalize(props);
}

export { SandboxError };
