import { createEffect, createMemo, createSignal, Index, Match, Show, Switch } from "solid-js";
import { viewMessages } from "@vvtxn/client/session-state.ts";
import { bundleTranscript, type TranscriptBlock } from "@vvtxn/relay/core/transcript.ts";
import { streamState } from "#/state/session.ts";
import { MessageView } from "./MessageView.tsx";
import { ThreadLanding } from "./ThreadLanding.tsx";
import { ToolBundle } from "./ToolBundle.tsx";

const NEAR_BOTTOM_PX = 64;

type MessageBlock = Extract<TranscriptBlock, { kind: "message" }>;
type ToolsBlock = Extract<TranscriptBlock, { kind: "tools" }>;

const asMessage = (block: TranscriptBlock): MessageBlock | undefined => (block.kind === "message" ? block : undefined);
const asTools = (block: TranscriptBlock): ToolsBlock | undefined => (block.kind === "tools" ? block : undefined);

export function ChatView(props: { sessionId: string; model: string; version: string }) {
	let scrollRef: HTMLDivElement | undefined;
	const blocks = createMemo(() => bundleTranscript(viewMessages(streamState())));
	const [stuck, setStuck] = createSignal(true);

	const updateStuck = () => {
		if (!scrollRef) return;
		setStuck(scrollRef.scrollHeight - scrollRef.scrollTop - scrollRef.clientHeight < NEAR_BOTTOM_PX);
	};

	const scrollToBottom = () => {
		if (!scrollRef) return;
		scrollRef.scrollTop = scrollRef.scrollHeight;
		setStuck(true);
	};

	// Auto-scroll only while the user is already at the bottom, so streaming
	// output never yanks the viewport away from earlier messages.
	createEffect(() => {
		blocks();
		// oxlint-disable-next-line no-unused-expressions -- signal read for tracking
		streamState().draftText;
		if (stuck()) scrollToBottom();
	});

	return (
		<div class="chat-wrap">
			<div class="chat" ref={scrollRef} onScroll={updateStuck}>
				<Show
					when={blocks().length > 0}
					fallback={
						<div class="welcome">
							<ThreadLanding
								title="New thread"
								subtitle="Describe a task below to start. Relay reads and edits inside this workspace and shows every step as it happens."
								meta={
									<div class="welcome-meta">
										<span>v{props.version}</span>
										<span>
											{streamState().model?.label ??
												streamState().model?.model.split("/").pop() ??
												props.model.split("/").pop()}
										</span>
									</div>
								}
								steps={[
									{
										title: "Send a message",
										copy: "One sentence is enough — Relay asks if it needs more detail.",
									},
									{
										title: "Mention files with @",
										copy: "Point the agent at the exact files it should read first.",
									},
									{
										title: "Press Stop to cancel",
										copy: "A running answer can be interrupted at any point.",
									},
								]}
							/>
						</div>
					}
				>
					{/* Index keeps rows stable by position: streamed deltas only update the
					 * growing tail instead of recreating (and collapsing) every row. */}
					<Index each={blocks()}>
						{(block) => (
							<Switch>
								<Match when={asMessage(block())}>
									{(message) => <MessageView sessionId={props.sessionId} msg={message().msg} />}
								</Match>
								<Match when={asTools(block())}>
									{(tools) => <ToolBundle sessionId={props.sessionId} calls={tools().calls} />}
								</Match>
							</Switch>
						)}
					</Index>
				</Show>
			</div>
			<Show when={!stuck()}>
				<button type="button" class="scroll-bottom" onClick={scrollToBottom}>
					Jump to latest
				</button>
			</Show>
		</div>
	);
}
