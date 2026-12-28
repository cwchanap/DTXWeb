import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { $, $$, browser, expect } from '@wdio/globals';

import { waitForUiDisplayed } from '../support/app';
import { stubNativeCommands, waitForCalls } from '../support/stub-native';

const userId = 'dtx-e2e-user';
const session = {
	sessionToken: 'renderer-e2e-session-token',
	user: {
		id: userId,
		name: 'Desktop E2E',
		email: 'desktop-e2e@drumery.invalid',
		emailVerified: true,
		image: null,
		createdAt: '',
		updatedAt: ''
	}
};

type CloudChart = { id: number; label: string; level: number };
const cloudSong = (id: number, title: string, artist: string, dtxFiles: CloudChart[]) => ({
	id,
	displayId: id,
	title,
	artist,
	bpm: 120,
	userId,
	googleDriveFileId: null,
	isPublished: true,
	downloadUrl: null,
	previewUrl: null,
	videoPreviewUrl: null,
	publishDate: null,
	createdAt: '',
	updatedAt: '',
	dtxFiles
});

// Two exact matches, and two songs whose title alone doesn't say which one is meant.
const cloudSongs = [
	cloudSong(401, 'Aurora Drive', 'Test Band', [
		{ id: 4011, label: 'BASIC', level: 30 },
		{ id: 4012, label: 'ADVANCED', level: 55 }
	]),
	cloudSong(402, 'Full Circuit', 'Loop Pedal', [{ id: 4021, label: 'MASTER', level: 95 }]),
	cloudSong(403, 'Perfect Storm', 'Cover Band', [{ id: 4031, label: 'EXTREME', level: 78 }]),
	cloudSong(404, 'Perfect Storm', 'Tribute Band', [{ id: 4041, label: 'EXTREME', level: 78 }])
];

// Set DTX_E2E_SCREENSHOT_DIR to save one PNG per page.
const screenshotDir = process.env.DTX_E2E_SCREENSHOT_DIR;
const capture = async (name: string): Promise<void> => {
	if (!screenshotDir) return;
	mkdirSync(screenshotDir, { recursive: true });
	await browser.saveScreenshot(join(screenshotDir, `score-${name}.png`));
};

const testId = (id: string): string => `[data-testid="${id}"]`;

/** Loads the app again, which reads songs.db and the saved links from disk. */
const openScores = async ({
	signedIn = false,
	cloud = null
}: { signedIn?: boolean; cloud?: unknown[] | null } = {}): Promise<void> => {
	await browser.execute(
		(stored, cached) => {
			localStorage.clear();
			window.location.hash = '';
			if (stored) localStorage.setItem('auth_session', JSON.stringify(stored));
			// The app takes the player's cloud songs from this cache while it is fresh.
			if (cached) {
				localStorage.setItem('simfiles_cache_v2', JSON.stringify(cached));
				localStorage.setItem('simfiles_cache_timestamp_v2', String(Date.now()));
			}
		},
		signedIn ? session : null,
		cloud ? { ownerId: userId, data: cloud } : null
	);
	await browser.refresh();
	await $('#app').waitForDisplayed();
	await waitForUiDisplayed('button[aria-label="Scores"]');
	await $('button[aria-label="Scores"]').click();
	await waitForUiDisplayed(testId('score-skill'));
};

const openTab = async (name: string): Promise<void> => {
	await $('nav[aria-label="Score pages"]').$(`button=${name}`).click();
};

const openSong = async (title: string): Promise<void> => {
	await openTab('Songs');
	await $(`button=${title}`).click();
	await waitForUiDisplayed('h2', { text: title });
};

const texts = (selector: string): Promise<string[]> =>
	browser.execute(
		(query: string) =>
			Array.from(document.querySelectorAll<HTMLElement>(query), (element) =>
				element.innerText.replace(/\s+/g, ' ').trim()
			),
		selector
	);

const songTitles = (): Promise<string[]> => texts(`${testId('score-song-row')} .title`);
const recordText = async (): Promise<string> => (await texts(testId('score-record')))[0] ?? '';

const waitForLinkCount = async (expected: string): Promise<void> =>
	await waitForUiDisplayed(testId('score-link-count'), {
		text: expected,
		timeoutMsg: `Expected "${expected}" linked songs`
	});

const openLinkDialog = async (title: string): Promise<void> => {
	await openSong(title);
	await $('button[aria-label*="loud song"]').click();
	await waitForUiDisplayed('[role="dialog"]');
};

