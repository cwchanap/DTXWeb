import { rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { $, browser, expect } from '@wdio/globals';

import { openWorkspace, waitForSessionGone, waitForUiDisplayed } from '../../support/app';
import {
	getPreseededWorkspaceFixture,
	resetLosslessSong,
	type WorkspaceFixture
} from '../../support/workspace-fixture';

// Choosing Save on the close prompt writes the chart, destroys the window,
// the Tauri process with it, and the WebDriver session — so this spec runs
// as its own WDIO spec group after every other spec and must not issue a
// browser command after the button click below.
describe('Desktop window close exit (Save)', () => {
	let fixture: WorkspaceFixture;

	before(() => {
		fixture = getPreseededWorkspaceFixture();
	});

	beforeEach(() => {
		resetLosslessSong(fixture);
	});

	it('writes the chart and closes the app when Save is chosen', async () => {
		await openWorkspace();
		await waitForUiDisplayed('span', { text: 'ロストソング' });
		await $('//button[.//span[normalize-space()="ロストソング"]]').click();
		await waitForUiDisplayed('button[aria-label="Open Editor"]');
		await $('button[aria-label="Open Editor"]').click();
		await waitForUiDisplayed('#title-input');

		// Unsaved change: the orange dot marks it.
		const title = await $('#title-input');
		await title.click();
		await title.setValue('終了保存');
		await browser.keys('Tab');
		await expect($('[data-testid="unsaved-dot"]')).toBeDisplayed();

		// The same code path the Quit menu item takes: a close request,
		// which reaches the renderer's unsaved-changes prompt.
		await browser.tauri.execute(({ core }) => core.invoke('trigger_quit_menu_item'));
		const prompt = $('[data-testid="save-prompt"]');
		await prompt.waitForDisplayed();
		await expect(prompt).toHaveText(expect.stringContaining('Save changes to EXT?'));
		await $('[data-testid="save-prompt-save"]').click();

		// No browser command from here on: the app is going away. Poll the
		// disk from Node until the write lands — the prompt's Save completes
		// the write before destroying the window — then require the session
		// to be gone.
		const chartPath = join(fixture.losslessSongFolder, 'ext.dtx');
		const deadline = Date.now() + 20_000;
		let text = '';
		while (Date.now() < deadline) {
			text = new TextDecoder('shift-jis').decode(readFileSync(chartPath));
			if (text.includes('#TITLE:終了保存')) break;
			await new Promise((resolve) => setTimeout(resolve, 300));
		}
		expect(text).toContain('#TITLE:終了保存');
		await waitForSessionGone();
	});

	afterEach(() => {
		// Leave the shared workspace fixture pristine for later spec groups.
		resetLosslessSong(fixture);
		rmSync(join(fixture.exportRoot, 'added.wav'), { force: true });
	});
});
