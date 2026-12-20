import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { browser, expect, $ } from '@wdio/globals';

import { openWorkspace, waitForUiDisplayed } from '../support/app';
import { getWorkspaceRoot } from '../support/native';
import {
	driveDialog,
	nativeFolderDialogTimeoutMs,
	type NativeFolderDialogAction
} from '../support/native-folder-dialog';
import {
	fixtureFolderName,
	fixtureSongTitle,
	getPreseededWorkspaceFixture,
	type WorkspaceFixture
} from '../support/workspace-fixture';

const openNativeWorkspacePicker = async (): Promise<void> => {
	await $('button[aria-label="Workspace menu"]').click();
	await $('//button[@role="menuitem"][.//span[normalize-space()="Browse for folder…"]]').click();
};

const driveWorkspacePicker = async (
	action: NativeFolderDialogAction,
	directory: string
): Promise<void> => {
	const abort = new AbortController();
	const dialogDone = driveDialog(action, directory, abort.signal);
	void dialogDone.catch(() => undefined);
	try {
		await openNativeWorkspacePicker();
	} catch (error) {
		// The driver is already running — kill it so it can't interact with a
		// later test's dialog, and wait for the process to actually exit.
		abort.abort();
		await dialogDone.catch(() => undefined);
		throw error;
	}
	await dialogDone;
};

