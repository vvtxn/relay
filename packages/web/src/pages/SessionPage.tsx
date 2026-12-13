import { createEffect, onCleanup, Show } from "solid-js";
import { Outlet, useChildMatches, useNavigate, useParams } from "@tanstack/solid-router";
import { useQuery } from "@tanstack/solid-query";
import { configQuery, sessionQuery } from "#/api/queries.ts";
import { AppShell } from "#/components/AppShell.tsx";
import { BootError, BootScreen } from "#/components/BootScreen.tsx";
import { ChatView } from "#/components/ChatView.tsx";
import { Composer } from "#/components/Composer.tsx";
import { DiffModal } from "#/components/DiffModal.tsx";
import { StatusBar } from "#/components/StatusBar.tsx";
import { SessionInspector } from "#/components/SessionInspector.tsx";
import { ensureSession, startStream, stopStream } from "#/state/session.ts";
import { inspectorOpen } from "#/state/inspector.ts";
import { rememberWorkspace, setHomeDir } from "#/state/workspace.ts";
import { VERSION } from "#/version.ts";

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function SessionPage() {
	const params = useParams({ from: "/s/$sessionId" });
	const navigate = useNavigate();
	const childMatches = useChildMatches();
	const sessionId = () => params().sessionId;

	const config = useQuery(() => configQuery);
	const session = useQuery(() => sessionQuery(sessionId()));

	// The settings route renders on top of the chat; the chat stays mounted (and
	// its stream connected) so closing settings is instant and nothing is lost.
	const settingsOpen = () => childMatches().some((match) => match.routeId === "/s/$sessionId/settings");

	createEffect(() => {
		const home = config.data?.home;
		if (home) setHomeDir(home);
	});

	// The open session's workspace is where the sidebar targets "New chat".
	createEffect(() => {
		const cwd = session.data?.header.cwd;
		if (cwd) rememberWorkspace(cwd);
	});

	// Seed persisted entries once per session, then keep the live stream as the
	// source of truth. Refetches must never reset state or restart the stream.
	createEffect(() => {
		const id = sessionId();
		const data = session.data;
		if (!id || !data) return;
		ensureSession(id, data);
		startStream(id);
	});

	onCleanup(stopStream);

	const goToSettings = (section?: "connections" | "model" | "usage") => {
		void navigate({
			to: "/s/$sessionId/settings",
			params: { sessionId: sessionId() },
			search: section ? { section } : {},
		});
	};

	return (
		<>
			<Show when={!config.isError} fallback={<BootError message={errorMessage(config.error)} />}>
				<Show
					when={config.data && session.data}
					fallback={
						<Show when={session.isError} fallback={<BootScreen />}>
							<BootError message={errorMessage(session.error)} onRetry={() => void session.refetch()} />
						</Show>
					}
				>
					<AppShell
						activeSessionId={sessionId()}
						activeWorkspace={session.data!.header.cwd}
						inert={settingsOpen()}
						onOpenSettings={goToSettings}
					>
						<StatusBar branch={session.data!.branch} box={session.data!.box} />
						<div class="session-stage">
							<div class="session-pane">
								<ChatView sessionId={sessionId()} model={config.data!.model} version={VERSION} />
								<Composer sessionId={sessionId()} defaultModel={config.data!.model} />
							</div>
							<Show when={inspectorOpen()}>
								<SessionInspector
									sessionId={sessionId()}
									sessionStartedAt={session.data!.header.timestamp}
									branch={session.data!.branch}
								/>
							</Show>
							<DiffModal />
						</div>
					</AppShell>
				</Show>
			</Show>
			{/* Render the settings overlay outside the data gates: a transient
			    session/config refetch behind it must never unmount the page the
			    user is interacting with. */}
			<Outlet />
		</>
	);
}
