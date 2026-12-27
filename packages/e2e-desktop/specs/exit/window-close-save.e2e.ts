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
		// The Save click writes the chart, then destroys the window and with
		// it the embedded WebDriver endpoint — the click's HTTP response
		// races the app's exit and the software-rendered webview can wedge
		// the endpoint entirely. Dispatch the click in-page (same button,
		// same handler a real press uses) and tolerate a lost response: the
		// assertions below still require the saved title on disk and the
		// session gone, so a click that never landed fails the test.
		try {
			await browser.execute(() => {
				const button = document.querySelector<HTMLButtonElement>(
					'[data-testid="save-prompt-save"]'
				);
				if (!button) throw new Error('the prompt Save button is not in the DOM');
				button.click();
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!/ECONNREFUSED|ECONNRESET|UND_ERR|socket/i.test(message)) throw error;
			console.info('[exit-spec] click dispatch outlived the endpoint (app exited)');
		}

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

		// The app (and its embedded WebDriver endpoint) is gone by design;
		// dropping the dead session id lets WDIO's endSession skip the
		// DELETE /session call that would otherwise fail the whole spec.
		// The @wdio/globals `browser` export is a get-only Proxy whose
		// writes never reach the instance, so drop it on the registered
		// global (the same object the runner's endSession reads).
		const registered = (globalThis as unknown as { browser?: { sessionId?: string } }).browser;
		if (registered) registered.sessionId = undefined;
	});

	afterEach(() => {
		// Leave the shared workspace fixture pristine for later spec groups.
		resetLosslessSong(fixture);
		rmSync(join(fixture.uploadsRoot, 'added.wav'), { force: true });
	});
});
