/**
 * True while a keyboard event belongs to a form or editable field: the
 * editor keys must do nothing until the user leaves it. Covers text,
 * number and every other input, textareas, selects and contenteditable
 * elements — including button-like form controls, where an editor key
 * would surprise. The canvas and the body do not count, unless a modal
 * dialog is open: every key belongs to it then, wherever focus landed —
 * even a missing target (Phaser's mock handlers pass none).
 */
export const isUserTyping = (event?: KeyboardEvent): boolean => {
	// An open modal owns keyboard interaction: the editor behind it — its
	// Phaser canvas handlers and the capture-phase clipboard listener read
	// this same check — must do nothing, not even for events the dialog
	// itself never sees (the canvas, the body, a missing target).
	if (typeof document !== 'undefined' && document.querySelector('[aria-modal="true"]') !== null) {
		return true;
	}
	const target = event?.target;
	if (!(target instanceof HTMLElement)) return false;
	const editableAttribute = target.getAttribute('contenteditable');
	if (target.isContentEditable || (editableAttribute !== null && editableAttribute !== 'false')) {
		return true;
	}
	const tag = target.tagName;
	return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
};
