import { createSignal, For, type JSX, Show } from "solid-js";
import {
	diffStats,
	getToolDisplayName,
	isPendingToolCall,
	toolCallStat,
	type UIToolCall,
} from "@vvtxn/relay/core/display.ts";
import { openDiffPreview } from "#/state/diff-preview.ts";
import { DiffBlock } from "./DiffBlock.tsx";

/**
 * One call inside an expanded tool bundle: glyph + name + argument + a short
 * result stat on a single row, expanding on click for the full output or diff.
 * Media the call produced is rendered by the bundle itself, so proof-of-work
 * artifacts stay visible while the bundle is collapsed.
 */

/** `path:line:content`, as emitted by rg/grep with line numbers. */
const GREP_MATCH = /^(.*?):(\d+):(.*)$/;

export function ToolCallRow(props: { tool: UIToolCall; initialExpanded?: boolean }) {
	const tool = () => props.tool;
	const pending = () => isPendingToolCall(tool());
	const hasDetails = () => tool().diff !== undefined || (!pending() && tool().output.length > 0);
	// Inside an expanded bundle every call starts open (like the terminal), so
	// one click on the bundle reveals the whole run; each row still collapses.
	const [expanded, setExpanded] = createSignal(props.initialExpanded ?? false);

	// A diff replaces the textual result message; show whichever exists.
	const textOutput = () => (tool().diff === undefined && !pending() && tool().output.length > 0 ? tool().output : "");

	const toggle = () => {
		if (hasDetails()) setExpanded((value) => !value);
	};

	return (
		<div
			class="tool-call"
			data-tool={tool().name}
			data-error={tool().isError === true ? "" : undefined}
			data-details={hasDetails() ? "" : undefined}
			data-expanded={expanded() ? "" : undefined}
		>
			<div class="tool-call-row">
				<button
					type="button"
					class="tool-call-head"
					aria-expanded={expanded()}
					disabled={!hasDetails()}
					onClick={toggle}
				>
					<span class="tool-call-name">{getToolDisplayName(tool().name)}</span>
					<span class="tool-call-arg" title={tool().input}>
						{tool().input}
					</span>
					<Show when={pending()}>
						<span class="tool-call-status">running…</span>
					</Show>
					<ResultBadge tool={tool()} />
					<Show when={hasDetails()}>
						<span class="tool-call-chevron" aria-hidden="true">
							›
						</span>
					</Show>
				</button>
				<Show when={tool().diff}>
					{(diff) => (
						<button
							type="button"
							class="tool-call-diff"
							aria-label={`View diff for ${tool().input}`}
							onClick={() => openDiffPreview({ name: tool().name, path: tool().input, diff: diff() })}
						>
							View diff
						</button>
					)}
				</Show>
			</div>
			<Show when={expanded() && hasDetails()}>
				<div class="tool-call-details">
					<Show when={tool().diff}>{(diff) => <DiffBlock diff={diff()} />}</Show>
					<Show when={textOutput()}>{(output) => <ToolOutput tool={tool()} output={output()} />}</Show>
				</div>
			</Show>
		</div>
	);
}

/** The short result stat shown on the collapsed row. */
function ResultBadge(props: { tool: UIToolCall }): JSX.Element {
	const badge = (): JSX.Element => {
		const tool = props.tool;
		if (isPendingToolCall(tool)) return null;
		if (tool.isError) return <span class="tool-call-badge">error</span>;

		if (tool.name === "write_file" || tool.name === "edit_file") {
			if (!tool.diff) return null;
			const stats = diffStats(tool.diff);
			return (
				<span class="tool-call-badge">
					<span class="badge-add">+{stats.adds}</span> <span class="badge-del">−{stats.deletes}</span>
				</span>
			);
		}

		if (tool.artifacts && tool.artifacts.length > 0) {
			const count = tool.artifacts.length;
			return <span class="tool-call-badge">{count === 1 ? "1 media" : `${count} media`}</span>;
		}

		const stat = toolCallStat(tool);
		return stat !== "" ? <span class="tool-call-badge">{stat}</span> : null;
	};
	return <Show when={badge()}>{(value) => value()}</Show>;
}

function ToolOutput(props: { tool: UIToolCall; output: string }) {
	if (props.tool.name === "grep") {
		const matches = props.output
			.split("\n")
			.filter(Boolean)
			.map((line) => GREP_MATCH.exec(line))
			.filter((match) => match !== null);
		if (matches.length > 0) return <GrepOutput matches={matches} />;
	}
	return (
		<div class="tool-output" data-error={props.tool.isError === true ? "" : undefined}>
			<pre>{props.output}</pre>
		</div>
	);
}

function GrepOutput(props: { matches: RegExpExecArray[] }) {
	return (
		<div class="tool-output grep-output">
			<For each={props.matches}>
				{(match) => (
					<div class="grep-match">
						<span class="grep-file">{match[1]}</span>
						<span class="grep-line-number">:{match[2]}</span>
						<span class="grep-text">{match[3]}</span>
					</div>
				)}
			</For>
		</div>
	);
}
