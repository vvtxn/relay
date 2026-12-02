import { startServer } from "@vvtxn/server/main.ts";
import { VERSION } from "@vvtxn/relay/version.ts";
import { createClient } from "./client.ts";
import { resolveWorkspacePath, type ThemeMode } from "./config.ts";
import { ensureApiKey, ensureAuthenticated, ensureServer, printStatus, runWeb, stopServer } from "./server.ts";
import { runConnectCommand, runLoginCommand, runLogoutCommand } from "./auth.ts";
import { runSetupCommand } from "./setup.ts";
import { runRemoveCommand } from "./remove.ts";
import { parseThemeMode, prepareTheme } from "./theme.ts";
import { prepareGraphics } from "./graphics.ts";
import { runFontsCommand } from "./fonts.ts";
import { runWorkspaceCommand } from "./workspace.ts";
import { runBoxCommand } from "./box.ts";
import { runAttach, runThreads } from "./threads.ts";

const args = process.argv.slice(2);
const command = args[0];

/** Flags for the default command: `relay [--continue] [--workspace <path>] [--session <id>] [--theme <mode>]`. */
function parseRunFlags(argv: string[]): {
	resume: boolean;
	workspace: string | null;
	session: string | null;
	theme: ThemeMode | null;
} {
	let resume = false;
	let workspace: string | null = null;
	let session: string | null = null;
	let theme: ThemeMode | null = null;
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === "-c" || arg === "--continue") {
			resume = true;
		} else if (arg === "--workspace") {
			const value = argv[index + 1];
			if (!value) throw new Error("--workspace requires a directory path");
			workspace = value;
			index += 1;
		} else if (arg === "--session") {
			const value = argv[index + 1];
			if (!value) throw new Error("--session requires a thread id");
			session = value;
			index += 1;
		} else if (arg === "--theme") {
			theme = parseThemeMode(argv[index + 1]);
			index += 1;
		} else if (arg?.startsWith("-")) {
			throw new Error(`Unknown option: ${arg}`);
		}
	}
	return { resume, workspace, session, theme };
}

try {
	switch (command) {
		case "version":
		case "--version":
		case "-v":
			console.log(VERSION);
			break;
		case "serve":
			await startServer();
			break;
		case "web":
			await runWeb(args.slice(1));
			break;
		case "stop":
			await stopServer();
			break;
		case "status":
			await printStatus();
			break;
		case "login":
			await runLoginCommand(args.slice(1));
			break;
		case "logout":
			await runLogoutCommand();
			break;
		case "connect":
			await runConnectCommand(args.slice(1));
			break;
		case "setup":
			await runSetupCommand(args.slice(1));
			break;
		case "remove":
			await runRemoveCommand(args.slice(1));
			break;
		case "threads":
			await runThreads(args.slice(1));
			break;
		case "attach":
			await runAttach(args.slice(1));
			break;
		case "fonts":
			await runFontsCommand(args.slice(1));
			break;
		case "workspace":
			await runWorkspaceCommand(args.slice(1));
			break;
		case "box":
			await runBoxCommand(args.slice(1));
			break;
		default: {
			// The CLI is the entry point: guarantee a server, ensure a session,
			// then run the TUI. The server keeps running for the browser.
			const flags = parseRunFlags(args);
			const state = await ensureServer({ cwd: process.cwd() });
			process.env.RELAY_SERVER_URL = state.url;
			if (flags.resume) process.env.RELAY_CLI_RESUME = "1";
			await ensureAuthenticated(state);
			// `--workspace` scopes the TUI to another directory: the server
			// validates and registers it, and its canonical path becomes the
			// scope for every session the TUI creates or lists.
			if (flags.workspace) {
				const { workspace } = await createClient(state.url).registerWorkspace(
					resolveWorkspacePath(flags.workspace),
				);
				process.env.RELAY_CLI_WORKSPACE = workspace.cwd;
			}
			// An explicit session attaches to an existing thread. Resolve its
			// canonical workspace first so New Chat and @-mentions stay scoped.
			if (flags.session) {
				const session = await createClient(state.url).openSession(flags.session);
				process.env.RELAY_CLI_SESSION = flags.session;
				process.env.RELAY_CLI_WORKSPACE = session.header.cwd;
			}
			// The agent needs an LLM API key, entered only in the web Settings
			// page; block here until one is saved rather than opening a TUI that
			// cannot send a message.
			await ensureApiKey(state);
			// Resolve the palette before importing the TUI: component modules
			// capture colors at load time and markdown caches parsed segments.
			await prepareTheme(flags.theme);
			// Probe terminal image support in the same pre-import window.
			await prepareGraphics();
			await import("./app.tsx");
		}
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exit(1);
}
