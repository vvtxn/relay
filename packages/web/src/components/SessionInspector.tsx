import { createMemo, For, type JSX, Show } from "solid-js";
import { useQuery } from "@tanstack/solid-query";
import type { RemoteState, RemoteSummary, RunSummary } from "@vvtxn/client/protocol.ts";
import { runsQuery } from "#/api/queries.ts";
import { streamState } from "#/state/session.ts";
import { openDiffPreview } from "#/state/diff-preview.ts";
import { formatCost, formatTokens, runPhaseLabel } from "#/state/format.ts";
import { setInspectorOpen } from "#/state/panels.ts";
import { changedFiles, formatMiB, sessionRun } from "#/state/stats.ts";

/**
 * The stats panel beside a thread: what the run is costing and what it changed.
 *
 * Deliberately narrow in scope — numbers that are not visible anywhere else.
 * State already on screen is not repeated here: the branch is in the status
 * bar, the model in the composer, and the run's own state is the phase pill.
 *
 * Nearly everything comes from the session stream store — the same folded state
 * the transcript renders, so the panel can never drift from it. The box pool and
 * the run list are the exceptions: they are queries, enabled only while the panel
 * is open, and read defensively so their first fetch cannot suspend the session
 * route (see "Query reads must stay inside their own Suspense boundary" in
 * AGENTS.md).
 */

/** Thread remote lifecycle → the single word the panel prints. */
const REMOTE_STATE_LABEL: Record<RemoteState, string> = {
	cold: "cold",
	starting: "starting",
	warm: "warm",
	asleep: "asleep",
	stopped: "stopped",
	error: "error",
};

type Tone = "running" | "warning" | "error" | "idle";

/** Which accent a lifecycle state takes; asleep/stopped is not a failure. */
function remoteStateTone(state: RemoteState): Tone {
	switch (state) {
		case "warm":
			return "running";
		case "asleep":
		case "stopped":
			return "warning";
		case "error":
			return "error";
		default:
			return "idle";
	}
}

function Section(props: { title: string; children: JSX.Element }) {
	return (
		<section class="inspector-section">
			<h2 class="inspector-section-title">{props.title}</h2>
			{props.children}
		</section>
	);
}

/** A dot + label, for anything that names a lifecycle state. */
function StatusPill(props: { tone: Tone; label: string }) {
	return (
		<span class="inspector-pill" data-tone={props.tone}>
			<span class="inspector-dot" />
			{props.label}
		</span>
	);
}

/** One big number over its label: the panel's main readout. */
function Tile(props: { value: string; label: string }) {
	return (
		<div class="inspector-tile">
			<span class="inspector-tile-value">{props.value}</span>
			<span class="inspector-tile-key">{props.label}</span>
		</div>
	);
}

/** A `used / max` bar: the pool's consumption, not the box's allotment. */
function Meter(props: { label: string; used: number; max: number; text: string }) {
	const pct = () => (props.max > 0 ? Math.min(100, Math.round((props.used / props.max) * 100)) : 0);
	return (
		<div class="inspector-meter" title={`${props.text} (${pct()}%)`}>
			<span class="inspector-meter-key">{props.label}</span>
			<span class="inspector-meter-track">
				<span class="inspector-meter-fill" style={{ width: `${pct()}%` }} />
			</span>
			<span class="inspector-meter-value">{props.text}</span>
		</div>
	);
}

function BoxSection(props: { remote: RemoteSummary | null }) {
	const remote = () => props.remote;
	const box = () => remote()?.box ?? null;
	const note = () => {
		switch (remote()?.state) {
			case "cold":
				return "no remote yet — the first tool call starts one";
			case "asleep":
				return "paused — processes resume on the next tool call";
			case "stopped":
				return "cold — workspace and logs persist; processes do not";
			case "starting":
				return "provisioning the thread's box…";
			default:
				return null;
		}
	};
	return (
		<Section title="remote">
			<Show when={remote()} fallback={<p class="inspector-note">none</p>}>
				{(current) => (
					<>
						<div class="inspector-line">
							<StatusPill
								tone={remoteStateTone(current().state)}
								label={REMOTE_STATE_LABEL[current().state]}
							/>
							<Show when={box()}>
								{(active) => <span class="inspector-line-meta">{active().profile}</span>}
							</Show>
						</div>
						<Show when={box()}>
							{(active) => (
								<>
									<p class="inspector-note">
										{active().boxId} · {active().cpus} vCPU · {formatMiB(active().memoryMiB)} ·{" "}
										{formatMiB(active().rootDiskMiB)} disk
									</p>
									<Show when={active().capacity}>
										{(capacity) => (
											<div class="inspector-meters">
												<Meter
													label="cpu"
													used={capacity().usedCpus}
													max={capacity().maxCpus}
													text={`${capacity().usedCpus} / ${capacity().maxCpus}`}
												/>
												<Meter
													label="mem"
													used={capacity().usedMemoryMiB}
													max={capacity().maxMemoryMiB}
													text={`${formatMiB(capacity().usedMemoryMiB)} / ${formatMiB(capacity().maxMemoryMiB)}`}
												/>
												<Meter
													label="slots"
													used={capacity().running}
													max={capacity().maxRunning}
													text={`${capacity().running} / ${capacity().maxRunning}`}
												/>
											</div>
										)}
									</Show>
								</>
							)}
						</Show>
						<Show when={note()}>{(text) => <p class="inspector-note">{text()}</p>}</Show>
						<Show when={current().error ?? box()?.error}>
							{(error) => <p class="inspector-note inspector-error">{error()}</p>}
						</Show>
					</>
				)}
			</Show>
		</Section>
	);
}

