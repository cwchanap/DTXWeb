import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { $, $$, browser, expect } from '@wdio/globals';

import { assertAppResponsive, openWorkspace, waitForUiDisplayed } from '../support/app';
import { openLosslessEditor } from '../support/lossless-editor';
import { pathExists, readFile } from '../support/native';
import {
	createTrackedSongCleanup,
	getPreseededWorkspaceFixture,
	makeWavBytes,
	removeRunOwnedFolder,
	resetLosslessSong,
	type WorkspaceFixture
} from '../support/workspace-fixture';

const CHART_FILE = 'ext.dtx';
const BASIC_FILE = 'bas.dtx';
const DAMAGED_FILE = 'damaged.dtx';
// The chart's one note: measure 0, SN lane. The reader maps the two-slot
// pattern `0001` to position 0.5 of the measure, so the drawn graphic sits
// half a measure above the footer; the move drops it on the next quarter
// (16th cell 12, position 0.75).
const MOVE_TARGET_CELL = 12;
// The exact bytes the move must replace and produce: only this CRLF-
// terminated line changes, everything else stays byte-identical.
const NOTE_LINE = Buffer.from('#00012: 0001\r\n', 'ascii');
const MOVED_LINE = Buffer.from('#00012: 00000001\r\n', 'ascii');
// bas.dtx's authored title, shown when a switch to the BASIC level lands.
const BASIC_TITLE = 'Lost Song';
// The New Song placement target: the measure-0 SN 16th cell 1.
const PLACE_TARGET_CELL = 1;

// Grid geometry mirrored from BaseGame/Editor: the 14 LANE_CONFIGS lanes,
// 25 px cells, 16 cells per measure, a 40 px lane footer, and
// DesktopEditorScene's dynamic cellWidth (`min(50, floor((scale.width -
// 80) / lanes))`). The scene loads scrolled to measure 0, so no scroll
// correction is needed for measure 0.
const LANE_COUNT = 14;
const CELL_HEIGHT = 25;
const BOTTOM_MARGIN = 40;
const SN_LANE_INDEX = 6;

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
	// The WebKitGTK Actions endpoint deserializes only integer coordinates;
	// sub-pixel rounding cannot cross a 25 px cell boundary.
	return {
		x: Math.round(geometry.left + offsetX + SN_LANE_INDEX * cellWidth + cellWidth / 2),
		y: Math.round(geometry.top + offsetY - fraction * CELL_HEIGHT)
	};
};

// Canvas input goes through the WebDriver Actions API (R23): trusted motion
// and button events, because WebKitGTK ignores synthetic PointerEvents on
// the Phaser canvas. Coordinates are viewport-absolute and must be integers
// (the WebKitGTK Actions endpoint rejects floating-point values).
const pointer = () => browser.action('pointer', { parameters: { pointerType: 'mouse' } });

// Left-clicks a canvas point; outside editing mode a press on a note
// selects it, inside editing mode a plain press places a note.
const clickCanvasPoint = async (point: { x: number; y: number }): Promise<void> => {
	await pointer().move({ x: point.x, y: point.y }).down().up().perform();
};

// Keyboard shortcuts reach Phaser only with UPPERCASE letters: WebKitGTK's
// WebDriver derives keydown keyCode from the character code (q → 113), so
// Phaser emits 'keydown-F2'; uppercase Q carries the virtual-key code 81
// that the app's 'keydown-Q' handler listens for.
const pressEditorKey = async (key: string): Promise<void> => {
	await browser.keys(key.toUpperCase());
};

// The fixture note's drawn graphics key: `note-{laneIndex}-{measure}-
// {position}` (SN is lane 6; the note sits at position 0.5 of measure 0).
const FIXTURE_NOTE_KEY = 'note-6-0-0.5';

// The editor exposes its Phaser game to WDIO builds (DesktopEditor's
// `__dtxEditorGame` seam): the webview DOM cannot show scene state, so the
// editor's loaded notes, the current selection and the drawn note's exact
// bounds are read through it.
const readEditorSceneState = async (): Promise<{
	noteCount: number;
	selectedNoteCount: number;
	isEditing: boolean;
	sceneBooted: boolean;
	noteDrawn: boolean;
	noteBounds: { x: number; y: number; width: number; height: number } | null;
}> =>
	await browser.execute((noteKey) => {
		const game = (
			window as unknown as {
				__dtxEditorGame?: { scene: { getScene: (key: string) => unknown } };
			}
		).__dtxEditorGame;
		if (!game)
			throw new Error('the editor game seam is not exposed (requires a VITE_WDIO build)');
		const scene = game.scene.getScene('Editor') as {
			notes?: Record<string, { notes: unknown[] }[]>;
			selectedNotes?: Set<string>;
			isEditing?: boolean;
			getPanelContainer?: () => { list?: { name?: string }[] };
			noteManager?: {
				calculateNoteBounds?: (
					key: string
				) => { x: number; y: number; width: number; height: number } | null;
			};
		} | null;
		if (!scene) throw new Error('the editor scene has not started');
		const noteCount = Object.values(scene.notes ?? {}).reduce(
			(total, groups) =>
				total + groups.reduce((sum, group) => sum + (group.notes as unknown[]).length, 0),
			0
		);
		const drawn = scene.noteManager?.calculateNoteBounds?.(noteKey) ?? null;
		return {
			noteCount,
			selectedNoteCount: scene.selectedNotes?.size ?? 0,
			isEditing: scene.isEditing === true,
			sceneBooted: typeof scene.notes === 'object',
			noteDrawn: Boolean(
				scene.getPanelContainer?.().list?.some((child) => child.name?.startsWith('note-'))
			),
			noteBounds: drawn
				? { x: drawn.x, y: drawn.y, width: drawn.width, height: drawn.height }
				: null
		};
	}, FIXTURE_NOTE_KEY);

