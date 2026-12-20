import { entriesToUIMessages, getToolDisplayName, type UIMessage } from "@vvtxn/relay/core/display.ts";
import type { ConfigResponse, LlmModelSelection, ServerEvent } from "@vvtxn/client/protocol.ts";
import {
	applyServerEvent,
	initialSessionStreamState,
	resetSessionStreamState,
	type SessionStatus,
	type SessionStreamState,
	viewMessages,
} from "@vvtxn/client/session-state.ts";
import { batch, signal, untracked } from "@preact/signals-core";
import { run } from "#/tui/render/index.ts";
import { Box, CommandPalette, ScrollArea, Spinner, Text, TextInput, WelcomeScreen } from "#/tui/render/components.tsx";
import { getHookKey, hasCleanup, setCleanup, useSignal, useSignalEffect } from "#/tui/render/hooks/signals.ts";
import { useTextInput, type VimMode } from "#/tui/render/hooks/text-input.ts";
import { type CommandPaletteItem, useCommandPalette } from "#/tui/render/hooks/command-palette.ts";
import { inputManager } from "#/tui/core/input.ts";
import { useProjectFiles } from "./hooks/project-files.ts";
import { getClient, serverUrl } from "./client.ts";
import { requestedSession, resumeRequested, workspaceCwd } from "./config.ts";
import { openBrowser } from "./open.ts";
import { theme } from "#/tui/theme.ts";
import { activeGraphicsProtocol } from "./graphics.ts";
import { VERSION } from "../version.ts";
import { StatusBar } from "./components/status-bar.tsx";
import { BootError, BootScreen } from "./components/boot-screen.tsx";
import { MessageView, ToolBundleView } from "./components/chat.tsx";
import { DiffViewer } from "./components/diff.tsx";
import { prettyDiff, type DiffView } from "@vvtxn/relay/core/diff-view.ts";
import { collectSessionDiffs, type SessionDiff } from "./diffs.ts";
import { bundleTranscript, type TranscriptBlock } from "@vvtxn/relay/core/transcript.ts";

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

const COMMANDS: CommandPaletteItem[] = [
	{ id: "new-chat", title: "New Chat", description: "Start a new conversation", keywords: ["clear", "reset"] },
	{
		id: "threads",
		title: "Threads",
		description: "Switch to a previous session",
		keywords: ["sessions", "history"],
	},
	{
		id: "model",
		title: "Model",
		description: "Switch the model for this thread",
		keywords: ["models", "llm", "switch", "provider"],
	},
	{
		id: "web",
		title: "Open in Browser",
		description: "Open this session in the web client",
		keywords: ["browser", "web", "url"],
	},
	{
		id: "diffs",
		title: "Review Changes",
		description: "Open the latest edit/write diff",
		keywords: ["diff", "diffs", "changes", "patch"],
	},
	{ id: "quit", title: "Quit", description: "Exit the agent", keywords: ["exit", "close"] },
];

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

type AgentStatus = SessionStatus;

function formatStatus(state: SessionStreamState): string {
	switch (state.phase) {
		case "preparing-workspace":
			return "Preparing workspace...";
		case "queued":
			return state.queuePosition !== null ? `Waiting for box (#${state.queuePosition})...` : "Waiting for box...";
		case "starting-box":
			return "Starting box...";
	}
	const status: AgentStatus = state.status;
	switch (status.kind) {
		case "idle":
			return "Ready";
		case "thinking":
			return "Thinking...";
		case "writing":
			return "Writing...";
		case "running_tool":
			return `Running ${getToolDisplayName(status.toolName)}...`;
	}
}

// ---------------------------------------------------------------------------
// Main App
// ---------------------------------------------------------------------------

interface TranscriptView {
	messages: UIMessage[];
	blocks: TranscriptBlock[];
	hasDiffs: boolean;
}

/**
 * Transcript rows depend only on the committed stream state, so they are
 * derived once per state object. A palette keystroke, spinner tick, or any
 * other signal write re-invokes `App`, but reusing this view keeps those
 * frames from re-folding the whole history (`viewMessages` +
 * `bundleTranscript` + the diff scan). Keyed by state identity, so entries
 * are evicted with the state itself.
 */
