import { createSignal } from "solid-js";

/** Centered two-button confirmation. Captured by value when opened. */
export interface ConfirmOptions {
	title: string;
	message: string;
	confirmLabel?: string;
	cancelLabel?: string;
	/** `"danger"` (default) tints the confirm button as a destructive action. */
	tone?: "danger" | "primary";
}

interface PendingConfirm extends ConfirmOptions {
	resolve: (confirmed: boolean) => void;
}

// Module-level so any component can ask for confirmation without owning a
// dialog; the single <ConfirmDialog /> mounted at the router root renders it.
const [current, setCurrent] = createSignal<PendingConfirm | null>(null);
export { current as pendingConfirm };

export function confirmAction(options: ConfirmOptions): Promise<boolean> {
	return new Promise((resolve) => {
		const previous = current();
		if (previous) previous.resolve(false);
		setCurrent({ ...options, resolve });
	});
}

/** Settle the open confirmation, if any. Escape/backdrop call this with false. */
export function resolveConfirm(confirmed: boolean): void {
	const pending = current();
	if (!pending) return;
	setCurrent(null);
	pending.resolve(confirmed);
}
