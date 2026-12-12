/**
 * Skills: reusable instruction bundles discovered from the filesystem (and
 * optionally HTTP catalogs), advertised to the model by a compact list and
 * loaded on demand through the `skill` tool.
 *
 * A skill is either a root-level Markdown file (`<source>/<id>.md`) or a
 * directory containing `SKILL.md` (`<source>/<id>/SKILL.md`), with supporting
 * files beside it. The path-derived id is the identity; frontmatter supplies
 * the display name, the advertisement description, and the autoinvoke flag.
 */

import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { homeDir, relayDir } from "./paths.ts";

const SKILLS_DIR = "skills";
const SKILLS_CONFIG = join(".relay", "skills.json");
const SKILL_FILE = "SKILL.md";
/** Deepest grouping directory scanned below a source root. */
const MAX_SCAN_DEPTH = 6;
/** Deepest directory scanned for a skill's supporting files. */
const MAX_FILE_DEPTH = 4;
const MAX_FILES = 100;
const CATALOG_TIMEOUT_MS = 10_000;
export const MAX_BODY_CHARS = 20_000;

export interface Skill {
	/** Path-derived, case-sensitive identity used by the `skill` tool. */
	id: string;
	/** Display name from frontmatter, falling back to the id. */
	name: string;
	/** Advertisement summary; empty skills are not shown to the model. */
	description: string;
	/** Directory supporting `path` arguments are resolved against. */
	baseDir: string;
	/** The Markdown file the instructions came from. */
	entryFile: string;
	/** Instructions without frontmatter. */
	body: string;
	/** False hides the skill from the advertised list (it stays loadable by id). */
	autoinvoke: boolean;
	/** Supporting files relative to `baseDir`, slash-separated. */
	files: string[];
}

export interface DiscoverSkillsOptions {
	/** Catalog cache root; defaults to `~/.relay/skills-cache`. */
	cacheDir?: string;
}

export interface SkillsConfig {
	sources: string[];
	catalogs: string[];
}

/**
 * Discovers skills for a project. Sources are applied in increasing precedence
 * (later definitions with the same id win):
 *
 * 1. `~/.claude/skills`, `~/.agents/skills`, `~/.relay/skills`
 * 2. Project `.claude/skills` and `.agents/skills`, farthest ancestor first
 * 3. Project `.relay/skills`, farthest ancestor first
 * 4. Extra sources from `.relay/skills.json` (local dirs, then catalog URLs)
 */
