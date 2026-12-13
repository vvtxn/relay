import { createMemo, createSignal, For, type JSX, onCleanup, Show } from "solid-js";
import { useQuery } from "@tanstack/solid-query";
import type { BoxLifecycleState, BoxSummary, OpenSessionResponse, RunSummary } from "@vvtxn/client/protocol.ts";
import { boxesQuery, runsQuery } from "#/api/queries.ts";
import { streamState } from "#/state/session.ts";
import { openDiffPreview } from "#/state/diff-preview.ts";
import { formatCost, formatDuration, formatTokens, runPhaseLabel } from "#/state/format.ts";
import { setInspectorOpen } from "#/state/inspector.ts";
import { changedFiles, sessionRun } from "#/state/stats.ts";

/**
 * Expanding right-hand panel with the live numbers behind one thread: run
 * phase, box state and resource allotment, time on task, tokens/cost, and the
 * files the agent changed.
 *
 * Nearly everything comes from the session stream store — the same folded state
 * the transcript renders, so the panel can never drift from it. The box pool and
 * the run list are the exceptions: they are queries, enabled only while the panel
 * is mounted, and read defensively so their first fetch cannot suspend the
 * session route (see "Query reads must stay inside their own Suspense boundary"
 * in AGENTS.md).
 */

/** Box lifecycle → what the dot and label say. */
const BOX_STATE_LABEL: Record<BoxLifecycleState, string> = {
	provisioning: "provisioning",
	starting: "starting",
	ready: "ready",
	busy: "busy (running a turn)",
	paused: "paused",
	stopped: "stopped",
	error: "error",
};

type StateTone = "running" | "warning" | "error" | "idle";

