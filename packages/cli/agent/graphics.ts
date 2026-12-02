import process from "node:process";
import { detectGraphicsProtocol, queryGraphicsProtocol, type GraphicsProtocol } from "#/tui/core/terminal-graphics.ts";

let protocol: GraphicsProtocol = null;

/** Graphics protocol resolved at boot, before the TUI imports its components. */
export function activeGraphicsProtocol(): GraphicsProtocol {
	return protocol;
}

/**
 * Resolve terminal image support once at startup. Environment hints (kitty,
 * Ghostty, WezTerm, iTerm2, Konsole, Warp) are instant; anything else gets a
 * fenced kitty-protocol probe.
 */
export async function prepareGraphics(): Promise<void> {
	protocol = detectGraphicsProtocol(process.env);
	if (protocol) return;
	try {
		protocol = await queryGraphicsProtocol();
	} catch {
		protocol = null;
	}
}
