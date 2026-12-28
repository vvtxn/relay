import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { isSea } from "node:sea";
import { homeDir } from "@vvtxn/relay/core/paths.ts";
import { VERSION } from "@vvtxn/relay/version.ts";
import { detectShell, ensureShellPath, isDirOnPath, parseShell, type SupportedShell } from "./shell.ts";
import { formatBytes, UpdateUI } from "./update-ui.ts";

/**
 * `relay update` — self-update the installed single executable from GitHub
 * Releases, with no Relay server involved.
 *
 * Resolves the latest tag through the `releases/latest` redirect (avoiding the
 * unauthenticated API rate limit), downloads the executable next to the
 * running one, verifies its checksum and reported version, then atomically
 * renames it into place. The background server keeps running the old inode
 * until the next `relay` launch replaces it through the normal build/stamp
 * check.
 */

const USAGE = `Usage: relay update [options]

Update the installed relay executable to the latest release.

Options:
  --check          Check whether a newer release exists without installing it
  --version <tag>  Install a specific release (e.g. v0.13.0)
  --force          Reinstall even when already on the target version
  --no-path        Do not add the install directory to your shell PATH
  --shell <name>   Shell to configure for PATH: bash, zsh, fish, or nu
  -h, --help       Show this help

Exits 0 for both up-to-date and update-available checks.`;

interface UpdateFlags {
	check: boolean;
	force: boolean;
	noPath: boolean;
	version: string | null;
	shell: SupportedShell | null;
	help: boolean;
}

function parseFlags(argv: string[]): UpdateFlags {
	const flags: UpdateFlags = {
		check: false,
		force: false,
		noPath: false,
		version: null,
		shell: null,
		help: false,
	};
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === "-h" || arg === "--help") {
			flags.help = true;
		} else if (arg === "--check") {
			flags.check = true;
		} else if (arg === "--force") {
			flags.force = true;
		} else if (arg === "--no-path") {
			flags.noPath = true;
		} else if (arg === "--version") {
			const value = argv[index + 1];
			if (!value) throw new Error("--version requires a release tag");
			flags.version = value;
			index += 1;
		} else if (arg === "--shell") {
			const value = argv[index + 1];
			const shell = parseShell(value);
			if (!shell) throw new Error("--shell requires bash, zsh, fish, or nu");
			flags.shell = shell;
			index += 1;
		} else if (arg?.startsWith("-")) {
			throw new Error(`Unknown option: ${arg}`);
		} else {
			throw new Error(`Unexpected argument: ${arg}`);
		}
	}
	return flags;
}

