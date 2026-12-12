import { readFile, stat } from "node:fs/promises";
import { resolveRealWithinRoot } from "../workspace.ts";
import { MAX_BODY_CHARS, type Skill } from "../skills.ts";
import { defineTool, type Tool, type ToolResult } from "./types.ts";

const MAX_FILE_CHARS = 10_000;

const SKILL_DESCRIPTION =
	"Load a skill's full instructions by id. Skills are reusable instruction sets listed in the system prompt; pass " +
	"the exact id from that list. Omit `path` to load the instructions, or pass a supporting file path (relative to " +
	"the skill directory) to read a reference or script.";

/**
 * Creates the `skill` tool over a discovered skill list. Instructions are
 * returned lazily: only the advertised id/name/description live in the system
 * prompt, and the body arrives when the model asks for it. Supporting files are
 * read from the skill's own directory on the host, so they work even when the
 * run's workspace is a clone that excludes `.relay/`.
 */
export function createSkillTool(skills: Skill[]): Tool {
	const byId = new Map(skills.map((skill) => [skill.id, skill]));

	return defineTool({
		name: "skill",
		description: SKILL_DESCRIPTION,
		readonly: true,
		parameters: {
			type: "object",
			properties: {
				id: {
					type: "string",
					description: "Exact skill id from the advertised skills list.",
				},
				path: {
					type: "string",
					description:
						"Optional supporting file path, relative to the skill directory. Omit to load the instructions.",
				},
			},
			required: ["id"],
		},
		async execute(input) {
			const { id: rawId, path: rawPath } = (input ?? {}) as { id?: unknown; path?: unknown };
			if (typeof rawId !== "string" || rawId.trim().length === 0) {
				return { content: "Error [skill]: a non-empty `id` is required.", isError: true };
			}
			const id = rawId.trim();
			const skill = byId.get(id);
			if (!skill) {
				const available = [...byId.keys()].sort().join(", ") || "(none)";
				return { content: `Unknown skill "${id}". Available skills: ${available}.`, isError: true };
			}

			if (typeof rawPath === "string" && rawPath.trim().length > 0) {
				return readSupportingFile(skill, rawPath.trim());
			}
			return { content: renderSkill(skill) };
		},
	});
}

async function readSupportingFile(skill: Skill, path: string): Promise<ToolResult> {
	const abs = await resolveRealWithinRoot(skill.baseDir, path);
	if (!abs) {
		return { content: `Path "${path}" is outside the skill directory "${skill.baseDir}".`, isError: true };
	}
	try {
		const info = await stat(abs);
		if (!info.isFile()) return { content: `"${path}" is not a file.`, isError: true };
		const raw = await readFile(abs, "utf8");
		const truncated = raw.length > MAX_FILE_CHARS;
		return {
			content: truncated ? `${raw.slice(0, MAX_FILE_CHARS)}\n...(truncated)` : raw,
			meta: { truncated },
		};
	} catch (error) {
		return {
			content: `Failed to read "${path}": ${error instanceof Error ? error.message : String(error)}`,
			isError: true,
		};
	}
}

function renderSkill(skill: Skill): string {
	const truncated = skill.body.length > MAX_BODY_CHARS;
	const body = truncated ? `${skill.body.slice(0, MAX_BODY_CHARS)}\n...(truncated)` : skill.body;
	const sections = [`# ${skill.name} (${skill.id})`, `Base directory: ${skill.baseDir}`, body];
	if (skill.files.length > 0) {
		const listed = skill.files
			.slice(0, 10)
			.map((file) => `- ${file}`)
			.join("\n");
		const more = skill.files.length > 10 ? `\n- …and ${skill.files.length - 10} more` : "";
		sections.push(`Supporting files (read one with the \`skill\` tool's \`path\` argument):\n${listed}${more}`);
	}
	return sections.filter(Boolean).join("\n\n");
}
