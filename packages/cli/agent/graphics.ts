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
	// An explicit disable must not fall through to the probe: "unknown" and
	// "disabled" both have a null protocol, but only the former should ask.
	const override = process.env.RELAY_TUI_IMAGES?.trim().toLowerCase();
	if (override === "0" || override === "off" || override === "none") {
		protocol = null;
		return;
	}
	protocol = detectGraphicsProtocol(process.env);
	if (protocol) return;
	try {
		protocol = await queryGraphicsProtocol();
	} catch {
		protocol = null;
	}
}
