import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { get } from 'svelte/store';
import { mount, unmount, tick } from 'svelte';
// SoundTab renders icons; keep the package mock (setup mocks the renderer
// separately, and the real barrel exports raw .svelte files).
vi.mock('@lucide/svelte');
import {
	editorSession,
	isSupersededSaveError,
	type ChartLevel,
	type ChartSaveTarget,
	type EditorSessionState
} from './editorSession';
import { DTXFile, SoundChip } from '../chart/dtx';
import { LaneMeasureNote } from '../chart/note';
import { SimFile } from '../chart/simFile';
import store from '../store';
import { EventBus } from '../game/EventBus';
import EventType from '../game/EventType';
import { setFileProvider, type IFileProvider } from './fileProvider';
import { Editor } from '../game/scenes/Editor';
import MainTab from '../components/editor/MainTab.svelte';
import SoundTab from '../components/editor/SoundTab.svelte';

const chartText = (title = 'Session Song', extra: string[] = []): string =>
	[`#TITLE: ${title}`, '#ARTIST: Tester', '#BPM: 120', '#DLEVEL: 5', ...extra].join('\r\n');

const parsedLevel = async (
	id: string,
	text = chartText(),
	label = id
): Promise<{ level: ChartLevel; dtx: DTXFile }> => {
	const dtx = new DTXFile(text);
	await dtx.parse();
	return { level: { id, label, fileName: `${id}.dtx`, dtx }, dtx };
};

const fileLevel = (id: string, fileName: string, label = id): ChartLevel => ({
	id,
	label,
	fileName
});

const dtxFile = (title: string, name: string): File => new File([chartText(title)], name);

const createProvider = (
	files: Record<string, File | undefined> = {},
	getFile?: IFileProvider['getFile']
): IFileProvider => ({
	getFile:
		getFile ??
		vi.fn(
			async (simfileId: string | null, fileName: string) =>
				files[`${simfileId ?? 'null'}|${fileName}`]
		),
	setFile: vi.fn(async () => true),
	removeFile: vi.fn(async () => true),
	clearFiles: vi.fn(async () => true),
	getFileKeys: vi.fn(async () => [])
});

const state = () => get(editorSession.state);

// Mimics the real Editor scene's handleNoteImport -> syncNotesToStore: the
// flat import is regrouped into the lane-keyed map store.editorNotes holds,
// and the resolved measure count lands in store.measureCount exactly as the
// scene computes it (max note measure + 1, floored by any draft count).
const applyImportToStores = (
	notes: LaneMeasureNote[],
	_draftBpmNotes: unknown,
	draftMeasureCount?: number
) => {
	const grouped: Record<string, LaneMeasureNote[]> = {};
	for (const note of notes) {
		(grouped[note.laneID] ??= []).push(note);
	}
	store.editorNotes.set(grouped);
	const resolved =
		notes.length > 0
			? Math.max(
					notes.reduce((max, note) => Math.max(max, note.measure), 0) + 1,
					draftMeasureCount || 0
				)
			: draftMeasureCount || get(store.measureCount);
	store.measureCount.set(resolved);
};

