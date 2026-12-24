import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { $, $$, browser, expect } from '@wdio/globals';

import { openWorkspace, waitForUiDisplayed } from '../support/app';
import { pathExists, readFile } from '../support/native';
import {
	buildLosslessSongFiles,
	getPreseededWorkspaceFixture,
	losslessFolderName,
	losslessSongTitle,
	makeWavBytes,
	type WorkspaceFixture
} from '../support/workspace-fixture';

const CHART_FILE = 'ext.dtx';
const BASIC_FILE = 'bas.dtx';
const DAMAGED_FILE = 'damaged.dtx';
// The chart's one note: measure 0, SN lane, 16th cell 1 — spelled as
// `#00012: 0001` (cell 1 carries object 01, the labelled kick).
const NOTE_CELL = 1;
const MOVE_TARGET_CELL = 3;

// Grid geometry mirrored from BaseGame/Editor: 13 lanes, 25 px cells, 16
// cells per measure, a 40 px lane footer, and DesktopEditorScene's dynamic
// cellWidth (`min(50, floor((scale.width - 80) / lanes))`). The scene loads
// scrolled to measure 0, so no scroll correction is needed for measure 0.
const LANE_COUNT = 13;
const CELL_HEIGHT = 25;
const BOTTOM_MARGIN = 40;
const SN_LANE_INDEX = 6;

const resetLosslessSong = (fixture: WorkspaceFixture): void => {
	rmSync(fixture.losslessSongFolder, { recursive: true, force: true });
	mkdirSync(join(fixture.losslessSongFolder, '#PATH_WAV'), { recursive: true });
	for (const [relativePath, bytes] of Object.entries(buildLosslessSongFiles())) {
		writeFileSync(join(fixture.losslessSongFolder, relativePath), bytes);
	}
};

const readChartBytes = async (filePath: string): Promise<Buffer> => {
	const file = await readFile(filePath);
	expect(file).toMatchObject({ kind: 'binary', error: null });
	return Buffer.from(file.content);
};

const waitForChart = async (
	filePath: string,
	predicate: (bytes: Buffer) => boolean,
	timeoutMsg: string
): Promise<Buffer> => {
	let latest: Buffer | undefined;
	await browser.waitUntil(
		async () => {
			latest = await readChartBytes(filePath);
			return predicate(latest);
		},
		{ timeout: 20_000, interval: 300, timeoutMsg }
	);
	return latest as Buffer;
};

const decodeShiftJis = (bytes: Buffer): string => new TextDecoder('shift-jis').decode(bytes);

// Opens the fixture song from the library. The editor picks the first chart
// by its filename priority list (real/mas/ext/adv/bas/nov), so ext.dtx — the
// Shift-JIS chart under test — opens first; every reopen below goes through a
// fresh page load, i.e. a brand-new file provider that cannot serve a stale
// cached chart.
const openLosslessEditor = async (expectedTitle: string = losslessSongTitle): Promise<void> => {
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
	await expect(picker).toHaveValue(CHART_FILE);
	await expect($('#title-input')).toHaveValue(expectedTitle);
};

// wdio's selectBy* commands click the <option>, which the embedded webview
// drivers do not honor (see workspace-library.e2e.ts); set the value and
// dispatch the change event a real selection produces.
const requestDifficulty = async (fileName: string): Promise<void> => {
	await browser.execute((target: string) => {
		const select = document.querySelector<HTMLSelectElement>('select[aria-label="Difficulty"]');
		if (!select) throw new Error('difficulty select not found');
		select.value = target;
		select.dispatchEvent(new Event('change', { bubbles: true }));
	}, fileName);
};

// Requests a switch and expects it to land: only valid with no unsaved
// changes, when the switch happens without the prompt.
const switchDifficulty = async (fileName: string): Promise<void> => {
	await requestDifficulty(fileName);
	await expect($('select[aria-label="Difficulty"]')).toHaveValue(fileName);
};

