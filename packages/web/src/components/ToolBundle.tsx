import { createSignal, For, Show } from "solid-js";
import type { AttachmentRef } from "@vvtxn/relay/core/artifacts.ts";
import { isPendingToolCall, type UIToolCall } from "@vvtxn/relay/core/display.ts";
import { bundleSummary } from "@vvtxn/relay/core/transcript.ts";
import { Attachments } from "./Attachments.tsx";
import { ToolCallRow } from "./ToolCallRow.tsx";

/**
 * One collapsed row for a run of tool activity (`2 reads · 1 write`), matching
 * the terminal transcript. Expanding lists every call chronologically with its
 * output or diff; the bundle's media (screenshots, recordings) stays visible
 * below the header either way, since it is proof of work, not a detail.
 */
export function ToolBundle(props: { calls: UIToolCall[]; sessionId: string }) {
	const [expanded, setExpanded] = createSignal(false);
	const errors = () => props.calls.filter((call) => call.isError === true).length;
	const running = () => props.calls.some(isPendingToolCall);

	// Artifacts from every call, in chronological order, deduped by id.
	const media = () => {
		const unique = new Map<string, AttachmentRef>();
		for (const call of props.calls) {
			for (const artifact of call.artifacts ?? []) {
				if (!unique.has(artifact.id)) unique.set(artifact.id, artifact);
			}
		}
		return [...unique.values()];
	};

	return (
		<section
			class="tool-bundle"
			data-error={errors() > 0 ? "" : undefined}
			data-expanded={expanded() ? "" : undefined}
		>
			<button
				type="button"
				class="tool-bundle-head"
				aria-expanded={expanded()}
				onClick={() => setExpanded((value) => !value)}
			>
				<span class="tool-bundle-chevron" aria-hidden="true">
					›
				</span>
				<span class="tool-bundle-summary">{bundleSummary(props.calls)}</span>
				<Show when={running()}>
					<span class="tool-bundle-meta">· running…</span>
				</Show>
				<Show when={media().length > 0}>
					<span class="tool-bundle-meta">· {media().length} media</span>
				</Show>
				<Show when={errors() > 0}>
					<span class="tool-bundle-errors">
						· {errors()} error{errors() === 1 ? "" : "s"}
					</span>
				</Show>
			</button>
			<Show when={media().length > 0}>
				<Attachments sessionId={props.sessionId} attachments={media()} />
			</Show>
			<Show when={expanded()}>
				<div class="tool-bundle-details">
					<For each={props.calls}>{(call) => <ToolCallRow tool={call} initialExpanded />}</For>
				</div>
			</Show>
		</section>
	);
}
