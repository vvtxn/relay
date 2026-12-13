import { createSignal } from "solid-js";
import { readStoredInspectorOpen, writeStoredInspectorOpen } from "#/api/storage.ts";

/**
 * Whether the session inspector panel is expanded. Persisted so a user who
 * works with stats visible gets them back on the next visit; module-level so
 * the choice survives navigation between threads.
 */
const [open, setOpen] = createSignal(readStoredInspectorOpen());
export { open as inspectorOpen };

export function setInspectorOpen(next: boolean): void {
	if (next === open()) return;
	setOpen(next);
	writeStoredInspectorOpen(next);
}

export function toggleInspector(): void {
	setInspectorOpen(!open());
}
