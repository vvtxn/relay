import { rmSync } from "node:fs";
import { imageTagFor, type SandboxImageDefinition } from "./definition.ts";
import { toSandboxError } from "./errors.ts";
import { PackBuilder } from "./packs/builder.ts";

type MicrosandboxImageModule = (typeof import("microsandbox"))["Image"];

export interface SandboxImagesOptions {
	storeDir: string;
	log?: (message: string) => void;
}

/**
 * Owns derived image builds and registration with the Microsandbox image
 * cache. Pack layers are cached independently; each definition composes into
 * one OCI image tagged by its derivation hash. No container engine is used.
 */
export class SandboxImages {
	readonly builder: PackBuilder;
	private readonly inflight = new Map<string, Promise<string>>();

	constructor(options: SandboxImagesOptions) {
		this.builder = new PackBuilder({ storeDir: options.storeDir, ...(options.log ? { log: options.log } : {}) });
	}

	private async imageClass(): Promise<MicrosandboxImageModule> {
		const ms = await import("microsandbox");
		return ms.Image;
	}

	/** True when Microsandbox already has this derived image reference cached. */
	async hasImage(tag: string): Promise<boolean> {
		try {
			const Image = await this.imageClass();
			const images = await Image.list();
			return images.some((image) => image.reference === tag || image.reference.endsWith(`/${tag}`));
		} catch {
			return false;
		}
	}

	/**
	 * Ensure the packs and derived image for a definition exist and are loaded
	 * into Microsandbox. Returns the image reference to pass to the runtime.
	 */
	async ensureImage(definition: SandboxImageDefinition): Promise<string> {
		const tag = imageTagFor(definition);
		const existing = this.inflight.get(tag);
		if (existing) return await existing;
		const promise = this.ensureImageInternal(definition, tag).finally(() => {
			this.inflight.delete(tag);
		});
		this.inflight.set(tag, promise);
		return await promise;
	}

	private async ensureImageInternal(definition: SandboxImageDefinition, tag: string): Promise<string> {
		if (await this.hasImage(tag)) return tag;
		const archive = await this.builder.composeOciArchive(definition, tag);
		try {
			const Image = await this.imageClass();
			await Image.load(archive.archivePath, { tag });
			return tag;
		} catch (error) {
			throw toSandboxError(error, `Could not load sandbox image ${tag}`);
		} finally {
			rmSync(archive.archivePath, { force: true });
		}
	}
}