const upload = async (): Promise<Record<string, unknown>[]> => {
	await stubNativeCommands({
		upload_scores: {
			value: { success: true, data: { updatedCharts: 1, insertedScores: 1, skipped: [] } }
		}
	});
	await $('button=Upload').click();
	const [call] = await waitForCalls('upload_scores', 1);
	return (call?.args?.payload as { charts: Record<string, unknown>[] }).charts;
};

describe('Desktop Score pages', function () {
	this.timeout(120_000);

	beforeEach(async () => {
		await browser.tauri.execute(({ core }) =>
			core.invoke('write_score_song_links', { links: {} })
		);
	});

	it('opens all four pages without signing in and shows no cloud control', async () => {
		await openScores();
		await capture('overview');
		const cloudControls = [testId('score-link-count'), 'button=Upload'];
		for (const control of cloudControls) expect(await $(control).isExisting()).toBe(false);

		await openTab('Songs');
		expect(await $('[aria-label="Not linked to a cloud song"]').isExisting()).toBe(false);
		await capture('songs');

		await openSong('Aurora Drive');
		expect(await $('button[aria-label*="loud song"]').isExisting()).toBe(false);
		await capture('song');

		await openTab('Skill 50');
		await waitForUiDisplayed(testId('score-skill-song'));
		await capture('skill');
	});

	it('sums up the library on the Overview page', async () => {
		await openScores();
		await browser.waitUntil(
			async () => {
				const loaded = await browser.execute(() => {
					const families: string[] = [];
					document.fonts.forEach(({ family, status }) => {
						if (status === 'loaded') families.push(family.replaceAll('"', ''));
					});
					return families;
				});
				return ['Orbitron', 'Chakra Petch', 'Sora'].every((font) => loaded.includes(font));
			},
			{ timeoutMsg: 'Expected the fonts of the score pages to load' }
		);

		expect(await texts(testId('score-skill'))).toEqual(['SKILL 675.57']);
		expect(await texts(testId('score-medal-clear'))).toEqual(['Clear 9.50 6']);
		expect(await texts(testId('score-medal-fullCombo'))).toEqual(['Full combo 9.50 2']);
		expect(await texts(testId('score-medal-excellent'))).toEqual(['Excellent 8.13 1']);

		const counts = await browser.execute(
			(query: string) =>
				Array.from(document.querySelectorAll(query), (range) => [
					range.querySelector('.range')?.textContent,
					range.querySelector('.count')?.textContent
				]).filter(([, count]) => count !== undefined),
			testId('score-level-range')
		);
		expect(counts).toEqual([
			['2.50–2.99', '1'],
			['3.00–3.49', '1'],
			['4.00–4.49', '1'],
			['5.50–5.99', '1'],
			['8.00–8.49', '2'],
			['9.50–9.99', '1']
		]);
	});

	it('lists each song once, and searches and sorts them', async () => {
		await openScores();
		await openTab('Songs');
		const byTitle = await songTitles();
		expect(byTitle).toEqual([
			'Aurora Drive',
			'Broken Sticks',
			'Full Circuit',
			'Half Speed',
			'Perfect Storm',
			'Six Strings',
			'夜明けの新世界'
		]);

		await $('button[aria-label="Song"]').click();
		expect(await songTitles()).toEqual([...byTitle].reverse());

		// The highest rate first, then the lowest. Songs without a clear stay last.
		const firstByColumn = {
			BASIC: ['Aurora Drive', 'Half Speed'],
			ADVANCED: ['Aurora Drive', 'Aurora Drive'],
			EXTREME: ['Perfect Storm', 'Perfect Storm'],
			MASTER: ['Full Circuit', 'Full Circuit'],
			'FULL / REAL': ['夜明けの新世界', '夜明けの新世界']
		};
		for (const [column, expected] of Object.entries(firstByColumn)) {
			const first: (string | undefined)[] = [];
			for (let press = 0; press < 2; press += 1) {
				await $(`button[aria-label="${column}"]`).click();
				first.push((await songTitles())[0]);
			}
			expect(first).toEqual(expected);
		}

		const search = await $('input[aria-label="Search"]');
		await search.setValue('storm');
		expect(await songTitles()).toEqual(['Perfect Storm']);
		await search.setValue('青空');
		expect(await songTitles()).toEqual(['夜明けの新世界']);
	});

	it('shows the record of the selected difficulty', async () => {
		await openScores();
		await openSong('Aurora Drive');
		// The hardest cleared chart is shown first. Both copies of the song have it.
		expect(await recordText()).toBe(
			'70.00% Plays 3 Clears 1 High score 655,000 Max combo 188 Clear meter'
		);
		expect(await $$('[aria-label="Clear meter"] i').length).toBe(64);

		await $('button*=BASIC').click();
		expect(await recordText()).toBe(
			'90.00% Plays 6 Clears 6 High score 912,345 Max combo 301 Clear meter'
		);
		await $('button*=EXTREME').click();
		expect(await recordText()).toBe('Not played');

		await openSong('Broken Sticks');
		expect(await recordText()).toBe(
			'Failed Plays 3 Clears 0 High score 402,000 Max combo 95 Clear meter'
		);

		await openSong('夜明けの新世界');
		expect(await $('[aria-label="Clear meter"]').isExisting()).toBe(false);
	});

	it('lists the best songs in order with the same total', async () => {
		await openScores();
		await openTab('Skill 50');
		expect(await texts(testId('score-skill'))).toEqual(['SKILL 675.57']);
		expect(await texts(`${testId('score-skill-song')} .title`)).toEqual([
			'Full Circuit',
			'Perfect Storm',
			'夜明けの新世界',
			'Aurora Drive',
			'Half Speed',
			'Six Strings'
		]);
	});

	it('leaves out plays at another speed and guitar charts', async () => {
		await openScores();
		await openSong('Half Speed');
		await $('button*=EXTREME').click();
		expect(await recordText()).toBe('Not played');

		await openSong('Six Strings');
		expect(await texts('.difficulties .caption')).toEqual(['BASIC']);
	});

	it('loads covers from disk and shows a placeholder without one', async () => {
		await openScores();
		await openTab('Songs');
		await browser.waitUntil(
			async () =>
				await browser.execute((query: string) => {
					const covers = Array.from(
						document.querySelectorAll<HTMLImageElement>(`${query} img.picture`)
					);
					return covers.length === 6 && covers.every((cover) => cover.naturalWidth > 0);
				}, testId('score-song-row')),
			{ timeoutMsg: 'Expected the covers of six songs to load' }
		);
		expect(await $$(testId('cover-placeholder')).length).toBe(1);
	});

	it('links matching songs, keeps a manual link, and uploads linked songs only', async () => {
		await openScores({ signedIn: true, cloud: cloudSongs });
		await waitForLinkCount('2 / 7');
		await openTab('Songs');
		expect(await $$('[aria-label="Not linked to a cloud song"]').length).toBe(5);

		await openLinkDialog('Perfect Storm');
		await $('[role="dialog"] input[type="search"]').setValue('tribute');
		await $('[role="dialog"] li button').click();
		await waitForLinkCount('3 / 7');
		await capture('link-dialog');

		await openScores({ signedIn: true, cloud: cloudSongs });
		await waitForLinkCount('3 / 7');
		const charts = await upload();
		expect(
			charts.map(({ chartId, playCount, bestAchievementRate }) => [
				chartId,
				playCount,
				bestAchievementRate
			])
		).toEqual([
			['4011', 6, 90],
			['4012', 3, 70],
			['4041', 9, 100],
			['4021', 12, 96.5]
		]);
		await waitForUiDisplayed('p', { text: 'Uploaded 1 chart(s), 1 score(s).' });
		await capture('uploaded');
	});

	it('keeps a song unlinked after "Leave unlinked"', async () => {
		await openScores({ signedIn: true, cloud: cloudSongs });
		await openLinkDialog('Aurora Drive');
		await $('button=Leave unlinked').click();
		await waitForLinkCount('1 / 7');

		await openScores({ signedIn: true, cloud: cloudSongs });
		await waitForLinkCount('1 / 7');
		expect((await upload()).map(({ chartId }) => chartId)).toEqual(['4021']);
	});

	it('says why songs.db could not be read', async () => {
		await openScores();
		await stubNativeCommands({
			parse_dtxmania_scores: { value: 'SQLite error: database is locked', rejects: true }
		});
		await $('button[aria-label="Read songs.db again"]').click();
		await waitForUiDisplayed('[role="status"]', { text: 'SQLite error: database is locked' });
	});

	it('still shows every page when the cloud songs cannot be loaded', async () => {
		await openScores({ signedIn: true });
		await openTab('Songs');
		expect(await songTitles()).toHaveLength(7);
		await openSong('Aurora Drive');
		expect(await recordText()).toContain('70.00%');
		await openTab('Skill 50');
		await waitForUiDisplayed(testId('score-skill-song'));
		expect(await $(testId('score-link-count')).isExisting()).toBe(false);
	});
});