function ChangesSection() {
	const files = createMemo(() => changedFiles(streamState()));
	const totals = createMemo(() =>
		files().reduce((acc, file) => ({ adds: acc.adds + file.adds, deletes: acc.deletes + file.deletes }), {
			adds: 0,
			deletes: 0,
		}),
	);

	return (
		<Section title="changes">
			<Show when={files().length > 0} fallback={<p class="inspector-note">no files changed yet</p>}>
				<div class="inspector-line">
					<span class="inspector-line-meta">
						{files().length} {files().length === 1 ? "file" : "files"}
					</span>
					<span class="inspector-change-stat">
						<span class="inspector-adds">+{totals().adds}</span>
						<span class="inspector-dels">−{totals().deletes}</span>
					</span>
				</div>
				<ul class="inspector-files">
					<For each={files()}>
						{(file) => (
							<li>
								<button
									type="button"
									class="inspector-file"
									title={`${file.path}${file.touches > 1 ? ` (${file.touches} edits)` : ""} — review diff`}
									onClick={() =>
										openDiffPreview({
											name: file.path.split("/").pop() ?? file.path,
											path: file.path,
											diff: file.diff,
										})
									}
								>
									<span class="inspector-file-path">{file.path}</span>
									<span class="inspector-file-stat">
										<span class="inspector-adds">+{file.adds}</span>
										<span class="inspector-dels">−{file.deletes}</span>
									</span>
								</button>
							</li>
						)}
					</For>
				</ul>
			</Show>
		</Section>
	);
}

/** Run state as one pill: the phase already implies running, so no second row. */
function RunSection(props: { run: RunSummary | null; queuePosition: number | null }) {
	const phase = () => props.run?.phase ?? streamState().phase;
	const running = () => streamState().running;
	const label = () => (running() ? (runPhaseLabel(phase() ?? undefined) ?? "running") : "idle");
	return (
		<Section title="run">
			<div class="inspector-line">
				<StatusPill tone={running() ? "running" : "idle"} label={label()} />
				<Show when={props.queuePosition !== null}>
					<span class="inspector-line-meta">queued #{props.queuePosition}</span>
				</Show>
			</div>
		</Section>
	);
}

export function SessionInspector(props: { sessionId: string; open: boolean }) {
	// Poll only while the panel is open: a closed panel costs nothing.
	const runs = useQuery(() => runsQuery(props.open));

	// Never read `.data` while a first fetch is in flight: that would suspend the
	// enclosing boundary and flash the boot screen on the session route.
	const runList = createMemo(() => (runs.isPending ? [] : (runs.data ?? [])));
	const run = createMemo(() => sessionRun(props.sessionId, runList()));
	const remote = createMemo(() => streamState().remote);

	return (
		<aside
			id="session-inspector"
			class="inspector"
			data-collapsed={props.open ? undefined : ""}
			aria-label="Session stats"
			aria-hidden={props.open ? undefined : "true"}
		>
			{/* Fixed-width inner: the width animation clips it instead of reflowing text. */}
			<div class="inspector-inner" inert={props.open ? undefined : true}>
				<header class="inspector-head">
					<span class="inspector-title">stats</span>
					<button
						type="button"
						class="inspector-close"
						aria-label="Collapse stats panel"
						title="Collapse"
						onClick={() => setInspectorOpen(false)}
					>
						×
					</button>
				</header>

				<div class="inspector-body">
					<RunSection run={run()} queuePosition={streamState().queuePosition} />

					<Section title="spend">
						<div class="inspector-tiles">
							<Tile value={formatTokens(streamState().tokens)} label="tokens" />
							<Tile value={formatCost(streamState().cost)} label="cost" />
						</div>
					</Section>

					<ChangesSection />
					<BoxSection remote={remote()} />
				</div>
			</div>
		</aside>
	);
}
