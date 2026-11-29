import { createSignal, Show } from "solid-js";
import type { AuthMethod } from "@vvtxn/client/protocol.ts";
import { beginLogin, readReturnTo, registerLocal, signInLocal } from "#/auth/auth.ts";

function BrandMark() {
	return (
		<div class="boot-brand">
			<div class="boot-logo">RELAY</div>
			<div class="boot-tagline">coding agent</div>
		</div>
	);
}

export function BootScreen() {
	return (
		<div class="boot">
			<div class="boot-card">
				<BrandMark />
				<div class="boot-status">
					<div class="spinner" />
					<span>Connecting to the server...</span>
				</div>
			</div>
		</div>
	);
}

export function BootError(props: { message: string; onRetry?: () => void }) {
	const retry = () => {
		if (props.onRetry) props.onRetry();
		else globalThis.location.reload();
	};

	return (
		<div class="boot">
			<div class="boot-card boot-card-error">
				<BrandMark />
				<div class="boot-error-title">Can't reach Relay</div>
				<div class="boot-error-message">{props.message}</div>
				<ul class="boot-hints">
					<li>
						Start the server with <code>pnpm serve:dev</code>.
					</li>
					<li>Confirm the server is listening and the URL above is correct.</li>
					<li>If the server is remote, it must allow this browser origin.</li>
				</ul>
				<div class="boot-actions">
					<button type="button" class="btn primary" onClick={retry}>
						Retry
					</button>
				</div>
			</div>
		</div>
	);
}

export function LoginScreen(props: {
	/** Methods the server advertised via `/api/health`. */
	methods: AuthMethod[];
	/** Whether the server accepts new local accounts. */
	localSignup: boolean;
	/** Called after a successful sign-in; the boot flow re-runs. */
	onAuthenticated: () => void;
}) {
	const [mode, setMode] = createSignal<"login" | "register">("login");
	const [username, setUsername] = createSignal("");
	const [password, setPassword] = createSignal("");
	const [name, setName] = createSignal("");
	const [error, setError] = createSignal<string | null>(null);
	const [pending, setPending] = createSignal(false);

	const hasGithub = () => props.methods.includes("github");
	const hasLocal = () => props.methods.includes("local");

	const submit = async (event: Event) => {
		event.preventDefault();
		if (pending()) return;
		setPending(true);
		setError(null);
		try {
			const trimmed = username().trim();
			if (mode() === "register") await registerLocal(trimmed, password(), name().trim() || undefined);
			else await signInLocal(trimmed, password());
			// The CLI handoff needs the browser to visit the return target, which
			// mints and delivers its session token. A normal visit just re-boots.
			const returnTo = readReturnTo();
			if (returnTo) globalThis.location.assign(returnTo);
			else props.onAuthenticated();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setPending(false);
		}
	};

	const toggleMode = () => {
		setMode(mode() === "register" ? "login" : "register");
		setError(null);
	};

	return (
		<div class="boot">
			<div class="boot-card">
				<BrandMark />
				<div class="boot-error-title">Sign in required</div>
				<div class="boot-error-message">
					{hasGithub() && hasLocal()
						? "Continue with GitHub, or use a local account."
						: hasLocal()
							? "Sign in with your local account."
							: "Your session is not authenticated. Continue to sign in."}
				</div>
				<Show when={hasGithub()}>
					<div class="boot-actions">
						<button type="button" class="btn primary" onClick={() => beginLogin(readReturnTo())}>
							Continue with GitHub
						</button>
					</div>
				</Show>
				<Show when={hasLocal()}>
					<Show when={hasGithub()}>
						<div class="boot-divider">
							<span>or</span>
						</div>
					</Show>
					<form class="boot-form" onSubmit={(event) => void submit(event)}>
						<Show when={mode() === "register"}>
							<label class="boot-field">
								<span>Display name (optional)</span>
								<input
									value={name()}
									onInput={(event) => setName(event.currentTarget.value)}
									autocomplete="name"
								/>
							</label>
						</Show>
						<label class="boot-field">
							<span>Username</span>
							<input
								value={username()}
								onInput={(event) => setUsername(event.currentTarget.value)}
								autocomplete="username"
								autocapitalize="none"
								spellcheck={false}
								required
							/>
						</label>
						<label class="boot-field">
							<span>Password</span>
							<input
								type="password"
								value={password()}
								onInput={(event) => setPassword(event.currentTarget.value)}
								autocomplete={mode() === "register" ? "new-password" : "current-password"}
								required
							/>
						</label>
						<Show when={error()}>{(message) => <div class="boot-form-error">{message()}</div>}</Show>
						<div class="boot-actions">
							<button type="submit" class="btn primary" disabled={pending()}>
								{pending() ? "Please wait…" : mode() === "register" ? "Create account" : "Sign in"}
							</button>
						</div>
					</form>
					<Show when={props.localSignup}>
						<button type="button" class="boot-link" onClick={toggleMode}>
							{mode() === "register" ? "I already have an account" : "Create a local account"}
						</button>
					</Show>
				</Show>
			</div>
		</div>
	);
}