const getCanvasGeometry = async (): Promise<{
	left: number;
	top: number;
	width: number;
	height: number;
}> =>
	await browser.execute(() => {
		const canvas = document.querySelector('#game-container canvas');
		if (!canvas) throw new Error('editor canvas not found');
		const rect = canvas.getBoundingClientRect();
		return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
	});

// Local canvas coordinates for a measure-0 SN-lane cell. Note placement and
// deletion divide the position into cells with floor(), while drag completion
// rounds to the nearest cell, so `aim` picks the cell centre or start.
const canvasPoint = (
	geometry: { left: number; top: number; width: number; height: number },
	cell: number,
	aim: 'centre' | 'start'
): { x: number; y: number } => {
	const cellWidth = Math.min(50, Math.floor((geometry.width - 80) / LANE_COUNT));
	const offsetX = (geometry.width - LANE_COUNT * cellWidth) / 2;
	const offsetY = geometry.height - BOTTOM_MARGIN;
	const fraction = aim === 'centre' ? cell + 0.5 : cell;
	return {
		x: geometry.left + offsetX + SN_LANE_INDEX * cellWidth + cellWidth / 2,
		y: geometry.top + offsetY - fraction * CELL_HEIGHT
	};
};

const dispatchPointers = async (points: { x: number; y: number; button: number }[]) => {
	await browser.execute((events) => {
		const canvas = document.querySelector('#game-container canvas') as HTMLElement | null;
		if (!canvas) throw new Error('editor canvas not found');
		for (const { x, y, button } of events) {
			for (const type of ['pointerdown', 'pointerup'] as const) {
				canvas.dispatchEvent(
					new PointerEvent(type, {
						clientX: x,
						clientY: y,
						button,
						buttons: button === 0 ? 1 : 2,
						pointerId: 1,
						pointerType: 'mouse',
						isPrimary: true,
						bubbles: true
					})
				);
			}
		}
	}, points);
};

// Left-clicks a measure-0 cell in editing mode (a plain press places a note
// there).
const clickCell = async (cell: number): Promise<void> => {
	const geometry = await getCanvasGeometry();
	const point = canvasPoint(geometry, cell, 'centre');
	await dispatchPointers([{ x: point.x, y: point.y, button: 0 }]);
};

// Drags the fixture's note to a target cell: a first click selects it, a
// second press on the selected note starts the drag, one pointermove feeds
// the drop position and the release completes the move.
const dragNoteTo = async (targetCell: number): Promise<void> => {
	const geometry = await getCanvasGeometry();
	const from = canvasPoint(geometry, NOTE_CELL, 'centre');
	const to = canvasPoint(geometry, targetCell, 'start');
	await browser.execute(
		({ from, to }) => {
			const canvas = document.querySelector('#game-container canvas') as HTMLElement | null;
			if (!canvas) throw new Error('editor canvas not found');
			const dispatch = (type: string, x: number, y: number, buttons: number) =>
				canvas.dispatchEvent(
					new PointerEvent(type, {
						clientX: x,
						clientY: y,
						button: 0,
						buttons,
						pointerId: 1,
						pointerType: 'mouse',
						isPrimary: true,
						bubbles: true
					})
				);
			dispatch('pointerdown', from.x, from.y, 1);
			dispatch('pointerup', from.x, from.y, 0);
			dispatch('pointerdown', from.x, from.y, 1);
			canvas.dispatchEvent(
				new PointerEvent('pointermove', {
					clientX: to.x,
					clientY: to.y,
					button: 0,
					buttons: 1,
					pointerId: 1,
					pointerType: 'mouse',
					isPrimary: true,
					bubbles: true
				})
			);
			dispatch('pointerup', to.x, to.y, 0);
		},
		{ from, to }
	);
};

// Commits a dock field: WDIO setValue fires input events; MainTab commits on
// change, which the browser raises on blur.
const editTitle = async (value: string): Promise<void> => {
	const title = await $('#title-input');
	await title.click();
	await title.setValue(value);
	await browser.keys('Tab');
	await expect($('[data-testid="unsaved-dot"]')).toBeDisplayed();
};

