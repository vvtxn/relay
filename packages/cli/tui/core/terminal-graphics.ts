import process from "node:process";

/**
 * Terminal graphics support. We speak the kitty graphics protocol, which is
 * implemented by kitty, Ghostty, WezTerm, Konsole, iTerm2, Warp, and others.
 * Images are transmitted as PNG (the only format the protocol accepts without
 * a rasterizer), so callers pass base64 PNG data.
 */

export type GraphicsProtocol = "kitty" | null;

const KITTY_QUERY = "\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\";
const DA1_QUERY = "\x1b[c";
const PROBE_TIMEOUT_MS = 300;
const CHUNK_SIZE = 4096;

/** Quick capability guess from the environment (no terminal round trip). */
export function detectGraphicsProtocol(env: NodeJS.ProcessEnv = process.env): GraphicsProtocol {
	const override = env.RELAY_TUI_IMAGES?.trim().toLowerCase();
	if (override === "0" || override === "off" || override === "none") return null;
	if (override === "kitty") return "kitty";

	const term = (env.TERM ?? "").toLowerCase();
	const program = (env.TERM_PROGRAM ?? "").toLowerCase();
	if (
		env.KITTY_WINDOW_ID ||
		term.includes("kitty") ||
		term.includes("ghostty") ||
		program === "ghostty" ||
		program === "wezterm" ||
		program === "iterm.app" ||
		program === "warpterminal" ||
		env.KONSOLE_VERSION
	) {
		return "kitty";
	}
	return null;
}

/**
 * Ask the terminal whether it implements the kitty graphics protocol, fenced
 * by a DA1 query (every terminal answers DA1, so a silent probe cannot hang).
 * Only used when {@link detectGraphicsProtocol} cannot tell from env vars.
 */
export function queryGraphicsProtocol(options: { timeoutMs?: number } = {}): Promise<GraphicsProtocol> {
	const stdin = process.stdin;
	const stdout = process.stdout;
	if (!stdin.isTTY || !stdout.isTTY) return Promise.resolve(null);
	if (process.env.TERM === "dumb") return Promise.resolve(null);

	const wasRaw = stdin.isRaw === true;
	return new Promise((resolve) => {
		let settled = false;
		let pending = "";
		let timer: ReturnType<typeof setTimeout> | null = null;

		const finish = (result: GraphicsProtocol) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			stdin.off("data", onData);
			try {
				if (!wasRaw && stdin.isTTY) stdin.setRawMode(false);
			} catch {
				/* the terminal is gone; nothing to restore */
			}
			stdin.pause();
			resolve(result);
		};

		const onData = (chunk: string) => {
			pending += chunk;
			if (hasKittyOk(pending)) finish("kitty");
			else if (hasDa1Reply(pending)) finish(null);
		};

		try {
			if (stdin.isTTY) stdin.setRawMode(true);
			stdin.setEncoding("utf8");
			stdin.on("data", onData);
			stdin.resume();
			stdout.write(KITTY_QUERY + DA1_QUERY);
			timer = setTimeout(() => finish(null), options.timeoutMs ?? PROBE_TIMEOUT_MS);
		} catch {
			finish(null);
		}
	});
}

/** True when the buffered terminal replies include a kitty `;OK` response. */
function hasKittyOk(pending: string): boolean {
	const start = pending.indexOf("\x1b_G");
	if (start < 0) return false;
	const end = pending.indexOf("\x1b\\", start);
	if (end < 0) return false;
	return pending.slice(start + 2, end).endsWith(";OK");
}

/** True when a primary device-attributes (DA1) reply has arrived. */
function hasDa1Reply(pending: string): boolean {
	const start = pending.indexOf("\x1b[?");
	if (start < 0) return false;
	return pending.indexOf("c", start) >= 0;
}

/** Stable kitty image id (1..2^31-1) for a cache key. */
export function imageIdFor(key: string): number {
	let hash = 2166136261;
	for (let i = 0; i < key.length; i++) {
		hash ^= key.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return ((hash >>> 0) % 2_147_483_646) + 1;
}

/** Delete every visible placement, keeping transmitted image data cached. */
export function kittyDeletePlacements(): string {
	return "\x1b_Ga=d,q=2\x1b\\";
}

/** Delete every image and placement, freeing the terminal's image store. */
export function kittyDeleteAll(): string {
	return "\x1b_Ga=d,d=A,q=2\x1b\\";
}

/**
 * Transmit (once) and place one PNG at the current cursor position, without
 * moving the cursor (`C=1`). Payloads are chunked at the protocol's 4096-byte
 * limit; only the first chunk carries the control keys.
 */
export function kittyPlacement(args: {
	id: number;
	data: string;
	cols: number;
	rows: number;
	transmit: boolean;
}): string {
	const keys =
		`a=${args.transmit ? "T" : "p"},i=${args.id},p=${args.id},` +
		`q=2,C=1,z=-1,c=${args.cols},r=${args.rows}` +
		(args.transmit ? ",f=100" : "");
	// A placement for an already-transmitted image carries no payload; only a
	// transmit+display sends the (chunked) PNG bytes.
	return args.transmit ? chunkPayload(keys, args.data) : `\x1b_G${keys}\x1b\\`;
}

function chunkPayload(control: string, payload: string): string {
	if (payload.length <= CHUNK_SIZE) return `\x1b_G${control},m=0;${payload}\x1b\\`;
	let output = "";
	for (let offset = 0; offset < payload.length; offset += CHUNK_SIZE) {
		const chunk = payload.slice(offset, offset + CHUNK_SIZE);
		const last = offset + CHUNK_SIZE >= payload.length;
		const keys = offset === 0 ? `${control},m=${last ? 0 : 1}` : `m=${last ? 0 : 1}`;
		output += `\x1b_G${keys};${chunk}\x1b\\`;
	}
	return output;
}

/** Pixel dimensions from a PNG IHDR header, when the payload is a PNG. */
export function pngDimensions(base64: string): { width: number; height: number } | null {
	const bytes = Buffer.from(base64.slice(0, 64), "base64");
	if (bytes.length < 24) return null;
	const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
	for (let i = 0; i < signature.length; i++) {
		if (bytes[i] !== signature[i]) return null;
	}
	if (bytes.toString("ascii", 12, 16) !== "IHDR") return null;
	const width = bytes.readUInt32BE(16);
	const height = bytes.readUInt32BE(20);
	if (width === 0 || height === 0) return null;
	return { width, height };
}

/**
 * Terminal-cell box for an image, preserving its aspect ratio (cells are about
 * twice as tall as they are wide) within the given limits.
 */
export function imageCellSize(
	dims: { width: number; height: number } | null,
	maxCols = 48,
	maxRows = 10,
): { cols: number; rows: number } {
	if (!dims) return { cols: 36, rows: 9 };
	const aspect = dims.height / dims.width;
	let cols = Math.min(maxCols, Math.max(16, dims.width));
	let rows = Math.round(cols * aspect * 0.5);
	if (rows > maxRows) {
		rows = maxRows;
		cols = Math.min(maxCols, Math.max(16, Math.round(maxRows / (aspect * 0.5))));
	}
	return { cols, rows: Math.max(2, rows) };
}
