import { For, Show } from "solid-js";
import { attachmentUrl, type AttachmentRef } from "@vvtxn/relay/core/artifacts.ts";
import { absoluteUrl } from "#/api/client.ts";

/**
 * Media gallery for one message or tool result. Images open full size in a new
 * tab; videos play inline with their poster frame when one was generated.
 */
export function Attachments(props: { sessionId: string; attachments: AttachmentRef[] }) {
	return (
		<div class="attachments">
			<For each={props.attachments}>
				{(attachment) => <Attachment sessionId={props.sessionId} attachment={attachment} />}
			</For>
		</div>
	);
}

function Attachment(props: { sessionId: string; attachment: AttachmentRef }) {
	const url = () => absoluteUrl(attachmentUrl(props.sessionId, props.attachment));
	const poster = () => {
		const thumbnail = props.attachment.thumbnail;
		return thumbnail ? absoluteUrl(attachmentUrl(props.sessionId, thumbnail)) : undefined;
	};
	const video = () => props.attachment.mime.startsWith("video/");

	return (
		<figure class="attachment">
			<Show
				when={video()}
				fallback={
					<a href={url()} target="_blank" rel="noreferrer noopener">
						<img src={url()} alt={props.attachment.name} loading="lazy" />
					</a>
				}
			>
				<video src={url()} poster={poster()} controls preload="metadata" />
			</Show>
			<figcaption>{props.attachment.name}</figcaption>
		</figure>
	);
}
