import { rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { isSea } from "node:sea";
import { font } from "@vvtxn/relay/core/fonts.ts";
import { homeDir, relayBaseDir, relayDir } from "@vvtxn/relay/core/paths.ts";
import { fontInstallDir, type FontEnv } from "./fonts.ts";
import { stopServerIfRunning } from "./server.ts";
import { shellConfigPaths, stripShellPathBlock } from "./shell.ts";

/**
 * `relay remove` — uninstall the single executable.
 *
 * Stops the background servers, removes the executable, the extracted runtime
 * assets, and the shared terminal font. User data (`~/.relay`: config,
 * sessions, workspaces, boxes) is kept unless `--purge` is passed.
 */

const USAGE = `Usage: relay remove [options]

Removes the installed relay executable, its extracted assets, and the shared
terminal font. Your data in ~/.relay is kept.

Options:
  --purge       Also delete ~/.relay (sessions, workspaces, settings, keys)
  --yes         Skip the confirmation prompt
  --keep-fonts  Leave the installed terminal font in place
  -h, --help    Show this help`;

interface RemoveFlags {
	purge: boolean;
	yes: boolean;
	keepFonts: boolean;
}

function parseFlags(args: string[]): RemoveFlags {
	const flags: RemoveFlags = { purge: false, yes: false, keepFonts: false };
	for (const arg of args) {
		if (arg === "--purge") flags.purge = true;
		else if (arg === "--yes" || arg === "-y") flags.yes = true;
		else if (arg === "--keep-fonts") flags.keepFonts = true;
		else if (arg === "--help" || arg === "-h") {
			console.log(USAGE);
			process.exit(0);
		} else if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
	}
	return flags;
}

function fontEnv(): FontEnv {
	const env: FontEnv = {};
	if (process.env.XDG_DATA_HOME) env.XDG_DATA_HOME = process.env.XDG_DATA_HOME;
	if (process.env.LOCALAPPDATA) env.LOCALAPPDATA = process.env.LOCALAPPDATA;
	return env;
}

async function confirm(purge: boolean): Promise<boolean> {
	const dataDir = relayDir();
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		const question = purge
			? `Remove Relay and delete all data in ${dataDir}? [y/N] `
			: `Remove Relay (keeping your data in ${dataDir})? [y/N] `;
		const answer = await rl.question(question);
		return /^y(es)?$/i.test(answer.trim());
	} finally {
		rl.close();
	}
}

export async function runRemoveCommand(args: string[]): Promise<void> {
	const flags = parseFlags(args);

	if (!isSea()) {
		throw new Error(
			"`relay remove` only applies to the installed executable. " +
				"From a source checkout, stop the servers with `relay stop` and delete the checked-out directory.",
		);
	}
	if (!process.stdin.isTTY && !flags.yes) {
		throw new Error("Pass --yes to remove Relay without an interactive prompt.");
	}
	if (!flags.yes && !(await confirm(flags.purge))) {
		console.log("Cancelled.");
		return;
	}

	if (await stopServerIfRunning()) console.log("Stopped the background server.");

	if (!flags.keepFonts) {
		const home = homeDir();
		if (home) {
			const dir = fontInstallDir(process.platform, home, fontEnv());
			for (const file of font.terminal) rmSync(join(dir, file), { force: true });
			console.log(`Removed the terminal font files from ${dir}.`);
		}
	}

	// Drop our marked PATH block from every shell profile it may have touched.
	const edited = shellConfigPaths().filter((file) => stripShellPathBlock(file));
	if (edited.length > 0) console.log(`Removed Relay's PATH entry from ${edited.join(", ")}.`);

	// Versioned runtime assets are recreated on demand; remove every version.
	rmSync(join(relayBaseDir(), "runtime"), { recursive: true, force: true });

	const dataDir = relayDir();
	if (flags.purge) {
		rmSync(dataDir, { recursive: true, force: true });
	}

	// Remove the executable last, once everything else has succeeded.
	const executable = process.execPath;
	rmSync(executable, { force: true });
	console.log(`Removed ${executable}.`);
	if (flags.purge) {
		console.log(`Deleted ${dataDir}.`);
	} else {
		console.log(`Kept your data in ${dataDir} (run \`relay remove --purge\` to delete it).`);
	}
}
