import { createEffect, createMemo, createSignal, For, on, Show, type JSX } from "solid-js";
import { Link, useNavigate } from "@tanstack/solid-router";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/solid-query";
import type { WorkspaceSummary } from "@vvtxn/relay/core/sessions/index.ts";
import { encodeWorkspaceToken } from "@vvtxn/relay/core/workspace-token.ts";
import {
	modelCatalogQuery,
	sessionsQuery,
	settingsQuery,
	usageFooterQuery,
	usageQuery,
	workspaceQuery,
	workspacesQuery,
} from "#/api/queries.ts";
import { unregisterWorkspace } from "#/api/mutations.ts";
import { startChat } from "#/api/open-chat.ts";
import { addWorkspace } from "#/api/workspaces.ts";
import { queryKeys } from "#/api/query-client.ts";
import { formatExactTime, formatRelativeTime, formatTokens, threadPreview } from "#/state/format.ts";
import { confirmAction } from "#/state/confirm.ts";
import { setTheme, theme } from "#/state/theme.ts";
import { setSidebarOpen } from "#/state/panels.ts";
import { VERSION } from "#/version.ts";
import { displayPath, lastWorkspace, resolveWorkspaceInput, workspaceName } from "#/state/workspace.ts";

/** Latest threads shown per workspace in the sidebar tree; the pane lists them all. */
const SIDEBAR_THREAD_LIMIT = 3;

/** Stroke icon shared by the footer rows (same drawing style as the settings icons). */
function FooterIcon(props: { children: JSX.Element }) {
	return (
		<svg
			class="sidebar-footer-icon"
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			stroke-width="1.3"
			stroke-linecap="round"
			stroke-linejoin="round"
			aria-hidden="true"
		>
			{props.children}
		</svg>
	);
}

