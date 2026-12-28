import { spawnSync } from "node:child_process";
import { VERSION } from "../packages/relay/version.ts";

/**
 * Decide the next release version from Conventional Commits since the latest
 * `v*` tag.
 *
 *   node scripts/release-plan.ts [--force patch|minor|major]
 *
 * A release is due when the batch since the last tag includes a conventional
 * `feat`, `fix`, `perf`, or breaking change. The bump is sized by the batch:
 * a small batch (fewer than {@link MINOR_BATCH_THRESHOLD} commits) is a patch,
 * a larger batch is a minor. Major releases are manual through `--force major`
 * (the workflow's `workflow_dispatch` input).
 *
 * Prints the next version on stdout, or `none` when no release is due. The
 * reasoning goes to stderr.
 */

/** Batch size at which an automatic release becomes a minor bump. */
const MINOR_BATCH_THRESHOLD = 5;

type Bump = "major" | "minor" | "patch";
type ChangeKind = "breaking" | "feat" | "fix" | "perf";

interface Decision {
	bump: Bump | null;
	reasons: string[];
}

function git(args: string[]): string | null {
	const result = spawnSync("git", args, { encoding: "utf8" });
	if (result.error || result.status !== 0) return null;
	return result.stdout;
}

function lastTag(): string | null {
	const tag = git(["describe", "--tags", "--abbrev=0", "--match", "v*"])?.trim();
	return tag || null;
}

function commitsSince(tag: string | null): string[] {
	const range = tag ? `${tag}..HEAD` : "HEAD";
	const output = git(["log", "--no-merges", "--format=%x1e%B", range]);
	if (!output) return [];
	return output
		.split("\x1e")
		.map((message) => message.trim())
		.filter((message) => message.length > 0);
}

function classify(message: string): ChangeKind | null {
	const lines = message.split(/\r?\n/);
	const header = lines[0]?.trim() ?? "";
	const conventional = /^([a-zA-Z]+)(?:\([^)]*\))?(!)?:\s/.exec(header);
	const breaking = conventional?.[2] === "!" || lines.some((line) => /^BREAKING[ -]CHANGE:/.test(line.trim()));
	if (breaking) return "breaking";
	if (!conventional) return null;
	const type = (conventional[1] ?? "").toLowerCase();
	if (type === "feat" || type === "fix" || type === "perf") return type;
	return null;
}

function parseVersion(version: string): [number, number, number] {
	const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
	return [major, minor, patch];
}

function increment(version: string, bump: Bump): string {
	const [major, minor, patch] = parseVersion(version);
	switch (bump) {
		case "major":
			return `${major + 1}.0.0`;
		case "minor":
			return `${major}.${minor + 1}.0`;
		case "patch":
			return `${major}.${minor}.${patch + 1}`;
	}
}

function decide(commits: string[]): Decision {
	const reasons: string[] = [];
	let releaseWorthy = false;
	for (const message of commits) {
		const kind = classify(message);
		if (!kind) continue;
		releaseWorthy = true;
		const title = message.split(/\r?\n/)[0]?.trim() ?? message;
		reasons.push(`  ${title}`);
	}
	if (!releaseWorthy) return { bump: null, reasons };
	const bump: Bump = commits.length >= MINOR_BATCH_THRESHOLD ? "minor" : "patch";
	return { bump, reasons };
}

const args = process.argv.slice(2);
let forced: Bump | null = null;
for (let index = 0; index < args.length; index++) {
	const arg = args[index];
	if (arg === "--force") {
		const value = args[index + 1];
		if (value !== "patch" && value !== "minor" && value !== "major") {
			console.error("--force requires patch, minor, or major");
			process.exit(2);
		}
		forced = value;
		index += 1;
	} else {
		console.error(`Unknown option: ${arg}`);
		process.exit(2);
	}
}

if (forced) {
	const next = increment(VERSION, forced);
	console.error(`Forced ${forced} bump: ${VERSION} → ${next}`);
	console.log(next);
	process.exit(0);
}

const tag = lastTag();
const commits = commitsSince(tag);
const { bump, reasons } = decide(commits);
console.error(`Commits since ${tag ?? "the beginning"}: ${commits.length}`);
for (const reason of reasons) console.error(reason);
if (!bump) {
	console.error("No conventional feat/fix/perf/breaking commits since the last tag; skipping release.");
	console.log("none");
	process.exit(0);
}

const next = increment(VERSION, bump);
const unit = commits.length === 1 ? "commit" : "commits";
console.error(
	`Decision: ${bump} bump (${commits.length} ${unit}, minor at ${MINOR_BATCH_THRESHOLD}+), ${VERSION} → ${next}`,
);
console.log(next);