// Waits until the scene booted and loaded the chart, and — when the fixture
// note belongs to it — until that note's graphic is drawn, so interactions
// below cannot race the async Phaser boot.
const waitForEditorScene = async (requireDrawnNote: boolean): Promise<void> => {
	await browser.waitUntil(
		async () => {
			const state = await readEditorSceneState();
			return state.sceneBooted && (!requireDrawnNote || state.noteDrawn);
		},
		{ timeoutMsg: 'Expected the editor scene to boot and draw the chart' }
	);
};

// Viewport point for a canvas-local position (integers for the Actions API).
const viewportPoint = (
	geometry: { left: number; top: number },
	point: { x: number; y: number }
): { x: number; y: number } => ({
	x: Math.round(geometry.left + point.x),
	y: Math.round(geometry.top + point.y)
});

// Clicks the fixture note where it is actually drawn (the seam's bounds sit
// on the graphic, not its anchor). Selection only exists outside editing
// mode, which a freshly opened editor is.
const clickFixtureNote = async (): Promise<void> => {
	const geometry = await getCanvasGeometry();
	const state = await readEditorSceneState();
	if (!state.noteBounds) throw new Error('the fixture note is not drawn (bounds unavailable)');
	await clickCanvasPoint(
		viewportPoint(geometry, {
			x: state.noteBounds.x + state.noteBounds.width / 2,
			y: state.noteBounds.y + state.noteBounds.height / 2
		})
	);
};