export function Sidebar(props: {
	activeSessionId: string | null;
	activeWorkspace: string | null;
	open: boolean;
	onOpenSettings: (section?: "connections" | "model" | "usage") => void;
}) {
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const workspaces = useQuery(() => workspacesQuery);
	const defaultWorkspace = useQuery(() => workspaceQuery);
	const settings = useQuery(() => settingsQuery);
	const usageFooter = useQuery(() => usageFooterQuery);

	/** Warm the settings overlay on intent so opening it paints immediately. */
	const prefetchSettings = () => {
		void queryClient.prefetchQuery(settingsQuery);
		void queryClient.prefetchQuery(modelCatalogQuery);
	};
	const prefetchUsage = () => {
		prefetchSettings();
		void queryClient.prefetchQuery(usageQuery);
	};

	/** Footer status: how many subscriptions are connected, and recorded tokens. */
	const connectedCount = () => settings.data?.connections.length ?? 0;
	const totalTokens = () =>
		formatTokens(
			(usageFooter.data?.models ?? []).reduce((sum, model) => sum + model.inputTokens + model.outputTokens, 0),
		);
	const [expanded, setExpanded] = createSignal<Set<string>>(
		new Set(props.activeWorkspace ? [props.activeWorkspace] : []),
	);
	const [addOpen, setAddOpen] = createSignal(false);
	const [draftCwd, setDraftCwd] = createSignal("");
	const [addError, setAddError] = createSignal("");
	const [adding, setAdding] = createSignal(false);
	/** Failures for New chat / hide; the chat view is not mounted on every page. */
	const [actionError, setActionError] = createSignal("");

	// The active workspace is expanded when it becomes active (arriving through
	// a URL may predate any manual expansion); it stays collapsible afterwards.
	createEffect(
		on(
			() => props.activeWorkspace,
			(active) => {
				if (active && !expanded().has(active)) setExpanded((prev) => new Set(prev).add(active));
			},
			{ defer: true },
		),
	);

	// Include the active workspace even when the server has no sessions for it.
	const items = createMemo<WorkspaceSummary[]>(() => {
		const list = workspaces.data ?? [];
		const active = props.activeWorkspace;
		if (active && !list.some((workspace) => workspace.cwd === active)) {
			return [{ cwd: active, sessionCount: 0, lastActivity: "" }, ...list];
		}
		return list;
	});

	// Only fetch sessions for workspaces the user has opened.
	const expandedCwds = createMemo(() =>
		items()
			.filter((workspace) => expanded().has(workspace.cwd))
			.map((workspace) => workspace.cwd),
	);
	const sessionQueries = useQueries(() => ({
		queries: expandedCwds().map((path) => sessionsQuery(path)),
	}));
	const sessionsFor = (path: string) => {
		const index = expandedCwds().indexOf(path);
		return index >= 0 ? sessionQueries[index] : undefined;
	};

	/** Where "New chat" goes: the open workspace, else the last visible one, else the first listed. */
	const newChatTarget = createMemo(() => {
		if (props.activeWorkspace) return props.activeWorkspace;
		const last = lastWorkspace();
		const visible = items();
		if (last && visible.some((workspace) => workspace.cwd === last)) return last;
		return visible[0]?.cwd ?? defaultWorkspace.data?.cwd ?? "";
	});

	const create = useMutation(() => ({
		mutationFn: () => startChat(newChatTarget(), { forceNew: true }),
		onSuccess: (id) => {
			setActionError("");
			const target = newChatTarget();
			if (target) setExpanded((prev) => (prev.has(target) ? prev : new Set(prev).add(target)));
			void navigate({ to: "/s/$sessionId", params: { sessionId: id } });
		},
		onError: (error) => setActionError(error instanceof Error ? error.message : String(error)),
	}));

	const remove = useMutation(() => ({
		mutationFn: (cwd: string) => unregisterWorkspace(cwd),
		onSuccess: (_status, cwd) => {
			setActionError("");
			void queryClient.invalidateQueries({ queryKey: queryKeys.workspaces });
			if (props.activeWorkspace === cwd) void navigate({ to: "/", replace: true });
		},
		onError: (error) => setActionError(error instanceof Error ? error.message : String(error)),
	}));

	function toggleWorkspace(path: string): void {
		setExpanded((prev) => {
			const next = new Set(prev);
			if (next.has(path)) next.delete(path);
			else next.add(path);
			return next;
		});
	}

	function openWorkspace(path: string): void {
		setExpanded((prev) => (prev.has(path) ? prev : new Set(prev).add(path)));
		void navigate({ to: "/w/$token", params: { token: encodeWorkspaceToken(path) } });
	}

	async function hideWorkspace(workspace: WorkspaceSummary): Promise<void> {
		const name = workspaceName(workspace.cwd);
		const confirmed = await confirmAction({
			title: `Hide "${name}"?`,
			message:
				"Its threads are kept and stay reachable, and the workspace comes back if you add it again or start " +
				"a chat in it.",
			confirmLabel: "Hide workspace",
		});
		if (confirmed) remove.mutate(workspace.cwd);
	}

	async function applyCwd(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		const resolved = resolveWorkspaceInput(draftCwd());
		if (!resolved) {
			setAddError("Enter an absolute path (e.g. /home/me/project or ~/project).");
			return;
		}
		setAddError("");
		setAdding(true);
		const result = await addWorkspace(resolved);
		setAdding(false);
		if (!result.ok) {
			setAddError(result.message);
			return;
		}
		setDraftCwd("");
		setAddOpen(false);
		openWorkspace(result.path);
	}

	return (
		<aside
			class="sidebar"
			data-collapsed={props.open ? undefined : ""}
			aria-hidden={props.open ? undefined : "true"}
		>
			{/* Fixed-width inner: the width animation clips it instead of reflowing text. */}
			<div class="sidebar-inner" inert={props.open ? undefined : true}>
				<div class="sidebar-top">
					<div class="brand">Relay</div>
					<button
						type="button"
						class="sidebar-collapse"
						aria-label="Collapse sidebar"
						title="Collapse sidebar"
						onClick={() => setSidebarOpen(false)}
					>
						‹
					</button>
					<button
						type="button"
						class="btn primary block"
						disabled={create.isPending || !newChatTarget()}
						onClick={() => create.mutate()}
					>
						{create.isPending ? "Creating…" : "New chat"}
					</button>
					<Show when={actionError()}>
						<p class="workspace-error">{actionError()}</p>
					</Show>
				</div>

				<div class="workspace-list">
					<div class="workspace-label">Workspaces</div>
					<For each={items()}>
						{(workspace) => {
							const open = () => expanded().has(workspace.cwd);
							const result = createMemo(() => sessionsFor(workspace.cwd));
							return (
								<div class="workspace-node">
									<div
										class={
											workspace.cwd === props.activeWorkspace
												? "workspace-row active"
												: "workspace-row"
										}
									>
										<button
											type="button"
											class="workspace-toggle"
											aria-expanded={open()}
											title={open() ? "Collapse" : "Expand"}
											onClick={() => toggleWorkspace(workspace.cwd)}
										>
											{open() ? "▾" : "▸"}
										</button>
										<button
											type="button"
											class="workspace-name-btn"
											aria-expanded={open()}
											title={workspace.cwd}
											onMouseEnter={() =>
												void queryClient.prefetchQuery(sessionsQuery(workspace.cwd))
											}
											onClick={() => openWorkspace(workspace.cwd)}
										>
											<span class="workspace-name">{workspaceName(workspace.cwd)}</span>
											<span class="workspace-meta">
												{workspace.exists === false ? (
													<span class="workspace-missing">missing</span>
												) : (
													`${workspace.sessionCount}`
												)}
											</span>
										</button>
										<button
											type="button"
											class="workspace-remove"
											title="Hide workspace (threads are kept)"
											disabled={remove.isPending}
											onClick={() => void hideWorkspace(workspace)}
										>
											×
										</button>
									</div>
									<Show when={open()}>
										<div class="tree-sessions">
											<Show
												when={result()?.data}
												fallback={
													<div class="session-empty">
														{result()?.isFetching
															? "Loading…"
															: result()?.isError
																? "Failed to load"
																: "No sessions yet"}
													</div>
												}
											>
												{(list) => (
													<Show
														when={list().length}
														fallback={<div class="session-empty">No sessions yet</div>}
													>
														<For each={list().slice(0, SIDEBAR_THREAD_LIMIT)}>
															{(session) => (
																<Link
																	to="/s/$sessionId"
																	params={{ sessionId: session.reference }}
																	class={
																		session.reference === props.activeSessionId
																			? "session-item active"
																			: "session-item"
																	}
																	title={
																		session.running
																			? `Running: ${session.runPhase ?? "running"}`
																			: undefined
																	}
																>
																	<span class="session-preview">
																		{session.running && (
																			<span class="session-running">●</span>
																		)}
																		{threadPreview(session, 48)}
																	</span>
																	<span
																		class="session-time"
																		title={formatExactTime(session.timestamp)}
																	>
																		{formatRelativeTime(session.timestamp)}
																	</span>
																</Link>
															)}
														</For>
														<Show when={list().length > SIDEBAR_THREAD_LIMIT}>
															<Link
																to="/w/$token"
																params={{ token: encodeWorkspaceToken(workspace.cwd) }}
																class="session-more"
															>
																+{list().length - SIDEBAR_THREAD_LIMIT} more…
															</Link>
														</Show>
													</Show>
												)}
											</Show>
										</div>
									</Show>
								</div>
							);
						}}
					</For>
					<Show when={newChatTarget()}>
						<p class="workspace-hint" title="Workspace new chats start in">
							{displayPath(newChatTarget())}
						</p>
					</Show>
					<Show
						when={addOpen()}
						fallback={
							<button type="button" class="workspace-add" onClick={() => setAddOpen(true)}>
								+ Add workspace
							</button>
						}
					>
						<form class="workspace-add-form" onSubmit={applyCwd}>
							<input
								class="input"
								value={draftCwd()}
								placeholder="/path/to/project"
								title="Server-side directory that scopes sessions and confines file tools"
								onInput={(event) => setDraftCwd(event.currentTarget.value)}
							/>
							<Show when={addError()}>
								<p class="workspace-error">{addError()}</p>
							</Show>
							<div class="workspace-add-actions">
								<button type="button" class="btn ghost" onClick={() => setAddOpen(false)}>
									Cancel
								</button>
								<button type="submit" class="btn" disabled={adding()}>
									{adding() ? "Checking…" : "Add"}
								</button>
							</div>
						</form>
					</Show>
				</div>

				<div class="sidebar-footer">
					<button
						type="button"
						class="sidebar-footer-row"
						title={
							connectedCount() > 0
								? `${connectedCount()} subscription${connectedCount() === 1 ? "" : "s"} connected — manage connections`
								: "No subscriptions connected — connect one"
						}
						onPointerEnter={prefetchSettings}
						onFocus={prefetchSettings}
						onClick={() => props.onOpenSettings("connections")}
					>
						<span class="sidebar-footer-dot" classList={{ on: connectedCount() > 0 }} aria-hidden="true" />
						<span class="sidebar-footer-label">
							{connectedCount() > 0 ? `${connectedCount()} connected` : "Connect a provider"}
						</span>
						<span class="sidebar-footer-meta">v{VERSION}</span>
					</button>
					<button
						type="button"
						class="sidebar-footer-row"
						title="Recorded token usage"
						onPointerEnter={prefetchUsage}
						onFocus={prefetchUsage}
						onClick={() => props.onOpenSettings("usage")}
					>
						<FooterIcon>
							<path d="M2.5 13.5h11" />
							<path d="M4 13.5V9" />
							<path d="M8 13.5V4.5" />
							<path d="M12 13.5V7" />
						</FooterIcon>
						<span class="sidebar-footer-label">Usage</span>
						<span class="sidebar-footer-meta">{totalTokens()} tokens</span>
					</button>
					<div class="sidebar-footer-actions">
						<button
							type="button"
							class="sidebar-footer-row grow"
							title="Open settings"
							onPointerEnter={prefetchSettings}
							onFocus={prefetchSettings}
							onClick={() => props.onOpenSettings()}
						>
							<FooterIcon>
								<circle cx="8" cy="8" r="2.2" />
								<path d="M8 1.8v2M8 12.2v2M1.8 8h2M12.2 8h2M3.6 3.6l1.4 1.4M11 11l1.4 1.4M12.4 3.6 11 5M5 11l-1.4 1.4" />
							</FooterIcon>
							<span class="sidebar-footer-label">Settings</span>
						</button>
						<button
							type="button"
							class="sidebar-footer-theme"
							title={theme() === "dark" ? "Switch to light theme" : "Switch to dark theme"}
							aria-label="Toggle theme"
							onClick={() => setTheme(theme() === "dark" ? "light" : "dark")}
						>
							<Show
								when={theme() === "dark"}
								fallback={
									<FooterIcon>
										<path d="M13.5 9.5A5.8 5.8 0 0 1 6.5 2.5a5.8 5.8 0 1 0 7 7Z" />
									</FooterIcon>
								}
							>
								<FooterIcon>
									<circle cx="8" cy="8" r="3" />
									<path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1" />
								</FooterIcon>
							</Show>
						</button>
					</div>
				</div>
			</div>
		</aside>
	);
}
