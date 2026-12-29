/**
 * One hash-driven navigation goes through here before the shell accepts it
 * (window hashchange covers link clicks and history navigation alike). The
 * mounted editor registers a guard: a chart with unsaved edits refuses the
 * departure and raises the shared save prompt instead of being unmounted
 * behind it. The editor's own leave paths mark their navigations as
 * editor-initiated, so "Don't save" and the prompt's Save are never
 * re-prompted by their own hash change.
 */
type EditorLeaveGuard = (targetHash: string) => boolean;

let guard: EditorLeaveGuard | null = null;
let editorInitiated = false;

export const setEditorLeaveGuard = (next: EditorLeaveGuard | null): void => {
	guard = next;
	// No editor mounted means no editor-initiated navigation can be in
	// flight; a stale flag here would let one hash change bypass a future
	// guard unsolicited.
	if (next === null) editorInitiated = false;
};

export const markEditorInitiatedNavigation = (): void => {
	editorInitiated = true;
};

export const requestEditorHashNavigation = (targetHash: string): boolean => {
	if (editorInitiated) {
		editorInitiated = false;
		return true;
	}
	return guard ? guard(targetHash) : true;
};
