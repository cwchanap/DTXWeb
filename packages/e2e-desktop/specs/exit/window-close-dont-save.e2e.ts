import { rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { $, browser, expect } from '@wdio/globals';

import { waitForSessionGone } from '../../support/app';
import { openLosslessEditor } from '../../support/lossless-editor';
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
		await openLosslessEditor();
		const chartPath = join(fixture.losslessSongFolder, 'ext.dtx');
		const original = readFileSync(chartPath);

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
		// The Don't save click destroys the window and with it the embedded
		// WebDriver endpoint — the click's HTTP response races the app's exit
		// and the software-rendered webview can wedge the endpoint entirely.
		// Dispatch the click in-page (same button, same handler a real press
		// uses) and tolerate a lost response: the assertions below still
		// require the app to have exited and the chart bytes to be unchanged,
		// so a click that never landed fails the test either way.
		try {
			await browser.execute(() => {
				const button = document.querySelector<HTMLButtonElement>(
					'[data-testid="save-prompt-dont-save"]'
				);
				if (!button) throw new Error('the prompt Don’t save button is not in the DOM');
				button.click();
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!/ECONNREFUSED|ECONNRESET|UND_ERR|socket/i.test(message)) throw error;
			console.info('[exit-spec] click dispatch outlived the endpoint (app exited)');
		}

		// No browser command from here on: the app is going away. Once the
		// session is gone nothing can write anymore, so the disk state is
		// final and must be byte-identical to the pre-edit chart.
		await waitForSessionGone();
		expect(readFileSync(chartPath).equals(original)).toBe(true);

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
