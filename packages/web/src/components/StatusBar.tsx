import type { BoxSummary } from "@vvtxn/client/protocol.ts";
import { streamState } from "#/state/session.ts";
import { formatCost } from "#/state/stats.ts";
import { inspectorOpen, toggleInspector } from "#/state/inspector.ts";

/**
 * The session's top bar: branch on the left, and on the right a compact cost
 * readout plus the toggle for the stats panel. Box state and the finer numbers
 * live in the panel itself — this bar stays a glance, not a dashboard.
 */
export function StatusBar(props: { branch: string | null; box?: BoxSummary | undefined }) {
	return (
		<header class="status-bar">
			<div class="status-left">
				<span class="status-meta">{props.branch ? `on ${props.branch}` : ""}</span>
			</div>
			<div class="status-right">
				<div class="status-stat">
					<span class="status-stat-key">cost</span>
					<span class="status-stat-value">{formatCost(streamState().cost)}</span>
				</div>
				<span class="status-sep" />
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