function parseVersion(value: string): [number, number, number] | null {
	const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(value.trim());
	if (!match) return null;
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareVersions(a: [number, number, number], b: [number, number, number]): number {
	for (let index = 0; index < 3; index++) {
		const diff = (a[index] ?? 0) - (b[index] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

function normalizeVersion(flag: string): { tag: string; version: string } {
	const trimmed = flag.trim();
	if (!parseVersion(trimmed)) throw new Error(`Invalid version: ${flag}`);
	const version = trimmed.replace(/^v/, "");
	return { tag: `v${version}`, version };
}

function shortPath(path: string): string {
	const home = homeDir();
	if (home && (path === home || path.startsWith(`${home}/`))) return `~${path.slice(home.length)}`;
	return path;
}

function repoSlug(): string {
	return process.env.RELAY_REPO?.trim() || "vvtxn/relay";
}

function githubBase(): string {
	return (process.env.RELAY_GITHUB_BASE_URL?.trim() || "https://github.com").replace(/\/$/, "");
}

function requestHeaders(): Record<string, string> {
	return { "User-Agent": `relay/${VERSION}`, Accept: "application/octet-stream, text/plain, */*" };
}

async function resolveLatest(repo: string): Promise<{ tag: string; version: string }> {
	const url = `${githubBase()}/${repo}/releases/latest`;
	let response: Response;
	try {
		response = await fetch(url, {
			redirect: "follow",
			headers: requestHeaders(),
			signal: AbortSignal.timeout(15_000),
		});
	} catch (error) {
		throw new Error(
			`Could not reach GitHub to resolve the latest release: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	await response.body?.cancel().catch(() => {});
	if (!response.ok) throw new Error(`GitHub returned ${response.status} while resolving the latest release.`);
	const match = /\/releases\/tag\/([^/?#]+)\/?$/.exec(response.url);
	if (!match?.[1]) throw new Error("GitHub did not redirect to a release tag.");
	const tag = decodeURIComponent(match[1]);
	const version = tag.replace(/^v/, "");
	if (!parseVersion(version)) throw new Error(`Latest release tag is not a version tag: ${tag}`);
	return { tag: `v${version}`, version };
}

async function fetchText(url: string): Promise<string> {
	const response = await fetch(url, { headers: requestHeaders(), signal: AbortSignal.timeout(15_000) });
	if (!response.ok) throw new Error(`Download failed (${response.status}): ${url}`);
	return response.text();
}

async function downloadBinary(
	url: string,
	destination: string,
	onProgress: (downloaded: number, total: number | null) => void,
): Promise<{ hash: string; bytes: number; seconds: number }> {
	const response = await fetch(url, {
		headers: requestHeaders(),
		redirect: "follow",
		signal: AbortSignal.timeout(600_000),
	});
	if (!response.ok) throw new Error(`Download failed (${response.status}): ${url}`);
	if (!response.body) throw new Error("Download response had no body.");

	const header = response.headers.get("content-length");
	const total = header && /^\d+$/.test(header) ? Number(header) : null;
	const hash = createHash("sha256");
	const file = createWriteStream(destination, { mode: 0o755, flags: "wx" });
	const reader = response.body.getReader();
	const started = Date.now();
	let downloaded = 0;
	let lastUpdate = 0;
	const report = (force = false): void => {
		const now = Date.now();
		if (!force && now - lastUpdate < 60) return;
		lastUpdate = now;
		onProgress(downloaded, total);
	};
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			downloaded += value.byteLength;
			hash.update(value);
			if (!file.write(value)) await once(file, "drain");
			report();
		}
		file.end();
		await once(file, "finish");
	} catch (error) {
		file.destroy();
		await reader.cancel().catch(() => {});
		throw error;
	}
	return { hash: hash.digest("hex"), bytes: downloaded, seconds: Math.max(0.001, (Date.now() - started) / 1000) };
}

async function wirePath(flags: UpdateFlags, ui: UpdateUI): Promise<boolean> {
	const installDir = dirname(process.execPath);
	if (flags.noPath) return false;
	if (isDirOnPath(installDir)) {
		await ui.step("Shell PATH", async () => ({ detail: "already on PATH", value: undefined }));
		return false;
	}
	const shell = flags.shell ?? detectShell();
	if (!shell) {
		await ui.step("Shell PATH", async () => {
			throw new Error(`Could not detect your shell. Add ${installDir} to PATH manually.`);
		});
		return false;
	}
	const result = await ui.step("Shell PATH", async () => {
		const wired = ensureShellPath(shell, installDir);
		return { detail: `${shortPath(wired.file)} (${shell})`, value: wired };
	});
	return result.status !== "unchanged";
}

export async function runUpdateCommand(args: string[]): Promise<void> {
	const ui = new UpdateUI();
	let flags: UpdateFlags;
	try {
		flags = parseFlags(args);
	} catch (error) {
		ui.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
		return;
	}
	if (flags.help) {
		console.log(USAGE);
		return;
	}
	if (!isSea()) {
		ui.error("`relay update` only applies to the installed executable. From a source checkout, run `git pull`.");
		process.exitCode = 1;
		return;
	}
	if (flags.version) {
		try {
			flags.version = normalizeVersion(flags.version).tag;
		} catch (error) {
			ui.error(error instanceof Error ? error.message : String(error));
			process.exitCode = 1;
			return;
		}
	}

	ui.header("update");
	const repo = repoSlug();
	try {
		const target = await ui.step(
			flags.version ? "Resolved requested release" : "Resolved latest release",
			async () => {
				const resolved = flags.version ? normalizeVersion(flags.version) : await resolveLatest(repo);
				return { detail: resolved.tag, value: resolved };
			},
		);
		const current = VERSION.replace(/^v/, "");
		const currentTuple = parseVersion(current);
		const targetTuple = parseVersion(target.version);
		if (!currentTuple || !targetTuple) throw new Error(`Cannot compare versions: ${VERSION} and ${target.tag}.`);

		if (flags.check) {
			if (compareVersions(targetTuple, currentTuple) > 0) {
				ui.message(`Update available  v${current} → ${target.tag}`);
				ui.note("Run `relay update` to install it.");
			} else {
				ui.message(`Relay v${current} is up to date.`);
			}
			return;
		}

		const explicit = flags.version !== null;
		const same = compareVersions(targetTuple, currentTuple) === 0;
		const newer = compareVersions(targetTuple, currentTuple) > 0;
		if (!flags.force && (same || (!explicit && !newer))) {
			ui.message(`Relay v${current} is already up to date.`);
			return;
		}

		const base = `${githubBase()}/${repo}/releases/download/${target.tag}`;
		const executable = process.execPath;
		const temp = join(dirname(executable), `.relay-update-${process.pid}-${randomBytes(4).toString("hex")}`);
		let swapped = false;
		try {
			const downloaded = await ui.step(
				"Downloading",
				async (progress) => {
					const stats = await downloadBinary(`${base}/relay`, temp, (received, total) => {
						progress(ui.progressBar(received, total));
					});
					const speed = stats.bytes / stats.seconds;
					return {
						detail: `${formatBytes(stats.bytes)} · ${formatBytes(speed)}/s`,
						value: stats,
					};
				},
				"Downloaded",
			);

			await ui.step("Verified checksum", async () => {
				const checksumText = await fetchText(`${base}/relay.sha256`);
				const expected = checksumText.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
				if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error("The release checksum file is malformed.");
				if (expected !== downloaded.hash) {
					throw new Error(
						`Checksum mismatch for ${target.tag} (expected ${expected}, got ${downloaded.hash}).`,
					);
				}
				return { detail: `sha256 ${expected.slice(0, 12)}…`, value: undefined };
			});

			await ui.step("Verified executable", async () => {
				const probe = spawnSync(temp, ["version"], { encoding: "utf8", timeout: 15_000 });
				if (probe.error) throw new Error(`Could not run the downloaded executable: ${probe.error.message}`);
				if (probe.status !== 0) {
					throw new Error(`The downloaded executable failed its version check (exit ${probe.status}).`);
				}
				const reported = probe.stdout.trim().replace(/^v/, "");
				if (reported !== target.version) {
					throw new Error(`The release binary reports v${reported} but the tag is ${target.tag}.`);
				}
				return { detail: `v${reported}`, value: undefined };
			});

			await ui.step("Replaced executable", async () => {
				try {
					await rename(temp, executable);
				} catch (error) {
					const detail = error instanceof Error ? error.message : String(error);
					throw new Error(`Could not replace ${executable}: ${detail}`);
				}
				swapped = true;
				return { detail: shortPath(executable), value: undefined };
			});
		} finally {
			if (!swapped) await rm(temp, { force: true }).catch(() => {});
		}

		let pathChanged = false;
		try {
			pathChanged = await wirePath(flags, ui);
		} catch (error) {
			ui.note(error instanceof Error ? error.message : String(error));
		}

		ui.success(current, target.version, shortPath(executable));
		ui.note("The background server will restart with the new version on your next `relay` launch.");
		if (pathChanged) {
			ui.note("Open a new terminal (or restart your shell) to pick up the PATH change.");
		}
	} catch (error) {
		ui.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
