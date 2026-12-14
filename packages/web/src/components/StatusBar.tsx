import { streamState } from "#/state/session.ts";
import { formatCost } from "#/state/format.ts";
import { inspectorOpen, toggleInspector } from "#/state/panels.ts";

/**
 * The session's top bar: branch, a compact cost readout, and the toggle for the
 * stats panel.
 *
 * Everything sits in one right-aligned group. The left edge is left empty on
 * purpose: the collapsed sidebar's expand chevron floats there, and a left-hand
 * label would sit under it.
 */
export function StatusBar(props: { branch: string | null }) {
	return (
		<header class="status-bar">
			<div class="status-group">
				<span class="status-meta">{props.branch ? `on ${props.branch}` : ""}</span>
				<div class="status-stat">
					<span class="status-stat-key">cost</span>
					<span class="status-stat-value">{formatCost(streamState().cost)}</span>
				</div>
				<button
					type="button"
					class="status-inspector-toggle"
					aria-expanded={inspectorOpen()}
					aria-controls="session-inspector"
					title={inspectorOpen() ? "Hide session stats" : "Show session stats"}
					onClick={toggleInspector}
				>
					stats
				</button>
			</div>
		</header>
	);
}
