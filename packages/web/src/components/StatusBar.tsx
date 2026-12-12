import { Show } from "solid-js";
import type { BoxSummary } from "@vvtxn/client/protocol.ts";
import { streamState } from "#/state/session.ts";

function boxLabel(box: BoxSummary): string {
	return `${box.image.replace(/^localhost\//, "")} · ${box.state}`;
}

export function StatusBar(props: { branch: string | null; box?: BoxSummary | undefined }) {
	return (
		<header class="status-bar">
			<div class="status-left">
				<Show when={props.branch}>
					<span class="status-meta">on {props.branch}</span>
				</Show>
			</div>
			<div class="status-right">
				<Show when={props.box}>
					{(box) => (
						<>
							<div class="status-stat" title={`${box().image} (${box().state})`}>
								<span class="status-stat-key">box</span>
								<span class="status-stat-value">{boxLabel(box())}</span>
							</div>
							<span class="status-sep" />
						</>
					)}
				</Show>
				<div class="status-stat">
					<span class="status-stat-key">cost</span>
					<span class="status-stat-value">${streamState().cost.toFixed(2)}</span>
				</div>
			</div>
		</header>
	);
}
