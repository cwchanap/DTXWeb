import { $, browser, expect } from '@wdio/globals';

import { openWorkspace, waitForUiDisplayed } from '../support/app';
import { losslessSongTitle } from '../support/workspace-fixture';

type E2eMenuEntry = { id: string; title: string; children: E2eMenuEntry[] | null };

describe('Desktop Quit menu item', () => {
	// The app menu (and its Quit item) exists only on macOS; CI runs this
	// spec in the macOS leg of the desktop E2E workflow. The suite gates
	// platform-specific checks the same way native-filesystem.e2e.ts does.
	it('fires the Quit item with unsaved changes and stays open behind the prompt', async function () {
		if (process.platform !== 'darwin') {
			return this.skip();
		}

		await openWorkspace();
		await waitForUiDisplayed('span', { text: losslessSongTitle });
		await $(`//button[.//span[normalize-space()="${losslessSongTitle}"]]`).click();
		await waitForUiDisplayed('button[aria-label="Open Editor"]');
		await $('button[aria-label="Open Editor"]').click();
		await waitForUiDisplayed('#title-input');

		// Unsaved change: the orange dot marks it.
		const title = await $('#title-input');
		await title.click();
		await title.setValue('終了前の変更');
		await browser.keys('Tab');
		await expect($('[data-testid="unsaved-dot"]')).toBeDisplayed();

		// The same code path the Quit menu item takes — the dispatch goes
		// through the menu handler with the real item id — a close request,
		// which reaches the renderer's unsaved-changes prompt instead of
		// ending the process.
		await browser.tauri.execute(({ core }) => core.invoke('trigger_quit_menu_item'));
		const prompt = $('[data-testid="save-prompt"]');
		await prompt.waitForDisplayed();
		await expect(prompt).toHaveText(expect.stringContaining('Save changes to EXT?'));

		// Cancel keeps the app open: the editor is still responsive.
		await $('[data-testid="save-prompt-cancel"]').click();
		await expect($('[data-testid="save-prompt"]')).not.toBeDisplayed();
		await waitForUiDisplayed('#title-input');
		await expect($('#title-input')).toHaveValue('終了前の変更');

		// The app menu still has its Edit items: the structure seam returns
		// the installed menu (submenu ids/titles, item ids/titles as far as
		// Tauri exposes them).
		const menu = await browser.tauri.execute<E2eMenuEntry[], []>(
			({ core }) => core.invoke('read_e2e_menu_structure') as unknown as E2eMenuEntry[]
		);
		const edit = menu.find((submenu) => submenu.title === 'Edit');
		expect(edit, 'Expected the installed menu to have an Edit submenu').toBeTruthy();
		const itemTitles = (edit?.children ?? []).map((item) => item.title.trim().toLowerCase());
		for (const expected of ['undo', 'redo', 'cut', 'copy', 'paste', 'select all']) {
			expect(itemTitles).toContain(expected);
		}
		// The Quit item is the close-request item the menu handler and the
		// E2E command both dispatch through.
		const quitItemIds = menu
			.flatMap((submenu) => submenu.children ?? [])
			.map((item) => item.id);
		expect(quitItemIds).toContain('quit-close-window');
	});
});
