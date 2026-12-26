import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';

import { expect, $ } from '@wdio/globals';

import { openWorkspace, waitForUiDisplayed } from '../support/app';
import { pathExists, readFile } from '../support/native';
import {
	createTrackedSongCleanup,
	getPreseededWorkspaceFixture,
	type WorkspaceFixture
} from '../support/workspace-fixture';

const createdSongName = 'E2E Created Song';

describe('Desktop song creation', () => {
	let fixture: WorkspaceFixture;
	let cleanup: ReturnType<typeof createTrackedSongCleanup>;

	before(() => {
		fixture = getPreseededWorkspaceFixture();
		cleanup = createTrackedSongCleanup(fixture.workspaceRoot);
	});

	beforeEach(async () => {
		await openWorkspace();
	});

	it('creates a song and persists its generated SET.def through Rust', async () => {
		try {
			await $('button[aria-label="Create new song"]').click();

			await waitForUiDisplayed('#songName');
			const songName = await $('#songName');
			await songName.setValue(createdSongName);

			const createSong = await $('button[type="submit"]');
			await createSong.waitForEnabled();
			await createSong.click();

			await waitForUiDisplayed('h2', { text: 'Library' });
			expect(await pathExists(fixture.workspaceRoot, createdSongName)).toEqual({
				exists: true,
				error: null
			});
			// I10: track only after the app reported creating the folder.
			cleanup.track(join(fixture.workspaceRoot, createdSongName));

			const setDef = await readFile(join(fixture.workspaceRoot, createdSongName, 'SET.def'));
			expect(setDef.kind).toBe('text');
			expect(setDef.error).toBeNull();
			expect(setDef.content).toContain(`#TITLE ${createdSongName}`);
			expect(setDef.content).toContain('#L1FILE bas.dtx');

			// New Song creates bas.dtx so the song opens right away, and gives it
			// #DLEVEL: 10 because the library hides difficulties without a level.
			const basDtx = await readFile(join(fixture.workspaceRoot, createdSongName, 'bas.dtx'));
			expect(basDtx).toMatchObject({ kind: 'binary', error: null });
			const basDtxText = Buffer.from(basDtx.content).toString('utf-8');
			expect(basDtxText).toContain(`#TITLE: ${createdSongName}`);
			expect(basDtxText).toContain('#BPM: 120');
			expect(basDtxText).toContain('#DLEVEL: 10');
		} finally {
			// This spec must not leave test-created songs in the shared
			// workspace (native-filesystem asserts the fixture entries). Only
			// folders this run created are removed (I10).
			cleanup.removeAll();
		}
	});

	it('blocks creation when the target folder already exists', async () => {
		// Ensure the target folder exists independently of the previous test, so
		// this case passes whether run in isolation or after the creation test.
		// I10: the non-recursive mkdir fails on a pre-existing folder (EEXIST) —
		// only a folder this run actually created is tracked for removal, so a
		// pre-existing folder of the same name is never deleted.
		const createdFolder = join(fixture.workspaceRoot, createdSongName);
		try {
			await mkdir(createdFolder);
			cleanup.track(createdFolder);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
		}
		try {
			await $('button[aria-label="Create new song"]').click();
			await $('#songName').setValue(createdSongName);

			const warning = await $(
				`//div[contains(normalize-space(), 'A folder named "${createdSongName}" already exists')]`
			);
			await warning.waitForDisplayed();
			await expect($('button[type="submit"]')).toBeDisabled();
		} finally {
			// This spec must not leave test-created folders in the shared
			// workspace (native-filesystem asserts the fixture tree).
			cleanup.removeAll();
		}
	});
});
