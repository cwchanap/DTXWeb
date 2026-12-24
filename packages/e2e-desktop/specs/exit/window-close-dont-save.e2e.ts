import { rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { $, browser, expect } from '@wdio/globals';

import { openWorkspace, waitForSessionGone, waitForUiDisplayed } from '../../support/app';
import {
	getPreseededWorkspaceFixture,
	resetLosslessSong,
	type WorkspaceFixture
} from '../../support/workspace-fixture';

// Choosing Don't save on the close prompt destroys the window, the Tauri
// process with it, and the WebDriver session — so this spec runs as its own
// WDIO spec group after every other spec and must not issue a browser
// command after the button click below.
describe('Desktop window close exit (Don’t save)', () => {
	let fixture: WorkspaceFixture;

	before(() => {
		fixture = getPreseededWorkspaceFixture();
	});

	beforeEach(() => {
		resetLosslessSong(fixture);
	});

	it('closes the app without writing when Don’t save is chosen', async () => {
		await openWorkspace();
		await waitForUiDisplayed('span', { text: 'ロストソング' });
		await $('//button[.//span[normalize-space()="ロストソング"]]').click();
		await waitForUiDisplayed('button[aria-label="Open Editor"]');
		await $('button[aria-label="Open Editor"]').click();
		await waitForUiDisplayed('#title-input');

		// Unsaved change: the orange dot marks it.
		const title = await $('#title-input');
		await title.click();
		await title.setValue('終了破棄');
		await browser.keys('Tab');
		await expect($('[data-testid="unsaved-dot"]')).toBeDisplayed();

		// The same code path the Quit menu item takes: a close request,
		// which reaches the renderer's unsaved-changes prompt.
		await browser.tauri.execute(({ core }) => core.invoke('trigger_quit_menu_item'));
		const prompt = $('[data-testid="save-prompt"]');
		await prompt.waitForDisplayed();
		await expect(prompt).toHaveText(expect.stringContaining('Save changes to EXT?'));
		await $('[data-testid="save-prompt-dont-save"]').click();

		// No browser command from here on: the app is going away. Once the
		// session is gone nothing can write anymore, so the disk state is
		// final and must not carry the discarded draft.
		await waitForSessionGone();
		const chartPath = join(fixture.losslessSongFolder, 'ext.dtx');
		const text = new TextDecoder('shift-jis').decode(readFileSync(chartPath));
		expect(text).not.toContain('終了破棄');
	});

	afterEach(() => {
		// Leave the shared workspace fixture pristine for later spec groups.
		resetLosslessSong(fixture);
		rmSync(join(fixture.exportRoot, 'added.wav'), { force: true });
	});
});
