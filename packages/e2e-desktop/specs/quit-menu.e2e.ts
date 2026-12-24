import { $, browser, expect } from '@wdio/globals';

import { openWorkspace, waitForUiDisplayed } from '../support/app';
import { losslessSongTitle } from '../support/workspace-fixture';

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

		// The same code path the Quit menu item takes: a close request, which
		// reaches the renderer's unsaved-changes prompt instead of ending the
		// process.
		await browser.tauri.execute(({ core }) => core.invoke('trigger_quit_menu_item'));
		const prompt = $('[data-testid="save-prompt"]');
		await prompt.waitForDisplayed();
		await expect(prompt).toHaveText(expect.stringContaining('Save changes to EXT?'));

		// Cancel keeps the app open: the editor is still responsive.
		await $('[data-testid="save-prompt-cancel"]').click();
		await expect($('[data-testid="save-prompt"]')).not.toBeDisplayed();
		await waitForUiDisplayed('#title-input');
		await expect($('#title-input')).toHaveValue('終了前の変更');

		// NOTE: the acceptance criteria also ask for "the app menu still has
		// its Edit items". WebDriver drives the webview only and the suite
		// has no seam for reading the native menu, so that one assertion has
		// no automatable surface here; the Rust unit tests pin the menu
		// structure (install_default_menu_with_close_request_quit builds the
		// Edit submenu with undo/redo/cut/copy/paste/select all).
	});
});
