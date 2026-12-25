import { describe, it, expect } from 'vitest';
import { isUserTyping } from './isUserTyping';

const keyEvent = (target?: EventTarget | null): KeyboardEvent => {
	const event = new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true });
	Object.defineProperty(event, 'target', { value: target, writable: false });
	return event;
};

describe('isUserTyping', () => {
	it('is true for text and number inputs, including implicit text inputs', () => {
		const text = document.createElement('input');
		text.type = 'text';
		const number = document.createElement('input');
		number.type = 'number';
		const implicit = document.createElement('input');
		expect(isUserTyping(keyEvent(text))).toBe(true);
		expect(isUserTyping(keyEvent(number))).toBe(true);
		expect(isUserTyping(keyEvent(implicit))).toBe(true);
	});

	it('is true for textareas, selects and contenteditable elements', () => {
		const textarea = document.createElement('textarea');
		const select = document.createElement('select');
		const editable = document.createElement('div');
		editable.setAttribute('contenteditable', 'true');
		expect(isUserTyping(keyEvent(textarea))).toBe(true);
		expect(isUserTyping(keyEvent(select))).toBe(true);
		expect(isUserTyping(keyEvent(editable))).toBe(true);
	});

	it('is true for readonly inputs, which the editor must not fight for keys', () => {
		const readonly = document.createElement('input');
		readonly.readOnly = true;
		expect(isUserTyping(keyEvent(readonly))).toBe(true);
	});

	it('is true for button-like form controls, false for the canvas and the body', () => {
		const button = document.createElement('input');
		button.type = 'button';
		const checkbox = document.createElement('input');
		checkbox.type = 'checkbox';
		const canvas = document.createElement('canvas');
		// An editor key while a form control has focus would surprise; the
		// canvas and body are where the editor keys belong.
		expect(isUserTyping(keyEvent(button))).toBe(true);
		expect(isUserTyping(keyEvent(checkbox))).toBe(true);
		expect(isUserTyping(keyEvent(canvas))).toBe(false);
		expect(isUserTyping(keyEvent(document.body))).toBe(false);
	});

	it('is true for any target while a modal dialog is open', () => {
		const dialog = document.createElement('div');
		dialog.setAttribute('aria-modal', 'true');
		document.body.append(dialog);
		// A disabled dialog button drops focus to the body, so the body counts too.
		expect(isUserTyping(keyEvent(dialog))).toBe(true);
		expect(isUserTyping(keyEvent(document.body))).toBe(true);
		dialog.remove();
		expect(isUserTyping(keyEvent(document.body))).toBe(false);
	});

	it('is false when the event has no target, so Phaser mock handlers keep working', () => {
		expect(isUserTyping(keyEvent(null))).toBe(false);
		expect(isUserTyping(undefined)).toBe(false);
	});

	// One shared check, two consumers: with an open modal (the shared save
	// prompt among them) the editor's keys belong to the modal — the canvas,
	// the body and even targetless Phaser events read as typing so no
	// destructive editor shortcut reaches the notes behind the dialog.
	it('is true for every event while a modal owns interaction', () => {
		const dialog = document.createElement('div');
		dialog.setAttribute('role', 'dialog');
		dialog.setAttribute('aria-modal', 'true');
		document.body.appendChild(dialog);

		const canvas = document.createElement('canvas');
		expect(isUserTyping(keyEvent(canvas))).toBe(true);
		expect(isUserTyping(keyEvent(document.body))).toBe(true);
		expect(isUserTyping(keyEvent(null))).toBe(true);
		expect(isUserTyping(undefined)).toBe(true);

		dialog.remove();
		expect(isUserTyping(keyEvent(canvas))).toBe(false);
	});
});
