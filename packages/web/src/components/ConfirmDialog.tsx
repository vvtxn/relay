import { createEffect, Show } from "solid-js";
import { pendingConfirm, resolveConfirm } from "#/state/confirm.ts";

/**
 * The app's single confirmation modal: a native `<dialog>` opened with
 * `showModal()` so it centers in the top layer, inerts the page, and closes on
 * Escape. Destructive actions call `confirmAction()` and only run on `true`.
 * Mounted once at the router root so every page shares the same layout.
 */
export function ConfirmDialog() {
	let dialog: HTMLDialogElement | undefined;
	let pressedOnBackdrop = false;

	createEffect(() => {
		const pending = pendingConfirm();
		if (!dialog) return;
		if (pending && !dialog.open) dialog.showModal();
		else if (!pending && dialog.open) dialog.close();
	});

	return (
		<dialog
			ref={dialog}
			class="confirm-modal"
			aria-labelledby="confirm-modal-title"
			aria-describedby="confirm-modal-message"
			onPointerDown={(event) => {
				pressedOnBackdrop = event.target === dialog;
			}}
			onClick={(event) => {
				// A text selection released outside the panel must not dismiss the modal.
				if (pressedOnBackdrop && event.target === dialog) resolveConfirm(false);
			}}
			onClose={() => resolveConfirm(false)}
		>
			<Show when={pendingConfirm()}>
				{(pending) => (
					<div class="confirm-modal-panel">
						<h2 class="confirm-modal-title" id="confirm-modal-title">
							{pending().title}
						</h2>
						<p class="confirm-modal-message" id="confirm-modal-message">
							{pending().message}
						</p>
						<div class="confirm-modal-actions">
							<button type="button" class="btn ghost" autofocus onClick={() => resolveConfirm(false)}>
								{pending().cancelLabel ?? "Cancel"}
							</button>
							<button
								type="button"
								class={pending().tone === "primary" ? "btn primary" : "btn danger"}
								onClick={() => resolveConfirm(true)}
							>
								{pending().confirmLabel ?? "Confirm"}
							</button>
						</div>
					</div>
				)}
			</Show>
		</dialog>
	);
}