export async function discoverSkills(projectRoot: string, options: DiscoverSkillsOptions = {}): Promise<Skill[]> {
	const root = projectRoot;
	const home = homeDir();
	const skills = new Map<string, Skill>();
	const add = (skill: Skill) => {
		skills.set(skill.id, skill);
	};

	const sources: string[] = [];
	if (home) {
		sources.push(
			join(home, ".claude", SKILLS_DIR),
			join(home, ".agents", SKILLS_DIR),
			join(home, ".relay", SKILLS_DIR),
		);
	}
	const ancestors = ancestorDirs(root);
	for (const dir of ancestors) {
		sources.push(join(dir, ".claude", SKILLS_DIR), join(dir, ".agents", SKILLS_DIR));
	}
	for (const dir of ancestors) {
		sources.push(join(dir, ".relay", SKILLS_DIR));
	}
	for (const source of sources) {
		await scanSource(source, add);
	}

	const config = await readSkillsConfig(root);
	for (const source of config.sources) {
		await scanSource(resolveConfiguredSource(source, root, home), add);
	}
	const cacheDir = options.cacheDir ?? join(relayDir(), "skills-cache");
	await Promise.all(
		config.catalogs.map(async (catalog) => {
			try {
				for (const skill of await fetchCatalog(catalog, cacheDir)) add(skill);
			} catch {
				// A broken catalog must not break the run or hide local skills.
			}
		}),
	);

	return [...skills.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Renders the compact skills block appended to the system prompt: one line per
 * discoverable skill. Full instructions stay out of context until the model
 * calls the `skill` tool.
 */
export function skillsAdvertisement(skills: Skill[]): string {
	const advertised = skills.filter((skill) => skill.autoinvoke && skill.description.trim().length > 0);
	if (advertised.length === 0) return "";

	const lines = advertised.map((skill) => `- \`${skill.id}\` — ${skill.name}: ${skill.description.trim()}`);
	return [
		"## Skills",
		"",
		"When a task matches one of these, load its instructions with the `skill` tool by passing the exact id. The lines below are summaries, not the instructions.",
		"",
		...lines,
	].join("\n");
}

// ---------------------------------------------------------------------------
// Sources and config
// ---------------------------------------------------------------------------

function ancestorDirs(dir: string): string[] {
	const result: string[] = [];
	let current = dir;
	while (true) {
		result.unshift(current);
		const parent = dirname(current);
		if (parent === current) return result;
		current = parent;
	}
}

function resolveConfiguredSource(source: string, projectRoot: string, home: string | undefined): string {
	if (source === "~") return home ?? source;
	if (source.startsWith("~/")) return join(home ?? "", source.slice(2));
	return isAbsolute(source) ? source : join(projectRoot, source);
}

/** Reads `<project>/.relay/skills.json`; an absent file is not an error. */
export async function readSkillsConfig(projectRoot: string): Promise<SkillsConfig> {
	const path = join(projectRoot, SKILLS_CONFIG);
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { sources: [], catalogs: [] };
		throw new Error(`Could not read ${path}: ${error instanceof Error ? error.message : String(error)}`);
	}

	let raw: unknown;
	try {
		raw = JSON.parse(text) as unknown;
	} catch (error) {
		throw new Error(`Could not parse ${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
	return parseSkillsConfig(raw, path);
}

export function parseSkillsConfig(raw: unknown, path = ".relay/skills.json"): SkillsConfig {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new Error(`${path} must contain an object`);
	}
	const value = raw as Record<string, unknown>;
	if (value.version !== undefined && value.version !== 1) {
		throw new Error(`Unsupported ${path} version: ${JSON.stringify(value.version)}`);
	}
	const known = new Set(["version", "sources", "catalogs"]);
	for (const key of Object.keys(value)) {
		if (!known.has(key)) throw new Error(`Unknown ${path} field: ${key}`);
	}
	return {
		sources: stringList(value.sources, `${path}: sources`),
		catalogs: stringList(value.catalogs, `${path}: catalogs`),
	};
}

function stringList(value: unknown, field: string): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || entry.trim().length === 0)) {
		throw new Error(`${field} must be an array of non-empty strings`);
	}
	return value as string[];
}

// ---------------------------------------------------------------------------
// Filesystem discovery
// ---------------------------------------------------------------------------

type AddSkill = (skill: Skill) => void;

async function scanSource(source: string, add: AddSkill): Promise<void> {
	let entries;
	try {
		entries = await readdir(source, { withFileTypes: true });
	} catch {
		// Missing or unreadable source: nothing to contribute.
		return;
	}
	entries.sort((a, b) => a.name.localeCompare(b.name));

	for (const entry of entries) {
		if (isHidden(entry.name)) continue;
		if (entry.isFile() && entry.name.endsWith(".md")) {
			const skill = await readSkillFile(join(source, entry.name), source, entry.name.slice(0, -3), false);
			if (skill) add(skill);
		} else if (entry.isDirectory() && entry.name !== "node_modules") {
			await scanSkillDir(join(source, entry.name), 0, add);
		}
	}
}

async function scanSkillDir(dir: string, depth: number, add: AddSkill): Promise<void> {
	if (depth > MAX_SCAN_DEPTH) return;

	if (await isFile(join(dir, SKILL_FILE))) {
		const skill = await readSkillFile(join(dir, SKILL_FILE), dir, basename(dir), true);
		if (skill) add(skill);
		// A directory containing SKILL.md is one skill; do not look inside it.
		return;
	}

	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return;
	}
	entries.sort((a, b) => a.name.localeCompare(b.name));
	for (const entry of entries) {
		if (!entry.isDirectory() || isHidden(entry.name) || entry.name === "node_modules") continue;
		await scanSkillDir(join(dir, entry.name), depth + 1, add);
	}
}

async function readSkillFile(file: string, baseDir: string, id: string, withFiles: boolean): Promise<Skill | null> {
	let text: string;
	try {
		text = await readFile(file, "utf8");
	} catch {
		return null;
	}
	const { data, body } = splitFrontmatter(text);
	const name = textField(data.name) ?? id;
	const description = textField(data.description) ?? "";
	const files = withFiles ? await listSupportingFiles(baseDir, file) : [];
	return {
		id,
		name,
		description,
		baseDir,
		entryFile: file,
		body: body.trim(),
		autoinvoke: autoinvokeFrom(data),
		files,
	};
}

async function listSupportingFiles(baseDir: string, entryFile: string): Promise<string[]> {
	const files: string[] = [];
	const entryRel = relative(baseDir, entryFile).split(sep).join("/");

	async function walk(dir: string, depth: number) {
		if (files.length >= MAX_FILES || depth > MAX_FILE_DEPTH) return;
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (files.length >= MAX_FILES) return;
			if (isHidden(entry.name) || entry.name === "node_modules") continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				await walk(full, depth + 1);
			} else if (entry.isFile()) {
				const rel = relative(baseDir, full).split(sep).join("/");
				if (rel !== entryRel) files.push(rel);
			}
		}
	}

	await walk(baseDir, 0);
	return files;
}

function isHidden(name: string): boolean {
	return name.startsWith(".") && name !== ".well-known";
}

async function isFile(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isFile();
	} catch {
		return false;
	}
}

// ---------------------------------------------------------------------------
// Frontmatter
// ---------------------------------------------------------------------------

/** Splits leading `---` frontmatter from the Markdown body. */
export function splitFrontmatter(text: string): { data: Record<string, unknown>; body: string } {
	const match = /^---\r?\n/.exec(text);
	if (!match) return { data: {}, body: text };

	const rest = text.slice(match[0].length);
	const lines: string[] = [];
	let offset = 0;
	while (offset <= rest.length) {
		const newline = rest.indexOf("\n", offset);
		const line = (newline === -1 ? rest.slice(offset) : rest.slice(offset, newline)).replace(/\r$/, "");
		if (line.trim() === "---") {
			const bodyStart = newline === -1 ? rest.length : newline + 1;
			return { data: parseFrontmatterLines(lines), body: rest.slice(bodyStart) };
		}
		lines.push(line);
		if (newline === -1) break;
		offset = newline + 1;
	}
	return { data: {}, body: text };
}

/** A deliberately small YAML subset: scalars plus one level of nesting (`metadata`). */
function parseFrontmatterLines(lines: string[]): Record<string, unknown> {
	const data: Record<string, unknown> = {};
	let nested: Record<string, unknown> | null = null;

	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const match = /^\s*([A-Za-z0-9_./-]+)\s*:\s*(.*)$/.exec(line);
		if (!match) continue;
		const key = match[1];
		if (!key) continue;
		const value = (match[2] ?? "").trim();
		const indented = line.startsWith(" ") || line.startsWith("\t");

		if (indented && nested) {
			nested[key] = parseScalar(value);
			continue;
		}
		if (!value) {
			nested = {};
			data[key] = nested;
			continue;
		}
		nested = null;
		data[key] = parseScalar(value);
	}
	return data;
}

function parseScalar(raw: string): string | boolean {
	if (raw === "true") return true;
	if (raw === "false") return false;
	if (raw.length >= 2) {
		const first = raw[0];
		const last = raw[raw.length - 1];
		if ((first === '"' && last === '"') || (first === "'" && last === "'")) return raw.slice(1, -1);
	}
	return raw;
}

function textField(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * `metadata.relay/autoinvoke` wins, then OpenCode's `metadata.opencode/autoinvoke`,
 * then the portability field `disable-model-invocation`.
 */
function autoinvokeFrom(data: Record<string, unknown>): boolean {
	const metadata = isRecord(data.metadata) ? data.metadata : {};
	const relay = metadata["relay/autoinvoke"];
	if (relay !== undefined) return !isFalse(relay);
	const opencode = metadata["opencode/autoinvoke"];
	if (opencode !== undefined) return !isFalse(opencode);
	const disable = data["disable-model-invocation"];
	if (disable !== undefined) return !isTrue(disable);
	return true;
}

function isFalse(value: unknown): boolean {
	return value === false || value === "false";
}

function isTrue(value: unknown): boolean {
	return value === true || value === "true";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// HTTP catalogs
// ---------------------------------------------------------------------------

interface CatalogEntry {
	name: string;
	version?: string;
	files: string[];
}

/**
 * Fetches `<base>/index.json` and materializes each skill under the cache
 * directory, re-downloading only when its `version` changes.
 */
async function fetchCatalog(catalogUrl: string, cacheDir: string): Promise<Skill[]> {
	let base: URL;
	try {
		base = new URL(catalogUrl);
	} catch {
		return [];
	}
	if (base.protocol !== "http:" && base.protocol !== "https:") return [];
	if (!base.pathname.endsWith("/")) base.pathname += "/";

	const indexUrl = new URL("index.json", base);
	const response = await fetch(indexUrl, { signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS) });
	if (!response.ok) throw new Error(`Skill catalog ${indexUrl.href} returned ${response.status}`);
	const index = (await response.json()) as unknown;
	const entries = isRecord(index) && Array.isArray(index.skills) ? index.skills : [];

	const skills: Skill[] = [];
	for (const raw of entries) {
		const entry = parseCatalogEntry(raw);
		if (!entry) continue;
		try {
			const skill = await loadCatalogSkill(base, entry, cacheDir);
			if (skill) skills.push(skill);
		} catch {
			// One bad entry does not hide the rest of the catalog.
		}
	}
	return skills;
}

function parseCatalogEntry(raw: unknown): CatalogEntry | null {
	if (!isRecord(raw)) return null;
	const name = typeof raw.name === "string" ? raw.name.trim() : "";
	if (!isSafeId(name)) return null;
	if (!Array.isArray(raw.files) || raw.files.length === 0) return null;
	const files = raw.files.filter((file): file is string => typeof file === "string").map(safeRelativePath);
	if (files.some((file) => file === null)) return null;
	return {
		name,
		...(typeof raw.version === "string" ? { version: raw.version } : {}),
		files: files as string[],
	};
}

async function loadCatalogSkill(base: URL, entry: CatalogEntry, cacheDir: string): Promise<Skill | null> {
	const key = createHash("sha256").update(base.href).digest("hex").slice(0, 16);
	const dir = join(cacheDir, key, entry.name);
	const stamp = entry.version ?? entry.files.join("|");
	const stampFile = join(dir, ".version");

	const current = await readFile(stampFile, "utf8").catch(() => null);
	if (current !== stamp) {
		await mkdir(dir, { recursive: true });
		for (const file of entry.files) {
			const url = new URL(`${entry.name}/${file}`, base);
			if (url.origin !== base.origin) throw new Error(`Catalog file escapes its origin: ${file}`);
			const response = await fetch(url, { signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS) });
			if (!response.ok) throw new Error(`Skill file ${url.href} returned ${response.status}`);
			const content = await response.text();
			const dest = join(dir, ...file.split("/"));
			await mkdir(dirname(dest), { recursive: true });
			await writeFile(dest, content, "utf8");
		}
		await writeFile(stampFile, stamp, "utf8");
	}

	const first = entry.files[0];
	if (!first) return null;
	const candidates = [join(dir, SKILL_FILE), join(dir, `${entry.name}.md`), join(dir, ...first.split("/"))];
	let entryFile: string | null = null;
	for (const candidate of candidates) {
		if (await isFile(candidate)) {
			entryFile = candidate;
			break;
		}
	}
	if (!entryFile) return null;
	return readSkillFile(entryFile, dir, entry.name, true);
}

function isSafeId(name: string): boolean {
	return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && !name.includes("..");
}

/** Returns a normalized same-tree relative path, or null for unsafe inputs. */
function safeRelativePath(path: string): string | null {
	const normalized = path.replace(/^\.\//, "");
	if (!normalized || isAbsolute(normalized) || normalized.includes("\\")) return null;
	const parts = normalized.split("/");
	if (parts.some((part) => part === "" || part === "." || part === "..")) return null;
	return normalized;
}