// Drags the already-selected fixture note to a target 16th cell: a press on
// the selected note starts the drag, the move feeds the drop position and
// the release completes the move.
const dragSelectedNoteTo = async (targetCell: number): Promise<void> => {
	const geometry = await getCanvasGeometry();
	const state = await readEditorSceneState();
	if (!state.noteBounds) throw new Error('the fixture note is not drawn (bounds unavailable)');
	const notePoint = viewportPoint(geometry, {
		x: state.noteBounds.x + state.noteBounds.width / 2,
		y: state.noteBounds.y + state.noteBounds.height / 2
	});
	const dropPoint = canvasPoint(geometry, targetCell, 'start');
	await pointer()
		.move({ x: notePoint.x, y: notePoint.y })
		.down()
		.move({ x: dropPoint.x, y: dropPoint.y, duration: 250 })
		.up()
		.perform();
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

// Blob recorder for the loading proof: SoundTab's play control resolves a
// chip's file through the provider and only then creates the blob URL that
// feeds the audio element. Every URL created while armed is recorded with
// its blob's size and type, so a played element can be tied to the EXACT
// bytes of the clicked sound — not just to any provider-backed blob URL.
type BlobInfo = { size: number; type: string };

type BlobHookWindow = typeof window & {
	__e2eBlobUrls?: string[] | null;
	__e2eBlobInfo?: Record<string, BlobInfo> | null;
	__e2eBlobOriginal?: ((object: Blob) => string) | null;
};

const armBlobUrlCounter = async (): Promise<void> => {
	await browser.execute(() => {
		const win = window as BlobHookWindow;
		// Already wrapped (a previous assert failed mid-way): one layer max,
		// so a URL is never recorded twice through nested wrappers.
		if (win.__e2eBlobOriginal !== undefined) {
			win.__e2eBlobUrls = [];
			win.__e2eBlobInfo = {};
			return;
		}
		const original = URL.createObjectURL.bind(URL);
		win.__e2eBlobOriginal = original;
		win.__e2eBlobUrls = [];
		win.__e2eBlobInfo = {};
		URL.createObjectURL = (object: Blob) => {
			const url = original(object);
			const hooked = window as BlobHookWindow;
			hooked.__e2eBlobUrls?.push(url);
			if (hooked.__e2eBlobInfo) {
				hooked.__e2eBlobInfo[url] = { size: object.size, type: object.type };
			}
			return url;
		};
	});
};

// Explicit cleanup, symmetric with the playback wrapper: the URL wrapper
// never outlives the assertion that armed it.
const restoreBlobUrlCounter = async (): Promise<void> => {
	await browser.execute(() => {
		const win = window as BlobHookWindow;
		const original = win.__e2eBlobOriginal;
		if (original) URL.createObjectURL = original;
		delete win.__e2eBlobOriginal;
		// Stale records must never serve a later assertion.
		win.__e2eBlobUrls = null;
		win.__e2eBlobInfo = null;
	});
};

const blobUrlCount = async (): Promise<number> =>
	await browser.execute(() => (window as BlobHookWindow).__e2eBlobUrls?.length ?? 0);

// Playback recorder: a created blob URL is not proof a sound played. Before
// the play click, wrap the media prototype's play() (Audio inherits it from
// HTMLMediaElement; a build that defines it on Audio's own prototype is
// wrapped there instead — never both, or one call would count twice) so
// EVERY call is recorded as its own entry: the element's src, the returned
// promise's outcome, and a currentTime sample taken after a short delay.
// The spec snapshots the entries BEFORE a click and judges only the entries
// THAT click added, so a resolved play from a different element can never
// stand in for the clicked sound.
type PlaybackEntry = {
	src: string;
	outcome: 'pending' | 'resolved' | 'rejected';
	currentTime: number;
};

type PlaybackHookWindow = typeof window & {
	__e2ePlayback?: PlaybackEntry[] | null;
	__e2ePlaybackOriginal?: (() => Promise<void>) | null;
	__e2ePlaybackTarget?: { play?: () => Promise<void> } | null;
};

const armPlaybackRecorder = async (): Promise<void> => {
	await browser.execute(() => {
		const win = window as PlaybackHookWindow;
		win.__e2ePlayback = [];
		// Already wrapped (a previous assert failed mid-way): one layer max,
		// so a play call is never recorded twice through nested wrappers.
		if (win.__e2ePlaybackOriginal !== undefined) return;
		const mediaProto = HTMLMediaElement.prototype as unknown as {
			play?: () => Promise<void>;
		};
		const audioProto = (window as unknown as { Audio: { prototype: unknown } }).Audio
			.prototype as {
			play?: () => Promise<void>;
		} | null;
		const target =
			audioProto && Object.getOwnPropertyDescriptor(audioProto, 'play')
				? audioProto
				: mediaProto;
		const original = target.play;
		if (!original) throw new Error('no play method found on the media prototype');
		win.__e2ePlaybackOriginal = original;
		win.__e2ePlaybackTarget = target;
		target.play = function (this: HTMLMediaElement) {
			const hooked = window as PlaybackHookWindow;
			const entry: PlaybackEntry = { src: this.src, outcome: 'pending', currentTime: 0 };
			hooked.__e2ePlayback?.push(entry);
			const result = original.call(this);
			result.then(
				() => {
					entry.outcome = 'resolved';
				},
				() => {
					entry.outcome = 'rejected';
				}
			);
			const started = Date.now();
			// The arrow captures this (the element) from the wrapper.
			const timer = setInterval(() => {
				entry.currentTime = Math.max(entry.currentTime, this.currentTime);
				if (this.ended || Date.now() - started > 4000) clearInterval(timer);
			}, 250);
			return result;
		};
	});
};

// Explicit cleanup: the prototype wrapper never outlives the assertion it
// armed — the restored prototype behaves exactly as before the spec ran.
const restorePlaybackRecorder = async (): Promise<void> => {
	await browser.execute(() => {
		const win = window as PlaybackHookWindow;
		const target = win.__e2ePlaybackTarget;
		const original = win.__e2ePlaybackOriginal;
		if (target && original) target.play = original;
		delete win.__e2ePlaybackOriginal;
		delete win.__e2ePlaybackTarget;
		// Stale entries must never serve a later assertion.
		win.__e2ePlayback = null;
	});
};

const playbackEntries = async (): Promise<PlaybackEntry[]> =>
	await browser.execute(() => (window as PlaybackHookWindow).__e2ePlayback ?? []);

// SoundTab's own toast — shown when a chip's file cannot be loaded. It
// fires synchronously inside playAudio BEFORE play() is ever called, so a
// resolved play() with an advanced currentTime (checked above) already
// proves the toast never appeared for this chip; assert absence once.
const assertNoLoadFailureToast = async (fileName: string): Promise<void> => {
	const message = `Could not load sound file "${fileName}"`;
	const shown = await browser.execute(
		(expected) =>
			Array.from(document.querySelectorAll('[role="alert"] p')).some(
				(p) => p.textContent?.trim() === expected
			),
		message
	);
	expect(shown).toBe(false);
};

// Proves the CLICKED chip's sound loads and PLAYS: the row must carry the
// expected file name, be playable, produce a provider-backed blob URL, and
// of the play() entries THIS click added, exactly one must RESOLVE with its
// OWN element's currentTime advanced AND that element's blob must hold
// exactly the clicked sound's byte length — read through the native
// provider — so the played media is linked to this chip's file, not to any
// other sound's. Both prototype wrappers are armed INSIDE the try and the
// finally restores them on EVERY path, including lookup/assertion failures.
const assertSoundLoads = async (
	chipIndex: number,
	expectedName: string,
	soundPath: string
): Promise<void> => {
	const soundBytes = await readChartBytes(soundPath);
	try {
		await armBlobUrlCounter();
		await armPlaybackRecorder();
		const play = (await $$('.sound-row .sound-file'))[chipIndex];
		await play.waitForDisplayed();
		await expect(play).toBeEnabled();
		expect(await play.getText()).toContain(expectedName);
		const blobUrlsBefore = await blobUrlCount();
		const entriesBefore = (await playbackEntries()).length;
		await play.click();
		await browser.waitUntil(
			async () => {
				const added = (await playbackEntries()).slice(entriesBefore);
				return (
					(await blobUrlCount()) > blobUrlsBefore &&
					added.some((entry) => entry.outcome === 'resolved' && entry.currentTime > 0)
				);
			},
			{
				timeout: 10_000,
				interval: 200,
				timeoutMsg: `Expected "${expectedName}" to load through the provider and actually play (its own play() resolved and its element's currentTime advanced)`
			}
		);
		const added = (await playbackEntries()).slice(entriesBefore);
		const played = added.filter(
			(entry) => entry.outcome === 'resolved' && entry.currentTime > 0
		);
		expect(played).toHaveLength(1);
		// The resolved play ran on a provider-backed blob element.
		expect(played[0].src).toContain('blob:');
		// Size link: the played element's blob must carry exactly the clicked
		// sound's bytes — another sound's file of a different length cannot
		// satisfy the proof.
		const blobInfo = await browser.execute(
			(url) => (window as BlobHookWindow).__e2eBlobInfo?.[url] ?? null,
			played[0].src
		);
		expect(blobInfo).not.toBeNull();
		expect(blobInfo?.size).toBe(soundBytes.byteLength);
	} finally {
		await restorePlaybackRecorder();
		await restoreBlobUrlCounter();
	}
	await assertNoLoadFailureToast(expectedName);
};

// Adds a sound through the Sound dock: New Sound takes the first free
// number and expands its row, which carries the file picker. The driver's
// native upload path is tried first (R23); when it rejects — WebKitGTK's
// embedded WebDriver cannot send keys to file inputs — the picked file is
// injected through a DataTransfer with the same bytes the native provider
// returns and the same change event a real pick raises.
const addSoundFromDisk = async (filePath: string): Promise<'setValue' | 'dataTransfer'> => {
	const newSound = await $('button.music-btn-primary');
	await newSound.waitForDisplayed();
	await newSound.click();
	const picker = $('[aria-label="Choose sound 02 file"]');
	await picker.waitForDisplayed();
	try {
		await picker.setValue(filePath);
		return 'setValue';
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (!/not supported|file upload/i.test(message)) throw error;
		const file = await readFile(filePath);
		if (file.kind !== 'binary')
			throw new Error(`Expected binary bytes for ${basename(filePath)}`);
		expect(file.error).toBeNull();
		await browser.execute(
			({ bytes, fileName }) => {
				const input = document.querySelector<HTMLInputElement>(
					'input[aria-label="Choose sound 02 file"]'
				);
				if (!input) throw new Error('file input not found');
				const transfer = new DataTransfer();
				transfer.items.add(
					new File([new Uint8Array(bytes)], fileName, { type: 'audio/wav' })
				);
				input.files = transfer.files;
				input.dispatchEvent(new Event('change', { bubbles: true }));
			},
			{ bytes: file.content, fileName: basename(filePath) }
		);
		return 'dataTransfer';
	}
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

// The unsaved-changes prompt, naming the open chart's difficulty label.
const promptFor = async (chartLabel: string): Promise<void> => {
	const prompt = $('[data-testid="save-prompt"]');
	await prompt.waitForDisplayed();
	await expect(prompt).toHaveText(expect.stringContaining(`Save changes to ${chartLabel}?`));
};

describe('Desktop lossless chart save', () => {
	let fixture: WorkspaceFixture;
	let uploadStagingRoot: string;

	before(() => {
		fixture = getPreseededWorkspaceFixture();
		// mkdtemp proves this run created the staging directory, so recursive
		// cleanup cannot remove pre-existing files from an external workspace.
		uploadStagingRoot = mkdtempSync(join(fixture.workspaceRoot, '.dtx-e2e-uploads-'));
	});

	after(() => {
		rmSync(uploadStagingRoot, { recursive: true, force: true });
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
		await waitForEditorScene(true);

		// Select the note where it is drawn, then drag it to the drop cell.
		await clickFixtureNote();
		await browser.waitUntil(
			async () => (await readEditorSceneState()).selectedNoteCount === 1,
			{ timeoutMsg: 'Expected the fixture note to be selected for the drag' }
		);
		await dragSelectedNoteTo(MOVE_TARGET_CELL);
		await expect($('[data-testid="unsaved-dot"]')).toBeDisplayed();
		await saveAndAwait();

		const saved = await waitForChart(
			fixture.losslessChartPath,
			(bytes) => !bytes.equals(original),
			'Expected the moved note to change the saved chart bytes'
		);
		// Lossless proof: the saved bytes must be the original bytes with
		// ONLY the note line replaced. Splice the expected replacement and
		// require exact equality — same line count, everything else
		// byte-identical.
		const start = original.indexOf(NOTE_LINE);
		expect(start).toBeGreaterThanOrEqual(0);
		expect(original.indexOf(NOTE_LINE, start + 1)).toBe(-1);
		const expected = Buffer.concat([
			original.subarray(0, start),
			MOVED_LINE,
			original.subarray(start + NOTE_LINE.length)
		]);
		expect(saved.equals(expected)).toBe(true);
		expect(linesOf(saved).length).toBe(linesOf(original).length);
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

	it('finds the labelled sound, plays it and keeps its label and pan across a save and reopen', async () => {
		await openLosslessEditor();

		// The Sounds dock (open by default) lists the chip from
		// `#WAV01: kick.wav ; Kick Drum`; expanding it shows label and pan.
		const settings = $('[aria-label="Sound 01 settings"]');
		await settings.waitForDisplayed();
		await settings.click();
		const options = await $$('.sound-options input.music-input');
		expect(await options[0].getValue()).toBe('Kick Drum');
		expect(await options[2].getValue()).toBe('-50');

		// A listed row is not a playing sound: play it and require the
		// provider-backed blob URL, a resolved play(), an advanced currentTime
		// AND the played blob's size equal to the fixture sound's own bytes,
		// with no failure toast.
		await assertSoundLoads(0, 'kick.wav', fixture.losslessKickPath);

		// Playing a sound is not a draft. Dirty the chart with an unrelated
		// title edit so saveAndAwait cannot return without a completed write.
		await editTitle('音響保存');
		await saveAndAwait();
		// The title proves the write ran; label and pan survive unchanged.
		const saved = await readChartBytes(fixture.losslessChartPath);
		const text = decodeShiftJis(saved);
		expect(text).toContain('#TITLE:音響保存');
		expect(text).toContain('#WAV01: kick.wav ; Kick Drum');
		expect(text).toContain('#PAN01: -50');

		// Reopen the file the save wrote (a fresh page load, i.e. a new
		// provider): the dock reads the values back and the sound plays again.
		await openLosslessEditor('音響保存');
		const reopened = $('[aria-label="Sound 01 settings"]');
		await reopened.waitForDisplayed();
		await reopened.click();
		const reopenedOptions = await $$('.sound-options input.music-input');
		expect(await reopenedOptions[0].getValue()).toBe('Kick Drum');
		expect(await reopenedOptions[2].getValue()).toBe('-50');
		await assertSoundLoads(0, 'kick.wav', fixture.losslessKickPath);
	});

	it('adds a sound, saves it into the #PATH_WAV folder and reloads the song', async () => {
		const addedPath = join(uploadStagingRoot, 'added.wav');
		// Distinct in size from the fixture's labelled sound (a full second of
		// samples): the playback proof's size link must be able to tell the
		// two sounds apart.
		const addedBytes = makeWavBytes(700, 22050);
		writeFileSync(addedPath, addedBytes);
		try {
			await openLosslessEditor();
			const strategy = await addSoundFromDisk(addedPath);
			console.info(`[save-chart] add-sound upload path: ${strategy}`);
			await saveAndAwait();

			const storedPath = join(fixture.losslessSongFolder, '#PATH_WAV', 'added.wav');
			expect(await pathExists(storedPath)).toEqual({ exists: true, error: null });
			expect(await readChartBytes(storedPath)).toEqual(addedBytes);
			const text = decodeShiftJis(await readChartBytes(fixture.losslessChartPath));
			expect(text).toContain('#WAV02: added.wav');

			// Reopen: the saved sound is listed from disk — and loads.
			await openLosslessEditor();
			const addedRow = $('[aria-label="Select sound 02"]');
			await addedRow.waitForDisplayed();
			await expect(addedRow).toBeDisplayed();
			await assertSoundLoads(1, 'added.wav', addedPath);
		} finally {
			rmSync(addedPath, { force: true });
		}
	});

	it('moves an added sound to a free name when its name is taken by different content', async () => {
		// A different sound that wants the taken name `kick.wav`.
		const takenPath = join(uploadStagingRoot, 'kick.wav');
		// Distinct in size from the fixture's labelled kick.wav so the played
		// blob's size pins WHICH sound played.
		const takenBytes = makeWavBytes(800, 22050);
		writeFileSync(takenPath, takenBytes);
		const originalKick = await readChartBytes(fixture.losslessKickPath);

		try {
			await openLosslessEditor();
			const strategy = await addSoundFromDisk(takenPath);
			console.info(`[save-chart] taken-name upload path: ${strategy}`);
			await saveAndAwait();

			// The original file is unchanged; the chart points to the free name.
			expect(await readChartBytes(fixture.losslessKickPath)).toEqual(originalKick);
			const storedPath = join(fixture.losslessSongFolder, '#PATH_WAV', 'kick_2.wav');
			expect(await pathExists(storedPath)).toEqual({ exists: true, error: null });
			expect(await readChartBytes(storedPath)).toEqual(takenBytes);
			const text = decodeShiftJis(await readChartBytes(fixture.losslessChartPath));
			expect(text).toContain('#WAV02: kick_2.wav');

			// Reopen: sound 02 carries the free name and its bytes load
			// through the provider.
			await openLosslessEditor();
			await $('[aria-label="Select sound 02"]').waitForDisplayed();
			await assertSoundLoads(
				1,
				'kick_2.wav',
				join(fixture.losslessSongFolder, '#PATH_WAV', 'kick_2.wav')
			);
		} finally {
			rmSync(takenPath, { force: true });
		}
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

	it('charts a New Song with a Japanese title and reopens its notes', async function () {
		this.timeout(300_000);
		const songName = 'ニューソングE2E';
		const songFolder = join(fixture.workspaceRoot, songName);
		const cleanup = createTrackedSongCleanup(fixture.workspaceRoot);
		try {
			await openWorkspace();
			await $('button[aria-label="Create new song"]').click();
			await waitForUiDisplayed('#songName');
			await $('#songName').setValue(songName);
			const createSong = await $('button[type="submit"]');
			await createSong.waitForEnabled();
			await createSong.click();
			await waitForUiDisplayed('h2', { text: 'Library' });
			// I10: only a folder THIS run created is ever deleted.
			cleanup.track(songFolder);

			// The library shows the created song's OWN card. The native
			// workspace rescan after a New Song can take over 30s on a
			// software-rendered host; give it a full minute.
			const card = $(`//button[.//span[normalize-space()="${songName}"]]`);
			await card.waitForDisplayed({ timeout: 60_000 });
			await card.click();

			// The song details pane opens for the selected card. Scoped to THIS
			// song: its pane heading is the created name, and its own difficulty
			// cards show a BASIC one (bas.dtx, #DLEVEL 10 renders as 1.00) —
			// not some other library entry's `Levels:` text.
			await $('.song-details').waitForDisplayed({ timeout: 60_000 });
			await browser.waitUntil(
				async () =>
					await browser.execute(
						({ paneSelector, expectedTitle }) => {
							const pane = document.querySelector(paneSelector);
							const heading = Array.from(pane?.querySelectorAll('h1') ?? []).find(
								(h1) => h1.textContent?.trim() === expectedTitle
							);
							const basic = Array.from(pane?.querySelectorAll('h4') ?? []).find(
								(h4) => h4.textContent?.trim() === 'BASIC'
							);
							return Boolean(
								heading && basic?.parentElement?.textContent?.includes('1.00')
							);
						},
						{ paneSelector: '.song-details', expectedTitle: songName }
					),
				{
					timeout: 60_000,
					interval: 1_000,
					timeoutMsg: `Expected ${songName}'s details pane to show the created title and a BASIC difficulty of 1.00`
				}
			);

			// Open it and add a note: editing mode (Q) makes a left click
			// place one at the measure-0 SN cell.
			await waitForUiDisplayed('button[aria-label="Open Editor"]');
			await $('button[aria-label="Open Editor"]').click();
			await waitForUiDisplayed('#title-input');
			await expect($('#title-input')).toHaveValue(songName);
			await $('button[aria-label="Play preview"]').waitForEnabled({
				timeout: 30_000,
				timeoutMsg: 'Expected the editor scene to finish importing the new song chart'
			});
			await pressEditorKey('q');
			await browser.waitUntil(async () => (await readEditorSceneState()).isEditing, {
				timeoutMsg: 'Expected Q to toggle editing mode'
			});
			await clickCanvasPoint(
				canvasPoint(await getCanvasGeometry(), PLACE_TARGET_CELL, 'centre')
			);
			await browser.waitUntil(async () => (await readEditorSceneState()).noteCount === 1, {
				timeoutMsg: 'Expected the click to place one note in the editor scene'
			});
			await expect($('[data-testid="unsaved-dot"]')).toBeDisplayed();
			await saveAndAwait();

			const basPath = join(songFolder, 'bas.dtx');
			const savedBas = await waitForChart(
				basPath,
				(saved) =>
					decodeShiftJis(saved).includes('#00012: 00010000000000000000000000000000'),
				'Expected the added note in the saved bas.dtx'
			);
			expect(decodeShiftJis(savedBas)).toMatch(/#TITLE:\s*ニューソングE2E/);

			// Reopen: the EDITOR's loaded note comes back through the scene
			// seam, not only the bytes on disk.
			await openWorkspace();
			const reopenedCard = $(`//button[.//span[normalize-space()="${songName}"]]`);
			await reopenedCard.waitForDisplayed({ timeout: 60_000 });
			await reopenedCard.click();
			await waitForUiDisplayed('button[aria-label="Open Editor"]');
			await $('button[aria-label="Open Editor"]').click();
			await waitForUiDisplayed('#title-input');
			await expect($('#title-input')).toHaveValue(songName);
			await waitForEditorScene(true);
			await browser.waitUntil(async () => (await readEditorSceneState()).noteCount === 1, {
				timeout: 20_000,
				timeoutMsg: 'Expected the reopened editor to load the saved note'
			});
		} finally {
			// This spec must not leave test-created songs in the shared
			// workspace (native-filesystem asserts the fixture tree).
			cleanup.removeAll();
		}
	});

	it('keeps the notes when Backspace is pressed in text and number fields', async () => {
		await openLosslessEditor();
		const original = await readChartBytes(fixture.losslessChartPath);

		// Select the fixture note and prove the selection through the scene
		// seam before any field edit: Backspace in the inputs below must
		// not reach the note.
		await waitForEditorScene(true);
		await clickFixtureNote();
		await browser.waitUntil(
			async () => (await readEditorSceneState()).selectedNoteCount === 1,
			{ timeoutMsg: 'Expected the fixture note to be selected before Backspace' }
		);

		// Type into the Title box and delete a character, then into the
		// Level number box and delete a character. WebKitGTK's driver edits
		// field values without raising the blur-time `change` a real user
		// gets, so each field's commit is raised explicitly afterwards
		// (same shape as requestDifficulty above).
		const commitField = async (selector: string): Promise<void> => {
			await browser.execute((requestedSelector) => {
				const input = document.querySelector<HTMLInputElement>(requestedSelector);
				if (!input) throw new Error(`field not found: ${requestedSelector}`);
				input.dispatchEvent(new Event('change', { bubbles: true }));
			}, selector);
		};
		const title = await $('#title-input');
		await title.click();
		await browser.keys('End');
		await browser.keys('Backspace');
		await expect($('#title-input')).toHaveValue('ロストソン');
		await commitField('#title-input');
		const level = await $('#level-input');
		await level.click();
		await browser.keys('Backspace');
		await expect($('#level-input')).toHaveValue('7');
		await commitField('#level-input');
		// Both commits applied: the session carries unsaved changes.
		await expect($('[data-testid="unsaved-dot"]')).toBeDisplayed();

		await saveAndAwait();
		// The note is still there — and both field edits landed, proving
		// the save went through with the note intact.
		const saved = await waitForChart(
			fixture.losslessChartPath,
			(bytes) => !bytes.equals(original),
			'Expected the field edits to reach the saved chart'
		);
		const savedLines = linesOf(saved);
		expect(savedLines).toContain('#TITLE:ロストソン');
		expect(savedLines).toContain('#DLEVEL:7');
		expect(savedLines).toContain('#00012: 0001');
		expect(savedLines.filter((line) => line.startsWith('#00012'))).toHaveLength(1);
	});

	it('prompts on Back and Cancel and Don’t save each obey', async () => {
		await openLosslessEditor();
		const original = await readChartBytes(fixture.losslessChartPath);
		await editTitle('キャンセル保存');

		// Cancel: nothing changes, the editor stays open with the draft.
		await $('button[aria-label="Back to library"]').click();
		await promptFor('EXT');
		await $('[data-testid="save-prompt-cancel"]').click();
		await expect($('[data-testid="save-prompt"]')).not.toBeDisplayed();
		await expect($('#title-input')).toHaveValue('キャンセル保存');
		await expect($('[data-testid="unsaved-dot"]')).toBeDisplayed();

		// Don't save: leaves without writing.
		await $('button[aria-label="Back to library"]').click();
		await promptFor('EXT');
		await $('[data-testid="save-prompt-dont-save"]').click();
		await browser.waitUntil(async () => !(await browser.getUrl()).includes('#editor/'), {
			timeoutMsg: 'Expected Don’t save to leave to the library'
		});
		const untouched = await readChartBytes(fixture.losslessChartPath);
		expect(untouched.equals(original)).toBe(true);
	});

	it('prompts on Back and Save writes before leaving', async () => {
		await openLosslessEditor();
		await editTitle('継続保存');
		await $('button[aria-label="Back to library"]').click();
		await promptFor('EXT');
		await $('[data-testid="save-prompt-save"]').click();
		await browser.waitUntil(async () => !(await browser.getUrl()).includes('#editor/'), {
			timeoutMsg: 'Expected Save to leave after the write'
		});
		await waitForChart(
			fixture.losslessChartPath,
			(saved) => decodeShiftJis(saved).includes('#TITLE:継続保存'),
			'Expected the prompt Save button to write the chart before leaving'
		);
	});

	it('prompts on a difficulty switch and Cancel restores the open chart', async () => {
		await openLosslessEditor();
		const original = await readChartBytes(fixture.losslessChartPath);
		await editTitle('切替キャンセル');
		await requestDifficulty(BASIC_FILE);
		await promptFor('EXT');
		await $('[data-testid="save-prompt-cancel"]').click();
		// The picker goes back to the chart still open and the draft stays.
		await expect($('select[aria-label="Difficulty"]')).toHaveValue(CHART_FILE);
		await expect($('#title-input')).toHaveValue('切替キャンセル');
		await expect($('[data-testid="unsaved-dot"]')).toBeDisplayed();
		const unchanged = await readChartBytes(fixture.losslessChartPath);
		expect(unchanged.equals(original)).toBe(true);
	});

	it('prompts on a difficulty switch and Don’t save switches without writing', async () => {
		await openLosslessEditor();
		const original = await readChartBytes(fixture.losslessChartPath);
		await editTitle('切替破棄');
		await requestDifficulty(BASIC_FILE);
		await promptFor('EXT');
		await $('[data-testid="save-prompt-dont-save"]').click();
		// The switch lands; the discarded draft never reached the disk and
		// the editor shows the BASIC chart's own title.
		await expect($('select[aria-label="Difficulty"]')).toHaveValue(BASIC_FILE);
		await expect($('#level-input')).toHaveValue('10');
		await expect($('#title-input')).toHaveValue(BASIC_TITLE);
		const unchanged = await readChartBytes(fixture.losslessChartPath);
		expect(unchanged.equals(original)).toBe(true);
	});

	it('prompts on a difficulty switch and Save writes then switches', async () => {
		await openLosslessEditor();
		await editTitle('切替保存');
		await requestDifficulty(BASIC_FILE);
		await promptFor('EXT');
		await $('[data-testid="save-prompt-save"]').click();
		// The write lands before the switch: the saved title is on disk and
		// the editor now shows the BASIC chart.
		await expect($('select[aria-label="Difficulty"]')).toHaveValue(BASIC_FILE);
		await expect($('#level-input')).toHaveValue('10');
		await expect($('#title-input')).toHaveValue(BASIC_TITLE);
		await waitForChart(
			fixture.losslessChartPath,
			(saved) => decodeShiftJis(saved).includes('#TITLE:切替保存'),
			'Expected the difficulty prompt Save button to write the chart'
		);
	});

	// C3: a field that still has focus must behave as if it had blurred —
	// the typed value is what saves, and the unsaved chart is what prompts.
	it('saves a title typed into the focused field with Ctrl+S, with no blur', async () => {
		await openLosslessEditor();
		// Deliberately NOT editTitle: no Tab, the field keeps focus, so the
		// browser fires only `input`, never `change`.
		const title = await $('#title-input');
		await title.click();
		await title.setValue('タイプ中保存');
		await expect($('[data-testid="unsaved-dot"]')).toBeDisplayed();

		await browser.keys(['Control', 's']);
		await expect($('[data-testid="unsaved-dot"]')).not.toBeDisplayed();
		await waitForChart(
			fixture.losslessChartPath,
			(saved) => decodeShiftJis(saved).includes('#TITLE:タイプ中保存'),
			'Expected the typed title on disk without any blur'
		);
	});

	// C3: a focused NUMBER field saves the typed value without any blur.
	// Real-user replacement with trusted keys instead of setValue: WebKitGTK's
	// Element Clear fires input('') which Svelte's number bind answers by
	// restoring the committed value, so the clear does not stick and the typed
	// digits append ('7025' — out of domain, correctly ignored by the editor).
	// End + Backspace×2 + type is the same keystroke path a real user takes,
	// all input events, no change, no blur.
	it('saves a level typed into the focused number field with Ctrl+S, with no blur', async () => {
		await openLosslessEditor();
		const level = await $('#level-input');
		await level.click();
		await browser.keys(['End']);
		await browser.keys(['Backspace']);
		await browser.keys(['Backspace']);
		await browser.keys('25');
		// Prove the keystrokes landed. Do not require the dot yet: Chromium
		// commits a number field only on blur, which Ctrl+S triggers below.
		await expect(level).toHaveValue('25');

		await browser.keys(['Control', 's']);
		await expect($('[data-testid="unsaved-dot"]')).not.toBeDisplayed();
		await waitForChart(
			fixture.losslessChartPath,
			// The writer round-trips the fixture's own no-space form (#DLEVEL:70).
			(saved) => decodeShiftJis(saved).includes('#DLEVEL:25'),
			'Expected the typed level on disk without any blur'
		);
	});

	// C3: a focused sound LABEL typed as several characters saves the whole
	// label — every keystroke replaces the chip (N1), so the keyed row must
	// keep the focused input alive across all of them.
	it('saves a sound label typed into the focused dock field with Ctrl+S, with no blur', async () => {
		await openLosslessEditor();
		await $('[aria-label="Sound 01 settings"]').click();
		const label = await $('.sound-options input.music-input');
		await label.click();
		// setValue clears and then types character by character: each
		// keystroke fires `input` and replaces the chip object.
		await label.setValue('Snare');
		await expect($('[data-testid="unsaved-dot"]')).toBeDisplayed();

		await browser.keys(['Control', 's']);
		await expect($('[data-testid="unsaved-dot"]')).not.toBeDisplayed();
		await waitForChart(
			fixture.losslessChartPath,
			(saved) => decodeShiftJis(saved).includes('#WAV01: kick.wav ; Snare'),
			'Expected the whole typed label on disk without any blur'
		);
	});

	it('prompts on a close request while a title edit is still focused', async () => {
		await openLosslessEditor();
		const title = await $('#title-input');
		await title.click();
		const originalTitle = await title.getValue();
		await browser.keys('End');
		await browser.keys('x');
		const expectedTitle = `${originalTitle}x`;

		// The keystroke landed in the still-focused field, but no change event
		// committed it yet: the session is clean until the close request's
		// focused-field commit runs.
		await expect(title).toHaveValue(expectedTitle);
		await expect($('[data-testid="unsaved-dot"]')).not.toBeDisplayed();

		await browser.tauri.execute(({ core }) => core.invoke('trigger_quit_menu_item'));
		await promptFor('EXT');
		await $('[data-testid="save-prompt-cancel"]').click();
		await expect($('[data-testid="save-prompt"]')).not.toBeDisplayed();
		await assertAppResponsive();
		await waitForUiDisplayed('#title-input');
		await expect($('#title-input')).toHaveValue(expectedTitle);
	});

	it('prompts on window close and Cancel keeps the app open', async () => {
		await openLosslessEditor();
		await editTitle('閉じ保存');

		// The close request (the path the macOS Quit item takes) reaches the
		// prompt; Cancel keeps the app open in the editor.
		await browser.tauri.execute(({ core }) => core.invoke('trigger_quit_menu_item'));
		await promptFor('EXT');
		await $('[data-testid="save-prompt-cancel"]').click();
		await expect($('[data-testid="save-prompt"]')).not.toBeDisplayed();
		// The app stayed open: the editor is visible AND a real WebDriver
		// command still succeeds.
		await assertAppResponsive();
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
		await $('button[aria-label="Play preview"]').waitForEnabled({
			timeout: 30_000,
			timeoutMsg: 'Expected the editor scene to finish importing the damaged chart'
		});

		await $('[data-testid="save-button"]').click();
		await waitForToast(
			'Could not save the chart: This chart has unreadable bytes and cannot be saved without losing data. Nothing was written.'
		);
		expect(await readChartBytes(fixture.losslessDamagedPath)).toEqual(damagedOriginal);
	});

	it('shows an error and keeps the unsaved dot when the song folder is gone', async () => {
		try {
			await openLosslessEditor();
			await editTitle('フォルダ消失');

			removeRunOwnedFolder(fixture.losslessSongFolder);
			await $('[data-testid="save-button"]').click();
			await waitForToast('Could not save the chart: Song folder is missing');
			expect(await pathExists(fixture.losslessSongFolder)).toEqual({
				exists: false,
				error: 'not-found'
			});
			// The chart stays unsaved: the orange dot stays.
			await expect($('[data-testid="unsaved-dot"]')).toBeDisplayed();
		} finally {
			// Rebuild the folder so this spec never leaves the shared
			// workspace without the fixture song.
			resetLosslessSong(fixture);
		}
	});
});