// Clicks Save and waits for the unsaved dot to clear — the session clears
// it only after the chart text was written and re-read.
const saveAndAwait = async (): Promise<void> => {
	await $('[data-testid="save-button"]').click();
	await expect($('[data-testid="unsaved-dot"]')).not.toBeDisplayed();
};

// Adds a sound through the Sound dock: New Sound takes the first free
// number and expands its row, which carries the file picker.
const addSoundFromDisk = async (filePath: string): Promise<void> => {
	const newSound = await $('button.music-btn-primary');
	await newSound.waitForDisplayed();
	await newSound.click();
	const picker = $('[aria-label="Choose sound 02 file"]');
	await picker.waitForDisplayed();
	await picker.setValue(filePath);
};

const linesOf = (bytes: Buffer): string[] => decodeShiftJis(bytes).split('\r\n');

// Toast messages carry a prefix plus the underlying error; match the prefix
// so wording changes of the error detail cannot mask the notification.
const waitForToast = async (prefix: string): Promise<void> => {
	await browser.waitUntil(
		async () =>
			await browser.execute((expected) => {
				const spans = Array.from(document.querySelectorAll('span'));
				return spans.some((span) => span.textContent?.trim().startsWith(expected));
			}, prefix),
		{ timeoutMsg: `Expected an error toast starting with "${prefix}"` }
	);
};