describe('editorSession', () => {
	let disconnect: (() => void) | null = null;

	beforeEach(() => {
		disconnect?.();
		disconnect = null;
		// Blank stores/state, then connect+disconnect once so no blank import
		// stays queued for the next test's first EDITOR_LOADED.
		editorSession.reset();
		const dc = editorSession.connect();
		dc();
		setFileProvider(createProvider());
	});

	afterEach(() => {
		disconnect?.();
		disconnect = null;
		EventBus.removeAllListeners();
		vi.restoreAllMocks();
	});

	it('open writes the five stores in order, simfile id before chips', async () => {
		disconnect = editorSession.connect();
		const { level, dtx } = await parsedLevel('bas', chartText('Base', ['#WAV01: kick.wav']));
		level.label = 'BASIC';
		const simfile = new SimFile([]);
		const stores = {
			currentSimfileID: store.currentSimfileID,
			currentSimfile: store.currentSimfile,
			currentDtxFile: store.currentDtxFile,
			currentDifficulty: store.currentDifficulty,
			currentSoundChip: store.currentSoundChip
		} as const;
		const spies = Object.entries(stores).map(
			([name, s]) => [name, vi.spyOn(s, 'set')] as const
		);

		await editorSession.open({ levels: [level], simfileId: 'sim-1', simfile });

		const order = spies
			.map(([name, spy]) => [name, spy.mock.invocationCallOrder[0]] as const)
			.sort((a, b) => a[1] - b[1])
			.map(([name]) => name);
		expect(order).toEqual([
			'currentSimfileID',
			'currentSimfile',
			'currentDtxFile',
			'currentDifficulty',
			'currentSoundChip'
		]);
		expect(get(store.currentSimfileID)).toBe('sim-1');
		expect(get(store.currentSimfile)).toBe(simfile);
		expect(get(store.currentDtxFile)?.title).toBe(dtx.title);
		expect(get(store.currentDifficulty)).toBe('BASIC');
		expect(get(store.currentSoundChip)[0]?.fileName).toBe('kick.wav');
		expect(state().current).toBe('bas');
	});

	it('holds NOTE_IMPORT until EDITOR_LOADED, emits it once, and toggles ready', async () => {
		disconnect = editorSession.connect();
		const noteImports: unknown[][] = [];
		EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => noteImports.push(args));
		const { level, dtx } = await parsedLevel('bas', chartText('Base', ['#00011: 01000000']));

		await editorSession.open({ levels: [level] });

		expect(noteImports).toHaveLength(0);
		expect(state().ready).toBe(false);

		EventBus.emit(EventType.EDITOR_LOADED);

		expect(noteImports).toHaveLength(1);
		expect(noteImports[0]).toHaveLength(2);
		expect(noteImports[0][0]).toEqual(dtx.parseNotes());
		expect(noteImports[0][1]).toEqual(dtx.parseBPMChanges());
		expect(state().ready).toBe(false);

		EventBus.emit(EventType.EDITOR_LOADED);

		expect(state().ready).toBe(true);
		expect(noteImports).toHaveLength(1);
	});

	it('reads an uncached level through the provider once and caches it', async () => {
		disconnect = editorSession.connect();
		const provider = createProvider({
			'sim-1|bas.dtx': dtxFile('Base', 'bas.dtx'),
			'sim-1|adv.dtx': dtxFile('Advanced', 'adv.dtx')
		});
		setFileProvider(provider);

		await editorSession.open({
			levels: [fileLevel('bas', 'bas.dtx', 'BASIC'), fileLevel('adv', 'adv.dtx', 'ADVANCED')],
			simfileId: 'sim-1'
		});

		expect(provider.getFile).toHaveBeenCalledTimes(1);
		expect(provider.getFile).toHaveBeenCalledWith('sim-1', 'bas.dtx');
		expect(get(store.currentDtxFile)?.title).toBe('Base');

		await editorSession.switchDifficulty('adv');
		expect(provider.getFile).toHaveBeenCalledTimes(2);
		expect(get(store.currentDtxFile)?.title).toBe('Advanced');

		await editorSession.switchDifficulty('bas');
		expect(provider.getFile).toHaveBeenCalledTimes(2);
		expect(get(store.currentDtxFile)?.title).toBe('Base');
	});

	it('re-reads a provider-backed level when parsing it fails', async () => {
		disconnect = editorSession.connect();
		const provider = createProvider({
			'null|bad.dtx': dtxFile('Bad', 'bad.dtx')
		});
		setFileProvider(provider);
		vi.spyOn(DTXFile.prototype, 'parseNotes').mockImplementationOnce(() => {
			throw new Error('malformed chart');
		});
		const levels = [fileLevel('bad', 'bad.dtx')];

		await expect(editorSession.open({ levels })).rejects.toThrow('malformed chart');
		expect(provider.getFile).toHaveBeenCalledTimes(1);

		// The shell keeps the same level objects when a user retries after the
		// file is fixed, so caching the unparseable read would skip the provider.
		await editorSession.open({ levels });

		expect(provider.getFile).toHaveBeenCalledTimes(2);
		expect(get(store.currentDtxFile)?.title).toBe('Bad');
	});

	it('keeps cached chart sources separate from mutable editor metadata', async () => {
		disconnect = editorSession.connect();
		const { level: first, dtx: firstSource } = await parsedLevel('one', chartText('One'));
		const { level: second } = await parsedLevel('two', chartText('Two'));

		await editorSession.open({ levels: [first, second] });
		const editable = get(store.currentDtxFile);
		expect(editable?.title).toBe('One');
		editable!.title = 'Draft title';

		await editorSession.switchDifficulty('two');
		await editorSession.switchDifficulty('one');

		expect(get(store.currentDtxFile)?.title).toBe('One');
		expect(firstSource.title).toBe('One');
	});

	it('reapplies the cached source rather than mutable editor state to a fresh editor', async () => {
		disconnect = editorSession.connect();
		EventBus.on(EventType.NOTE_IMPORT, vi.fn());
		const { level } = await parsedLevel('one', chartText('One'));

		await editorSession.open({ levels: [level] });
		const firstScene = {};
		EventBus.emit(EventType.EDITOR_LOADED, firstScene);
		EventBus.emit(EventType.EDITOR_LOADED, firstScene);
		expect(state().ready).toBe(true);

		get(store.currentDtxFile)!.title = 'Draft title';
		EventBus.emit(EventType.EDITOR_LOADED, {});

		expect(get(store.currentDtxFile)?.title).toBe('One');
	});

	it('keeps levels with the same fileName distinct by id', async () => {
		disconnect = editorSession.connect();
		const shared = 'song/chart.dtx';
		const { level: first } = await parsedLevel('slot1', chartText('One'));
		first.fileName = shared;
		const { level: second } = await parsedLevel('slot2', chartText('Two'));
		second.fileName = shared;

		await editorSession.open({ levels: [first, second] });

		expect(state().levels.map((l) => l.id)).toEqual(['slot1', 'slot2']);
		await editorSession.switchDifficulty('slot2');
		expect(state().current).toBe('slot2');
		expect(get(store.currentDtxFile)?.title).toBe('Two');
		await editorSession.switchDifficulty('slot1');
		expect(state().current).toBe('slot1');
		expect(get(store.currentDtxFile)?.title).toBe('One');
	});

	it('prefixes chip.path with sampleDir while fileName stays authored', async () => {
		disconnect = editorSession.connect();
		// Capital letters in the chart: the authored name keeps them, the
		// lookup path is lowercase.
		const text = chartText('Song', ['#WAV01: Kick.WAV']);
		const { level: song } = await parsedLevel('song-slot', text);
		song.sampleDir = 'song';
		const { level: other } = await parsedLevel('other-slot', text);
		other.sampleDir = 'other';
		const { level: emptySegment } = await parsedLevel('empty-segment-slot', text);
		emptySegment.sampleDir = 'song/';
		const { level: plain } = await parsedLevel('plain-slot', text);

		await editorSession.open({ levels: [song, other, emptySegment, plain] });

		let chips = get(store.currentSoundChip);
		expect(chips[0]?.fileName).toBe('Kick.WAV');
		expect(chips[0]?.path).toBe('song/kick.wav');
		// Export writes the authored spelling, not the lowercase lookup path,
		// while the sub-folder chart is the current chart.
		expect(get(store.currentDtxFile)?.toDtxText()).toContain('#WAV01: Kick.WAV');

		await editorSession.switchDifficulty('other-slot');
		chips = get(store.currentSoundChip);
		expect(chips[0]?.path).toBe('other/kick.wav');

		await editorSession.switchDifficulty('empty-segment-slot');
		chips = get(store.currentSoundChip);
		expect(chips[0]?.path).toBe('song//kick.wav');

		await editorSession.switchDifficulty('plain-slot');
		chips = get(store.currentSoundChip);
		expect(chips[0]?.fileName).toBe('Kick.WAV');
		// Without a sampleDir the path stays what parseSoundChips set: the
		// lowercase lookup key.
		expect(chips[0]?.path).toBe('kick.wav');
	});

	it('does not publish a failed first open, but can reopen it at a selected level', async () => {
		disconnect = editorSession.connect();
		setFileProvider(
			createProvider({
				'null|bad.dtx': undefined,
				'null|good.dtx': dtxFile('Good', 'good.dtx')
			})
		);
		const levels = [fileLevel('bad', 'bad.dtx'), fileLevel('good', 'good.dtx', 'GOOD')];

		const openPromise = editorSession.open({ levels });

		expect(state().levels).toEqual([]);
		expect(state().loading).toBe(true);

		await expect(openPromise).rejects.toThrow('Could not read bad.dtx');

		expect(state().levels).toEqual([]);
		expect(state().current).toBeNull();
		expect(state().loading).toBe(false);

		await editorSession.open({ levels, initialLevelId: 'good' });

		expect(state().levels.map((l) => l.id)).toEqual(['bad', 'good']);
		expect(state().current).toBe('good');
		expect(get(store.currentDtxFile)?.title).toBe('Good');
		expect(get(store.currentDifficulty)).toBe('GOOD');
	});

	it('keeps the previous chart info and stores when a replacement open fails', async () => {
		disconnect = editorSession.connect();
		setFileProvider(
			createProvider({
				'null|good.dtx': dtxFile('Good', 'good.dtx'),
				'null|missing.dtx': undefined
			})
		);

		await editorSession.open({ levels: [fileLevel('good', 'good.dtx')] });
		const previousDtx = get(store.currentDtxFile);

		const replacementOpen = editorSession.open({
			levels: [fileLevel('missing', 'missing.dtx')],
			simfileId: 'new'
		});
		expect(state().levels.map((l) => l.id)).toEqual(['good']);
		expect(state().loading).toBe(true);

		await expect(replacementOpen).rejects.toThrow('Could not read missing.dtx');

		expect(state().levels.map((l) => l.id)).toEqual(['good']);
		expect(state().current).toBe('good');
		expect(get(store.currentDtxFile)).toBe(previousDtx);
		expect(get(store.currentSimfileID)).toBeNull();
		expect(state().loading).toBe(false);
	});

	it('honours #PATH_WAV when localSamplePaths is true', async () => {
		disconnect = editorSession.connect();
		const { level } = await parsedLevel(
			'bas',
			chartText('Local', ['#PATH_WAV: samples', '#WAV01: kick.wav'])
		);

		await editorSession.open({ levels: [level], localSamplePaths: true });

		const chips = get(store.currentSoundChip);
		// The authored name keeps its spelling; the lookup path carries the
		// contained #PATH_WAV folder.
		expect(chips[0]?.fileName).toBe('kick.wav');
		expect(chips[0]?.path).toBe('samples/kick.wav');
	});

	it('switchDifficulty emits STOP_PREVIEW and clears isPreviewing', async () => {
		disconnect = editorSession.connect();
		const stops: unknown[][] = [];
		EventBus.on(EventType.STOP_PREVIEW, (...args: unknown[]) => stops.push(args));
		const { level: first } = await parsedLevel('one', chartText('One'));
		const { level: second } = await parsedLevel('two', chartText('Two'));

		await editorSession.open({ levels: [first, second] });
		stops.length = 0;
		store.isPreviewing.set(true);

		await editorSession.switchDifficulty('two');

		expect(stops).toHaveLength(1);
		expect(get(store.isPreviewing)).toBe(false);
	});

	it('drops a slower open that finishes after a newer one', async () => {
		disconnect = editorSession.connect();
		let resolveSlow: (file: File) => void = () => {};
		setFileProvider(
			createProvider(
				{},
				vi.fn((simfileId: string | null, fileName: string) => {
					if (fileName === 'slow.dtx') {
						return new Promise<File | undefined>((resolve) => {
							resolveSlow = resolve as (file: File) => void;
						});
					}
					return Promise.resolve(dtxFile('Fast', 'fast.dtx'));
				})
			)
		);

		const slowOpen = editorSession.open({ levels: [fileLevel('slow', 'slow.dtx')] });
		const fastOpen = editorSession.open({ levels: [fileLevel('fast', 'fast.dtx')] });

		await fastOpen;
		expect(get(store.currentDtxFile)?.title).toBe('Fast');

		resolveSlow(dtxFile('Slow', 'slow.dtx'));
		await expect(slowOpen).resolves.toBeUndefined();

		expect(get(store.currentDtxFile)?.title).toBe('Fast');
		expect(state().current).toBe('fast');
		expect(state().levels.map((level) => level.id)).toEqual(['fast']);
	});

	it('rejects a provider miss and keeps the previous chart in stores and state.current', async () => {
		disconnect = editorSession.connect();
		setFileProvider(
			createProvider({
				'null|good.dtx': dtxFile('Good', 'good.dtx'),
				'null|missing.dtx': undefined
			})
		);

		await editorSession.open({
			levels: [fileLevel('good', 'good.dtx'), fileLevel('missing', 'missing.dtx')]
		});
		expect(get(store.currentDtxFile)?.title).toBe('Good');

		await expect(editorSession.switchDifficulty('missing')).rejects.toThrow(
			'Could not read missing.dtx'
		);

		expect(get(store.currentDtxFile)?.title).toBe('Good');
		expect(state().current).toBe('good');
		expect(state().loading).toBe(false);
	});

	it('ignores unrelated validation errors and restores ready only on import failure', async () => {
		disconnect = editorSession.connect();
		// The import only goes in flight when a NOTE_IMPORT listener exists —
		// the Editor scene's own listener stands in for it here.
		EventBus.on(EventType.NOTE_IMPORT, vi.fn());
		const { level } = await parsedLevel('bas');

		await editorSession.open({ levels: [level] });
		EventBus.emit(EventType.EDITOR_LOADED);
		expect(state().ready).toBe(false);

		EventBus.emit(EventType.VALIDATION_ERROR, 'Number of measures must be an integer');
		expect(state().ready).toBe(false);

		EventBus.emit(EventType.NOTE_IMPORT_ERROR, 'import failed');
		expect(state().ready).toBe(true);
	});

	it('rolls back the previous chart when a replacement import fails', async () => {
		disconnect = editorSession.connect();
		let importCount = 0;
		EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => {
			importCount++;
			if (importCount === 1) {
				applyImportToStores(
					args[0] as LaneMeasureNote[],
					args[1],
					args[2] as number | undefined
				);
				return;
			}
			// A late failure in Editor.handleNoteImport can already have written
			// partial note state before it emits NOTE_IMPORT_ERROR.
			store.editorNotes.set({ broken: [] });
			store.measureCount.set(99);
			EventBus.emit(EventType.NOTE_IMPORT_ERROR, 'import failed');
		});
		const firstSimfile = new SimFile([]);
		const secondSimfile = new SimFile([]);
		const { level: first } = await parsedLevel(
			'one',
			chartText('One', ['#WAV01: kick.wav', '#00011: 01000000']),
			'ONE'
		);
		const { level: second } = await parsedLevel(
			'two',
			chartText('Two', ['#WAV01: snare.wav', '#00012: 01000000']),
			'TWO'
		);

		EventBus.emit(EventType.EDITOR_LOADED);
		await editorSession.open({
			levels: [first],
			simfileId: 'one-sim',
			simfile: firstSimfile
		});
		EventBus.emit(EventType.EDITOR_LOADED);
		expect(state().ready).toBe(true);

		const previous = {
			levels: state().levels,
			simfileId: get(store.currentSimfileID),
			simfile: get(store.currentSimfile),
			dtx: get(store.currentDtxFile),
			difficulty: get(store.currentDifficulty),
			chips: get(store.currentSoundChip),
			notes: get(store.editorNotes),
			measureCount: get(store.measureCount)
		};

		await editorSession.open({
			levels: [second],
			simfileId: 'two-sim',
			simfile: secondSimfile
		});

		expect(importCount).toBe(2);
		expect(state().ready).toBe(true);
		expect(state().levels).toBe(previous.levels);
		expect(state().current).toBe('one');
		expect(get(store.currentSimfileID)).toBe(previous.simfileId);
		expect(get(store.currentSimfile)).toBe(previous.simfile);
		expect(get(store.currentDtxFile)).toBe(previous.dtx);
		expect(get(store.currentDifficulty)).toBe(previous.difficulty);
		expect(get(store.currentSoundChip)).toBe(previous.chips);
		expect(get(store.editorNotes)).toBe(previous.notes);
		expect(get(store.measureCount)).toBe(previous.measureCount);
	});

	it('keeps a waited open pending until the editor acknowledges the import', async () => {
		disconnect = editorSession.connect();
		EventBus.on(EventType.NOTE_IMPORT, vi.fn());
		const { level } = await parsedLevel('bas');

		const openPromise = editorSession.open({ levels: [level] }, { waitForImport: true });
		let settled = false;
		openPromise.then(
			() => (settled = true),
			() => (settled = true)
		);
		await vi.waitFor(() => expect(state().current).toBe('bas'));
		expect(state().ready).toBe(false);
		expect(settled).toBe(false);

		// The first loaded signal only puts NOTE_IMPORT in flight; the chart is
		// not accepted until the restarted Editor signals loaded again.
		EventBus.emit(EventType.EDITOR_LOADED);
		await Promise.resolve();
		expect(settled).toBe(false);

		EventBus.emit(EventType.EDITOR_LOADED);
		await expect(openPromise).resolves.toBeUndefined();
		expect(settled).toBe(true);
	});

	it('rejects a waited open when a synchronous import error rolls back', async () => {
		disconnect = editorSession.connect();
		let importCount = 0;
		EventBus.on(EventType.NOTE_IMPORT, () => {
			importCount++;
			if (importCount > 1) {
				EventBus.emit(EventType.NOTE_IMPORT_ERROR, 'import failed');
			}
		});
		const { level: first } = await parsedLevel('one', chartText('One'), 'ONE');
		const { level: second } = await parsedLevel('two', chartText('Two'), 'TWO');

		EventBus.emit(EventType.EDITOR_LOADED);
		await editorSession.open({ levels: [first] });
		EventBus.emit(EventType.EDITOR_LOADED);
		expect(state().ready).toBe(true);

		const waitedOpen = editorSession.open({ levels: [second] }, { waitForImport: true });
		const rejection = expect(waitedOpen).rejects.toThrow('import failed');

		await rejection;
		expect(state().current).toBe('one');
		expect(get(store.currentDtxFile)?.title).toBe('One');
	});

	it('rejects a waited in-flight import when the session disconnects', async () => {
		disconnect = editorSession.connect();
		EventBus.on(EventType.NOTE_IMPORT, vi.fn());
		const { level } = await parsedLevel('bas');

		EventBus.emit(EventType.EDITOR_LOADED);
		const waitedOpen = editorSession.open({ levels: [level] }, { waitForImport: true });
		await vi.waitFor(() => expect(state().current).toBe('bas'));
		const rejection = expect(waitedOpen).rejects.toThrow('Chart import was superseded');

		disconnect();
		disconnect = null;

		await rejection;
	});

	it('rejects a waited queued import when a newer import supersedes it', async () => {
		disconnect = editorSession.connect();
		EventBus.on(EventType.NOTE_IMPORT, vi.fn());
		const { level: first } = await parsedLevel('one', chartText('One'), 'ONE');
		const { level: second } = await parsedLevel('two', chartText('Two'), 'TWO');
		const { level: third } = await parsedLevel('three', chartText('Three'), 'THREE');

		EventBus.emit(EventType.EDITOR_LOADED);
		await editorSession.open({ levels: [first] });
		// Leave the first import in flight so the second chart's import queues.
		const waitedOpen = editorSession.open({ levels: [second] }, { waitForImport: true });
		await vi.waitFor(() => expect(state().current).toBe('two'));
		const rejection = expect(waitedOpen).rejects.toThrow('Chart import was superseded');

		await editorSession.open({ levels: [third] });

		await rejection;
	});

	it('publishes rolled-back state before later NOTE_IMPORT_ERROR listeners run', async () => {
		disconnect = editorSession.connect();
		let importCount = 0;
		EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => {
			importCount++;
			if (importCount === 1) {
				applyImportToStores(
					args[0] as LaneMeasureNote[],
					args[1],
					args[2] as number | undefined
				);
				return;
			}
			EventBus.emit(EventType.NOTE_IMPORT_ERROR, 'import failed');
		});
		const observedCurrent: Array<string | null> = [];
		EventBus.on(EventType.NOTE_IMPORT_ERROR, () => {
			observedCurrent.push(state().current);
		});
		const { level: first } = await parsedLevel('one', chartText('One'), 'ONE');
		const { level: second } = await parsedLevel('two', chartText('Two'), 'TWO');

		EventBus.emit(EventType.EDITOR_LOADED);
		await editorSession.open({ levels: [first] });
		EventBus.emit(EventType.EDITOR_LOADED);
		expect(state().ready).toBe(true);

		await editorSession.open({ levels: [second] });

		expect(importCount).toBe(2);
		expect(observedCurrent).toEqual(['one']);
		expect(state().current).toBe('one');
	});

	it('does not roll a superseded import failure back over a newer chart application', async () => {
		disconnect = editorSession.connect();
		const noteImports: unknown[][] = [];
		EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => noteImports.push(args));
		const { level: first } = await parsedLevel('one', chartText('One'), 'ONE');
		const { level: second } = await parsedLevel('two', chartText('Two'), 'TWO');

		EventBus.emit(EventType.EDITOR_LOADED);
		await editorSession.open({ levels: [first] });
		expect(noteImports).toHaveLength(1);
		expect(state().ready).toBe(false);

		// The replacement commits its stores but its import queues behind the
		// first one. If that first import now fails, rolling it back would
		// clobber the newer chart even though the replacement import is next.
		await editorSession.open({ levels: [second] });
		const replacementDtx = get(store.currentDtxFile);
		expect(noteImports).toHaveLength(1);
		expect(state().current).toBe('two');

		EventBus.emit(EventType.NOTE_IMPORT_ERROR, 'first import failed');

		expect(noteImports).toHaveLength(2);
		expect(state().current).toBe('two');
		expect(get(store.currentDtxFile)).toBe(replacementDtx);
		expect(get(store.currentDifficulty)).toBe('TWO');

		EventBus.emit(EventType.EDITOR_LOADED);
		expect(state().ready).toBe(true);
	});

	it('anchors rollback for a superseded queued import at the last delivered chart', async () => {
		disconnect = editorSession.connect();
		let importCount = 0;
		EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => {
			importCount++;
			if (importCount === 1) {
				applyImportToStores(
					args[0] as LaneMeasureNote[],
					args[1],
					args[2] as number | undefined
				);
				return;
			}
			store.editorNotes.set({ broken: [] });
			store.measureCount.set(99);
			EventBus.emit(EventType.NOTE_IMPORT_ERROR, 'import failed');
		});
		const { level: first } = await parsedLevel(
			'one',
			chartText('One', ['#00011: 01000000']),
			'ONE'
		);
		const { level: second } = await parsedLevel(
			'two',
			chartText('Two', ['#00012: 01000000']),
			'TWO'
		);
		const { level: third } = await parsedLevel(
			'three',
			chartText('Three', ['#00013: 01000000']),
			'THREE'
		);

		EventBus.emit(EventType.EDITOR_LOADED);
		await editorSession.open({ levels: [first] });
		EventBus.emit(EventType.EDITOR_LOADED);
		expect(state().ready).toBe(true);
		const deliveredNotes = get(store.editorNotes);
		const deliveredMeasureCount = get(store.measureCount);

		// With no loaded editor, both replacement imports queue and the newer
		// one supersedes the first before either reaches a scene. If the newer
		// import then fails, rollback must restore the chart the scene actually
		// received — not the superseded optimistic commit.
		disconnect();
		disconnect = null;
		disconnect = editorSession.connect();
		await editorSession.open({ levels: [second] });
		await editorSession.open({ levels: [third] });
		expect(importCount).toBe(1);
		expect(state().current).toBe('three');

		EventBus.emit(EventType.EDITOR_LOADED);

		expect(importCount).toBe(2);
		expect(state().current).toBe('one');
		expect(get(store.currentDtxFile)?.title).toBe('One');
		expect(get(store.currentDifficulty)).toBe('ONE');
		expect(get(store.editorNotes)).toBe(deliveredNotes);
		expect(get(store.measureCount)).toBe(deliveredMeasureCount);
	});

	it('stops the preview when a provider-backed switch starts, before the read finishes', async () => {
		disconnect = editorSession.connect();
		let resolveRead: (file: File) => void = () => {};
		setFileProvider(
			createProvider(
				{
					'null|a.dtx': dtxFile('A', 'a.dtx')
				},
				vi.fn((simfileId: string | null, fileName: string) => {
					if (fileName === 'b.dtx') {
						return new Promise<File | undefined>((resolve) => {
							resolveRead = resolve as (file: File) => void;
						});
					}
					return Promise.resolve(dtxFile('A', 'a.dtx'));
				})
			)
		);
		const stops: unknown[][] = [];
		EventBus.on(EventType.STOP_PREVIEW, (...args: unknown[]) => stops.push(args));

		await editorSession.open({
			levels: [fileLevel('a', 'a.dtx'), fileLevel('b', 'b.dtx')]
		});
		stops.length = 0;
		store.isPreviewing.set(true);

		const switchPromise = editorSession.switchDifficulty('b');

		expect(stops).toHaveLength(1);
		expect(get(store.isPreviewing)).toBe(false);

		resolveRead(dtxFile('B', 'b.dtx'));
		await switchPromise;
		expect(stops).toHaveLength(1);
	});

	it('stops the preview when open starts, before the first read finishes', async () => {
		disconnect = editorSession.connect();
		let resolveRead: (file: File) => void = () => {};
		setFileProvider(
			createProvider(
				{},
				vi.fn(
					() =>
						new Promise<File | undefined>((resolve) => {
							resolveRead = resolve as (file: File) => void;
						})
				)
			)
		);
		const stops: unknown[][] = [];
		EventBus.on(EventType.STOP_PREVIEW, (...args: unknown[]) => stops.push(args));
		store.isPreviewing.set(true);

		const openPromise = editorSession.open({ levels: [fileLevel('a', 'a.dtx')] });

		expect(stops).toHaveLength(1);
		expect(get(store.isPreviewing)).toBe(false);

		resolveRead(dtxFile('A', 'a.dtx'));
		await openPromise;
		expect(stops).toHaveLength(1);
	});

	it('reset writes the blank chart state and queues NOTE_IMPORT([], {}, 10)', async () => {
		disconnect = editorSession.connect();
		const noteImports: unknown[][] = [];
		EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => noteImports.push(args));
		const { level } = await parsedLevel('bas');
		await editorSession.open({ levels: [level] });
		EventBus.emit(EventType.EDITOR_LOADED);
		noteImports.length = 0;

		const dtx = new DTXFile(chartText('Fresh'));
		await dtx.parse();
		editorSession.reset(dtx, 'Fresh');

		expect(get(store.currentSimfileID)).toBeNull();
		expect(get(store.currentSimfile)).toBeNull();
		expect(get(store.currentDtxFile)).toBe(dtx);
		expect(get(store.currentDifficulty)).toBe('Fresh');
		expect(get(store.editorNotes)).toEqual({});
		expect(get(store.currentSoundChip)).toEqual([]);
		expect(get(store.measureCount)).toBe(10);
		expect(get(store.isPreviewing)).toBe(false);
		expect(state()).toEqual({
			levels: [],
			current: null,
			loading: false,
			ready: false,
			hasUnsavedChanges: false
		});

		EventBus.emit(EventType.EDITOR_LOADED);

		expect(noteImports).toHaveLength(1);
		expect(noteImports[0]).toEqual([[], {}, 10]);
	});

	it('disconnect drops a pending import', async () => {
		disconnect = editorSession.connect();
		const noteImports: unknown[][] = [];
		EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => noteImports.push(args));
		const { level } = await parsedLevel('bas');

		await editorSession.open({ levels: [level] });
		disconnect();
		disconnect = null;

		expect(state().ready).toBe(false);

		// Even a reconnect + EDITOR_LOADED must not flush the dropped import.
		disconnect = editorSession.connect();
		EventBus.emit(EventType.EDITOR_LOADED);

		expect(noteImports).toHaveLength(0);
	});

	it('disconnect drops an in-flight load', async () => {
		disconnect = editorSession.connect();
		let resolveRead: (file: File) => void = () => {};
		setFileProvider(
			createProvider(
				{},
				vi.fn(
					() =>
						new Promise<File | undefined>((resolve) => {
							resolveRead = resolve as (file: File) => void;
						})
				)
			)
		);

		const openPromise = editorSession.open({ levels: [fileLevel('bas', 'bas.dtx')] });
		disconnect();
		disconnect = null;

		// The stale completion can no longer clear loading, so disconnect must.
		expect(state().loading).toBe(false);

		resolveRead(dtxFile('Late', 'bas.dtx'));
		await expect(openPromise).resolves.toBeUndefined();

		expect(get(store.currentDtxFile)).toBeNull();
		expect(state().current).toBeNull();
		expect(state().loading).toBe(false);
	});

	it('switchDifficulty rejects an unknown id without touching the stores', async () => {
		disconnect = editorSession.connect();
		const { level } = await parsedLevel('bas', chartText('Base'));
		await editorSession.open({ levels: [level] });
		const before = get(store.currentDtxFile);
		const dtxSet = vi.spyOn(store.currentDtxFile, 'set');

		await expect(editorSession.switchDifficulty('nope')).rejects.toThrow();

		expect(dtxSet).not.toHaveBeenCalled();
		expect(get(store.currentDtxFile)).toBe(before);
		expect(state().current).toBe('bas');
		expect(state().loading).toBe(false);
	});

	it('open rejects an empty levels array', async () => {
		disconnect = editorSession.connect();

		await expect(editorSession.open({ levels: [] })).rejects.toThrow();

		expect(state().levels).toEqual([]);
		expect(state().current).toBeNull();
	});

	it('open rejects an unknown initialLevelId without touching the session', async () => {
		disconnect = editorSession.connect();

		await expect(
			editorSession.open({ levels: [fileLevel('bas', 'bas.dtx')], initialLevelId: 'nope' })
		).rejects.toThrow('Unknown level id: nope');

		expect(state().levels).toEqual([]);
		expect(state().current).toBeNull();
		expect(state().loading).toBe(false);
	});

	it('publishes loading while a provider-backed switchDifficulty is in flight', async () => {
		disconnect = editorSession.connect();
		let resolveRead: (file: File) => void = () => {};
		setFileProvider(
			createProvider(
				{
					'null|a.dtx': dtxFile('A', 'a.dtx')
				},
				vi.fn((simfileId: string | null, fileName: string) => {
					if (fileName === 'b.dtx') {
						return new Promise<File | undefined>((resolve) => {
							resolveRead = resolve as (file: File) => void;
						});
					}
					return Promise.resolve(dtxFile('A', 'a.dtx'));
				})
			)
		);

		await editorSession.open({
			levels: [fileLevel('a', 'a.dtx'), fileLevel('b', 'b.dtx')]
		});

		const switchPromise = editorSession.switchDifficulty('b');
		expect(state().loading).toBe(true);

		resolveRead(dtxFile('B', 'b.dtx'));
		await switchPromise;

		expect(state().loading).toBe(false);
		expect(state().current).toBe('b');
		expect(get(store.currentDtxFile)?.title).toBe('B');
	});

	it('does not let a stale load overwrite the shared level cache', async () => {
		disconnect = editorSession.connect();
		let resolveSlow: (file: File) => void = () => {};
		const provider = createProvider(
			{},
			vi.fn((simfileId: string | null, fileName: string) => {
				if (simfileId === 'a') {
					return new Promise<File | undefined>((resolve) => {
						resolveSlow = resolve as (file: File) => void;
					});
				}
				return Promise.resolve(dtxFile('B-chart', fileName));
			})
		);
		setFileProvider(provider);
		// One ChartLevel object shared by two charts under different simfileIds.
		const shared = fileLevel('bas', 'bas.dtx');

		const slowOpen = editorSession.open({ levels: [shared], simfileId: 'a' });
		const fastOpen = editorSession.open({ levels: [shared], simfileId: 'b' });

		await fastOpen;
		expect(get(store.currentDtxFile)?.title).toBe('B-chart');

		resolveSlow(dtxFile('A-chart', 'bas.dtx'));
		await expect(slowOpen).resolves.toBeUndefined();

		// The stale 'a' load must not have cached its chart on the shared level.
		expect(shared.dtx?.title).toBe('B-chart');

		await editorSession.switchDifficulty('bas');
		expect(get(store.currentDtxFile)?.title).toBe('B-chart');
		expect(provider.getFile).toHaveBeenCalledTimes(2);
	});

	it('rejects without committing stores when note parsing fails after the preview stop', async () => {
		disconnect = editorSession.connect();
		const stops: unknown[][] = [];
		EventBus.on(EventType.STOP_PREVIEW, (...args: unknown[]) => stops.push(args));
		const { level: good } = await parsedLevel('good', chartText('Good'));
		const { level: bad } = await parsedLevel('bad', chartText('Bad'));
		await editorSession.open({ levels: [good, bad] });
		expect(get(store.currentDtxFile)?.title).toBe('Good');
		stops.length = 0;

		// applyLevel parses a clone, so the failure has to come from the
		// prototype rather than the cached source instance.
		vi.spyOn(DTXFile.prototype, 'parseNotes').mockImplementation(() => {
			throw new Error('note parse boom');
		});

		await expect(editorSession.switchDifficulty('bad')).rejects.toThrow('note parse boom');

		expect(get(store.currentDtxFile)?.title).toBe('Good');
		expect(get(store.currentDifficulty)).toBe('good');
		expect(state().current).toBe('good');
		expect(state().loading).toBe(false);
		expect(stops).toHaveLength(1);
	});

	it('invalidates in-flight loads on every disconnect, not only the last', async () => {
		const dc1 = editorSession.connect();
		const dc2 = editorSession.connect();
		disconnect = () => {
			dc1();
			dc2();
		};
		let resolveRead: (file: File) => void = () => {};
		setFileProvider(
			createProvider(
				{},
				vi.fn(
					() =>
						new Promise<File | undefined>((resolve) => {
							resolveRead = resolve as (file: File) => void;
						})
				)
			)
		);

		const openPromise = editorSession.open({ levels: [fileLevel('bas', 'bas.dtx')] });
		expect(state().loading).toBe(true);

		dc1(); // connections 2 -> 1: still connected, but this disconnect's work dies

		expect(state().loading).toBe(false);
		resolveRead(dtxFile('Late', 'bas.dtx'));
		await expect(openPromise).resolves.toBeUndefined();

		expect(get(store.currentDtxFile)).toBeNull();
		expect(state().current).toBeNull();
		expect(state().loading).toBe(false);
	});

	it('drops a pending import on a non-final disconnect', async () => {
		const dc1 = editorSession.connect();
		const dc2 = editorSession.connect();
		disconnect = () => {
			dc1();
			dc2();
		};
		const noteImports: unknown[][] = [];
		EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => noteImports.push(args));
		const { level } = await parsedLevel('bas');

		await editorSession.open({ levels: [level] });
		expect(noteImports).toHaveLength(0); // held: no EDITOR_LOADED yet

		dc1();

		// The surviving connection still hears EDITOR_LOADED, but the dropped
		// import must not flush.
		EventBus.emit(EventType.EDITOR_LOADED);
		expect(noteImports).toHaveLength(0);
	});

	it('preserves the editor handshake for a surviving connection', async () => {
		const dc1 = editorSession.connect();
		const dc2 = editorSession.connect();
		disconnect = () => {
			dc1();
			dc2();
		};
		const noteImports: unknown[][] = [];
		EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => noteImports.push(args));
		EventBus.emit(EventType.EDITOR_LOADED);
		expect(state().ready).toBe(true);

		dc1(); // non-final: the surviving shell's editor is still loaded

		expect(state().ready).toBe(true);
		const { level } = await parsedLevel('bas');
		await editorSession.open({ levels: [level] });

		// The import dispatches immediately — no second EDITOR_LOADED needed.
		expect(noteImports).toHaveLength(1);
	});

	it('does not emit the queued import when a subscriber resets during dispatch publish', async () => {
		disconnect = editorSession.connect();
		const noteImports: unknown[][] = [];
		EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => noteImports.push(args));
		// Fire the reset on the publish that precedes the NOTE_IMPORT emit:
		// the state where the chart is applied, loading is done and ready
		// just went false for the in-flight import.
		let fired = false;
		const unsubscribe = editorSession.state.subscribe((s) => {
			if (!fired && s.current === 'bas' && !s.ready && !s.loading) {
				fired = true;
				editorSession.reset();
			}
		});
		// Editor already up: the import would emit synchronously inside open().
		EventBus.emit(EventType.EDITOR_LOADED);
		const { level } = await parsedLevel('bas');

		await editorSession.open({ levels: [level] });
		unsubscribe();

		// Only the reset blank import went out; the old chart's notes never did.
		expect(noteImports).toHaveLength(1);
		expect(noteImports[0]).toEqual([[], {}, 10]);
		expect(get(store.currentDtxFile)).toBeNull();
		expect(state().levels).toEqual([]);
	});

	it('does not emit the queued import when a subscriber disconnects during dispatch publish', async () => {
		const dc = editorSession.connect();
		disconnect = dc;
		const noteImports: unknown[][] = [];
		EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => noteImports.push(args));
		let fired = false;
		const unsubscribe = editorSession.state.subscribe((s) => {
			if (!fired && s.current === 'bas' && !s.ready && !s.loading) {
				fired = true;
				dc();
			}
		});
		EventBus.emit(EventType.EDITOR_LOADED);
		const { level } = await parsedLevel('bas');

		await editorSession.open({ levels: [level] });
		unsubscribe();

		expect(noteImports).toHaveLength(0);
	});

	it('publishes ready=false before NOTE_IMPORT reaches listeners', async () => {
		disconnect = editorSession.connect();
		let readyDuringEmit: boolean | undefined;
		EventBus.on(EventType.NOTE_IMPORT, () => {
			readyDuringEmit = state().ready;
		});
		// Editor already up: the next import emits synchronously inside open().
		EventBus.emit(EventType.EDITOR_LOADED);
		expect(state().ready).toBe(true);
		const { level } = await parsedLevel('bas');

		await editorSession.open({ levels: [level] });

		expect(readyDuringEmit).toBe(false);
		expect(state().ready).toBe(false);

		EventBus.emit(EventType.EDITOR_LOADED);
		expect(state().ready).toBe(true);
	});

	it('cancels a reserved import on non-final disconnect and keeps the handshake', async () => {
		const dc1 = editorSession.connect();
		const dc2 = editorSession.connect();
		disconnect = () => {
			dc1();
			dc2();
		};
		const noteImports: unknown[][] = [];
		EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => noteImports.push(args));
		let fired = false;
		const unsubscribe = editorSession.state.subscribe((s) => {
			if (!fired && s.current === 'bas' && !s.ready && !s.loading) {
				fired = true;
				dc1(); // non-final: the surviving shell keeps the loaded editor
			}
		});
		EventBus.emit(EventType.EDITOR_LOADED);
		const { level } = await parsedLevel('bas');

		await editorSession.open({ levels: [level] });
		unsubscribe();

		// The not-yet-emitted import was cancelled at its sequence re-check.
		expect(noteImports).toHaveLength(0);

		// The surviving connection's handshake survived: the next import
		// dispatches immediately, without another EDITOR_LOADED.
		const { level: next } = await parsedLevel('next', chartText('Next'));
		await editorSession.open({ levels: [next] });

		expect(noteImports).toHaveLength(1);
	});

	it('keeps a post-disconnect reset import queued until a fresh EDITOR_LOADED', async () => {
		const dc = editorSession.connect();
		disconnect = dc;
		const noteImports: unknown[][] = [];
		EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => noteImports.push(args));
		let fired = false;
		const unsubscribe = editorSession.state.subscribe((s) => {
			if (!fired && s.current === 'bas' && !s.ready && !s.loading) {
				fired = true;
				dc(); // final disconnect tears the handshake down
				editorSession.reset(); // new blank work arrives while disconnected
			}
		});
		EventBus.emit(EventType.EDITOR_LOADED);
		const { level } = await parsedLevel('bas');

		await editorSession.open({ levels: [level] });
		unsubscribe();

		// Neither the cancelled chart import nor the post-disconnect blank
		// import may be emitted while no connection remains.
		expect(noteImports).toHaveLength(0);
		expect(state().ready).toBe(false);

		// Reconnect: the blank import is new work and waits for a fresh
		// EDITOR_LOADED, then dispatches exactly once.
		disconnect = editorSession.connect();
		EventBus.emit(EventType.EDITOR_LOADED);

		expect(noteImports).toHaveLength(1);
		expect(noteImports[0]).toEqual([[], {}, 10]);

		EventBus.emit(EventType.EDITOR_LOADED);
		expect(noteImports).toHaveLength(1);
		expect(state().ready).toBe(true);
	});

	it('emits a reserved import exactly once when EDITOR_LOADED arrives mid-dispatch', async () => {
		disconnect = editorSession.connect();
		const noteImports: unknown[][] = [];
		EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => noteImports.push(args));
		let fired = false;
		const unsubscribe = editorSession.state.subscribe((s) => {
			if (!fired && s.current === 'bas' && !s.ready && !s.loading) {
				fired = true;
				// A fresh loaded signal during the pre-dispatch publish must
				// neither cancel nor acknowledge the not-yet-emitted import.
				EventBus.emit(EventType.EDITOR_LOADED);
			}
		});
		EventBus.emit(EventType.EDITOR_LOADED); // initial handshake
		const { level } = await parsedLevel('bas');

		await editorSession.open({ levels: [level] });
		unsubscribe();

		expect(noteImports).toHaveLength(1);
		// The emitted import still awaits its post-restart acknowledgement.
		expect(state().ready).toBe(false);

		EventBus.emit(EventType.EDITOR_LOADED);
		expect(state().ready).toBe(true);
		expect(noteImports).toHaveLength(1);
	});

	it('still emits the reserved import when a replacement load started during publish fails', async () => {
		disconnect = editorSession.connect();
		const noteImports: unknown[][] = [];
		EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => noteImports.push(args));
		setFileProvider(
			createProvider({
				'null|bas.dtx': dtxFile('Base', 'bas.dtx'),
				'null|missing.dtx': undefined
			})
		);
		// Editor already up: the chart import would dispatch inside open().
		EventBus.emit(EventType.EDITOR_LOADED);
		let fired = false;
		let switchPromise: Promise<void> = Promise.resolve();
		const unsubscribe = editorSession.state.subscribe((s) => {
			if (!fired && s.current === 'bas' && !s.ready && !s.loading) {
				fired = true;
				// Starting a replacement load is not a cancellation: it may
				// fail, and the previous chart's import must still go out.
				switchPromise = editorSession.switchDifficulty('missing');
			}
		});

		await editorSession.open({
			levels: [fileLevel('bas', 'bas.dtx'), fileLevel('missing', 'missing.dtx', 'MISSING')]
		});
		unsubscribe();

		await expect(switchPromise).rejects.toThrow('Could not read missing.dtx');

		// The previous chart's import was emitted, not silently dropped, and
		// the previous chart remains fully selected.
		expect(noteImports).toHaveLength(1);
		expect(get(store.currentDtxFile)?.title).toBe('Base');
		expect(state().current).toBe('bas');
		expect(state().loading).toBe(false);
		// The emitted import still awaits its post-restart acknowledgement.
		expect(state().ready).toBe(false);

		EventBus.emit(EventType.EDITOR_LOADED);
		expect(state().ready).toBe(true);
		expect(noteImports).toHaveLength(1);
	});

	it('queues the replacement import behind the emitted one when the new load succeeds', async () => {
		disconnect = editorSession.connect();
		const noteImports: unknown[][] = [];
		EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => noteImports.push(args));
		const basFile = new File([chartText('Base', ['#00011: 01000000'])], 'bas.dtx');
		const advFile = new File([chartText('Advanced', ['#00011: 10000000'])], 'adv.dtx');
		setFileProvider(createProvider({ 'null|bas.dtx': basFile, 'null|adv.dtx': advFile }));
		EventBus.emit(EventType.EDITOR_LOADED);
		const levels = [fileLevel('bas', 'bas.dtx'), fileLevel('adv', 'adv.dtx', 'ADVANCED')];
		let fired = false;
		let switchPromise: Promise<void> = Promise.resolve();
		const unsubscribe = editorSession.state.subscribe((s) => {
			if (!fired && s.current === 'bas' && !s.ready && !s.loading) {
				fired = true;
				switchPromise = editorSession.switchDifficulty('adv');
			}
		});

		await editorSession.open({ levels });
		unsubscribe();
		await switchPromise;

		// The reserved import went out first; the replacement then applied on
		// top and its import queues behind the in-flight one.
		expect(noteImports).toHaveLength(1);
		expect(noteImports[0][0]).toEqual(levels[0].dtx?.parseNotes());
		expect(get(store.currentDtxFile)?.title).toBe('Advanced');
		expect(state().current).toBe('adv');
		expect(state().ready).toBe(false);

		EventBus.emit(EventType.EDITOR_LOADED);
		expect(noteImports).toHaveLength(2);
		expect(noteImports[1][0]).toEqual(levels[1].dtx?.parseNotes());
		expect(state().ready).toBe(false);

		EventBus.emit(EventType.EDITOR_LOADED);
		expect(state().ready).toBe(true);
		expect(noteImports).toHaveLength(2);
	});

	it('publishes the cleared state synchronously when a NOTE_IMPORT listener calls reset', async () => {
		disconnect = editorSession.connect();
		const noteImports: unknown[][] = [];
		let stateAtReset: EditorSessionState | undefined;
		let dtxAtReset: DTXFile | null | undefined;
		let fired = false;
		EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => {
			noteImports.push(args);
			if (fired) return;
			fired = true;
			editorSession.reset();
			// reset() mutates public state synchronously: it must not return
			// while editorSession.state still shows the previous chart, even
			// though the blank import's emission stays serialized.
			stateAtReset = state();
			dtxAtReset = get(store.currentDtxFile);
		});
		EventBus.emit(EventType.EDITOR_LOADED);
		const { level } = await parsedLevel('bas');

		await editorSession.open({ levels: [level] });

		expect(stateAtReset?.levels).toEqual([]);
		expect(stateAtReset?.current).toBeNull();
		expect(stateAtReset?.loading).toBe(false);
		expect(stateAtReset?.ready).toBe(false);
		expect(dtxAtReset).toBeNull();

		// No recursive NOTE_IMPORT: only the original chart import went out,
		// and the blank import waits for the handshake like any queued work.
		expect(noteImports).toHaveLength(1);
		expect(state().levels).toEqual([]);
		expect(state().current).toBeNull();

		EventBus.emit(EventType.EDITOR_LOADED);
		expect(noteImports).toHaveLength(2);
		expect(noteImports[1]).toEqual([[], {}, 10]);
	});

	it('retains an import queued while the Editor restart has no NOTE_IMPORT listener', async () => {
		disconnect = editorSession.connect();
		// The Editor scene's own listener stands in for the real handler; the
		// session only checks that somebody is listening before emitting.
		const editorListener = vi.fn();
		EventBus.on(EventType.NOTE_IMPORT, editorListener);
		const { level: first } = await parsedLevel('one', chartText('One'));
		const { level: second } = await parsedLevel('two', chartText('Two'));

		await editorSession.open({ levels: [first, second] });
		EventBus.emit(EventType.EDITOR_LOADED);
		expect(state().ready).toBe(false);

		EventBus.emit(EventType.EDITOR_LOADED);
		expect(state().ready).toBe(true);
		expect(editorListener).toHaveBeenCalledTimes(1);

		// Editor.restart() (e.g. a measure-count update) removes the NOTE_IMPORT
		// listener synchronously in tearDown() while scene.restart() finishes
		// asynchronously. editorLoaded stays true — there is no unloading
		// signal — so an import completing in this window must wait for the
		// restarted scene instead of emitting into the empty bus.
		EventBus.off(EventType.NOTE_IMPORT, editorListener);

		await editorSession.switchDifficulty('two');
		expect(editorListener).toHaveBeenCalledTimes(1);

		// The restarted scene re-registers its listeners before emitting
		// EDITOR_LOADED, so the retained import lands on the next handshake.
		EventBus.on(EventType.NOTE_IMPORT, editorListener);
		EventBus.emit(EventType.EDITOR_LOADED);

		expect(editorListener).toHaveBeenCalledTimes(2);
		expect(state().ready).toBe(false);

		EventBus.emit(EventType.EDITOR_LOADED);
		expect(state().ready).toBe(true);
		expect(editorListener).toHaveBeenCalledTimes(2);
	});

	it('retains an import whose NOTE_IMPORT listener is removed during the dispatch publish', async () => {
		disconnect = editorSession.connect();
		// The Editor scene's own listener stands in for the real handler.
		const editorListener = vi.fn();
		EventBus.on(EventType.NOTE_IMPORT, editorListener);
		const { level: first } = await parsedLevel('one', chartText('One'));
		const { level: second } = await parsedLevel('two', chartText('Two'));

		await editorSession.open({ levels: [first, second] });
		EventBus.emit(EventType.EDITOR_LOADED);
		EventBus.emit(EventType.EDITOR_LOADED);
		expect(state().ready).toBe(true);
		expect(editorListener).toHaveBeenCalledTimes(1);

		// The listenerCount pre-check passes, but a synchronous state
		// subscriber can still remove the last listener during the
		// pre-dispatch publish — e.g. a scene teardown triggered by the same
		// state change. emit() reports the truth, so the import must roll
		// back to pending instead of being marked in-flight and later
		// acknowledged by an EDITOR_LOADED for work that never ran.
		let fired = false;
		const unsubscribe = editorSession.state.subscribe((s) => {
			if (!fired && s.current === 'two' && !s.ready && !s.loading) {
				fired = true;
				EventBus.off(EventType.NOTE_IMPORT, editorListener);
			}
		});

		await editorSession.switchDifficulty('two');
		unsubscribe();

		// The emit reached nobody: nothing was delivered and the import is
		// still owed to the Editor — ready stays false, not a stale ack.
		expect(editorListener).toHaveBeenCalledTimes(1);
		expect(state().ready).toBe(false);

		// Once a listener is back, the retained import dispatches on the
		// next EDITOR_LOADED like any queued work.
		EventBus.on(EventType.NOTE_IMPORT, editorListener);
		EventBus.emit(EventType.EDITOR_LOADED);

		expect(editorListener).toHaveBeenCalledTimes(2);
		expect(state().ready).toBe(false);

		EventBus.emit(EventType.EDITOR_LOADED);
		expect(state().ready).toBe(true);
		expect(editorListener).toHaveBeenCalledTimes(2);
	});

	it('re-applies the committed chart to a fresh Editor instance after remount', async () => {
		disconnect = editorSession.connect();
		const noteImports: unknown[][] = [];
		EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => {
			noteImports.push(args);
			applyImportToStores(
				args[0] as LaneMeasureNote[],
				args[1],
				args[2] as number | undefined
			);
		});
		const { level, dtx } = await parsedLevel('bas', chartText('Base', ['#00011: 01000000']));

		await editorSession.open({ levels: [level] });
		const firstScene = {};
		EventBus.emit(EventType.EDITOR_LOADED, firstScene);
		expect(noteImports).toHaveLength(1);
		EventBus.emit(EventType.EDITOR_LOADED, firstScene);
		expect(state().ready).toBe(true);
		noteImports.length = 0;

		// Remount: the last disconnect keeps the chart but drops the
		// handshake, so the next scene instance starts with no notes.
		disconnect();
		disconnect = null;
		disconnect = editorSession.connect();

		const secondScene = {};
		EventBus.emit(EventType.EDITOR_LOADED, secondScene);

		// The fresh instance is handed the COMMITTED chart — the level's
		// parsed notes and bpmNotes with no measure-count override — not
		// an empty grid and not whatever the draft stores happened to hold.
		expect(noteImports).toHaveLength(1);
		expect(noteImports[0]).toEqual([dtx.parseNotes(), dtx.parseBPMChanges()]);
		expect(state().ready).toBe(false);

		EventBus.emit(EventType.EDITOR_LOADED, secondScene);
		expect(state().ready).toBe(true);
		expect(noteImports).toHaveLength(1);
	});

	it('drops unsaved draft edits on remount — the fresh instance re-applies the committed chart', async () => {
		disconnect = editorSession.connect();
		const noteImports: unknown[][] = [];
		EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => {
			noteImports.push(args);
			applyImportToStores(
				args[0] as LaneMeasureNote[],
				args[1],
				args[2] as number | undefined
			);
		});
		const { level, dtx } = await parsedLevel('bas', chartText('Base', ['#00011: 01000000']));

		await editorSession.open({ levels: [level] });
		const scene = {};
		EventBus.emit(EventType.EDITOR_LOADED, scene);
		EventBus.emit(EventType.EDITOR_LOADED, scene);
		expect(state().ready).toBe(true);
		noteImports.length = 0;

		// Simulate unsaved edits the way the scene leaves them: an added
		// note synced into store.editorNotes and a user-set measure count.
		// Remounting loses them everywhere — scene, stores, measure count —
		// matching the pre-session behavior where a remount rebuilt the
		// scene from the committed file.
		const draft = get(store.editorNotes);
		(draft['11'] ??= []).push(new LaneMeasureNote(3, '11', [{ noteID: '01', position: 0.5 }]));
		store.editorNotes.set(draft);
		store.measureCount.set(20);

		disconnect();
		disconnect = null;
		disconnect = editorSession.connect();

		const remountScene = {};
		EventBus.emit(EventType.EDITOR_LOADED, remountScene);

		// The re-applied import carries the committed chart only: the
		// file's single note and its bpmNotes, no measure-count override.
		expect(noteImports).toHaveLength(1);
		expect(noteImports[0]).toEqual([dtx.parseNotes(), dtx.parseBPMChanges()]);
		const rehydrated = noteImports[0][0] as LaneMeasureNote[];
		expect(rehydrated).toHaveLength(1);
		expect(rehydrated[0].measure).toBe(0);
		// The import ack rewrote the draft stores back to committed content:
		// the added note is gone and the measure count is the committed one.
		expect(get(store.measureCount)).toBe(1);
		expect(Object.values(get(store.editorNotes)).flat()).toHaveLength(1);
	});

	it('re-applies the newly committed chart when its import was still in flight at remount', async () => {
		disconnect = editorSession.connect();
		const noteImports: unknown[][] = [];
		EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => {
			noteImports.push(args);
			applyImportToStores(
				args[0] as LaneMeasureNote[],
				args[1],
				args[2] as number | undefined
			);
		});
		const { level: first, dtx: firstDtx } = await parsedLevel(
			'one',
			chartText('One', ['#00011: 01000000'])
		);
		const { level: second, dtx: secondDtx } = await parsedLevel(
			'two',
			chartText('Two', ['#00011: 10000000'])
		);

		await editorSession.open({ levels: [first] });
		const scene = {};
		EventBus.emit(EventType.EDITOR_LOADED, scene);
		EventBus.emit(EventType.EDITOR_LOADED, scene);
		expect(state().ready).toBe(true);
		noteImports.length = 0;

		// Chart B commits and its import goes in flight; the remount
		// disconnect drops the unacknowledged import before the scene
		// restart that would have acknowledged it.
		await editorSession.open({ levels: [second] });
		expect(noteImports).toHaveLength(1);
		expect(state().current).toBe('two');
		disconnect();
		disconnect = null;
		disconnect = editorSession.connect();

		const remountScene = {};
		EventBus.emit(EventType.EDITOR_LOADED, remountScene);

		// Re-application reads the committed stores — chart B's dtx — so
		// the fresh scene gets B's notes, not the previous chart's.
		expect(noteImports).toHaveLength(2);
		expect(noteImports[1]).toEqual([secondDtx.parseNotes(), secondDtx.parseBPMChanges()]);
		expect(noteImports[1][0]).not.toEqual(firstDtx.parseNotes());
		expect(state().ready).toBe(false);

		EventBus.emit(EventType.EDITOR_LOADED, remountScene);
		expect(state().ready).toBe(true);
	});

	it('restores the last accepted chart when disconnect cancels an unacknowledged workspace switch', async () => {
		disconnect = editorSession.connect();
		const noteImports: unknown[][] = [];
		EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => {
			noteImports.push(args);
			applyImportToStores(
				args[0] as LaneMeasureNote[],
				args[1],
				args[2] as number | undefined
			);
		});
		const { level: first, dtx: firstDtx } = await parsedLevel(
			'one',
			chartText('One', ['#WAV01: kick-a.wav', '#00011: 01000000'])
		);
		const { level: second } = await parsedLevel(
			'two',
			chartText('Two', ['#WAV01: kick-b.wav', '#00211: 01000000'])
		);

		await editorSession.open({ levels: [first] });
		const scene = {};
		EventBus.emit(EventType.EDITOR_LOADED, scene);
		EventBus.emit(EventType.EDITOR_LOADED, scene);
		expect(state().ready).toBe(true);
		expect(get(store.measureCount)).toBe(1);
		expect(get(store.currentSoundChip)[0]?.fileName).toBe('kick-a.wav');

		const waitedOpen = editorSession.open({ levels: [second] }, { waitForImport: true });
		const rejection = expect(waitedOpen).rejects.toThrow('Chart import was superseded');
		await vi.waitFor(() => expect(state().current).toBe('two'));
		expect(noteImports).toHaveLength(2);
		expect(get(store.measureCount)).toBe(3);
		expect(get(store.currentSoundChip)[0]?.fileName).toBe('kick-b.wav');

		disconnect();
		disconnect = null;
		await rejection;

		expect(state().current).toBe('one');
		expect(get(store.currentDtxFile)?.title).toBe('One');
		expect(get(store.measureCount)).toBe(1);
		expect(get(store.currentSoundChip)[0]?.fileName).toBe('kick-a.wav');

		disconnect = editorSession.connect();
		noteImports.length = 0;
		const remountScene = {};
		EventBus.emit(EventType.EDITOR_LOADED, remountScene);

		expect(noteImports).toHaveLength(1);
		expect(noteImports[0]).toEqual([firstDtx.parseNotes(), firstDtx.parseBPMChanges()]);

		EventBus.emit(EventType.EDITOR_LOADED, remountScene);
		expect(state().ready).toBe(true);
		expect(get(store.currentDtxFile)?.title).toBe('One');
		expect(get(store.measureCount)).toBe(1);
	});

	it('restores the last accepted chart when disconnect cancels a queued workspace switch', async () => {
		disconnect = editorSession.connect();
		const noteImports: unknown[][] = [];
		EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => {
			noteImports.push(args);
			applyImportToStores(
				args[0] as LaneMeasureNote[],
				args[1],
				args[2] as number | undefined
			);
		});
		const { level: first } = await parsedLevel('one', chartText('One', ['#00011: 01000000']));
		const { level: second } = await parsedLevel('two', chartText('Two', ['#00211: 01000000']));

		await editorSession.open({ levels: [first] });
		const scene = {};
		EventBus.emit(EventType.EDITOR_LOADED, scene);
		EventBus.emit(EventType.EDITOR_LOADED, scene);
		expect(state().ready).toBe(true);
		noteImports.length = 0;

		// Reconnect before the replacement shell's fresh editor signals loaded:
		// the next optimistic chart application cannot even emit its import yet.
		disconnect();
		disconnect = null;
		disconnect = editorSession.connect();

		const waitedOpen = editorSession.open({ levels: [second] }, { waitForImport: true });
		const rejection = expect(waitedOpen).rejects.toThrow('Chart import was superseded');
		await vi.waitFor(() => expect(state().current).toBe('two'));
		expect(noteImports).toHaveLength(0);
		expect(get(store.currentDtxFile)?.title).toBe('Two');

		disconnect();
		disconnect = null;
		await rejection;

		expect(state().current).toBe('one');
		expect(get(store.currentDtxFile)?.title).toBe('One');
		expect(get(store.measureCount)).toBe(1);
	});

	it('does not re-dispatch on a same-instance EDITOR_LOADED (scene restart)', async () => {
		disconnect = editorSession.connect();
		const noteImports: unknown[][] = [];
		EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => noteImports.push(args));
		const { level } = await parsedLevel('bas');

		await editorSession.open({ levels: [level] });
		const scene = {};
		EventBus.emit(EventType.EDITOR_LOADED, scene);
		EventBus.emit(EventType.EDITOR_LOADED, scene);
		expect(state().ready).toBe(true);
		expect(noteImports).toHaveLength(1);

		// Editor.restart() (measure update, import ack) reuses the scene
		// instance — its notes survived, so a repeated loaded signal must
		// not queue another import or every restart would re-import.
		EventBus.emit(EventType.EDITOR_LOADED, scene);

		expect(noteImports).toHaveLength(1);
		expect(state().ready).toBe(true);
	});

	it('re-applies the committed blank chart to a fresh Editor instance after remount', async () => {
		disconnect = editorSession.connect();
		const noteImports: unknown[][] = [];
		EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => {
			noteImports.push(args);
			applyImportToStores(
				args[0] as LaneMeasureNote[],
				args[1],
				args[2] as number | undefined
			);
		});
		const { level } = await parsedLevel('bas', chartText('Base', ['#00011: 01000000']));

		await editorSession.open({ levels: [level] });
		const scene = {};
		EventBus.emit(EventType.EDITOR_LOADED, scene);
		EventBus.emit(EventType.EDITOR_LOADED, scene);
		expect(state().ready).toBe(true);
		noteImports.length = 0;

		// Reset to a blank chart — the same path New File and the desktop
		// boot take — then leave unsaved draft edits behind: an added note,
		// a user-set measure count, metadata and a chip. reset's own blank
		// import dispatches on the still-connected scene, so re-baseline after it.
		const blank = new DTXFile();
		blank.title = 'Clean blank';
		blank.artist = 'Clean artist';
		editorSession.reset(blank, 'New Chart');
		noteImports.length = 0;
		const draft = get(store.editorNotes);
		(draft['11'] ??= []).push(new LaneMeasureNote(3, '11', [{ noteID: '01', position: 0.5 }]));
		store.editorNotes.set(draft);
		store.measureCount.set(20);
		get(store.currentDtxFile)!.title = 'Draft title';
		get(store.currentDtxFile)!.artist = 'Draft artist';
		store.currentDifficulty.set('Draft label');
		store.currentSoundChip.set([new SoundChip('', 1, 100, 0, 'kick.wav')]);

		disconnect();
		disconnect = null;
		disconnect = editorSession.connect();
		const remountScene = {};
		EventBus.emit(EventType.EDITOR_LOADED, remountScene);

		// The committed blank chart re-applies verbatim — the same
		// {[], {}, 10} reset() queued — so the fresh scene and the stores
		// land on committed blank together; without it the scene draws
		// empty while the draft stays in the stores and export writes
		// notes the user cannot see.
		expect(noteImports).toHaveLength(1);
		expect(noteImports[0]).toEqual([[], {}, 10]);
		expect(state().ready).toBe(false);

		EventBus.emit(EventType.EDITOR_LOADED, remountScene);
		expect(state().ready).toBe(true);
		expect(get(store.measureCount)).toBe(10);
		expect(Object.values(get(store.editorNotes)).flat()).toHaveLength(0);
		expect(get(store.currentDtxFile)?.title).toBe('Clean blank');
		expect(get(store.currentDtxFile)?.artist).toBe('Clean artist');
		expect(get(store.currentDifficulty)).toBe('New Chart');
		expect(get(store.currentSoundChip)).toEqual([]);
	});

	it('does not re-apply when no chart was ever committed (stores and scene both pristine)', async () => {
		// The singleton starts with sessionChart=null; only a fresh module
		// instance reaches the never-committed path since reset() now
		// commits the blank chart. Re-importing gives a pristine session
		// wired to its own bus and stores.
		vi.resetModules();
		const session = await import('./editorSession');
		const bus = await import('../game/EventBus');
		const types = await import('../game/EventType');
		const noteImports: unknown[][] = [];
		bus.EventBus.on(types.default.NOTE_IMPORT, (...args: unknown[]) => noteImports.push(args));
		const dc = session.editorSession.connect();

		bus.EventBus.emit(types.default.EDITOR_LOADED, {});

		expect(noteImports).toHaveLength(0);
		dc();
	});

	it('hasCommittedChart flips on the first commit and survives disconnect', async () => {
		// Fresh module instance: the flag starts false and only a commit —
		// reset's blank or applyLevel's chart — sets it. Disconnect retains
		// the session, so it must stay true across mounts.
		vi.resetModules();
		const session = await import('./editorSession');

		expect(session.editorSession.hasCommittedChart()).toBe(false);

		const dc = session.editorSession.connect();
		session.editorSession.reset();
		expect(session.editorSession.hasCommittedChart()).toBe(true);

		dc();
		expect(session.editorSession.hasCommittedChart()).toBe(true);
	});

	it('does not rehydrate while a load is in flight', async () => {
		disconnect = editorSession.connect();
		const noteImports: unknown[][] = [];
		EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => {
			noteImports.push(args);
			applyImportToStores(
				args[0] as LaneMeasureNote[],
				args[1],
				args[2] as number | undefined
			);
		});
		const { level } = await parsedLevel('bas', chartText('Base', ['#00011: 01000000']));

		await editorSession.open({ levels: [level] });
		const scene = {};
		EventBus.emit(EventType.EDITOR_LOADED, scene);
		EventBus.emit(EventType.EDITOR_LOADED, scene);
		expect(state().ready).toBe(true);
		noteImports.length = 0;

		// While a replacement open is in flight its own import is coming;
		// rehydrating the previous chart would only flash the wrong notes.
		let resolveRead: (file: File) => void = () => {};
		setFileProvider(
			createProvider(
				{},
				vi.fn(
					() =>
						new Promise<File | undefined>((resolve) => {
							resolveRead = resolve as (file: File) => void;
						})
				)
			)
		);
		const slowOpen = editorSession.open({ levels: [fileLevel('slow', 'slow.dtx')] });
		expect(state().loading).toBe(true);

		const freshScene = {};
		EventBus.emit(EventType.EDITOR_LOADED, freshScene);
		expect(noteImports).toHaveLength(0);

		const slowText = chartText('Slow', ['#00011: 10000000']);
		resolveRead(new File([slowText], 'slow.dtx'));
		await slowOpen;
		EventBus.emit(EventType.EDITOR_LOADED, freshScene);

		// Exactly the slow chart's import went out — no rehydrated 'bas'.
		const expected = new DTXFile(slowText);
		await expected.parse();
		expect(noteImports).toHaveLength(1);
		expect(noteImports[0][0]).toEqual(expected.parseNotes());
		expect(state().ready).toBe(true);
	});

	it('rehydrates the committed chart when a replacement load fails after a remount', async () => {
		disconnect = editorSession.connect();
		const noteImports: unknown[][] = [];
		EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => {
			noteImports.push(args);
			applyImportToStores(
				args[0] as LaneMeasureNote[],
				args[1],
				args[2] as number | undefined
			);
		});
		const { level, dtx } = await parsedLevel('bas', chartText('Base', ['#00011: 01000000']));

		await editorSession.open({ levels: [level] });
		const scene = {};
		EventBus.emit(EventType.EDITOR_LOADED, scene);
		EventBus.emit(EventType.EDITOR_LOADED, scene);
		expect(state().ready).toBe(true);
		noteImports.length = 0;

		// Remount, then start a provider-backed replacement before the fresh
		// scene signals readiness. Its load failure must not leave that scene
		// blank while the stores still point at the committed chart.
		disconnect();
		disconnect = null;
		disconnect = editorSession.connect();
		let rejectRead: (error: Error) => void = () => {};
		setFileProvider(
			createProvider(
				{},
				vi.fn(
					() =>
						new Promise<File | undefined>((_resolve, reject) => {
							rejectRead = reject;
						})
				)
			)
		);
		const failedOpen = editorSession.open({ levels: [fileLevel('slow', 'slow.dtx')] });
		expect(state().loading).toBe(true);

		const freshScene = {};
		EventBus.emit(EventType.EDITOR_LOADED, freshScene);
		expect(noteImports).toHaveLength(0);

		rejectRead(new Error('read failed'));
		await expect(failedOpen).rejects.toThrow('read failed');

		expect(noteImports).toHaveLength(1);
		expect(noteImports[0]).toEqual([dtx.parseNotes(), dtx.parseBPMChanges()]);
		expect(state().current).toBe('bas');
		expect(state().ready).toBe(false);

		EventBus.emit(EventType.EDITOR_LOADED, freshScene);
		expect(state().ready).toBe(true);
	});

	it('clears isPreviewing on the last disconnect', () => {
		disconnect = editorSession.connect();
		store.isPreviewing.set(true);

		disconnect();
		disconnect = null;

		// The Preview scene died with the game; a retained true would leave
		// the next mount's transport claiming a live preview.
		expect(get(store.isPreviewing)).toBe(false);
	});

	describe('unsaved state and save', () => {
		const deferred = () => {
			let resolve!: () => void;
			let reject!: (error: Error) => void;
			const promise = new Promise<void>((res, rej) => {
				resolve = res;
				reject = rej;
			});
			return { promise, resolve, reject };
		};

		const makeTarget = (overrides: Partial<ChartSaveTarget> = {}): ChartSaveTarget => ({
			copyAddedSounds: vi.fn(async () => new Map()),
			writeChart: vi.fn(async () => {}),
			...overrides
		});

		// Connects and stands in for the Editor scene's NOTE_IMPORT listener so
		// imports reach the stores like the real scene's handleNoteImport does.
		// A save held past the test's end proves a remount is not blocked by
		// it; the hold is released and drained here so the module's save chain
		// never leaks into the next test.
		let releaseHeldWrite: (() => Promise<void>) | null = null;
		afterEach(async () => {
			if (releaseHeldWrite) await releaseHeldWrite();
			releaseHeldWrite = null;
		});

		const openChart = async (id: string, extra: string[] = []): Promise<ChartLevel> => {
			disconnect = editorSession.connect();
			EventBus.on(EventType.NOTE_IMPORT, applyImportToStores);
			// The loaded signal before the open makes the import dispatch (and
			// land in the stores) inside open; the one after acknowledges it.
			EventBus.emit(EventType.EDITOR_LOADED);
			const { level } = await parsedLevel(
				id,
				chartText(`${id} title`, extra),
				id.toUpperCase()
			);
			await editorSession.open({ levels: [level] });
			EventBus.emit(EventType.EDITOR_LOADED);
			return level;
		};

		it('a loaded chart starts clean and markUnsaved flags it unsaved', async () => {
			await openChart('bas');
			expect(state().hasUnsavedChanges).toBe(false);

			editorSession.markUnsaved();
			expect(state().hasUnsavedChanges).toBe(true);
		});

		it('reset starts clean', async () => {
			await openChart('bas');
			editorSession.markUnsaved();
			expect(state().hasUnsavedChanges).toBe(true);

			editorSession.reset();
			expect(state().hasUnsavedChanges).toBe(false);
		});

		it('playback through the editor scene transport leaves the chart unsaved-state untouched', async () => {
			await openChart('bas');
			expect(state().hasUnsavedChanges).toBe(false);

			// A minimal scene carrying the real Editor handlers, registered on
			// the bus exactly like Editor.create() registers them — the path
			// the editor's Play control (PreviewTab.handlePlay) drives.
			const editorScene = new Editor();
			editorScene['panelContainer'] = editorScene.add.container(0, 0);
			EventBus.on(EventType.START_PREVIEW, editorScene['handleStartPreview']);
			EventBus.on(EventType.STOP_PREVIEW, editorScene['handleStopPreview']);

			// PreviewTab.handlePlay: emit the transport event, move the store.
			const bpm = get(store.currentDtxFile)?.bpm ?? 120;
			EventBus.emit(EventType.START_PREVIEW, bpm);
			store.isPreviewing.set(true);
			expect(state().hasUnsavedChanges).toBe(false);

			EventBus.emit(EventType.STOP_PREVIEW);
			store.isPreviewing.set(false);
			expect(state().hasUnsavedChanges).toBe(false);
		});

		it('save without an open chart rejects', async () => {
			disconnect = editorSession.connect();
			editorSession.reset();

			await expect(editorSession.save(makeTarget())).rejects.toThrow('No chart is open');
		});

		it('save writes the edited fields, notes and sounds, and ends clean', async () => {
			const level = await openChart('bas', ['#WAV01: kick.wav', '#00011: 01000000']);
			const target = makeTarget();

			const dtx = get(store.currentDtxFile)!;
			dtx.title = 'Saved Title';
			editorSession.markUnsaved();

			await editorSession.save(target);

			expect(target.writeChart).toHaveBeenCalledTimes(1);
			const [fileName, text] = vi.mocked(target.writeChart).mock.calls[0];
			expect(fileName).toBe(level.fileName);
			expect(text).toContain('#TITLE: Saved Title');
			expect(text).toContain('#WAV01: kick.wav');
			expect(text).toContain('#00011: 01000000');
			expect(state().hasUnsavedChanges).toBe(false);
		});

		it('a failed save stays unsaved', async () => {
			await openChart('bas');
			editorSession.markUnsaved();
			const target = makeTarget({
				writeChart: vi.fn(async () => {
					throw new Error('disk full');
				})
			});

			await expect(editorSession.save(target)).rejects.toThrow('disk full');
			expect(state().hasUnsavedChanges).toBe(true);
		});

		it('save refuses charts with damaged bytes and writes nothing', async () => {
			await openChart('bas');
			get(store.currentDtxFile)!.hasDamagedBytes = true;
			editorSession.markUnsaved();
			const target = makeTarget();

			await expect(editorSession.save(target)).rejects.toThrow(/unreadable|damaged/i);
			expect(target.copyAddedSounds).not.toHaveBeenCalled();
			expect(target.writeChart).not.toHaveBeenCalled();
			expect(state().hasUnsavedChanges).toBe(true);
		});

		it('save refuses while the chart import has not reached the editor, and keeps its notes once it does', async () => {
			disconnect = editorSession.connect();
			EventBus.on(EventType.NOTE_IMPORT, applyImportToStores);
			// No EDITOR_LOADED yet: the initial import stays queued, the stores
			// hold no notes, and a save now would write that empty map over the
			// file — erasing the chart's notes on disk.
			const { level } = await parsedLevel('bas', chartText('Base', ['#00011: 01000000']));
			await editorSession.open({ levels: [level] });
			expect(state().ready).toBe(false);

			const target = makeTarget();
			await expect(editorSession.save(target)).rejects.toThrow(/loading|still/i);
			expect(target.copyAddedSounds).not.toHaveBeenCalled();
			expect(target.writeChart).not.toHaveBeenCalled();

			// The import lands and is acknowledged: the same chart saves normally
			// and the delivered note is what reaches the file.
			EventBus.emit(EventType.EDITOR_LOADED);
			EventBus.emit(EventType.EDITOR_LOADED);
			expect(state().ready).toBe(true);
			await editorSession.save(target);
			expect(vi.mocked(target.writeChart)).toHaveBeenCalledTimes(1);
			expect(vi.mocked(target.writeChart).mock.calls[0][1]).toContain('#00011: 01000000');
			expect(state().hasUnsavedChanges).toBe(false);
		});

		it('a legitimately empty chart saves once its import is ready', async () => {
			const level = await openChart('bas');
			const target = makeTarget();

			await editorSession.save(target);

			expect(vi.mocked(target.writeChart)).toHaveBeenCalledTimes(1);
			expect(vi.mocked(target.writeChart).mock.calls[0][0]).toBe(level.fileName);
		});

		it('save refuses while a difficulty-switch import is still in flight', async () => {
			disconnect = editorSession.connect();
			EventBus.on(EventType.NOTE_IMPORT, applyImportToStores);
			const { level: one } = await parsedLevel(
				'one',
				chartText('One', ['#00011: 01000000']),
				'ONE'
			);
			const { level: two } = await parsedLevel(
				'two',
				chartText('Two', ['#00021: 0200']),
				'TWO'
			);
			EventBus.emit(EventType.EDITOR_LOADED);
			await editorSession.open({ levels: [one, two] });
			EventBus.emit(EventType.EDITOR_LOADED);
			expect(state().ready).toBe(true);

			// The switch's import goes out but is never acknowledged: until the
			// scene accepts it, the save must not trust the store's notes.
			await editorSession.switchDifficulty('two');
			expect(state().ready).toBe(false);

			const target = makeTarget();
			await expect(editorSession.save(target)).rejects.toThrow(/loading|still/i);
			expect(target.writeChart).not.toHaveBeenCalled();

			EventBus.emit(EventType.EDITOR_LOADED);
			await editorSession.save(target);
			expect(vi.mocked(target.writeChart).mock.calls[0][1]).toContain('#00021: 0200');
		});

		it('save copies added sounds first, writes renamed names and renames the live chip', async () => {
			await openChart('bas');
			const addedFile = new File(['kick-bytes'], 'kick.wav');
			const chip = new SoundChip('Kick', 1, 100, 0, 'kick.wav', addedFile);
			chip.path = 'kick.wav';
			store.currentSoundChip.set([chip]);
			editorSession.markUnsaved();

			const order: string[] = [];
			const target = makeTarget({
				copyAddedSounds: vi.fn(async (added: SoundChip[]) => {
					order.push('copy');
					expect(added).toHaveLength(1);
					expect(added[0].file).toBe(addedFile);
					return new Map([[added[0], 'kick_2.wav']]);
				}),
				writeChart: vi.fn(async () => {
					order.push('write');
				})
			});

			await editorSession.save(target);

			expect(order).toEqual(['copy', 'write']);
			expect(vi.mocked(target.writeChart).mock.calls[0][1]).toContain('#WAV01: kick_2.wav');
			const live = get(store.currentSoundChip).find((c) => c.id === 1)!;
			expect(live.fileName).toBe('kick_2.wav');
			expect(live.path).toBe('kick_2.wav');
		});

		// C6: duplicate #WAV definitions are separate chips; each occurrence's
		// copy rename lands on its own line, keyed by the chip object.
		it('renames duplicate definitions of one id independently', async () => {
			await openChart('bas', ['#WAV01: a.wav', '#WAV01: b.wav']);
			const chips = get(store.currentSoundChip);
			expect(chips).toHaveLength(2);
			chips[0].file = new File(['aaa'], 'a.wav');
			chips[1].file = new File(['bbb'], 'b.wav');
			editorSession.markUnsaved();

			const target = makeTarget({
				copyAddedSounds: vi.fn(
					async (added: SoundChip[]) =>
						new Map([
							[added[0], 'a_2.wav'],
							[added[1], 'b_2.wav']
						])
				)
			});

			await editorSession.save(target);

			const text = vi.mocked(target.writeChart).mock.calls[0][1];
			expect(text).toContain('#WAV01: a_2.wav');
			expect(text).toContain('#WAV01: b_2.wav');
			const live = get(store.currentSoundChip);
			expect(live[0].fileName).toBe('a_2.wav');
			expect(live[1].fileName).toBe('b_2.wav');
		});

		// I7: a `;` starts a comment on a DTX line, so an authored value
		// carrying one would come back truncated and drift on every save.
		it('refuses a save whose title contains ";" and writes nothing', async () => {
			await openChart('bas');
			get(store.currentDtxFile)!.title = 'Steins;Gate';
			editorSession.markUnsaved();

			const target = makeTarget();

			await expect(editorSession.save(target)).rejects.toThrow(/;/);
			expect(vi.mocked(target.copyAddedSounds)).not.toHaveBeenCalled();
			expect(vi.mocked(target.writeChart)).not.toHaveBeenCalled();
		});

		it('refuses a save whose picked sound file name contains ";"', async () => {
			await openChart('bas', ['#WAV01: kick.wav']);
			const chip = get(store.currentSoundChip)[0]!;
			chip.file = new File(['x'], 'kick;alt.wav');
			chip.fileName = 'kick;alt.wav';
			editorSession.markUnsaved();

			const target = makeTarget();

			await expect(editorSession.save(target)).rejects.toThrow(/;/);
			expect(vi.mocked(target.copyAddedSounds)).not.toHaveBeenCalled();
			expect(vi.mocked(target.writeChart)).not.toHaveBeenCalled();
		});

		// I2: the exact-position check must run before any target write — an
		// impossible note plus an added sound copies nothing.
		it('refuses a save whose notes fit no pattern before copying sounds', async () => {
			await openChart('bas', ['#WAV01: kick.wav']);
			store.editorNotes.set({
				'11': [new LaneMeasureNote(1, '11', [{ noteID: '11', position: 1 / 1000 }])]
			});
			const chip = get(store.currentSoundChip)[0]!;
			chip.file = new File(['x'], 'kick.wav');
			editorSession.markUnsaved();

			const target = makeTarget();

			await expect(editorSession.save(target)).rejects.toThrow(/measure 1 lane 11/);
			expect(vi.mocked(target.copyAddedSounds)).not.toHaveBeenCalled();
			expect(vi.mocked(target.writeChart)).not.toHaveBeenCalled();
		});

		// I1: the sound directory comes from the chart SNAPSHOT the save
		// started from, not from the live store the target could re-read.
		it('passes the snapshot #PATH_WAV folder to copyAddedSounds', async () => {
			const level = await openChart('bas', ['#PATH_WAV: samples']);
			const target = makeTarget();

			await editorSession.save(target);

			expect(vi.mocked(target.copyAddedSounds)).toHaveBeenCalledWith(
				expect.anything(),
				level.fileName,
				'samples'
			);
		});

		it('save passes the open level fileName to copyAddedSounds', async () => {
			// R29: the copy destination derives from the chart file's folder —
			// the directory part of the level's fileName — so the target must
			// receive the OPEN LEVEL's fileName, subfolder included, not just a
			// basename.
			const level = await openChart('subfolder/ext');
			const addedFile = new File(['kick-bytes'], 'kick.wav');
			const chip = new SoundChip('Kick', 1, 100, 0, 'kick.wav', addedFile);
			chip.path = 'kick.wav';
			store.currentSoundChip.set([chip]);
			editorSession.markUnsaved();
			const target = makeTarget();

			await editorSession.save(target);

			expect(target.copyAddedSounds).toHaveBeenCalledTimes(1);
			const [added, fileName] = vi.mocked(target.copyAddedSounds).mock.calls[0];
			expect(fileName).toBe(level.fileName);
			expect(fileName).toBe('subfolder/ext.dtx');
			expect(added).toHaveLength(1);
			expect(added[0].file).toBe(addedFile);
			expect(target.writeChart).toHaveBeenCalledWith(level.fileName, expect.any(String));
		});

		it('a rename is not applied when the live sound no longer has the copied file', async () => {
			await openChart('bas');
			const copiedFile = new File(['copied'], 'kick.wav');
			const replacedFile = new File(['replaced'], 'mine.wav');
			const chip = new SoundChip('Kick', 1, 100, 0, 'kick.wav', copiedFile);
			chip.path = 'kick.wav';
			store.currentSoundChip.set([chip]);
			editorSession.markUnsaved();

			let releaseCopy: () => void = () => {};
			const copyGate = new Promise<void>((resolve) => (releaseCopy = resolve));
			const target = makeTarget({
				copyAddedSounds: vi.fn(async (added: SoundChip[]) => {
					// The user swaps the sound's file while the copy is in flight.
					const live = get(store.currentSoundChip)[0];
					const swapped = new SoundChip(
						live.label,
						live.id,
						live.volume,
						live.pan,
						'mine.wav',
						replacedFile
					);
					swapped.path = 'mine.wav';
					store.currentSoundChip.set([swapped]);
					releaseCopy();
					await copyGate;
					// A real target keys the rename by the chip it copied — the
					// snapshot's original file — never by the swapped live chip.
					return new Map([[added[0], 'kick_2.wav']]);
				})
			});

			await editorSession.save(target);

			expect(vi.mocked(target.writeChart).mock.calls[0][1]).toContain('#WAV01: kick_2.wav');
			expect(get(store.currentSoundChip)[0].fileName).toBe('mine.wav');
			expect(get(store.currentSoundChip)[0].path).toBe('mine.wav');
		});

		it('an edit made during a save is not in the written text and keeps the chart unsaved', async () => {
			await openChart('bas');
			const dtx = get(store.currentDtxFile)!;
			dtx.title = 'First';
			editorSession.markUnsaved();

			const heldWrite = deferred();
			const writes: string[] = [];
			const target = makeTarget({
				writeChart: vi.fn(async (_fileName: string, text: string) => {
					writes.push(text);
					await heldWrite.promise;
				})
			});
			const saving = editorSession.save(target);
			// Registered before any assertion: a mid-body failure must still
			// release the held write and drain the save chain.
			releaseHeldWrite = async () => {
				heldWrite.resolve();
				await saving;
			};

			// The write is held; the user edits meanwhile.
			dtx.title = 'Second';
			editorSession.markUnsaved();

			heldWrite.resolve();
			await saving;

			expect(writes[0]).toContain('#TITLE: First');
			expect(writes[0]).not.toContain('#TITLE: Second');
			expect(get(store.currentDtxFile)?.title).toBe('Second');
			expect(state().hasUnsavedChanges).toBe(true);
		});

		it('a note edit landing during a held save does not change the written text', async () => {
			await openChart('bas', ['#00011: 01000000']);
			editorSession.markUnsaved();

			const heldCopy = deferred();
			const target = makeTarget({
				copyAddedSounds: vi.fn(async () => {
					// The editor mutates the store's note objects in place
					// (addNote/removeNote on the shared LaneMeasureNote groups),
					// so this edit lands while the save's copy step is in flight.
					const notes = get(store.editorNotes);
					const lane = Object.keys(notes)[0];
					notes[lane][0].removeNote(notes[lane][0].notes[0].position);
					// The real edit path reports itself, like any note edit.
					editorSession.markUnsaved();
					await heldCopy.promise;
					return new Map();
				})
			});
			const saving = editorSession.save(target);
			// Registered before any assertion: a mid-body failure must still
			// release the held copy and drain the save chain.
			releaseHeldWrite = async () => {
				heldCopy.resolve();
				await saving;
			};
			heldCopy.resolve();
			await saving;

			// The written text uses the snapshot taken at the start: the note
			// the user removed afterwards is still in the file, and stays
			// unsaved in the editor.
			expect(vi.mocked(target.writeChart).mock.calls[0][1]).toContain('#00011: 01000000');
			expect(state().hasUnsavedChanges).toBe(true);
		});

		it('a Save pressed during a save runs once more right after it and the file ends with the newest version', async () => {
			await openChart('bas');
			const dtx = get(store.currentDtxFile)!;
			dtx.title = 'First';
			editorSession.markUnsaved();

			const heldWrite = deferred();
			const firstWriteEntered = deferred();
			const writes: string[] = [];
			const target = makeTarget({
				writeChart: vi.fn(async (_fileName: string, text: string) => {
					writes.push(text);
					if (writes.length === 1) {
						firstWriteEntered.resolve();
						await heldWrite.promise;
					}
				})
			});
			const firstSave = editorSession.save(target);
			let secondSave: Promise<void> | undefined;
			// Registered before any assertion: a mid-body failure must still
			// release the held write and drain the save chain.
			releaseHeldWrite = async () => {
				heldWrite.resolve();
				await firstSave;
				if (secondSave) await secondSave;
			};

			// The second edit and the second Save land only once the first
			// write is genuinely entered and held.
			await firstWriteEntered.promise;
			dtx.title = 'Second';
			editorSession.markUnsaved();
			expect(state().hasUnsavedChanges).toBe(true);
			secondSave = editorSession.save(target);

			heldWrite.resolve();
			await Promise.all([firstSave, secondSave]);

			expect(writes).toHaveLength(2);
			expect(writes[0]).toContain('#TITLE: First');
			expect(writes[0]).not.toContain('#TITLE: Second');
			expect(writes[1]).toContain('#TITLE: Second');
			// The live edits are kept in the editor, and the second save — whose
			// snapshot already carried them — leaves the chart saved.
			expect(get(store.currentDtxFile)?.title).toBe('Second');
			expect(state().hasUnsavedChanges).toBe(false);
		});

		it('a save finishing after a difficulty switch marks only the chart it started for', async () => {
			disconnect = editorSession.connect();
			EventBus.on(EventType.NOTE_IMPORT, applyImportToStores);
			const { level: one } = await parsedLevel('one', chartText('One'), 'ONE');
			const { level: two } = await parsedLevel('two', chartText('Two'), 'TWO');
			EventBus.emit(EventType.EDITOR_LOADED);
			await editorSession.open({ levels: [one, two] });
			EventBus.emit(EventType.EDITOR_LOADED);
			get(store.currentDtxFile)!.title = 'Edited One';
			editorSession.markUnsaved();

			const heldWrite = deferred();
			const target = makeTarget({
				writeChart: vi.fn(async (_fileName: string, text: string) => {
					expect(text).toContain('#TITLE: Edited One');
					await heldWrite.promise;
				})
			});
			const saving = editorSession.save(target);
			// Registered before any assertion: a mid-body failure must still
			// release the held write and drain the save chain.
			releaseHeldWrite = async () => {
				heldWrite.resolve();
				await saving;
			};

			// The user switches to the other difficulty and edits it while the
			// first save is held.
			await editorSession.switchDifficulty('two');
			get(store.currentDtxFile)!.title = 'Edited Two';
			editorSession.markUnsaved();
			expect(state().hasUnsavedChanges).toBe(true);

			heldWrite.resolve();
			await saving;

			// The completion belongs to the first chart: the second chart's
			// edits stay unsaved, and the first chart's stored copy is refreshed
			// from the written text although it is no longer the active chart.
			expect(state().hasUnsavedChanges).toBe(true);
			expect(one.dtx?.title).toBe('Edited One');
			expect(two.dtx?.title).toBe('Two');
		});

		it('a save finishing after a disconnect still saves the still-active chart', async () => {
			await openChart('bas');
			get(store.currentDtxFile)!.title = 'Edited';
			editorSession.markUnsaved();

			const heldWrite = deferred();
			const target = makeTarget({
				writeChart: vi.fn(async () => {
					await heldWrite.promise;
				})
			});
			const saving = editorSession.save(target);
			// Registered before any assertion: a mid-body failure must still
			// release the held write and drain the save chain.
			releaseHeldWrite = async () => {
				heldWrite.resolve();
				await saving;
			};

			// A remount tears the last connection down while the write is held;
			// the same chart stays in the stores and must still end saved.
			disconnect?.();
			disconnect = null;

			heldWrite.resolve();
			await saving;

			expect(vi.mocked(target.writeChart)).toHaveBeenCalledTimes(1);
			expect(state().hasUnsavedChanges).toBe(false);
		});

		it('a save finishing after a failed open still saves the still-active chart', async () => {
			await openChart('bas');
			get(store.currentDtxFile)!.title = 'Edited';
			editorSession.markUnsaved();

			const heldWrite = deferred();
			const target = makeTarget({
				writeChart: vi.fn(async () => {
					await heldWrite.promise;
				})
			});
			const saving = editorSession.save(target);
			// Registered before any assertion: a mid-body failure must still
			// release the held write and drain the save chain.
			releaseHeldWrite = async () => {
				heldWrite.resolve();
				await saving;
			};

			// A replacement open fails while the write is held: the load
			// sequence moves on, the same chart stays in the stores.
			setFileProvider(createProvider());
			let openError: unknown = null;
			try {
				await editorSession.open({ levels: [fileLevel('new', 'new.dtx')] });
			} catch (error) {
				openError = error;
			}

			heldWrite.resolve();
			await saving;

			expect((openError as Error)?.message).toBe('Could not read new.dtx');
			expect(state().hasUnsavedChanges).toBe(false);
		});

		it('a remount during a held save applies the written text and starts clean', async () => {
			disconnect = editorSession.connect();
			EventBus.on(EventType.NOTE_IMPORT, applyImportToStores);
			EventBus.emit(EventType.EDITOR_LOADED);
			const { level } = await parsedLevel('one', chartText('One'), 'ONE');
			await editorSession.open({ levels: [level] });
			EventBus.emit(EventType.EDITOR_LOADED);
			get(store.currentDtxFile)!.title = 'Edited One';
			editorSession.markUnsaved();

			const draft = get(store.currentDtxFile)!;
			const heldWrite = deferred();
			const target = makeTarget({
				writeChart: vi.fn(async (_fileName: string, text: string) => {
					expect(text).toContain('#TITLE: Edited One');
					await heldWrite.promise;
				})
			});
			const saving = editorSession.save(target);
			// Registered before any assertion: a mid-body failure must still
			// release the held write and drain the save chain.
			releaseHeldWrite = async () => {
				heldWrite.resolve();
				await saving;
			};

			// A fresh Editor instance (remount) asks for the committed chart
			// while the save holds the newer version back: the re-apply must
			// wait for the save instead of applying the older stored copy.
			EventBus.emit(EventType.EDITOR_LOADED, {});
			const reappliedDuringSave = get(store.currentDtxFile) !== draft;

			heldWrite.resolve();
			await saving;

			// The re-applied working chart is the saved version: exactly the
			// text that was written, and clean.
			expect(reappliedDuringSave).toBe(false);
			const applied = get(store.currentDtxFile)!;
			expect(applied).not.toBe(draft);
			expect(applied.title).toBe('Edited One');
			expect(applied.sourceText).toBe(vi.mocked(target.writeChart).mock.calls[0][1]);
			expect(state().hasUnsavedChanges).toBe(false);
		});

		it('a remount during a failed held save waits for it, then re-applies the edited draft unsaved', async () => {
			disconnect = editorSession.connect();
			EventBus.on(EventType.NOTE_IMPORT, applyImportToStores);
			EventBus.emit(EventType.EDITOR_LOADED);
			const { level } = await parsedLevel('one', chartText('One'), 'ONE');
			await editorSession.open({ levels: [level] });
			EventBus.emit(EventType.EDITOR_LOADED);
			get(store.currentDtxFile)!.title = 'Edited One';
			editorSession.markUnsaved();

			const draft = get(store.currentDtxFile)!;
			const heldWrite = deferred();
			const target = makeTarget({
				writeChart: vi.fn(async () => {
					await heldWrite.promise;
					throw new Error('disk full');
				})
			});
			const saving = editorSession.save(target);
			// Registered before any assertion: a mid-body failure must still
			// release the held write and drain the save chain (the save rejects
			// in the green path, so the re-await is guarded).
			releaseHeldWrite = async () => {
				heldWrite.resolve();
				await saving.catch(() => {});
			};

			// The remount's re-apply waits for the in-flight save instead of
			// applying the stored copy underneath it.
			EventBus.emit(EventType.EDITOR_LOADED, {});
			const reappliedDuringSave = get(store.currentDtxFile) !== draft;

			heldWrite.resolve();
			await expect(saving).rejects.toThrow('disk full');

			// The failed save does not block the re-apply, and the chart is
			// still the one being edited: the DRAFT (Edited One) is what the
			// fresh editor gets, still unsaved — the user's work is not
			// silently replaced by the stale stored copy (narrows R16).
			expect(reappliedDuringSave).toBe(false);
			expect(get(store.currentDtxFile)).not.toBe(draft);
			expect(get(store.currentDtxFile)?.title).toBe('Edited One');
			expect(state().hasUnsavedChanges).toBe(true);
		});

		// I3: store-only edits — the live note map and the live chips — must
		// survive a failed held save's draft re-apply; re-parsing the draft's
		// source lines would throw the note and sound work away.
		it('a remount during a failed held save keeps the note and sound edits made in the stores', async () => {
			disconnect = editorSession.connect();
			EventBus.on(EventType.NOTE_IMPORT, applyImportToStores);
			EventBus.emit(EventType.EDITOR_LOADED);
			const { level } = await parsedLevel('one', chartText('One'), 'ONE');
			await editorSession.open({ levels: [level] });
			EventBus.emit(EventType.EDITOR_LOADED);

			const heldWrite = deferred();
			const target = makeTarget({
				writeChart: vi.fn(async () => {
					await heldWrite.promise;
					throw new Error('disk full');
				})
			});
			const saving = editorSession.save(target);
			releaseHeldWrite = async () => {
				heldWrite.resolve();
				await saving.catch(() => {});
			};

			// The remount's re-apply waits behind the failing save.
			EventBus.emit(EventType.EDITOR_LOADED, {});

			// Store-only edits made while the wait runs: a note the draft's
			// source lines never saw, and a sound added in the Sound tab.
			const noteEdit = new LaneMeasureNote(0, '11', [{ noteID: '01', position: 0 }], 1);
			store.editorNotes.set({ ...get(store.editorNotes), '11': [noteEdit] });
			editorSession.markUnsaved();
			const addedChip = new SoundChip('Added', 2, 100, 0, 'added.wav');
			store.currentSoundChip.set([...get(store.currentSoundChip), addedChip]);
			editorSession.markUnsaved();

			heldWrite.resolve();
			await expect(saving).rejects.toThrow('disk full');

			// The draft re-apply carried the store-only edits along: the fresh
			// import delivered the live note map, the live chips are still in
			// the store, and the chart reads unsaved.
			expect(get(store.editorNotes)['11']).toHaveLength(1);
			expect(get(store.currentSoundChip).some((chip) => chip.fileName === 'added.wav')).toBe(
				true
			);
			expect(state().hasUnsavedChanges).toBe(true);
		});

		it('a remount during a failed held save keeps edits made during the wait', async () => {
			disconnect = editorSession.connect();
			EventBus.on(EventType.NOTE_IMPORT, applyImportToStores);
			EventBus.emit(EventType.EDITOR_LOADED);
			const { level } = await parsedLevel('one', chartText('One'), 'ONE');
			await editorSession.open({ levels: [level] });
			EventBus.emit(EventType.EDITOR_LOADED);
			get(store.currentDtxFile)!.title = 'Edited One';
			editorSession.markUnsaved();

			const heldWrite = deferred();
			const target = makeTarget({
				writeChart: vi.fn(async () => {
					await heldWrite.promise;
					throw new Error('disk full');
				})
			});
			const saving = editorSession.save(target);
			releaseHeldWrite = async () => {
				heldWrite.resolve();
				await saving.catch(() => {});
			};

			EventBus.emit(EventType.EDITOR_LOADED, {});

			// A newer edit made while the re-apply waits stays on top.
			get(store.currentDtxFile)!.title = 'Edited Twice';
			editorSession.markUnsaved();

			heldWrite.resolve();
			await expect(saving).rejects.toThrow('disk full');

			expect(get(store.currentDtxFile)?.title).toBe('Edited Twice');
			expect(state().hasUnsavedChanges).toBe(true);
		});

		it('a remount of a different chart during a held save applies immediately and is not dropped', async () => {
			disconnect = editorSession.connect();
			EventBus.on(EventType.NOTE_IMPORT, applyImportToStores);
			const { level: one } = await parsedLevel('one', chartText('One'), 'ONE');
			const { level: two } = await parsedLevel('two', chartText('Two'), 'TWO');
			EventBus.emit(EventType.EDITOR_LOADED);
			await editorSession.open({ levels: [one, two] });
			EventBus.emit(EventType.EDITOR_LOADED);
			get(store.currentDtxFile)!.title = 'Edited One';
			editorSession.markUnsaved();

			const draft = get(store.currentDtxFile)!;
			const heldWrite = deferred();
			const target = makeTarget({
				writeChart: vi.fn(async (_fileName: string, text: string) => {
					expect(text).toContain('#TITLE: Edited One');
					await heldWrite.promise;
				})
			});
			const saving = editorSession.save(target);
			releaseHeldWrite = async () => {
				heldWrite.resolve();
				await saving;
			};

			// Remount of the chart being saved: the re-apply defers, the fresh
			// scene stays empty while the save holds the newer version back.
			EventBus.emit(EventType.EDITOR_LOADED, {});
			expect(get(store.currentDtxFile)).toBe(draft);

			// Switch to the other chart and remount IT while the first chart's
			// save is still held: this remount belongs to a chart the save does
			// not cover, so it applies immediately — it must not be swallowed by
			// the pending deferral for the other chart.
			await editorSession.switchDifficulty('two');
			const twoDraft = get(store.currentDtxFile)!;
			EventBus.emit(EventType.EDITOR_LOADED, {});
			const applied = get(store.currentDtxFile)!;
			expect(applied).not.toBe(twoDraft);
			expect(applied.title).toBe('Two');
			expect(get(store.currentDifficulty)).toBe('TWO');

			heldWrite.resolve();
			await saving;

			// The settle refreshed only the first chart's stored copy and
			// touched nothing live.
			expect(one.dtx?.title).toBe('Edited One');
			expect(two.dtx?.title).toBe('Two');
			expect(get(store.currentDtxFile)).toBe(applied);
			expect(state().hasUnsavedChanges).toBe(false);
		});

		it('repeated remounts while deferred produce exactly one re-apply with the written text', async () => {
			await openChart('bas');
			get(store.currentDtxFile)!.title = 'Edited';
			editorSession.markUnsaved();

			const draft = get(store.currentDtxFile)!;
			const heldWrite = deferred();
			const target = makeTarget({
				writeChart: vi.fn(async (_fileName: string, text: string) => {
					expect(text).toContain('#TITLE: Edited');
					await heldWrite.promise;
				})
			});
			const saving = editorSession.save(target);
			releaseHeldWrite = async () => {
				heldWrite.resolve();
				await saving;
			};

			// Every remount while deferred keeps its need: the pending waiter
			// covers them, so exactly one re-apply runs after settle.
			const imports = vi.fn();
			EventBus.on(EventType.NOTE_IMPORT, imports);
			EventBus.emit(EventType.EDITOR_LOADED, {});
			EventBus.emit(EventType.EDITOR_LOADED, {});
			expect(get(store.currentDtxFile)).toBe(draft);

			heldWrite.resolve();
			await saving;

			expect(imports).toHaveBeenCalledTimes(1);
			const applied = get(store.currentDtxFile)!;
			expect(applied).not.toBe(draft);
			expect(applied.title).toBe('Edited');
			expect(applied.sourceText).toBe(vi.mocked(target.writeChart).mock.calls[0][1]);
			expect(state().hasUnsavedChanges).toBe(false);
		});

		it('a remount of a different chart never waits on a foreign save', async () => {
			disconnect = editorSession.connect();
			EventBus.on(EventType.NOTE_IMPORT, applyImportToStores);
			const { level: one } = await parsedLevel('one', chartText('One'), 'ONE');
			const { level: two } = await parsedLevel('two', chartText('Two'), 'TWO');
			EventBus.emit(EventType.EDITOR_LOADED);
			await editorSession.open({ levels: [one, two] });
			EventBus.emit(EventType.EDITOR_LOADED);
			get(store.currentDtxFile)!.title = 'Edited One';
			editorSession.markUnsaved();

			const heldWrite = deferred();
			const target = makeTarget({
				writeChart: vi.fn(async () => {
					await heldWrite.promise;
				})
			});
			const saving = editorSession.save(target);
			releaseHeldWrite = async () => {
				heldWrite.resolve();
				await saving;
			};

			await editorSession.switchDifficulty('two');
			// The scene acknowledges the switch's import before the fresh
			// instance arrives, like the real lifecycle does.
			EventBus.emit(EventType.EDITOR_LOADED);
			const twoDraft = get(store.currentDtxFile)!;

			// The first chart's write is held from here on: the remount of the
			// now-active chart must complete without it — synchronously, from
			// this chart's own stored copy.
			EventBus.emit(EventType.EDITOR_LOADED, {});
			expect(get(store.currentDtxFile)).not.toBe(twoDraft);
			expect(get(store.currentDtxFile)?.title).toBe('Two');
			expect(get(store.currentDifficulty)).toBe('TWO');
			expect(vi.mocked(target.writeChart)).toHaveBeenCalledTimes(1);
		});

		it('a remount of a same-id chart is not swallowed by another chart stale deferral', async () => {
			disconnect = editorSession.connect();
			EventBus.on(EventType.NOTE_IMPORT, applyImportToStores);
			// Two DIFFERENT charts (separate level lists) whose level id repeats.
			const { level: levelA } = await parsedLevel('shared', chartText('A Title'), 'A');
			EventBus.emit(EventType.EDITOR_LOADED);
			await editorSession.open({ levels: [levelA] });
			EventBus.emit(EventType.EDITOR_LOADED);
			get(store.currentDtxFile)!.title = 'Edited A';
			editorSession.markUnsaved();

			const draftA = get(store.currentDtxFile)!;
			const heldWriteA = deferred();
			const targetA = makeTarget({
				writeChart: vi.fn(async (_fileName: string, text: string) => {
					expect(text).toContain('#TITLE: Edited A');
					await heldWriteA.promise;
				})
			});
			const savingA = editorSession.save(targetA);
			// Registered before any assertion: a mid-body failure must still
			// release the held writes and drain the save chain.
			releaseHeldWrite = async () => {
				heldWriteA.resolve();
				await savingA;
			};

			// Chart A's remount defers behind its own held save.
			EventBus.emit(EventType.EDITOR_LOADED, {});
			expect(get(store.currentDtxFile)).toBe(draftA);

			// A different chart reusing the same level id opens meanwhile.
			const { level: levelB } = await parsedLevel('shared', chartText('B Title'), 'B');
			await editorSession.open({ levels: [levelB] });
			EventBus.emit(EventType.EDITOR_LOADED);

			// A save for chart B is queued, and it STARTS (held) as soon as A
			// settles — before A's stale waiter has finished.
			const heldWriteB = deferred();
			const writeBEntered = deferred();
			const targetB = makeTarget({
				writeChart: vi.fn(async (_fileName: string, text: string) => {
					expect(text).toContain('#TITLE: B Title');
					writeBEntered.resolve();
					await heldWriteB.promise;
				})
			});
			const savingB = editorSession.save(targetB);
			// Both holds are live now: the teardown covers them together.
			releaseHeldWrite = async () => {
				heldWriteA.resolve();
				heldWriteB.resolve();
				await savingA;
				await savingB;
			};

			heldWriteA.resolve();
			await writeBEntered.promise;

			// Chart B's remount: A's stale deferral for the same level id must
			// not swallow it — the running save is B's OWN, so the re-apply
			// waits for that save and then applies B's stored copy.
			EventBus.emit(EventType.EDITOR_LOADED, {});
			const draftB = get(store.currentDtxFile)!;

			heldWriteB.resolve();
			await savingB;

			const applied = get(store.currentDtxFile)!;
			expect(applied).not.toBe(draftB);
			expect(applied.title).toBe('B Title');
			expect(state().hasUnsavedChanges).toBe(false);
		});

		it('an edit saved during the deferred window: the re-apply shows the follow-up on disk', async () => {
			await openChart('bas');
			const dtx = get(store.currentDtxFile)!;
			dtx.title = 'First';
			editorSession.markUnsaved();

			const draft = get(store.currentDtxFile)!;
			const heldFirstWrite = deferred();
			const heldFollowUpWrite = deferred();
			const followUpWriteEntered = deferred();
			const writes: string[] = [];
			const target = makeTarget({
				writeChart: vi.fn(async (_fileName: string, text: string) => {
					writes.push(text);
					if (writes.length === 1) {
						await heldFirstWrite.promise;
					} else {
						followUpWriteEntered.resolve();
						await heldFollowUpWrite.promise;
					}
				})
			});
			const firstSave = editorSession.save(target);
			let followUpSave: Promise<void> | undefined;
			// Registered before any assertion: a mid-body failure must still
			// release both held writes and drain the save chain.
			releaseHeldWrite = async () => {
				heldFirstWrite.resolve();
				heldFollowUpWrite.resolve();
				await firstSave;
				if (followUpSave) await followUpSave;
			};

			// The remount defers behind the running save.
			EventBus.emit(EventType.EDITOR_LOADED, {});
			expect(get(store.currentDtxFile)).toBe(draft);

			// The user edits the chart in the deferred window and presses Save:
			// the follow-up queues, and once the first write releases it starts
			// and holds its own write.
			dtx.title = 'Second';
			editorSession.markUnsaved();
			followUpSave = editorSession.save(target);

			heldFirstWrite.resolve();
			await followUpWriteEntered.promise;

			// The same-chart follow-up is running and held: the re-apply must
			// wait for it, not reset the editor to the first save's text while
			// the file is about to hold the follow-up's version.
			expect(get(store.currentDtxFile)).toBe(draft);
			expect(state().hasUnsavedChanges).toBe(true);

			heldFollowUpWrite.resolve();
			await Promise.all([firstSave, followUpSave]);

			// The re-applied working chart is exactly what the file now holds:
			// the follow-up's written text — edit included — and clean.
			const applied = get(store.currentDtxFile)!;
			expect(applied).not.toBe(draft);
			expect(applied.title).toBe('Second');
			expect(applied.sourceText).toBe(writes[1]);
			expect(state().hasUnsavedChanges).toBe(false);
		});

		it('a remount arriving from inside copyAddedSounds waits for the running save', async () => {
			await openChart('bas');
			const dtx = get(store.currentDtxFile)!;
			dtx.title = 'Edited';
			editorSession.markUnsaved();

			const draft = get(store.currentDtxFile)!;
			const heldWrite = deferred();
			const target = makeTarget({
				copyAddedSounds: vi.fn(async () => {
					// A remount arriving synchronously from inside the target
					// must already see the running request and wait for it.
					EventBus.emit(EventType.EDITOR_LOADED, {});
					return new Map();
				}),
				writeChart: vi.fn(async (_fileName: string, text: string) => {
					await heldWrite.promise;
				})
			});
			const saving = editorSession.save(target);
			// Registered before any assertion: a mid-body failure must still
			// release the held write and drain the save chain.
			releaseHeldWrite = async () => {
				heldWrite.resolve();
				await saving;
			};

			// The fresh scene stays empty while the save holds the newer
			// version back: the re-apply waits for the save.
			expect(get(store.currentDtxFile)).toBe(draft);
			expect(state().hasUnsavedChanges).toBe(true);

			heldWrite.resolve();
			await saving;

			// The applied working chart is exactly the written text, and clean.
			const applied = get(store.currentDtxFile)!;
			expect(applied).not.toBe(draft);
			expect(applied.title).toBe('Edited');
			expect(applied.sourceText).toBe(vi.mocked(target.writeChart).mock.calls[0][1]);
			expect(state().hasUnsavedChanges).toBe(false);
		});

		it('a stale remount waiter does not overwrite live edits made after later applies', async () => {
			disconnect = editorSession.connect();
			EventBus.on(EventType.NOTE_IMPORT, applyImportToStores);
			const { level: one } = await parsedLevel('one', chartText('One'), 'ONE');
			const { level: two } = await parsedLevel('two', chartText('Two'), 'TWO');
			EventBus.emit(EventType.EDITOR_LOADED);
			await editorSession.open({ levels: [one, two] });
			EventBus.emit(EventType.EDITOR_LOADED);
			get(store.currentDtxFile)!.title = 'Edited One';
			editorSession.markUnsaved();

			const draftOne = get(store.currentDtxFile)!;
			const heldWriteOne = deferred();
			const targetOne = makeTarget({
				writeChart: vi.fn(async (_fileName: string, text: string) => {
					expect(text).toContain('#TITLE: Edited One');
					await heldWriteOne.promise;
				})
			});
			const savingOne = editorSession.save(targetOne);
			// Registered before any assertion: a mid-body failure must still
			// release the held writes and drain the save chain.
			releaseHeldWrite = async () => {
				heldWriteOne.resolve();
				await savingOne;
			};

			// Defer the remount of the chart being saved.
			EventBus.emit(EventType.EDITOR_LOADED, {});
			expect(get(store.currentDtxFile)).toBe(draftOne);

			// Switch to the other difficulty, queue its save, then settle the
			// first one — the queued save starts and its write is held.
			await editorSession.switchDifficulty('two');
			EventBus.emit(EventType.EDITOR_LOADED);
			const heldWriteTwo = deferred();
			const targetTwo = makeTarget({
				writeChart: vi.fn(async () => {
					await heldWriteTwo.promise;
				})
			});
			const savingTwo = editorSession.save(targetTwo);
			// Both holds are live now: the teardown covers them together.
			releaseHeldWrite = async () => {
				heldWriteOne.resolve();
				heldWriteTwo.resolve();
				await savingOne;
				await savingTwo;
			};

			heldWriteOne.resolve();
			await savingOne;

			// Back to the first chart: the remount applies immediately, and
			// the user edits the live chart it applies.
			await editorSession.switchDifficulty('one');
			EventBus.emit(EventType.EDITOR_LOADED);
			EventBus.emit(EventType.EDITOR_LOADED, {});
			const applied = get(store.currentDtxFile)!;
			expect(applied).not.toBe(draftOne);
			expect(applied.title).toBe('Edited One');

			applied.title = 'Live Edit';
			editorSession.markUnsaved();
			expect(state().hasUnsavedChanges).toBe(true);

			// The second save settles: the stale waiter must stay dead — the
			// live edits survive and the chart stays unsaved.
			heldWriteTwo.resolve();
			await savingTwo;
			expect(get(store.currentDtxFile)).toBe(applied);
			expect(applied.title).toBe('Live Edit');
			expect(state().hasUnsavedChanges).toBe(true);
			expect(vi.mocked(targetTwo.writeChart)).toHaveBeenCalledTimes(1);
		});

		// I4: the queue holds ONE follow-up — an incompatible request (another
		// chart or another target) REPLACES the queued entry, so the newest
		// save intent is what runs and nothing accumulates behind a foreign
		// save.
		it('a save for another chart replaces the queued follow-up instead of attaching to it', async () => {
			disconnect = editorSession.connect();
			EventBus.on(EventType.NOTE_IMPORT, applyImportToStores);
			const { level: one } = await parsedLevel('one', chartText('One'), 'ONE');
			const { level: two } = await parsedLevel('two', chartText('Two'), 'TWO');
			EventBus.emit(EventType.EDITOR_LOADED);
			await editorSession.open({ levels: [one, two] });
			EventBus.emit(EventType.EDITOR_LOADED);
			get(store.currentDtxFile)!.title = 'Edited One';
			editorSession.markUnsaved();

			const saves: Promise<void>[] = [];
			const heldWrite = deferred();
			const targetA = makeTarget({
				writeChart: vi.fn(async () => {
					await heldWrite.promise;
				})
			});
			const savingA = editorSession.save(targetA);
			saves.push(savingA);
			releaseHeldWrite = async () => {
				heldWrite.resolve();
				await savingA;
				await Promise.allSettled(saves);
			};
			// A's follow-up queued while A runs.
			const followUpA = editorSession.save(targetA);
			saves.push(followUpA);

			// Switch to chart B and request its save while A still holds: B
			// replaces A's stale follow-up in the one slot.
			await editorSession.switchDifficulty('two');
			EventBus.emit(EventType.EDITOR_LOADED);
			get(store.currentDtxFile)!.title = 'Edited Two';
			editorSession.markUnsaved();
			const targetB = makeTarget();
			const savingB = editorSession.save(targetB);
			saves.push(savingB);

			heldWrite.resolve();
			await savingA;
			// R13′: the displaced caller settles with its OWN rejection — it
			// never receives the replacement's outcome.
			await expect(followUpA).rejects.toThrow('Superseded by a newer save');
			// The replacement's caller gets the replacement's real outcome.
			await savingB;
			expect(vi.mocked(targetB.writeChart)).toHaveBeenCalledTimes(1);
			expect(vi.mocked(targetB.writeChart).mock.calls[0][1]).toContain('Edited Two');
			// The running attempt saved chart one; its replaced follow-up never
			// wrote again.
			expect(vi.mocked(targetA.writeChart)).toHaveBeenCalledTimes(1);
		});

		// I4: A → B → A gives the chart a NEW working instance (the switch
		// clones); the stale queued follow-up captured the old instance and is
		// replaced, so the save pressed after the return runs and writes.
		it('a save pressed after a switch away and back replaces the stale queued follow-up and runs on the new working instance', async () => {
			disconnect = editorSession.connect();
			EventBus.on(EventType.NOTE_IMPORT, applyImportToStores);
			const { level: one } = await parsedLevel('one', chartText('One'), 'ONE');
			const { level: two } = await parsedLevel('two', chartText('Two'), 'TWO');
			EventBus.emit(EventType.EDITOR_LOADED);
			await editorSession.open({ levels: [one, two] });
			EventBus.emit(EventType.EDITOR_LOADED);

			const saves: Promise<void>[] = [];
			const heldWrite = deferred();
			const target = makeTarget({
				writeChart: vi.fn(async () => {
					await heldWrite.promise;
				})
			});
			const firstSave = editorSession.save(target);
			saves.push(firstSave);
			releaseHeldWrite = async () => {
				heldWrite.resolve();
				await firstSave;
				await Promise.allSettled(saves);
			};
			// A's follow-up queued while A runs, against the CURRENT instance.
			const staleSave = editorSession.save(target);
			saves.push(staleSave);

			await editorSession.switchDifficulty('two');
			EventBus.emit(EventType.EDITOR_LOADED);
			await editorSession.switchDifficulty('one');
			EventBus.emit(EventType.EDITOR_LOADED);
			get(store.currentDtxFile)!.title = 'Edited Again';
			editorSession.markUnsaved();
			const returnedSave = editorSession.save(target);
			saves.push(returnedSave);

			heldWrite.resolve();
			await firstSave;
			// R13′: the stale follow-up's caller gets its own rejection while the
			// replacement still runs and writes the fresh instance.
			await expect(staleSave).rejects.toThrow('Superseded by a newer save');
			await returnedSave;
			// The running attempt + the replaced follow-up on the NEW instance;
			// the stale follow-up never ran against the old one.
			expect(vi.mocked(target.writeChart)).toHaveBeenCalledTimes(2);
			expect(vi.mocked(target.writeChart).mock.calls[1][1]).toContain('#TITLE: Edited Again');
		});

		// I4: two different targets for one chart share the one follow-up
		// slot — the newest replaces the queued one instead of accumulating.
		it('two different targets for one chart do not accumulate two follow-ups', async () => {
			await openChart('bas');
			get(store.currentDtxFile)!.title = 'Edited';
			editorSession.markUnsaved();

			const saves: Promise<void>[] = [];
			const heldCopy = deferred();
			const running = makeTarget({
				copyAddedSounds: vi.fn(async () => {
					await heldCopy.promise;
					return new Map();
				})
			});
			const firstSave = editorSession.save(running);
			saves.push(firstSave);
			releaseHeldWrite = async () => {
				heldCopy.resolve();
				await firstSave;
				await Promise.allSettled(saves);
			};
			const targetB = makeTarget();
			const targetC = makeTarget();
			const queuedB = editorSession.save(targetB);
			saves.push(queuedB);
			const queuedC = editorSession.save(targetC);
			saves.push(queuedC);

			heldCopy.resolve();
			await firstSave;
			// R13′: the displaced caller rejects with its own error; the
			// replacement's caller gets the replacement's real outcome.
			await expect(queuedB).rejects.toThrow('Superseded by a newer save');
			await queuedC;

			// Only the newest follow-up ran; the replaced one wrote nothing.
			expect(vi.mocked(targetC.writeChart)).toHaveBeenCalledTimes(1);
			expect(vi.mocked(targetB.writeChart)).not.toHaveBeenCalled();
			expect(vi.mocked(running.writeChart)).toHaveBeenCalledTimes(1);
		});

		// Round 4b: supersession is classified by identity/type, not by its
		// message text — a genuine write failure carrying the supersession
		// text is a real failure, not the session's own supersession outcome.
		it('classifies a displaced save by error identity, not by its message text', async () => {
			await openChart('bas');
			get(store.currentDtxFile)!.title = 'Edited';
			editorSession.markUnsaved();

			const saves: Promise<void>[] = [];
			const heldCopy = deferred();
			const running = makeTarget({
				copyAddedSounds: vi.fn(async () => {
					await heldCopy.promise;
					return new Map();
				})
			});
			const firstSave = editorSession.save(running);
			saves.push(firstSave);
			releaseHeldWrite = async () => {
				heldCopy.resolve();
				await firstSave;
				await Promise.allSettled(saves);
			};
			const targetB = makeTarget();
			const queuedB = editorSession.save(targetB);
			saves.push(queuedB);
			const targetC = makeTarget();
			const queuedC = editorSession.save(targetC);
			saves.push(queuedC);

			heldCopy.resolve();
			await firstSave;
			// The displaced rejection IS the session's own supersession outcome;
			// the promise still rejects with its message (R13′).
			let displaced: unknown;
			await queuedB.catch((error) => {
				displaced = error;
			});
			expect(isSupersededSaveError(displaced)).toBe(true);
			expect((displaced as Error).message).toBe('Superseded by a newer save');
			// A genuine write failure with the SAME text is not one.
			expect(isSupersededSaveError(new Error('Superseded by a newer save'))).toBe(false);
			await queuedC;
			expect(vi.mocked(targetC.writeChart)).toHaveBeenCalledTimes(1);
			expect(vi.mocked(targetB.writeChart)).not.toHaveBeenCalled();
		});

		it('a queued save runs with its own target and chart', async () => {
			disconnect = editorSession.connect();
			EventBus.on(EventType.NOTE_IMPORT, applyImportToStores);
			const { level: one } = await parsedLevel('one', chartText('One'), 'ONE');
			const { level: two } = await parsedLevel('two', chartText('Two'), 'TWO');
			EventBus.emit(EventType.EDITOR_LOADED);
			await editorSession.open({ levels: [one, two] });
			EventBus.emit(EventType.EDITOR_LOADED);
			get(store.currentDtxFile)!.title = 'Edited One';
			editorSession.markUnsaved();

			const heldWrite = deferred();
			const firstTarget = makeTarget({
				writeChart: vi.fn(async () => {
					await heldWrite.promise;
				})
			});
			const secondTarget = makeTarget();
			const firstSave = editorSession.save(firstTarget);
			let secondSave: Promise<void> | undefined;
			// Registered before any assertion: a mid-body failure must still
			// release the held write and drain the save chain.
			releaseHeldWrite = async () => {
				heldWrite.resolve();
				await firstSave;
				if (secondSave) await secondSave;
			};

			// The chart switches while the first write is held; the second Save
			// is pressed for the now-active chart through its own destination.
			// The switch's import is acknowledged like the real scene does, so
			// the queued follow-up finds the chart ready when it starts.
			await editorSession.switchDifficulty('two');
			EventBus.emit(EventType.EDITOR_LOADED);
			get(store.currentDtxFile)!.title = 'Edited Two';
			editorSession.markUnsaved();
			secondSave = editorSession.save(secondTarget);

			heldWrite.resolve();
			await Promise.all([firstSave, secondSave]);

			expect(vi.mocked(firstTarget.writeChart)).toHaveBeenCalledTimes(1);
			expect(vi.mocked(firstTarget.writeChart).mock.calls[0][0]).toBe(one.fileName);
			expect(vi.mocked(secondTarget.writeChart)).toHaveBeenCalledTimes(1);
			expect(vi.mocked(secondTarget.writeChart).mock.calls[0][0]).toBe(two.fileName);
			expect(vi.mocked(secondTarget.writeChart).mock.calls[0][1]).toContain(
				'#TITLE: Edited Two'
			);
		});

		it('a queued save settles the first call with its attempt and later calls with the follow-up', async () => {
			await openChart('bas');
			get(store.currentDtxFile)!.title = 'Edited';
			editorSession.markUnsaved();

			const heldCopy = deferred();
			const firstTarget = makeTarget({
				copyAddedSounds: vi.fn(async () => {
					await heldCopy.promise;
					throw new Error('first save failed');
				})
			});
			const secondTarget = makeTarget();
			const firstSave = editorSession.save(firstTarget);

			// The second Save is pressed while the first attempt is still
			// running; it runs right after the failed first attempt.
			const secondSave = editorSession.save(secondTarget);
			// Registered before any assertion: a mid-body failure must still
			// release the held copy and drain the save chain (the first save
			// rejects in the green path, so the re-await is guarded).
			releaseHeldWrite = async () => {
				heldCopy.resolve();
				await firstSave.catch(() => {});
				await secondSave;
			};
			heldCopy.resolve();

			await expect(firstSave).rejects.toThrow('first save failed');
			await secondSave;
			expect(vi.mocked(secondTarget.writeChart)).toHaveBeenCalledTimes(1);
			expect(state().hasUnsavedChanges).toBe(false);
		});

		it('three presses: the first keeps its attempt, coalesced presses share the follow-up', async () => {
			await openChart('bas');
			get(store.currentDtxFile)!.title = 'Edited';
			editorSession.markUnsaved();

			const heldCopy = deferred();
			const firstTarget = makeTarget({
				copyAddedSounds: vi.fn(async () => {
					await heldCopy.promise;
					throw new Error('first save failed');
				})
			});
			// Presses two and three go through the same destination, like a
			// platform's repeated Ctrl+S: they coalesce into one follow-up.
			const platformTarget = makeTarget();
			const firstSave = editorSession.save(firstTarget);
			const secondSave = editorSession.save(platformTarget);
			const thirdSave = editorSession.save(platformTarget);
			// Registered before any assertion: a mid-body failure must still
			// release the held copy and drain the save chain (the first save
			// rejects in the green path, so the re-await is guarded).
			releaseHeldWrite = async () => {
				heldCopy.resolve();
				await firstSave.catch(() => {});
				await secondSave;
				await thirdSave;
			};

			heldCopy.resolve();

			// The first press settles with the attempt it started; presses two
			// and three coalesce into the single follow-up and share its
			// outcome — nobody sees an attempt that began before their call.
			await expect(firstSave).rejects.toThrow('first save failed');
			await secondSave;
			await thirdSave;
			expect(vi.mocked(firstTarget.writeChart)).not.toHaveBeenCalled();
			expect(vi.mocked(platformTarget.writeChart)).toHaveBeenCalledTimes(1);
			expect(state().hasUnsavedChanges).toBe(false);
		});

		it('three presses reversed: a failed follow-up rejects both coalesced presses', async () => {
			await openChart('bas');
			get(store.currentDtxFile)!.title = 'Edited';
			editorSession.markUnsaved();

			const heldCopy = deferred();
			const firstTarget = makeTarget();
			// Presses two and three go through the same destination, like a
			// platform's repeated Ctrl+S: they coalesce into one follow-up.
			const platformTarget = makeTarget({
				copyAddedSounds: vi.fn(async () => {
					await heldCopy.promise;
					throw new Error('follow-up failed');
				})
			});
			const firstSave = editorSession.save(firstTarget);
			const secondSave = editorSession.save(platformTarget);
			const thirdSave = editorSession.save(platformTarget);
			// Registered before any assertion: a mid-body failure must still
			// release the held copy and drain the save chain (the follow-up
			// rejects in the green path, so the re-awaits are guarded).
			releaseHeldWrite = async () => {
				heldCopy.resolve();
				await firstSave;
				await secondSave.catch(() => {});
				await thirdSave.catch(() => {});
			};

			heldCopy.resolve();

			// The first attempt saved the chart; the follow-up fails and its
			// rejection is what both coalesced presses see.
			await firstSave;
			await expect(secondSave).rejects.toThrow('follow-up failed');
			await expect(thirdSave).rejects.toThrow('follow-up failed');
			expect(vi.mocked(firstTarget.writeChart)).toHaveBeenCalledTimes(1);
			expect(vi.mocked(platformTarget.writeChart)).not.toHaveBeenCalled();
		});

		it('a queued save for a chart that stops being active rejects and writes nothing', async () => {
			disconnect = editorSession.connect();
			EventBus.on(EventType.NOTE_IMPORT, applyImportToStores);
			const { level: one } = await parsedLevel('one', chartText('One'), 'ONE');
			const { level: two } = await parsedLevel('two', chartText('Two'), 'TWO');
			EventBus.emit(EventType.EDITOR_LOADED);
			await editorSession.open({ levels: [one, two] });
			EventBus.emit(EventType.EDITOR_LOADED);
			get(store.currentDtxFile)!.title = 'Edited One';
			editorSession.markUnsaved();

			const heldWrite = deferred();
			const firstTarget = makeTarget({
				writeChart: vi.fn(async () => {
					await heldWrite.promise;
				})
			});
			const secondTarget = makeTarget();
			const firstSave = editorSession.save(firstTarget);
			let secondSave: Promise<void> | undefined;
			// Registered before any assertion: a mid-body failure must still
			// release the held write and drain the save chain (the queued
			// rejection is asserted in the body, so the re-await is guarded).
			releaseHeldWrite = async () => {
				heldWrite.resolve();
				await firstSave;
				if (secondSave) await secondSave.catch(() => {});
			};

			// A save is queued for chart two, but the user moves to another
			// chart before the first attempt finishes: the follow-up must not
			// run, and nothing goes through the queued target.
			await editorSession.switchDifficulty('two');
			secondSave = editorSession.save(secondTarget);
			await editorSession.switchDifficulty('one');

			heldWrite.resolve();
			await expect(secondSave).rejects.toThrow('The chart changed before the save could run');
			await firstSave;

			expect(vi.mocked(secondTarget.copyAddedSounds)).not.toHaveBeenCalled();
			expect(vi.mocked(secondTarget.writeChart)).not.toHaveBeenCalled();
			expect(vi.mocked(firstTarget.writeChart)).toHaveBeenCalledTimes(1);
		});

		it('a failed import restores the earlier unsaved state', async () => {
			disconnect = editorSession.connect();
			let importCount = 0;
			EventBus.on(EventType.NOTE_IMPORT, (...args: unknown[]) => {
				importCount++;
				if (importCount === 1) {
					applyImportToStores(
						args[0] as LaneMeasureNote[],
						args[1],
						args[2] as number | undefined
					);
					return;
				}
				EventBus.emit(EventType.NOTE_IMPORT_ERROR, 'import failed');
			});
			EventBus.emit(EventType.EDITOR_LOADED);
			const { level: first } = await parsedLevel('one', chartText('One'));
			await editorSession.open({ levels: [first] });
			EventBus.emit(EventType.EDITOR_LOADED);

			// The user edits the first chart.
			const editedDtx = get(store.currentDtxFile)!;
			editedDtx.title = 'Edited One';
			editorSession.markUnsaved();
			expect(state().hasUnsavedChanges).toBe(true);

			// A replacement import fails; the earlier chart returns with its state.
			const { level: second } = await parsedLevel('two', chartText('Two'));
			await editorSession.open({ levels: [second] });

			// The chart the user was editing is restored — MainTab edits its
			// instance in place, so the rollback returns that same instance —
			// together with the unsaved counts captured before the failed open.
			expect(get(store.currentDtxFile)).toBe(editedDtx);
			expect(get(store.currentDtxFile)?.title).toBe('Edited One');
			expect(state().hasUnsavedChanges).toBe(true);
		});

		it('switching difficulty and back gives the saved version', async () => {
			disconnect = editorSession.connect();
			EventBus.on(EventType.NOTE_IMPORT, applyImportToStores);
			const { level: one } = await parsedLevel('one', chartText('Original'), 'ONE');
			const { level: two } = await parsedLevel('two', chartText('Two'), 'TWO');
			EventBus.emit(EventType.EDITOR_LOADED);
			await editorSession.open({ levels: [one, two] });
			EventBus.emit(EventType.EDITOR_LOADED);

			get(store.currentDtxFile)!.title = 'Saved Title';
			editorSession.markUnsaved();
			await editorSession.save(makeTarget());

			await editorSession.switchDifficulty('two');
			expect(get(store.currentDtxFile)?.title).toBe('Two');

			await editorSession.switchDifficulty('one');
			expect(get(store.currentDtxFile)?.title).toBe('Saved Title');
			expect(state().hasUnsavedChanges).toBe(false);
			// The cached level source was refreshed from exactly the saved text.
			expect(one.dtx?.title).toBe('Saved Title');
		});
	});
});

