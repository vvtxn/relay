import { createSignal } from "solid-js";
import {
	readStoredInspectorOpen,
	readStoredSidebarOpen,
	writeStoredInspectorOpen,
	writeStoredSidebarOpen,
} from "#/api/storage.ts";

/**
 * Open/closed state for the two collapsible panels flanking the main pane.
 *
 * Module-level so a choice survives navigation between threads and pages, and
 * persisted so it comes back on the next visit. Both are plain signals: the
 * animation is the panels' width transition in `styles.css`, not JS.
 */

const [sidebar, setSidebarSignal] = createSignal(readStoredSidebarOpen());
export { sidebar as sidebarOpen };

export function setSidebarOpen(next: boolean): void {
	if (next === sidebar()) return;
	setSidebarSignal(next);
	writeStoredSidebarOpen(next);
}

export function toggleSidebar(): void {
	setSidebarOpen(!sidebar());
}

/** The session inspector (stats panel) starts closed; the sidebar starts open. */
const [inspector, setInspectorSignal] = createSignal(readStoredInspectorOpen());
export { inspector as inspectorOpen };

export function setInspectorOpen(next: boolean): void {
	if (next === inspector()) return;
	setInspectorSignal(next);
	writeStoredInspectorOpen(next);
}

export function toggleInspector(): void {
	setInspectorOpen(!inspector());
}
