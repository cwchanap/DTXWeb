import { $, browser, expect } from '@wdio/globals';

import { openWorkspace, waitForUiDisplayed } from './app';
import { losslessFolderName, losslessSongTitle } from './workspace-fixture';

// Opens the fixture song from the library. The editor picks the first chart
// by its filename priority list (real/mas/ext/adv/bas/nov), so ext.dtx — the
// Shift-JIS chart under test — opens first; every reopen goes through a fresh
// page load, i.e. a brand-new file provider that cannot serve a stale cached
// chart. The transport Play button is enabled only after the scene has
// acknowledged the chart import, so edits and saves cannot race the boot.
export const openLosslessEditor = async (
	expectedTitle: string = losslessSongTitle
): Promise<void> => {
	await openWorkspace();
	await waitForUiDisplayed('span', { text: losslessSongTitle });
	await $(`//button[.//span[normalize-space()="${losslessSongTitle}"]]`).click();
	await waitForUiDisplayed('button[aria-label="Open Editor"]');
	await $('button[aria-label="Open Editor"]').click();
	await browser.waitUntil(
		async () => (await browser.getUrl()).includes(`#editor/${losslessFolderName}`),
		{ timeoutMsg: 'Expected the lossless fixture song to open in the desktop editor' }
	);
	await waitForUiDisplayed('#title-input');
	const picker = $('select[aria-label="Difficulty"]');
	await picker.waitForDisplayed();
	await expect(picker).toHaveValue('ext.dtx');
	await expect($('#title-input')).toHaveValue(expectedTitle);
	await $('button[aria-label="Play preview"]').waitForEnabled({
		timeout: 30_000,
		timeoutMsg: 'Expected the editor scene to finish importing the lossless fixture chart'
	});
};
