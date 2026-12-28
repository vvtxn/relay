import { theme as palette } from "@vvtxn/relay/core/theme.ts";

/**
 * Standalone terminal output for `relay update`.
 *
 * No raw mode or renderer: a small spinner/progress writer for interactive
 * terminals and plain lines when piped. Honours `NO_COLOR`.
 */

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const LABEL_WIDTH = 28;
const BAR_WIDTH = 18;

function rgb(hex: string): string | null {
	const match = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
	if (!match) return null;
	const r = Number.parseInt(match[1] ?? "0", 16);
	const g = Number.parseInt(match[2] ?? "0", 16);
	const b = Number.parseInt(match[3] ?? "0", 16);
	return `\x1b[38;2;${r};${g};${b}m`;
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export class UpdateUI {
	readonly interactive = Boolean(process.stdout.isTTY);
	private readonly colorEnabled: boolean;
	private active: { label: string; text: string; timer: NodeJS.Timeout | null; frame: number } | null = null;

	constructor(env: Record<string, string | undefined> = process.env) {
		this.colorEnabled = this.interactive && !env.NO_COLOR;
	}

	private paint(hex: string, text: string, bold = false): string {
		if (!this.colorEnabled) return text;
		const open = rgb(hex);
		if (!open) return text;
		return `${open}${bold ? "\x1b[1m" : ""}${text}\x1b[22m\x1b[39m`;
	}

	private write(text: string): void {
		process.stdout.write(text);
	}

	header(subtitle: string): void {
		const brand = this.paint(palette.brand, "Relay", true);
		const dim = this.paint(palette.textDim, subtitle);
		this.write(`\n  ${brand}  ${dim}\n\n`);
	}

	private renderActive(): void {
		if (!this.active || !this.interactive) return;
		const frame = SPINNER_FRAMES[this.active.frame % SPINNER_FRAMES.length] ?? "⠋";
		const spin = this.paint(palette.accent, frame);
		const label = this.paint(palette.text, this.active.label);
		const text = this.active.text ? `  ${this.paint(palette.textDim, this.active.text)}` : "";
		this.write(`\r\x1b[2K  ${spin} ${label}${text}`);
	}

	private begin(label: string): void {
		this.active = { label, text: "", timer: null, frame: 0 };
		if (!this.interactive) return;
		this.renderActive();
		this.active.timer = setInterval(() => {
			if (!this.active) return;
			this.active.frame += 1;
			this.renderActive();
		}, 80);
	}

	private clearLine(): void {
		if (this.active && this.interactive) this.write("\r\x1b[2K");
	}

	private endActive(): void {
		if (this.active?.timer) clearInterval(this.active.timer);
		this.active = null;
	}

	private row(mark: string, markColor: string, label: string, detail: string): void {
		const check = this.paint(markColor, mark, true);
		const pad = " ".repeat(Math.max(2, LABEL_WIDTH - label.length));
		const name = this.paint(palette.text, label);
		const info = detail ? this.paint(palette.textDim, detail) : "";
		this.write(`  ${check} ${name}${info ? `${pad}${info}` : ""}\n`);
	}

	/**
	 * Run one step, showing a spinner (and optional progress text) while it
	 * works, then a checked row with the returned detail.
	 */
	async step<T>(
		label: string,
		task: (progress: (text: string) => void) => Promise<{ detail: string; value: T }>,
		doneLabel: string = label,
	): Promise<T> {
		this.begin(label);
		const progress = (text: string): void => {
			if (!this.active) return;
			this.active.text = text;
			this.renderActive();
		};
		try {
			const result = await task(progress);
			this.clearLine();
			this.endActive();
			this.row("✓", palette.success, doneLabel, result.detail);
			return result.value;
		} catch (error) {
			this.clearLine();
			this.endActive();
			this.row("✗", palette.error, label, "");
			throw error;
		}
	}

	progressBar(downloaded: number, total: number | null): string {
		const received = formatBytes(downloaded);
		if (!total || total <= 0) {
			return this.interactive ? `${received}` : "";
		}
		const ratio = Math.min(1, downloaded / total);
		const filled = Math.round(ratio * BAR_WIDTH);
		const bar =
			this.interactive && this.colorEnabled
				? `${this.paint(palette.accent, "█".repeat(filled))}${this.paint(palette.textFaint, "░".repeat(BAR_WIDTH - filled))}`
				: `${"#".repeat(filled)}${"-".repeat(BAR_WIDTH - filled)}`;
		const percent = `${Math.round(ratio * 100)}%`.padStart(4);
		return `${received} / ${formatBytes(total)}  ${bar}  ${percent}`;
	}

	note(text: string): void {
		const bullet = this.paint(palette.textDim, "›");
		this.write(`  ${bullet} ${this.paint(palette.textMuted, text)}\n`);
	}

	message(text: string): void {
		this.write(`\n  ${this.paint(palette.text, text)}\n\n`);
	}

	success(from: string, to: string, executable: string): void {
		if (!this.interactive) {
			this.write(`\nUpdated relay from v${from} to v${to} (${executable}).\n`);
			return;
		}
		const title = `Relay updated  ${this.paint(palette.textDim, `v${from} →`)} ${this.paint(palette.accent, `v${to}`, true)}`;
		const titlePlain = `Relay updated  v${from} → v${to}`;
		const location = this.paint(palette.textMuted, executable);
		const locationPlain = executable;
		const width = Math.max(titlePlain.length, locationPlain.length) + 2;
		const corner = (left: string, right: string): string =>
			`  ${this.paint(palette.border, `${left}${"─".repeat(width)}${right}`)}`;
		const pad = (plain: string, styled: string): string =>
			`  ${this.paint(palette.border, "│")} ${styled}${" ".repeat(width - 2 - plain.length)} ${this.paint(palette.border, "│")}`;
		this.write(
			`\n${corner("╭", "╮")}\n${pad(titlePlain, title)}\n${pad(locationPlain, location)}\n${corner("╰", "╯")}\n\n`,
		);
	}

	error(message: string): void {
		const mark = this.paint(palette.error, "✗", true);
		this.write(`\n  ${mark} ${this.paint(palette.error, message)}\n\n`);
	}
}