describe('Desktop workspace library', () => {
	let fixture: WorkspaceFixture;

	before(() => {
		fixture = getPreseededWorkspaceFixture();
	});

	beforeEach(async () => {
		await openWorkspace();
	});

	it('restores a workspace and filters its DTX songs', async () => {
		await waitForUiDisplayed('span', { text: fixtureSongTitle });

		const search = await $('input[placeholder="Search songs and folders..."]');
		await search.setValue('does-not-exist');
		await expect(
			$(`//div[contains(normalize-space(), 'No results found for "does-not-exist"')]`)
		).toBeDisplayed();

		await $('button[aria-label="Clear search"]').click();
		await waitForUiDisplayed('span', { text: fixtureSongTitle });
	});

	it('opens a local song in the editor with its folder mapping', async () => {
		await $(`//button[.//span[normalize-space()="${fixtureSongTitle}"]]`).click();

		await waitForUiDisplayed('button[aria-label="Open Editor"]');
		const openEditor = await $('button[aria-label="Open Editor"]');
		await openEditor.click();

		await browser.waitUntil(
			async () => (await browser.getUrl()).includes(`#editor/${fixtureFolderName}`),
			{
				timeoutMsg: 'Expected the selected local song to open in the desktop editor'
			}
		);

		const mapping = await browser.execute(() => {
			const stored = localStorage.getItem('editor_mapping_cache');
			return stored ? JSON.parse(stored) : null;
		});
		expect(mapping?.simFileIdToMetadata?.FixtureSong?.songName).toBe(fixtureSongTitle);
		expect(mapping?.simFileIdToMetadata?.FixtureSong?.folderPath).toBe(
			join(fixture.workspaceRoot, fixtureFolderName)
		);

		await waitForUiDisplayed('h1');
		await expect($('h1')).toHaveText('DTX EDITOR', { containing: true });
		await expect($('#title-input')).toHaveValue(fixtureSongTitle);
		await expect(
			$('//*[contains(normalize-space(), "Could not load chart files")]')
		).not.toExist();

		// ext.dtx is the priority pick and opens first; its Shift-JIS #COMMENT
		// round-trips through the native read → provider → DTXFile path.
		const difficultySelect = $('select[aria-label="Difficulty"]');
		await difficultySelect.waitForDisplayed();
		await expect(difficultySelect).toHaveValue('ext.dtx');
		await expect($('#level-input')).toHaveValue('70');
		await expect($('#comment-input')).toHaveValue('テスト');

		// VALIDATION_ERROR also restores session readiness over the stale
		// chart, and its dock banner auto-hides after 5s — a not.toExist()
		// poll passes if the banner appears and expires inside the window.
		// Record every banner text for the whole switch window instead; the
		// observer microtask runs before paint, so even a 1-frame banner is
		// captured.
		await browser.execute(() => {
			const w = window as unknown as { __e2eValidationErrors?: string[] };
			w.__e2eValidationErrors = [];
			const scan = () => {
				const banners = document.evaluate(
					"//*[contains(normalize-space(.), 'Failed to import notes')]",
					document,
					null,
					XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
					null
				);
				for (let i = 0; i < banners.snapshotLength; i += 1) {
					w.__e2eValidationErrors?.push(banners.snapshotItem(i)?.textContent ?? '');
				}
			};
			// Scan once up front: a banner already visible from the initial
			// load predates the observer — and if the switch re-raises the
			// same error Svelte may not mutate it — so mutations alone can
			// miss it.
			scan();
			new MutationObserver(scan).observe(document.body, {
				childList: true,
				subtree: true,
				characterData: true
			});
		});

		// wdio's selectBy* commands click the <option> element, which the
		// embedded webview drivers (webkit on macOS, msedge on Windows) do
		// not honor — option elements are not independently hit-testable in
		// their native dropdowns, so no selection or change event results.
		// Set the value and dispatch the change a real selection produces,
		// which exercises the same handler → session → commit path.
		await browser.execute(() => {
			const select = document.querySelector<HTMLSelectElement>(
				'select[aria-label="Difficulty"]'
			);
			if (!select) throw new Error('difficulty select not found');
			select.value = 'basic.dtx';
			select.dispatchEvent(new Event('change', { bubbles: true }));
		});
		await expect($('#level-input')).toHaveValue('50');
		await expect($('//*[contains(normalize-space(), "Could not load")]')).not.toExist();

		// The dock fields update before the session's queued scene import is
		// acknowledged; the transport Play button is enabled only once the
		// session reports the chart drawn. Wait for it and the Phaser canvas
		// so the capture cannot be blank or stale, then confirm the picker
		// still shows the switched level.
		await $('button[aria-label="Play preview"]').waitForEnabled();
		await $('#game-container canvas').waitForDisplayed();
		await expect(difficultySelect).toHaveValue('basic.dtx');

		// Any banner recorded during the switch window means the import
		// failed validation even though readiness was restored over the
		// stale chart.
		const validationErrors = await browser.execute(
			() => (window as { __e2eValidationErrors?: string[] }).__e2eValidationErrors
		);
		expect(validationErrors).toEqual([]);

		const screenshotPath = fileURLToPath(
			new URL('../test-results/hpa-1042/desktop-editor.png', import.meta.url)
		);
		mkdirSync(dirname(screenshotPath), { recursive: true });
		await browser.saveScreenshot(screenshotPath);
		expect(existsSync(screenshotPath) && statSync(screenshotPath).size > 0).toBe(true);
	});

	it('clears and reselects the fixture workspace through the real native folder picker', async function () {
		this.timeout(nativeFolderDialogTimeoutMs * 2 + 90_000);

		await $('button[aria-label="Clear workspace"]').click();
		await waitForUiDisplayed(
			'[data-testid="empty-workspace"] button[aria-label="Workspace menu"]',
			{
				timeoutMsg:
					'Expected the workspace menu in the empty library after clearing the native root'
			}
		);
		await browser.waitUntil(async () => (await getWorkspaceRoot()) === null, {
			timeoutMsg: 'Expected the native workspace root to become null after Clear workspace'
		});

		await driveWorkspacePicker('select', fixture.workspaceRoot);

		await browser.waitUntil(async () => (await getWorkspaceRoot()) === fixture.workspaceRoot, {
			timeoutMsg: 'Expected the native workspace root to match the fixture after selection'
		});
		await waitForUiDisplayed('input[placeholder="Search songs and folders..."]');
		await waitForUiDisplayed('span', { text: fixtureSongTitle });
		await expect($('button[aria-label="Try again"]')).not.toExist();

		const screenshotPath = fileURLToPath(
			new URL('../logs/native-workspace-picker.png', import.meta.url)
		);
		mkdirSync(dirname(screenshotPath), { recursive: true });
		await browser.saveScreenshot(screenshotPath);
		expect(existsSync(screenshotPath) && statSync(screenshotPath).size > 0).toBe(true);

		await driveWorkspacePicker('cancel', fixture.workspaceRoot);

		await waitForUiDisplayed('input[placeholder="Search songs and folders..."]');
		await waitForUiDisplayed('span', { text: fixtureSongTitle });
		expect(await getWorkspaceRoot()).toBe(fixture.workspaceRoot);
		await expect($('button[aria-label="Try again"]')).not.toExist();
	});
});