// Reproduction for the phantom unsaved dot right after opening a chart
// (HPA-744 desktop e2e): with the tabs mounted the way the app mounts them,
// a load-time `change` event that merely re-reports the LOADED value (a
// browser can fire one on blur after a programmatic value update) must not
// mark the session, whether it lands before or after the queued import is
// delivered to the (late-booting) Editor scene.
describe('editorSession open sequence with the editor tabs mounted', () => {
	let disconnect: (() => void) | null = null;
	let host: HTMLElement;
	let apps: ReturnType<typeof mount>[] = [];

	beforeEach(() => {
		disconnect?.();
		disconnect = null;
		editorSession.reset();
		const dc = editorSession.connect();
		dc();
		setFileProvider(createProvider());
		host = document.createElement('div');
		document.body.appendChild(host);
		// The Editor scene stand-in: its real handleNoteImport store writes
		// (grouped notes + resolved measure count), dispatched whenever the
		// session's dispatch loop reaches it.
		EventBus.on(EventType.NOTE_IMPORT, applyImportToStores);
	});

	afterEach(() => {
		disconnect?.();
		disconnect = null;
		while (apps.length) unmount(apps.pop()!);
		EventBus.removeAllListeners();
		document.body.innerHTML = '';
	});

	const mountTabs = () => {
		apps.push(mount(MainTab, { target: host }));
		apps.push(mount(SoundTab, { target: host, props: { compact: true } }));
	};

	const fireTitleInput = (value: string): void => {
		const input = host.querySelector<HTMLInputElement>('#title-input');
		input!.value = value;
		// Edits commit on `input` — the event typing fires, before any blur.
		input!.dispatchEvent(new Event('input', { bubbles: true }));
	};

	const openAndDeliver = async (level: ChartLevel) => {
		await editorSession.open({ levels: [level] });
		// The scene's late handshake dispatches the queued import, and its
		// second signal acknowledges the import — the chart is ready to save.
		// The same scene instance signals twice: the first handshake dispatches
		// the queued import, the second acknowledges it — ready to save.
		const scene = {};
		EventBus.emit(EventType.EDITOR_LOADED, scene);
		EventBus.emit(EventType.EDITOR_LOADED, scene);
		await tick();
	};

	it('stays clean when a load-time title change re-reports the loaded value', async () => {
		disconnect = editorSession.connect();
		const { level } = await parsedLevel('bas');
		mountTabs();
		host.querySelector<HTMLInputElement>('#title-input')!.focus();
		await openAndDeliver(level);

		// The browser fires `change` with the LOADED value (blur after the
		// load's programmatic update) — no user edit happened.
		fireTitleInput(get(store.currentDtxFile)?.title ?? '');

		expect(state().hasUnsavedChanges).toBe(false);
	});

	it('stays clean when the load-time change fires before the import is delivered', async () => {
		disconnect = editorSession.connect();
		const { level } = await parsedLevel('bas');
		mountTabs();
		host.querySelector<HTMLInputElement>('#title-input')!.focus();
		await editorSession.open({ levels: [level] });

		fireTitleInput(get(store.currentDtxFile)?.title ?? '');

		// Only now does the scene finish booting and receive the import.
		EventBus.emit(EventType.EDITOR_LOADED, {});
		await tick();

		expect(state().hasUnsavedChanges).toBe(false);
	});

	it('stays clean when the tabs mount after the import was delivered', async () => {
		disconnect = editorSession.connect();
		const { level } = await parsedLevel('bas');
		await openAndDeliver(level);
		mountTabs();
		await tick();

		fireTitleInput(get(store.currentDtxFile)?.title ?? '');

		expect(state().hasUnsavedChanges).toBe(false);
	});

	it('still marks a real title edit made through the same field', async () => {
		disconnect = editorSession.connect();
		const { level } = await parsedLevel('bas');
		mountTabs();
		await openAndDeliver(level);

		fireTitleInput('A Real Edit');

		expect(state().hasUnsavedChanges).toBe(true);
	});

	it('saves a title typed into the focused field without any blur (Ctrl+S while typing)', async () => {
		disconnect = editorSession.connect();
		const { level } = await parsedLevel('bas');
		mountTabs();
		await openAndDeliver(level);

		// The user types a new title and presses Ctrl+S without ever leaving
		// the field: the browser fires only `input`, never `change`.
		const input = host.querySelector<HTMLInputElement>('#title-input')!;
		input.focus();
		input.value = 'Typed While Focused';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		expect(state().hasUnsavedChanges).toBe(true);

		const writes: string[] = [];
		await editorSession.save({
			copyAddedSounds: async () => new Map(),
			writeChart: async (_fileName: string, text: string) => {
				writes.push(text);
			}
		});

		expect(writes[0]).toContain('#TITLE: Typed While Focused');
	});

	it('saving after clearing the volume field writes the committed volume, never NaN', async () => {
		disconnect = editorSession.connect();
		const { level } = await parsedLevel('bas', chartText('Session Song', ['#WAV01: kick.wav']));
		mountTabs();
		await openAndDeliver(level);

		// Expand chip 01's settings and clear the volume field, then leave it
		// (blur fires change with the empty value).
		host.querySelector<HTMLButtonElement>('button[aria-label="Sound 01 settings"]')!.click();
		await tick();
		const volumeInput = host.querySelector<HTMLInputElement>(
			'.sound-options input[type="number"]'
		)!;
		volumeInput.focus();
		volumeInput.value = '';
		volumeInput.dispatchEvent(new Event('input', { bubbles: true }));
		volumeInput.dispatchEvent(new Event('change', { bubbles: true }));
		await tick();

		// The transient clear never stored NaN, and leaving the field restored
		// the committed value — the save must not write a NaN volume line.
		expect(get(store.currentSoundChip)[0]!.volume).not.toBeNaN();
		const writes: string[] = [];
		await editorSession.save({
			copyAddedSounds: async () => new Map(),
			writeChart: async (_fileName: string, text: string) => {
				writes.push(text);
			}
		});

		expect(writes[0]).not.toContain('NaN');
	});

	it('keeps a chip label change that re-reports the loaded label and marks a real one', async () => {
		disconnect = editorSession.connect();
		// The chart itself carries sound 01 — open() replaces the store chips
		// with the chart's parsed chips.
		const { level } = await parsedLevel('bas', chartText('Session Song', ['#WAV01: kick.wav']));
		mountTabs();
		await openAndDeliver(level);

		// Expand chip 01's settings and re-report its loaded label.
		host.querySelector<HTMLButtonElement>('button[aria-label="Sound 01 settings"]')!.click();
		await tick();
		const loadedLabel = get(store.currentSoundChip)[0]!.label;
		const labelInput = host.querySelector<HTMLInputElement>('.sound-options label input')!;
		labelInput.value = loadedLabel;
		labelInput.dispatchEvent(new Event('input', { bubbles: true }));
		labelInput.dispatchEvent(new Event('change', { bubbles: true }));
		expect(state().hasUnsavedChanges).toBe(false);

		labelInput.value = `${loadedLabel} Renamed`;
		labelInput.dispatchEvent(new Event('input', { bubbles: true }));
		expect(state().hasUnsavedChanges).toBe(true);
	});

	// C6 + N2: two #WAV01 definitions are two rows; a volume edit in the
	// mounted tab is ID-level, so the written control line carries the edit
	// and no definition disagrees after a reopen.
	it('an ID-level volume edit in the mounted tab lands on disk for both duplicate definitions', async () => {
		disconnect = editorSession.connect();
		const source = ['#TITLE: t', '#WAV01: a.wav', '#WAV01: b.wav'].join('\r\n');
		const { level } = await parsedLevel('dup', source, 'DUP');
		mountTabs();
		await openAndDeliver(level);

		// The duplicated id is two rows; expand the first and type a volume.
		const rows = host.querySelectorAll('li');
		expect(rows).toHaveLength(2);
		rows[0].querySelector<HTMLButtonElement>('button[aria-label="Sound 01 settings"]')!.click();
		await tick();
		const volumeInput = rows[0].querySelector<HTMLInputElement>(
			'.sound-options input[type="number"]'
		)!;
		volumeInput.focus();
		volumeInput.value = '70';
		volumeInput.dispatchEvent(new Event('input', { bubbles: true }));
		await tick();

		const writes: string[] = [];
		await editorSession.save({
			copyAddedSounds: async () => new Map(),
			writeChart: async (_fileName: string, text: string) => {
				writes.push(text);
			}
		});

		expect(writes[0]).toContain('#VOLUME01: 70');
		// Reopen: every definition of the id carries the edit.
		const reopened = new DTXFile(writes[0]);
		reopened.parseFromText(writes[0]);
		expect(reopened.parseSoundChips().map((chip) => chip.volume)).toEqual([70, 70]);
	});
});