const transcriptCache = new WeakMap<SessionStreamState, TranscriptView>();

function transcriptView(state: SessionStreamState): TranscriptView {
	const cached = transcriptCache.get(state);
	if (cached) return cached;
	const messages = viewMessages(state);
	const view: TranscriptView = {
		messages,
		blocks: bundleTranscript(messages),
		hasDiffs: messages.some((message) => message.toolCalls?.some((call) => call.diff !== undefined)),
	};
	transcriptCache.set(state, view);
	return view;
}

interface AppProps {
	onQuit: () => void;
	initialSessionId: string;
	info: ConfigResponse;
}

function App({ onQuit, initialSessionId, info }: AppProps) {
	const input = useSignal("");
	const cursor = useSignal(0);
	const mode = useSignal<VimMode>("INSERT");
	const sessionId = useSignal<string | null>(initialSessionId);
	const branchName = useSignal<string | null>(null);
	const boxLabel = useSignal<string>("");
	const stream = useSignal<SessionStreamState>(initialSessionStreamState);
	const modelSelection = useSignal<LlmModelSelection | null>(null);
	const escPrimed = useSignal(false);
	/** True while any modal (palette or diff review) owns the screen. */
	const modalActive = useSignal(false);

	// The TUI re-invokes component functions on every render, so cross-render
	// state lives in persisted signals. `sync.pending` accumulates events off
	// the render signal; `stream` is flushed on a 50ms throttle for text deltas
	// and immediately for structural events.
	const sync = useSignal<{
		pending: SessionStreamState;
		timer: ReturnType<typeof setTimeout> | null;
		syncing: boolean;
	}>({
		pending: initialSessionStreamState,
		timer: null,
		syncing: false,
	});
	/** Session id whose history is still loading — shows a hint instead of the welcome screen. */
	const loadingSession = useSignal<string | null>(null);
	/**
	 * Open diff review: the session's diffs at the time it was opened, the
	 * selected position, and pre-built full-context rows. Held by value so
	 * streamed events behind the overlay never close or re-parse it.
	 */
	const diffViewer = useSignal<{
		diffs: SessionDiff[];
		index: number;
		view: DiffView;
	} | null>(null);

	const pushStream = () => {
		sync.value.syncing = false;
		// A modal owns the frame while it is open: events keep folding into
		// `sync.pending`, and the close effect below pushes one fresh commit.
		// This keeps dialog keystrokes from competing with 50ms stream flushes
		// painting a transcript that the opaque overlay hides anyway.
		if (modalActive.value) return;
		stream.value = sync.value.pending;
	};

	const syncStream = (force = false) => {
		if (force) {
			if (sync.value.timer) clearTimeout(sync.value.timer);
			sync.value.timer = null;
			pushStream();
			return;
		}
		if (sync.value.syncing || modalActive.value) return;
		sync.value.syncing = true;
		sync.value.timer = setTimeout(() => {
			sync.value.timer = null;
			pushStream();
		}, 50);
	};

	const showError = (message: string) => {
		sync.value.pending = applyServerEvent(sync.value.pending, { type: "error", message });
		syncStream(true);
	};

	const refreshSession = async () => {
		const id = sessionId.value;
		if (!id) return;
		try {
			const response = await getClient().openSession(id);
			if (sessionId.value !== id) return;
			const running = response.running;
			const live = sync.value.pending;
			sync.value.pending = {
				...live,
				messages: entriesToUIMessages(response.entries),
				// The SSE `run_state` snapshot may have arrived first. Keep its
				// draft and queue state when attaching to an active run; only reset
				// them once the run has actually finished.
				...(running ? {} : { draftText: "", draftToolCalls: [], toolCallIndex: {} }),
				running,
				phase: running ? (live.phase ?? response.runPhase ?? "running") : null,
				runId: running ? live.runId : null,
				boxId: running ? (live.boxId ?? response.remote?.box?.boxId ?? null) : null,
				queuePosition: running ? live.queuePosition : null,
				status: running ? (live.status.kind === "idle" ? { kind: "thinking" } : live.status) : { kind: "idle" },
				cost: running ? Math.max(live.cost, response.cost) : response.cost,
			};
			syncStream(true);
			branchName.value = response.branch;
			modelSelection.value = response.header.model ?? null;
			boxLabel.value = response.remote?.box
				? `${response.remote.box.image.replace(/^localhost\//, "")} · ${response.remote.state}`
				: "";
			loadingSession.value = null;
		} catch {
			// Keep the current view on transient failures
			loadingSession.value = null;
		}
	};

	// -----------------------------------------------------------------------
	// SSE event folding
	// -----------------------------------------------------------------------

	const foldEvent = (event: ServerEvent) => {
		sync.value.pending = applyServerEvent(sync.value.pending, event);
		syncStream(event.type !== "text_delta");
		if (event.type === "model_changed") {
			modelSelection.value = {
				preset: event.preset,
				model: event.model,
				...(event.contextTokens ? { contextTokens: event.contextTokens } : {}),
			};
		}
		if (event.type === "remote_status") {
			boxLabel.value = event.remote.box
				? `${event.remote.box.image.replace(/^localhost\//, "")} · ${event.remote.state}`
				: "";
		}
		if (event.type === "run_finished") void refreshSession();
	};

	// -----------------------------------------------------------------------
	// Session stream — one subscription per session, reconnect with backoff
	// -----------------------------------------------------------------------

	useSignalEffect(() => {
		const id = sessionId.value;
		if (!id) return;
		const ac = new AbortController();
		let backoff = 500;

		void (async () => {
			while (!ac.signal.aborted) {
				try {
					for await (const event of getClient().subscribe(id, { signal: ac.signal })) {
						if (sessionId.value !== id) break;
						foldEvent(event);
					}
				} catch (error) {
					if (ac.signal.aborted || sessionId.value !== id) break;
					showError(`Stream error: ${error instanceof Error ? error.message : String(error)}`);
				}
				if (ac.signal.aborted || sessionId.value !== id) break;
				await new Promise((resolve) => setTimeout(resolve, backoff));
				backoff = Math.min(backoff * 2, 5000);
			}
		})();

		// Load the session content (branch, tokens, history) for the new id
		void refreshSession();

		return () => ac.abort();
	});

	// -----------------------------------------------------------------------
	// Diff review overlay
	// -----------------------------------------------------------------------

	const openDiffViewer = (index?: number) => {
		// Read pending state so diffs folded behind a frozen overlay are included.
		const diffs = collectSessionDiffs(viewMessages(sync.value.pending));
		if (diffs.length === 0) return;
		const next = Math.max(0, Math.min(index ?? diffs.length - 1, diffs.length - 1));
		const diff = diffs[next];
		if (!diff) return;
		diffViewer.value = { diffs, index: next, view: prettyDiff(diff.diff, { context: true }) };
	};

	const cycleDiffViewer = (delta: number) => {
		const current = diffViewer.value;
		if (!current) return;
		// Rebuild so changes that arrived while the overlay was open are included.
		const diffs = collectSessionDiffs(viewMessages(sync.value.pending));
		if (diffs.length === 0) {
			diffViewer.value = null;
			return;
		}
		const index = (current.index + delta + diffs.length) % diffs.length;
		const diff = diffs[index];
		if (!diff) return;
		diffViewer.value = { diffs, index, view: prettyDiff(diff.diff, { context: true }) };
	};

	const closeDiffViewer = () => {
		diffViewer.value = null;
	};

	// -----------------------------------------------------------------------
	// Actions
	// -----------------------------------------------------------------------

	const handleSubmit = (value: string) => {
		const id = sessionId.value;
		if (!value.trim() || stream.value.running || !id) return;

		sync.value.pending = {
			...sync.value.pending,
			messages: [...sync.value.pending.messages, { role: "user", content: value }],
			running: true,
			phase: "preparing-workspace",
			queuePosition: null,
			status: { kind: "thinking" },
		};
		syncStream(true);
		batch(() => {
			input.value = "";
			cursor.value = 0;
		});

		void (async () => {
			try {
				const model = modelSelection.value;
				await getClient().sendMessage(
					id,
					value,
					model
						? {
								preset: model.preset,
								model: model.model,
								...(model.contextTokens ? { contextTokens: model.contextTokens } : {}),
							}
						: undefined,
				);
			} catch (error) {
				sync.value.pending = {
					...sync.value.pending,
					running: false,
					phase: null,
					runId: null,
					boxId: null,
					queuePosition: null,
					status: { kind: "idle" },
				};
				syncStream(true);
				showError(error instanceof Error ? error.message : String(error));
			}
		})();
	};

	const openSessionById = (id: string) => {
		if (sessionId.value === id) return;
		closeDiffViewer();
		sessionId.value = id;
		sync.value.pending = resetSessionStreamState();
		modelSelection.value = null;
		syncStream(true);
		branchName.value = null;
		loadingSession.value = id;
		// History + stream arrive via the session effect (refresh + subscribe)
	};

	const startNewChat = async () => {
		closeDiffViewer();
		try {
			const response = await getClient().createSession(workspaceCwd(), { forceNew: true });
			sessionId.value = response.id;
			sync.value.pending = resetSessionStreamState();
			modelSelection.value = null;
			syncStream(true);
			branchName.value = null;
			loadingSession.value = null;
		} catch (error) {
			showError(error instanceof Error ? error.message : String(error));
		}
	};

	// -----------------------------------------------------------------------
	// Palettes
	// -----------------------------------------------------------------------

	const fileMentionStart = useSignal<number | null>(null);
	const projectFiles = useProjectFiles(() => sessionId.value);

	// Index files eagerly (once per workspace) so `@` opens with data present
	// instead of an empty list that fills in a moment later. `untracked` keeps
	// the hook's status/cache reads off this effect's dependency set.
	useSignalEffect(() => {
		const id = sessionId.value;
		if (!id) return;
		untracked(() => projectFiles.startIndexing());
	});

	const threadItems = useSignal<CommandPaletteItem[]>([]);
	const modelItems = useSignal<CommandPaletteItem[]>([]);

	const threadsPalette = useCommandPalette({
		items: threadItems.value,
		openKey: null,
		maxResults: 20,
		onSelect: (item) => {
			// Switching does not stop the old run: it continues on the server and
			// stays reachable through `/threads` or another CLI instance.
			openSessionById(item.id);
		},
	});

	const filePalette = useCommandPalette({
		items: projectFiles.files.value,
		openKey: null,
		maxResults: 10,
		onSelect: (item) => {
			const start = fileMentionStart.value;
			if (start !== null) {
				const insertText = `@${item.title} `;
				batch(() => {
					input.value = input.value.slice(0, start) + insertText + input.value.slice(start + 1);
					cursor.value = start + insertText.length;
					fileMentionStart.value = null;
				});
			}
		},
		onDismiss: () => {
			const start = fileMentionStart.value;
			if (start !== null) {
				batch(() => {
					input.value = input.value.slice(0, start) + input.value.slice(start + 1);
					cursor.value = start;
					fileMentionStart.value = null;
				});
			}
		},
	});

	const palette = useCommandPalette({
		items: COMMANDS,
		mode,
		// The review overlay owns the keyboard while it is open.
		openKey: diffViewer.value === null ? "/" : null,
		onSelect: (item) => {
			if (item.id === "new-chat") {
				void startNewChat();
			} else if (item.id === "model") {
				void openModelPalette();
			} else if (item.id === "threads") {
				void Promise.all([getClient().listSessions(workspaceCwd()), getClient().listRuns()])
					.then(([response, runs]) => {
						const bySession = new Map(runs.runs.map((run) => [run.sessionId, run]));
						threadItems.value = response.sessions.map((s) => {
							const date = new Date(s.timestamp);
							const label = date.toLocaleString();
							const preview = s.firstUserMessage
								? s.firstUserMessage.length > 45
									? s.firstUserMessage.slice(0, 45) + "…"
									: s.firstUserMessage
								: "(empty session)";
							const run = bySession.get(s.id) ?? bySession.get(s.reference);
							const status = run
								? run.phase === "queued" && run.queuePosition !== undefined
									? `queued #${run.queuePosition}`
									: run.phase.replace(/-/g, " ")
								: "idle";
							return {
								id: s.reference,
								title: `${preview} · ${status}`,
								description: label,
								keywords: [s.id, ...(run ? [run.runId] : [])],
							};
						});
						threadsPalette.openPalette();
					})
					.catch((error) => {
						showError(error instanceof Error ? error.message : String(error));
					});
			} else if (item.id === "web") {
				const id = sessionId.value;
				openBrowser(id ? `${info.webUrl}/s/${id}` : info.webUrl);
			} else if (item.id === "diffs") {
				openDiffViewer();
			} else if (item.id === "quit") {
				onQuit();
			}
		},
	});

	const modelPalette = useCommandPalette({
		items: modelItems.value,
		openKey: null,
		maxResults: 40,
		onSelect: (item) => {
			const [preset, model, context] = item.id.split("::");
			if (!preset || !model) return;
			const contextTokens = context ? Number(context) : undefined;
			modelSelection.value = {
				preset,
				model,
				...(contextTokens && Number.isFinite(contextTokens) ? { contextTokens } : {}),
			};
		},
	});

	async function refreshModelItems(): Promise<number> {
		const catalog = await getClient().listModelCatalog();
		const items = catalog.groups.flatMap((group) =>
			group.models.map((model) => ({
				id: `${group.preset}::${model.id}::${model.contextTokens ?? ""}`,
				title: model.label,
				description: `${group.label}${model.contextTokens ? ` · ${Math.round(model.contextTokens / 1000)}k context` : ""}`,
				keywords: [group.preset, model.id],
			})),
		);
		if (items.length > 0) modelItems.value = items;
		return items.length;
	}

	async function openModelPalette(): Promise<void> {
		// With a warmed catalog the palette opens on the same frame and refreshes
		// behind itself; the fetch is only on the critical path on a cold start.
		if (modelItems.value.length > 0) {
			modelPalette.openPalette();
			void refreshModelItems().catch(() => {});
			return;
		}
		try {
			const count = await refreshModelItems();
			if (count === 0) {
				showError("No subscriptions connected. Connect one in Settings.");
				return;
			}
			modelPalette.openPalette();
		} catch (error) {
			showError(error instanceof Error ? error.message : String(error));
		}
	}

	// Warm the model catalog at boot so ctrl+s is instant on first use.
	useSignalEffect(() => {
		void refreshModelItems().catch(() => {});
	});

	// Track whether a modal owns the screen (read by the stream-flush gate) and
	// push the deferred transcript once the last one closes.
	modalActive.value =
		palette.open.value ||
		modelPalette.open.value ||
		filePalette.open.value ||
		threadsPalette.open.value ||
		diffViewer.value !== null;

	useSignalEffect(() => {
		if (modalActive.value) return;
		if (sync.value.timer) {
			clearTimeout(sync.value.timer);
			sync.value.timer = null;
		}
		pushStream();
	});

	useTextInput({
		value: input,
		cursorPosition: cursor,
		mode,
		focused: diffViewer.value === null,
		onSubmit: handleSubmit,
		onCharInserted: (char, cursorPos) => {
			if (char === "@" && !filePalette.open.value && !palette.open.value && !stream.value.running) {
				fileMentionStart.value = cursorPos - 1;
				projectFiles.startIndexing();
				filePalette.openPalette();
			}
		},
	});

	// Ctrl+S opens the thread model palette. Registered after the palettes so an
	// open palette owns the keyboard, and before the diff/cancel handlers.
	const modelKey = getHookKey();
	if (!hasCleanup(modelKey)) {
		const cleanup = inputManager.onKeyGlobal((event) => {
			if (!event.ctrl || event.key !== "s") return false;
			if (diffViewer.value) return true;
			void openModelPalette();
			return true;
		});
		setCleanup(modelKey, cleanup);
	}

	// Diff review keys are registered after the palettes (so an open palette
	// consumes them) and before cancel (so Escape closes the overlay instead of
	// priming run cancellation). Navigation keys fall through to the overlay's
	// ScrollArea; every other key is swallowed so the composer can't type behind it.
	const diffViewerKey = getHookKey();
	if (!hasCleanup(diffViewerKey)) {
		const cleanup = inputManager.onKeyGlobal((event) => {
			if (event.ctrl && event.key === "o") {
				if (diffViewer.value) closeDiffViewer();
				else openDiffViewer();
				return true;
			}

			if (!diffViewer.value) return false;

			if (event.key === "escape" || event.key === "q") {
				closeDiffViewer();
				return true;
			}
			if (!event.ctrl && !event.meta && event.key === "n") {
				cycleDiffViewer(1);
				return true;
			}
			if (!event.ctrl && !event.meta && event.key === "p") {
				cycleDiffViewer(-1);
				return true;
			}
			if (event.ctrl && event.key === "c") return false;

			if (["up", "down", "pageup", "pagedown", "wheelup", "wheeldown", "mouse"].includes(event.key)) return false;
			return true;
		});
		setCleanup(diffViewerKey, cleanup);
	}

	// Double-Esc to cancel the running turn (only when loading, so it doesn't
	// conflict with vim mode toggle)
	const cancelKey = getHookKey();
	if (!hasCleanup(cancelKey)) {
		let lastEsc = 0;
		let escTimer: ReturnType<typeof setTimeout> | null = null;
		const cleanup = inputManager.onKeyGlobal((event) => {
			if (event.key !== "escape" || !stream.value.running) return false;
			const id = sessionId.value;
			if (!id) return false;
			const now = Date.now();
			if (now - lastEsc < 1500) {
				void getClient()
					.cancel(id)
					.catch(() => {});
				lastEsc = 0;
				escPrimed.value = false;
				if (escTimer) {
					clearTimeout(escTimer);
					escTimer = null;
				}
			} else {
				lastEsc = now;
				escPrimed.value = true;
				if (escTimer) clearTimeout(escTimer);
				escTimer = setTimeout(() => {
					escPrimed.value = false;
					escTimer = null;
				}, 1500);
			}
			return true;
		});
		setCleanup(cancelKey, cleanup);
	}

	const { messages, blocks, hasDiffs } = transcriptView(stream.value);
	const viewer = diffViewer.value;
	const viewerDiff = viewer?.diffs[viewer.index];

	return (
		<Box flex flexDirection="column" padding={1} bgColor={theme.background}>
			<StatusBar
				totalCost={stream.value.cost}
				branchName={branchName.value ?? ""}
				boxLabel={boxLabel.value}
				modelLabel={modelSelection.value?.model ?? info.model}
			/>

			{messages.length === 0 ? (
				loadingSession.value !== null ? (
					<Box flex flexDirection="column" justifyContent="center" alignItems="center">
						<Text color={theme.textDim} italic>
							Loading thread…
						</Text>
					</Box>
				) : (
					<WelcomeScreen hints="Enter to send • @ for files • / for commands • PageUp/PageDown to scroll • i/Esc to toggle mode" />
				)
			) : (
				<ScrollArea
					flex
					flexDirection="column"
					paddingX={2}
					paddingY={1}
					gap={1}
					scrollbar
					focused={viewer === null}
					autoScroll
				>
					{blocks.map((block) =>
						block.kind === "message" ? (
							<MessageView
								key={`${sessionId.value}:m${block.start}`}
								msg={block.msg}
								sessionId={sessionId.value ?? ""}
							/>
						) : (
							<ToolBundleView
								key={`${sessionId.value}:b${block.start}`}
								calls={block.calls}
								sessionId={sessionId.value ?? ""}
							/>
						),
					)}
				</ScrollArea>
			)}

			<Box height={1} />
			<Box
				paddingX={1}
				paddingY={1}
				borderColor={theme.border}
				borderRadius
				borderLabel={mode.value}
				borderLabelColor={theme.borderLabel}
			>
				<TextInput
					value={input.value}
					cursorPosition={cursor.value}
					placeholder="Write a message..."
					placeholderColor={theme.textDim}
					focused={viewer === null}
					maxLines={8}
				/>
			</Box>

			<Box flexDirection="row" gap={1} paddingX={2} paddingTop={1} justifyContent="space-between">
				<Box flexDirection="row" gap={1}>
					{stream.value.running ? (
						<>
							<Spinner color={theme.accent} />
							<Text color={theme.textMuted} bold italic>
								{formatStatus(stream.value)}
							</Text>
							{escPrimed.value ? (
								<Text color={theme.warning} bold>
									Press Esc again to cancel
								</Text>
							) : (
								<Text color={theme.textDim} italic>
									Esc to cancel
								</Text>
							)}
						</>
					) : (
						<Text color={theme.textFaint} italic>
							{hasDiffs
								? "@ files • / commands • ctrl+s model • ctrl+o diffs"
								: "@ files • / commands • ctrl+s model"}
						</Text>
					)}
				</Box>
				<Text color={theme.textFaint}>v{VERSION}</Text>
			</Box>

			{viewer && viewerDiff && (
				<DiffViewer diff={viewerDiff} view={viewer.view} index={viewer.index} total={viewer.diffs.length} />
			)}

			<CommandPalette palette={palette} />
			<CommandPalette palette={modelPalette} placeholder="Switch model..." width={72} />
			<CommandPalette
				palette={filePalette}
				placeholder="Search files..."
				loading={projectFiles.status.value === "indexing"}
				loadingLabel="Indexing files…"
			/>
			<CommandPalette palette={threadsPalette} placeholder="Search threads..." width={80} />
		</Box>
	);
}

