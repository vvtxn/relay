import { Show } from "solid-js";
import type { UIMessage } from "@vvtxn/relay/core/display.ts";
import { Attachments } from "./Attachments.tsx";
import { Markdown } from "./Markdown.tsx";
import { MentionText } from "./MentionText.tsx";
import { ToolCalls } from "./ToolCalls.tsx";

/**
 * A single chat turn. Roles are distinguished by a colored left border (user
 * `info`, agent `brand`) instead of terminal glyphs, and turns are separated by
 * the chat gap — no per-message panels. Tool activity is the only element on a
 * background (`surface`), rendered as collapsed per-call rows by `ToolCalls`.
 */
export function MessageView(props: { sessionId: string; msg: UIMessage }) {
	const hasText = () => props.msg.content.trim().length > 0;
	const toolCalls = () => props.msg.toolCalls ?? [];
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
		<article class="message agent" data-tools={toolCalls().length > 0 ? "" : undefined}>
			<div class="message-content">
				<Show when={hasText()}>
					<Markdown content={props.msg.content.trim()} />
				</Show>
				<Show when={toolCalls().length > 0}>
					<ToolCalls toolCalls={toolCalls()} sessionId={props.sessionId} />
				</Show>
			</div>
		</article>
	);
}
