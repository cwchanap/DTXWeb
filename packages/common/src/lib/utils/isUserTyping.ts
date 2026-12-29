/**
 * True while a keyboard event belongs to a form or editable field: the
 * editor keys must do nothing until the user leaves it. Covers text,
 * number and every other input, textareas, selects and contenteditable
 * elements — including button-like form controls, where an editor key
 * would surprise. The canvas and the body do not count, unless a modal
 * dialog is open: every key belongs to it then, wherever focus landed. A
 * missing target (Phaser's mock handlers pass none) reads as not typing.
 */
export const isUserTyping = (event?: KeyboardEvent): boolean => {
	const target = event?.target;
	if (!(target instanceof HTMLElement)) return false;
	if (document.querySelector('[aria-modal="true"]')) return true;
	const editableAttribute = target.getAttribute('contenteditable');
	if (target.isContentEditable || (editableAttribute !== null && editableAttribute !== 'false')) {
		return true;
	}
	const tag = target.tagName;
	return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
};
