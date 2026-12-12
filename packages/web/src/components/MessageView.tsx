import { Show } from "solid-js";
import type { UIMessage } from "@vvtxn/relay/core/display.ts";
import { Attachments } from "./Attachments.tsx";
import { Markdown } from "./Markdown.tsx";
import { MentionText } from "./MentionText.tsx";

/**
 * A single prose chat turn. Roles are distinguished by a colored left border
 * (user `info`, agent `brand`) instead of terminal glyphs, and turns are
 * separated by the chat gap — no per-message panels. Tool activity is rendered
 * separately as collapsed bundles by `ToolBundle`, so this stays a text row.
 */
export function MessageView(props: { sessionId: string; msg: UIMessage }) {
	const hasText = () => props.msg.content.trim().length > 0;
	const attachments = () => props.msg.attachments ?? [];

	if (props.msg.role === "system") {
		return <div class="message system">{props.msg.content}</div>;
	}

	if (props.msg.role === "user") {
		return (
			<article class="message user">
				<div class="message-body">
					<Show when={hasText()}>
						<MentionText text={props.msg.content} />
					</Show>
					<Show when={attachments().length > 0}>
						<Attachments sessionId={props.sessionId} attachments={attachments()} />
					</Show>
				</div>
			</article>
		);
	}

	return (
		<article class="message agent">
			<div class="message-content">
				<Show when={hasText()}>
					<Markdown content={props.msg.content.trim()} />
				</Show>
			</div>
		</article>
	);
}
