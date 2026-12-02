import type { Effect } from "effect";
import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ImagePart, Message } from "#/api/types.ts";
import { storeEffect, type StoreError } from "../effect.ts";
import type { LlmModelSelection } from "../llm-presets.ts";
import { normalizeEntry } from "./normalize.ts";
import { sessionDir, sessionFilePath } from "./paths.ts";
import {
	CURRENT_VERSION,
	type Entry,
	type MessageEntry,
	type Session,
	type SessionHeader,
	type SessionSummary,
	type ToolResultEntry,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type NewEntry = Omit<MessageEntry, "id" | "timestamp"> | Omit<ToolResultEntry, "id" | "timestamp">;

function newId(): string {
	return crypto.randomUUID().replace(/-/g, "").slice(0, 8);
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

async function readSession(path: string): Promise<Session> {
	const text = await readFile(path, "utf8");
	const lines = text.split("\n").filter((l) => l.trim() !== "");
	const headerLine = lines[0];
	if (!headerLine) throw new Error(`Session file has no header: ${path}`);
	const header = JSON.parse(headerLine) as SessionHeader;
	const entries = lines.slice(1).map((l) => normalizeEntry(JSON.parse(l) as Entry));
	return { header, entries };
}

// ---------------------------------------------------------------------------
// Entry → Message conversion
// ---------------------------------------------------------------------------

function entryToMessage(entry: Entry, images?: ReadonlyMap<string, ImagePart>): Message | null {
	switch (entry.type) {
		case "message": {
			const attached: ImagePart[] = [];
			const notes: string[] = [];
			for (const attachment of entry.attachments ?? []) {
				const image = images?.get(attachment.id);
				if (image) {
					attached.push(image);
				} else if (attachment.mime.startsWith("image/")) {
					notes.push(`[Attached image not sent: ${attachment.name}]`);
				} else {
					notes.push(
						`[Attached ${attachment.mime.startsWith("video/") ? "video" : "file"}: ${attachment.name}]`,
					);
				}
			}
			const content =
				notes.length > 0 ? [entry.content ?? "", ...notes].filter(Boolean).join("\n\n") : entry.content;
			return {
				role: entry.role,
				content,
				...(entry.toolCalls?.length && { toolCalls: entry.toolCalls }),
				...(attached.length > 0 && { images: attached }),
			};
		}
		case "tool_result":
			return {
				role: "tool",
				toolCallId: entry.toolCallId,
				name: entry.toolName,
				content: entry.content,
			};
		case "model_change":
			return null;
	}
}

/** Convert session entries into the Message[] format expected by the LLM provider. */
export function entriesToMessages(entries: Entry[], images?: ReadonlyMap<string, ImagePart>): Message[] {
	const messages: Message[] = [];
	for (const entry of entries) {
		const message = entryToMessage(entry, images);
		if (message) messages.push(message);
	}
	return messages;
}

export { stripAttachedContext } from "../display.ts";

// ---------------------------------------------------------------------------
// SessionManager
// ---------------------------------------------------------------------------

export class SessionManager {
	private session: Session;
	private path: string | null;
	private needsFlush: boolean;
	private headerDirty = false;
	private appendQueue = Promise.resolve();

	private constructor(session: Session, path: string | null, needsFlush = false) {
		this.session = session;
		this.path = path;
		this.needsFlush = needsFlush;
	}

	/** Start a new persistent session. File is created lazily on first append. */
	static create(cwd: string, ownerId?: string): SessionManager {
		const id = newId();
		const path = sessionFilePath(cwd, id, ownerId);

		const header: SessionHeader = {
			type: "session",
			version: CURRENT_VERSION,
			id,
			timestamp: new Date().toISOString(),
			cwd,
		};

		SessionManager.cleanup(cwd, 10, ownerId).catch(() => {});
		return new SessionManager({ header, entries: [] }, path, true);
	}

	/** Load and continue the most recent session for this cwd. */
	static async continueRecent(cwd: string, ownerId?: string): Promise<SessionManager | null> {
		const files = await SessionManager.list(cwd, ownerId);
		if (files.length === 0) return null;
		const first = files[0];
		return first ? SessionManager.open(first) : null;
	}

	/** Load a specific session file. */
	static async open(path: string): Promise<SessionManager> {
		const session = await readSession(path);
		return new SessionManager(session, path);
	}

	/** List all session files for this cwd, most recently active first. */
	static async list(cwd: string, ownerId?: string): Promise<string[]> {
		const dir = sessionDir(cwd, ownerId);
		const files: { path: string; mtime: number }[] = [];

		try {
			for (const entry of await readdir(dir, { withFileTypes: true })) {
				if (entry.isFile() && entry.name.endsWith(".jsonl")) {
					try {
						const path = join(dir, entry.name);
						const info = await stat(path);
						files.push({ path, mtime: info.mtime?.getTime() ?? 0 });
					} catch {
						// Skip files that vanish between readDir and stat
					}
				}
			}
		} catch {
			return [];
		}

		return files.sort((a, b) => b.mtime - a.mtime).map((f) => f.path);
	}

	/** Delete old sessions beyond the `keep` most recent. Returns count deleted. */
	static async cleanup(cwd: string, keep = 10, ownerId?: string): Promise<number> {
		const files = await SessionManager.list(cwd, ownerId);
		const toDelete = files.slice(keep);
		await Promise.all(toDelete.map((f) => rm(f, { force: true })));
		return toDelete.length;
	}

	/** List session summaries (id, timestamp, first user message) for this cwd. */
	static async listSummaries(cwd: string, ownerId?: string): Promise<SessionSummary[]> {
		const files = await SessionManager.list(cwd, ownerId);
		const summaries: SessionSummary[] = [];

		for (const filePath of files) {
			try {
				const stream = createReadStream(filePath);
				const lines: string[] = [];
				let buf = "";

				// Read only enough to get header + first user message (typically lines 1-2)
				try {
					for await (const chunk of stream) {
						buf += new TextDecoder().decode(chunk as Uint8Array);
						const parts = buf.split("\n");
						for (let i = 0; i < parts.length - 1; i++) {
							const part = parts[i];
							if (part?.trim()) lines.push(part);
						}
						buf = parts[parts.length - 1] ?? "";

						// Header + first entry is enough in most cases
						if (lines.length >= 2) break;
					}
				} finally {
					stream.destroy();
				}
				if (buf.trim()) lines.push(buf);
				if (lines.length === 0) continue;

				const headerLine = lines[0];
				if (!headerLine) continue;
				const header = JSON.parse(headerLine) as SessionHeader;
				let firstUserMessage: string | null = null;

				for (let i = 1; i < lines.length; i++) {
					const line = lines[i];
					if (!line) continue;
					const entry = JSON.parse(line) as Entry;
					if (entry.type === "message" && entry.role === "user" && typeof entry.content === "string") {
						firstUserMessage = entry.content;
						break;
					}
				}

				summaries.push({ id: header.id, reference: filePath, timestamp: header.timestamp, firstUserMessage });
			} catch {
				// Skip corrupt files
			}
		}

		return summaries;
	}

	getEntries(): Entry[] {
		return this.session.entries;
	}

	getHeader(): SessionHeader {
		return this.session.header;
	}

	getFilePath(): string | null {
		return this.path;
	}

	/** Get the current token count from the session header. */
	getTokens(): number {
		return this.session.header.tokens ?? 0;
	}

	/** Update the token count in the session header (persisted on next append or flush). */
	setTokens(tokens: number): void {
		this.session.header.tokens = tokens;
		this.headerDirty = true;
	}

	/** Get the current total cost from the session header. */
	getCost(): number {
		return this.session.header.cost ?? 0;
	}

	/** Update the total cost in the session header (persisted on next append or flush). */
	setCost(cost: number): void {
		this.session.header.cost = cost;
		this.headerDirty = true;
	}

	getModel(): LlmModelSelection | null {
		return this.session.header.model ?? null;
	}

	setModel(model: LlmModelSelection | null): void {
		if (model) this.session.header.model = model;
		else delete this.session.header.model;
		this.headerDirty = true;
	}

	/** Flush a dirty header by rewriting the session file. */
	private async flushHeader(): Promise<void> {
		if (!this.path || !this.headerDirty) return;
		const content = await readFile(this.path, "utf8");
		const lines = content.split("\n");
		lines[0] = JSON.stringify(this.session.header);
		await writeFile(this.path, lines.join("\n"));
		this.headerDirty = false;
	}

	/** Append a new entry to the session. Creates the file on first call. */
	append(entry: NewEntry): Effect.Effect<string, StoreError> {
		return storeEffect(() => this.appendQueued(entry));
	}

	private async appendQueued(entry: NewEntry): Promise<string> {
		let id = "";
		const operation = this.appendQueue.then(async () => {
			id = newId();
			const full = { ...entry, id, timestamp: new Date().toISOString() } as Entry;
			if (this.path) {
				if (this.needsFlush) {
					await mkdir(dirname(this.path), { recursive: true });
					await writeFile(this.path, JSON.stringify(this.session.header) + "\n");
					this.needsFlush = false;
					this.headerDirty = false;
				} else if (this.headerDirty) await this.flushHeader();
				await writeFile(this.path, JSON.stringify(full) + "\n", { flag: "a" });
			}
			this.session.entries.push(full);
		});
		this.appendQueue = operation.catch(() => {});
		await operation;
		return id;
	}

	/** Flush the header to disk. Call on session switch, quit, or idle. */
	flush(): Effect.Effect<void, StoreError> {
		return storeEffect(() => this.flushQueued());
	}

	private async flushQueued(): Promise<void> {
		await this.appendQueue;
		await this.flushHeader();
	}
}