/** Which accent a lifecycle state takes; paused/stopped is not a failure. */
function boxStateTone(state: BoxLifecycleState): StateTone {
	switch (state) {
		case "ready":
		case "busy":
			return "running";
		case "paused":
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

function Row(props: { label: string; value: string; title?: string }) {
	return (
		<div class="inspector-row" title={props.title ?? props.value}>
			<span class="inspector-row-key">{props.label}</span>
			<span class="inspector-row-value">{props.value}</span>
		</div>
	);
}

/** The one row whose value is a dot + label rather than text. */
function StateRow(props: { tone: StateTone; label: string }) {
	return (
		<div class="inspector-row">
			<span class="inspector-row-key">state</span>
			<span class="inspector-state" data-tone={props.tone}>
				<span class="inspector-dot" />
				{props.label}
			</span>
		</div>
	);
}

function BoxDetails(props: { box: BoxSummary; leased: boolean }) {
	const box = () => props.box;
	return (
		<>
			<Show when={!props.leased}>
				<p class="inspector-note">no box leased right now — showing the last one used</p>
			</Show>
			<StateRow tone={boxStateTone(props.box.state)} label={BOX_STATE_LABEL[props.box.state]} />
			<Row label="profile" value={box().profile} />
			<Row label="cpu" value={`${box().cpus} vCPU`} />
			<Row label="memory" value={`${box().memoryMiB} MiB`} />
			<Row label="disk" value={`${box().rootDiskMiB} MiB`} />
			<Show when={box().capacity}>
				{(capacity) => (
					<>
						<div class="inspector-subhead">pool</div>
						<Row label="cpu" value={`${capacity().usedCpus} / ${capacity().maxCpus}`} />
						<Row label="memory" value={`${capacity().usedMemoryMiB} / ${capacity().maxMemoryMiB} MiB`} />
						<Row label="slots" value={`${capacity().running} / ${capacity().maxRunning}`} />
						<Show when={(capacity().queued ?? 0) > 0}>
							<Row label="queued" value={String(capacity().queued)} />
						</Show>
					</>
				)}
			</Show>
			<Row label="image" value={box().image.replace(/^localhost\//, "")} title={box().image} />
			<Show when={box().error}>{(error) => <p class="inspector-note inspector-error">{error()}</p>}</Show>
		</>
	);
}

function RunSection(props: { run: RunSummary | null; sessionStartedAt: string; queuePosition: number | null }) {
	const run = () => props.run;
	// One tick per second keeps both durations live without re-rendering the
	// transcript: only the two label nodes read the clock.
	const [now, setNow] = createSignal(Date.now());
	const timer = setInterval(() => setNow(Date.now()), 1_000);
	onCleanup(() => clearInterval(timer));

	const sessionAge = () => {
		const started = new Date(props.sessionStartedAt).getTime();
		return Number.isNaN(started) ? null : now() - started;
	};
	const runAge = () => {
		const active = run();
		if (!active) return null;
		const started = new Date(active.startedAt).getTime();
		return Number.isNaN(started) ? null : now() - started;
	};

	const phase = () => run()?.phase ?? streamState().phase;

	return (
		<Section title="run">
			<StateRow
				tone={streamState().running ? "running" : "idle"}
				label={streamState().running ? "running" : "idle"}
			/>
			<Row label="phase" value={runPhaseLabel(phase() ?? undefined) ?? "—"} />
			<Show when={props.queuePosition !== null}>
				<Row label="queue" value={`#${props.queuePosition}`} />
			</Show>
			<Show when={runAge()}>
				{(age) => <Row label="this run" value={formatDuration(age())} title="Since the current run started" />}
			</Show>
			<Row
				label="session"
				value={sessionAge() === null ? "—" : formatDuration(sessionAge()!)}
				title="Since this thread was created"
			/>
			<Show when={run()}>{(active) => <Row label="run id" value={active().runId.slice(0, 12)} />}</Show>
		</Section>
	);
}

function ChangedFiles() {
	const files = createMemo(() => changedFiles(streamState()));
	const totals = createMemo(() =>
		files().reduce((acc, file) => ({ adds: acc.adds + file.adds, deletes: acc.deletes + file.deletes }), {
			adds: 0,
			deletes: 0,
		}),
	);

	return (
		<>
			<div class="inspector-row">
				<span class="inspector-row-key">files</span>
				<span class="inspector-row-value">
					<Show when={files().length > 0} fallback={<span class="inspector-muted">no changes yet</span>}>
						<span class="inspector-change-stat">
							<span>{files().length}</span>
							<span class="inspector-adds">+{totals().adds}</span>
							<span class="inspector-dels">−{totals().deletes}</span>
						</span>
					</Show>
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
		</>
	);
}

export function SessionInspector(props: { sessionId: string; session: OpenSessionResponse }) {
	const boxes = useQuery(() => boxesQuery(true));
	const runs = useQuery(() => runsQuery(true));

	// Never read `.data` while a first fetch is in flight: that would suspend the
	// enclosing boundary and flash the boot screen on the session route.
	const pool = createMemo(() => (boxes.isPending ? [] : (boxes.data ?? [])));
	const runList = createMemo(() => (runs.isPending ? [] : (runs.data ?? [])));
	const run = createMemo(() => sessionRun(props.sessionId, runList()));

	/** The box this run leased, resolved against the pool for its capacity. */
	const leased = createMemo(() => {
		const id = streamState().boxId ?? run()?.boxId;
		return id ? (pool().find((box) => box.boxId === id) ?? null) : null;
	});
	/** No lease (idle thread): the most recently used box, so it still shows where last it ran. */
	const box = createMemo(() => {
		if (leased()) return leased();
		return [...pool()].sort((a, b) => (b.lastUsedAt > a.lastUsedAt ? 1 : -1))[0] ?? null;
	});

	return (
		<aside class="inspector" aria-label="Session stats">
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
				<RunSection
					run={run()}
					sessionStartedAt={props.session.header.timestamp}
					queuePosition={streamState().queuePosition}
				/>

				<Section title="tokens">
					<Row label="spent" value={formatTokens(streamState().tokens)} />
					<Row label="cost" value={formatCost(streamState().cost)} />
					<Row
						label="model"
						value={streamState().model?.label ?? streamState().model?.model.split("/").pop() ?? "—"}
						title={streamState().model?.model ?? ""}
					/>
				</Section>

				<Section title="workspace">
					<Row label="branch" value={props.session.branch ?? "—"} />
					<ChangedFiles />
				</Section>

				<Section title="box">
					<Show
						when={box()}
						fallback={
							<p class="inspector-note">{boxes.isPending ? "loading box pool…" : "no boxes enabled"}</p>
						}
					>
						{(current) => <BoxDetails box={current()} leased={leased() !== null} />}
					</Show>
				</Section>
			</div>
		</aside>
	);
}