// ---------------------------------------------------------------------------
// Boot — verify the server is reachable, then create a session
// ---------------------------------------------------------------------------

type BootState =
	| { kind: "loading" }
	| { kind: "error"; message: string }
	| { kind: "ready"; sessionId: string; info: ConfigResponse };

const boot = signal<BootState>({ kind: "loading" });

void bootstrap();

async function bootstrap(): Promise<void> {
	try {
		try {
			await getClient().health();
		} catch {
			throw new Error(`Cannot reach the Relay server at ${serverUrl()}. Start one with 'relay serve'.`);
		}
		// Resolve the server's effective model selection, then open or create the
		// initial thread for this workspace.
		const info = await getClient().getConfig();
		const sessionId = await initialSession(workspaceCwd());
		boot.value = { kind: "ready", sessionId, info };
	} catch (error) {
		boot.value = { kind: "error", message: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * `-c`/`--continue` resumes the most recent thread for the workspace; without
 * it the server creates a session, reusing an idle empty one when it can.
 */
async function initialSession(cwd: string): Promise<string> {
	const requested = requestedSession();
	if (requested) {
		// Opening here validates ownership and lets the boot surface a useful
		// error instead of mounting the TUI against a missing thread.
		await getClient().openSession(requested);
		return requested;
	}
	if (resumeRequested()) {
		const { sessions } = await getClient().listSessions(cwd);
		const recent = sessions[0];
		if (recent) return recent.reference;
	}
	const created = await getClient().createSession(cwd);
	return created.id;
}

// ---------------------------------------------------------------------------
// Root
// ---------------------------------------------------------------------------

function Root({ quit }: { quit: () => void }) {
	const state = boot.value;
	if (state.kind === "loading") return <BootScreen />;
	if (state.kind === "error") return <BootError message={state.message} />;
	return <App onQuit={quit} initialSessionId={state.sessionId} info={state.info} />;
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

run(
	(quit) => <Root quit={quit} />,
	() => {},
	{ defaultBg: theme.background, graphics: activeGraphicsProtocol() },
);