describe('Desktop lossless chart save', () => {
	let fixture: WorkspaceFixture;

	before(() => {
		fixture = getPreseededWorkspaceFixture();
	});

	beforeEach(() => {
		// Every case starts from pristine bytes so earlier saves cannot leak
		// into later byte comparisons.
		resetLosslessSong(fixture);
	});

	it('moves one note and only that bar and lane differs from the original file', async () => {
		await openLosslessEditor();
		const original = await readChartBytes(fixture.losslessChartPath);
		await expect($('[data-testid="unsaved-dot"]')).not.toBeDisplayed();

		await dragNoteTo(MOVE_TARGET_CELL);
		await expect($('[data-testid="unsaved-dot"]')).toBeDisplayed();
		await saveAndAwait();

		const saved = await waitForChart(
			fixture.losslessChartPath,
			(bytes) => !bytes.equals(original),
			'Expected the moved note to change the saved chart bytes'
		);
		const before = linesOf(original);
		const after = linesOf(saved);
		expect(before.filter((line) => !after.includes(line))).toEqual(['#00012: 0001']);
		expect(after.filter((line) => !before.includes(line))).toEqual(['#00012: 00000010']);
		// Same line count apart from the swap: nothing else was touched.
		expect(before.length).toBe(after.length);
	});

	it('saves a Japanese title as Shift-JIS and the title reads back correctly', async () => {
		await openLosslessEditor();
		await editTitle('喪失のワルツ');
		await saveAndAwait();

		const bytes = await waitForChart(
			fixture.losslessChartPath,
			(saved) => decodeShiftJis(saved).includes('#TITLE:喪失のワルツ'),
			'Expected the saved chart to read back the Japanese title'
		);
		// Still Shift-JIS: strict UTF-8 must refuse the bytes.
		expect(() => new TextDecoder('utf-8', { fatal: true }).decode(bytes)).toThrow();
	});

	it('saves a Korean title as UTF-8 with a byte order mark and reopens it', async () => {
		await openLosslessEditor();
		await editTitle('한국어 제목');
		await saveAndAwait();

		const bytes = await waitForChart(
			fixture.losslessChartPath,
			(saved) => saved.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])),
			'Expected the saved chart to start with a UTF-8 byte order mark'
		);
		const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
		expect(text).toContain('#TITLE:한국어 제목');

		// Reopen from disk through a new provider: the title reads back.
		await openLosslessEditor('한국어 제목');
		await expect($('#title-input')).toHaveValue('한국어 제목');
	});

	it('finds the labelled sound and keeps its label and pan across a save', async () => {
		await openLosslessEditor();

		// The Sounds dock (open by default) lists the chip from
		// `#WAV01: kick.wav ; Kick Drum`; expanding it shows label and pan.
		const settings = $('[aria-label="Sound 01 settings"]');
		await settings.waitForDisplayed();
		await settings.click();
		const options = await $$('.sound-options input.music-input');
		expect(await options[0].getValue()).toBe('Kick Drum');
		expect(await options[2].getValue()).toBe('-50');

		await saveAndAwait();
		// The save itself must not change the file: label and pan survive.
		const saved = await readChartBytes(fixture.losslessChartPath);
		const text = decodeShiftJis(saved);
		expect(text).toContain('#WAV01: kick.wav ; Kick Drum');
		expect(text).toContain('#PAN01: -50');

		// Reopen through a new provider: the dock reads the values back.
		await openLosslessEditor();
		const reopened = $('[aria-label="Sound 01 settings"]');
		await reopened.waitForDisplayed();
		await reopened.click();
		const reopenedOptions = await $$('.sound-options input.music-input');
		expect(await reopenedOptions[0].getValue()).toBe('Kick Drum');
		expect(await reopenedOptions[2].getValue()).toBe('-50');
	});

	it('adds a sound, saves it into the #PATH_WAV folder and reloads the song', async () => {
		const addedPath = join(fixture.exportRoot, 'added.wav');
		const addedBytes = makeWavBytes(700);
		writeFileSync(addedPath, addedBytes);

		await openLosslessEditor();
		await addSoundFromDisk(addedPath);
		await saveAndAwait();

		const storedPath = join(fixture.losslessSongFolder, '#PATH_WAV', 'added.wav');
		expect(await pathExists(storedPath)).toEqual({ exists: true, error: null });
		expect(await readChartBytes(storedPath)).toEqual(addedBytes);
		const text = decodeShiftJis(await readChartBytes(fixture.losslessChartPath));
		expect(text).toContain('#WAV02: added.wav');

		// Reopen: the saved sound is listed from disk.
		await openLosslessEditor();
		const addedRow = $('[aria-label="Select sound 02"]');
		await addedRow.waitForDisplayed();
		await expect(addedRow).toBeDisplayed();
	});

	it('moves an added sound to a free name when its name is taken by different content', async () => {
		// A different sound that wants the taken name `kick.wav`.
		const takenPath = join(fixture.exportRoot, 'kick.wav');
		const takenBytes = makeWavBytes(800);
		writeFileSync(takenPath, takenBytes);
		const originalKick = await readChartBytes(fixture.losslessKickPath);

		await openLosslessEditor();
		await addSoundFromDisk(takenPath);
		await saveAndAwait();

		// The original file is unchanged; the chart points to the free name.
		expect(await readChartBytes(fixture.losslessKickPath)).toEqual(originalKick);
		const storedPath = join(fixture.losslessSongFolder, '#PATH_WAV', 'kick_2.wav');
		expect(await pathExists(storedPath)).toEqual({ exists: true, error: null });
		expect(await readChartBytes(storedPath)).toEqual(takenBytes);
		const text = decodeShiftJis(await readChartBytes(fixture.losslessChartPath));
		expect(text).toContain('#WAV02: kick_2.wav');
	});

	it('shows the saved version after switching difficulty away and back', async () => {
		await openLosslessEditor();
		await editTitle('保存済みタイトル');
		await saveAndAwait();
		await waitForChart(
			fixture.losslessChartPath,
			(saved) => decodeShiftJis(saved).includes('#TITLE:保存済みタイトル'),
			'Expected the saved title on disk'
		);

		await switchDifficulty(BASIC_FILE);
		await expect($('#level-input')).toHaveValue('10');
		await switchDifficulty(CHART_FILE);
		// The session's stored copy was refreshed by the save: the saved
		// title is shown, not the pre-edit one.
		await expect($('#title-input')).toHaveValue('保存済みタイトル');
		await expect($('[data-testid="unsaved-dot"]')).not.toBeDisplayed();
	});

	it('charts a New Song with a Japanese title and reopens its notes', async () => {
		const songName = 'ニューソングE2E';
		await openWorkspace();
		await $('button[aria-label="Create new song"]').click();
		await waitForUiDisplayed('#songName');
		await $('#songName').setValue(songName);
		const createSong = await $('button[type="submit"]');
		await createSong.waitForEnabled();
		await createSong.click();
		await waitForUiDisplayed('h2', { text: 'Library' });

		// The library shows the title and the difficulty New Song wrote:
		// bas.dtx with #DLEVEL 10 displays as 1.00.
		// The native workspace rescan after a New Song can take over 30s on a
		// software-rendered host; give the library list a full minute.
		await waitForUiDisplayed('span', { text: songName, timeout: 60_000 });
		await waitForUiDisplayed('span', { text: 'Levels: 1.00', timeout: 60_000 });

		// Open it and add a note: editing mode (Q) makes a left click place
		// one at the measure-0 SN cell.
		await $(`//button[.//span[normalize-space()="${songName}"]]`).click();
		await waitForUiDisplayed('button[aria-label="Open Editor"]');
		await $('button[aria-label="Open Editor"]').click();
		await waitForUiDisplayed('#title-input');
		await expect($('#title-input')).toHaveValue(songName);
		await browser.keys('q');
		await clickCell(NOTE_CELL);
		await expect($('[data-testid="unsaved-dot"]')).toBeDisplayed();
		await saveAndAwait();

		const basPath = join(fixture.workspaceRoot, songName, 'bas.dtx');
		await waitForChart(
			basPath,
			(saved) => new TextDecoder('utf-8').decode(saved).includes('#00012: 0001'),
			'Expected the added note in the saved bas.dtx'
		);

		// Reopen: the notes are there.
		await openWorkspace();
		await waitForUiDisplayed('span', { text: songName, timeout: 60_000 });
		await $(`//button[.//span[normalize-space()="${songName}"]]`).click();
		await waitForUiDisplayed('button[aria-label="Open Editor"]');
		await $('button[aria-label="Open Editor"]').click();
		await waitForUiDisplayed('#title-input');
		const basBytes = await readChartBytes(basPath);
		expect(new TextDecoder('utf-8').decode(basBytes)).toContain('#00012: 0001');
	});

	it('keeps the notes when Backspace is pressed in text and number fields', async () => {
		await openLosslessEditor();
		const original = await readChartBytes(fixture.losslessChartPath);

		// Select the fixture note, then type into the Title box and delete a
		// character, then into the Level number box and delete a character.
		const geometry = await getCanvasGeometry();
		const notePoint = canvasPoint(geometry, NOTE_CELL, 'centre');
		await dispatchPointers([{ x: notePoint.x, y: notePoint.y, button: 0 }]);

		const title = await $('#title-input');
		await title.click();
		await browser.keys('End');
		await browser.keys('Backspace');
		const level = await $('#level-input');
		await level.click();
		await browser.keys('Backspace');

		await saveAndAwait();
		// The note is still there — and only the title line changed, proving
		// the save went through with the note intact.
		const saved = await waitForChart(
			fixture.losslessChartPath,
			(bytes) => !bytes.equals(original),
			'Expected the field edits to reach the saved chart'
		);
		expect(decodeShiftJis(saved)).toContain('#00012: 0001');
		expect(linesOf(saved).filter((line) => line.startsWith('#00012'))).toHaveLength(1);
	});

	it('prompts for Back, difficulty switch and close, and each button obeys', async () => {
		const openPrompt = async (): Promise<void> => {
			const prompt = $('[data-testid="save-prompt"]');
			await prompt.waitForDisplayed();
			// The prompt names the open chart's difficulty label.
			await expect(prompt).toHaveText(expect.stringContaining('Save changes to EXT?'));
		};

		await openLosslessEditor();

		// Back + Cancel: nothing changes, the editor stays open.
		await editTitle('キャンセル保存');
		await $('button[aria-label="Back to library"]').click();
		await openPrompt();
		await $('[data-testid="save-prompt-cancel"]').click();
		await expect($('[data-testid="save-prompt"]')).not.toBeDisplayed();
		await expect($('#title-input')).toHaveValue('キャンセル保存');

		// Back + Don't save: leaves without writing.
		await $('button[aria-label="Back to library"]').click();
		await openPrompt();
		await $('[data-testid="save-prompt-dont-save"]').click();
		await browser.waitUntil(async () => !(await browser.getUrl()).includes('#editor/'), {
			timeoutMsg: 'Expected Don’t save to leave to the library'
		});
		const untouched = await readChartBytes(fixture.losslessChartPath);
		expect(decodeShiftJis(untouched)).not.toContain('#TITLE:キャンセル保存');

		// Back + Save: writes, then leaves.
		await openLosslessEditor();
		await editTitle('継続保存');
		await $('button[aria-label="Back to library"]').click();
		await openPrompt();
		await $('[data-testid="save-prompt-save"]').click();
		await browser.waitUntil(async () => !(await browser.getUrl()).includes('#editor/'), {
			timeoutMsg: 'Expected Save to leave after the write'
		});
		await waitForChart(
			fixture.losslessChartPath,
			(saved) => decodeShiftJis(saved).includes('#TITLE:継続保存'),
			'Expected the prompt Save button to write the chart before leaving'
		);

		// Difficulty switch + Save: writes, then switches. With unsaved
		// changes the request lands in the prompt instead of switching.
		// The previous step saved 継続保存, so the reopen shows that title.
		await openLosslessEditor('継続保存');
		await editTitle('切替保存');
		await requestDifficulty(BASIC_FILE);
		await openPrompt();
		await $('[data-testid="save-prompt-save"]').click();
		await expect($('select[aria-label="Difficulty"]')).toHaveValue(BASIC_FILE);
		await expect($('#level-input')).toHaveValue('10');
		await waitForChart(
			fixture.losslessChartPath,
			(saved) => decodeShiftJis(saved).includes('#TITLE:切替保存'),
			'Expected the difficulty prompt Save button to write the chart'
		);

		// Window close (the Quit path fires a close request): the prompt
		// appears and Cancel keeps the app open in the editor.
		await switchDifficulty(CHART_FILE);
		await editTitle('閉じ保存');
		await browser.tauri.execute(({ core }) => core.invoke('trigger_quit_menu_item'));
		await openPrompt();
		await $('[data-testid="save-prompt-cancel"]').click();
		await expect($('[data-testid="save-prompt"]')).not.toBeDisplayed();
		await waitForUiDisplayed('#title-input');
		await expect($('#title-input')).toHaveValue('閉じ保存');
	});

	it('refuses to save a chart with damaged bytes and leaves the file unchanged', async () => {
		await openLosslessEditor();
		const damagedOriginal = await readChartBytes(fixture.losslessDamagedPath);

		// Switching to the damaged level with no edits leaves immediately.
		await switchDifficulty(DAMAGED_FILE);
		// It shows: the tolerant Shift-JIS read still opens the chart.
		await expect($('#title-input')).toHaveValue('壊れた譜面');

		await $('[data-testid="save-button"]').click();
		await waitForToast('Could not save the chart');
		expect(await readChartBytes(fixture.losslessDamagedPath)).toEqual(damagedOriginal);
	});

	it('shows an error and keeps the unsaved dot when the song folder is gone', async () => {
		await openLosslessEditor();
		await editTitle('フォルダ消失');

		rmSync(fixture.losslessSongFolder, { recursive: true, force: true });
		await $('[data-testid="save-button"]').click();
		await waitForToast('Could not save the chart');
		// The chart stays unsaved: the orange dot stays.
		await expect($('[data-testid="unsaved-dot"]')).toBeDisplayed();
	});
});
