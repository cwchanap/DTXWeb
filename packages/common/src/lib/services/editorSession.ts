import { writable, type Readable } from 'svelte/store';
import store from '../store';
import { EventBus } from '../game/EventBus';
import EventType from '../game/EventType';
import { getFileProvider } from './fileProvider';
import { DTXFile, type SoundChip } from '../chart/dtx';
import type { SimFile } from '../chart/simFile';
import type { LaneMeasureNote } from '../chart/note';

export interface ChartLevel {
	id: string; // unique per chart: the SET.def slot on web remote charts, the file name elsewhere
	label: string; // shown in pickers; written to currentDifficulty
	fileName: string; // path read through IFileProvider when dtx is absent (may repeat across slots)
	dtx?: DTXFile; // already parsed (web remote preload, file import, workspace)
	sampleDir?: string; // web remote: the chart's folder inside the simfile, e.g. 'song'
}

export interface EditorChart {
	levels: ChartLevel[]; // non-empty; levels[0] opens first
	simfileId?: string | null; // IFileProvider key and currentSimfileID (null = local)
	simfile?: SimFile | null;
	localSamplePaths?: boolean; // desktop: chip names honour #PATH_WAV
}

export interface EditorSessionState {
	levels: ChartLevel[];
	current: string | null; // id of the open level
	loading: boolean;
	ready: boolean; // the Editor scene has drawn the current chart
}

interface PendingImport {
	notes: LaneMeasureNote[];
	bpmNotes: Record<string, number>;
	measureCount?: number;
}

interface SessionChart {
	levels: ChartLevel[];
	simfileId: string | null;
	simfile: SimFile | null;
	localSamplePaths: boolean;
}

const state = writable<EditorSessionState>({
	levels: [],
	current: null,
	loading: false,
	ready: false
});

let levels: ChartLevel[] = [];
let current: string | null = null;
let loading = false;
// Bumped by open/switchDifficulty/reset/disconnect; a load that finishes
// after the number changed is dropped so a late caller writes nothing.
let loadSeq = 0;
let sessionChart: SessionChart | null = null;
let pendingImport: PendingImport | null = null;
// NOTE_IMPORT emitted, Editor restart in flight (listeners detached until
// the next EDITOR_LOADED).
let importInFlight = false;
// An EDITOR_LOADED has been heard since the last disconnect, so the Editor
// scene is listening and can take a NOTE_IMPORT right now.
let editorLoaded = false;
let connections = 0;

const publish = () => {
	state.set({
		levels,
		current,
		loading,
		ready: editorLoaded && !importInFlight && pendingImport === null
	});
};

const emitPendingImport = () => {
	// Dispatch the newest queued import. publish() notifies subscribers
	// synchronously; one may reset() — queueing a newer import — or
	// disconnect() — cancelling it — so the pending work is rechecked after
	// every publish and a superseded or cancelled import is never sent.
	while (pendingImport !== null) {
		const imp = pendingImport;
		pendingImport = null;
		// ready goes false and is published *before* the emit so synchronous
		// listeners observe the in-flight state, and a synchronous
		// VALIDATION_ERROR — a failed import never restarts the Editor — can
		// restore it.
		importInFlight = true;
		publish();
		if (!importInFlight || pendingImport !== null) {
			// Cancelled by disconnect, or superseded by a newer queued import;
			// loop around and handle whatever is pending now (if anything).
			continue;
		}
		if (imp.measureCount !== undefined) {
			EventBus.emit(EventType.NOTE_IMPORT, imp.notes, imp.bpmNotes, imp.measureCount);
		} else {
			EventBus.emit(EventType.NOTE_IMPORT, imp.notes, imp.bpmNotes);
		}
		publish();
		return;
	}
};

// A queued import goes out only once the Editor has signalled it is listening:
// immediately when it is already loaded and idle, otherwise on EDITOR_LOADED.
const queueImport = (imp: PendingImport) => {
	pendingImport = imp;
	if (editorLoaded && !importInFlight) {
		emitPendingImport();
	} else {
		publish();
	}
};

const handleEditorLoaded = () => {
	editorLoaded = true;
	importInFlight = false;
	if (pendingImport) {
		emitPendingImport();
	} else {
		publish();
	}
};

const handleValidationError = () => {
	// The Editor reports the error and does not restart, so the chart it
	// still shows is ready again; a later queued import can go out now.
	if (!importInFlight) return;
	importInFlight = false;
	if (pendingImport) {
		emitPendingImport();
	} else {
		publish();
	}
};

const loadLevel = async (level: ChartLevel): Promise<DTXFile> => {
	if (level.dtx) return level.dtx;
	const file = await getFileProvider().getFile(sessionChart?.simfileId ?? null, level.fileName);
	if (!file) {
		throw new Error(`Could not read ${level.fileName}`);
	}
	const dtx = new DTXFile(file, level.label);
	await dtx.parse();
	// The caller caches level.dtx only after its sequence check passes, so a
	// stale load cannot overwrite the cache with another simfile's chart.
	return dtx;
};

const applyLevel = (level: ChartLevel, dtx: DTXFile) => {
	// Everything fallible runs before any store write: a parse failure must
	// reject with the previous chart still selected.
	dtx.bpm ||= 120;
	const notes = dtx.parseNotes();
	const bpmNotes = dtx.parseBPMChanges();
	const chips = dtx.parseSoundChips({ localPaths: sessionChart?.localSamplePaths ?? false });
	if (level.sampleDir) {
		for (const chip of chips) {
			chip.path = `${level.sampleDir}/${chip.fileName}`;
		}
	}
	EventBus.emit(EventType.STOP_PREVIEW);
	store.isPreviewing.set(false);
	// The id lands before the chips so Preview resolves them against the new
	// simfile, as DTXSwitcherModal requires.
	store.currentSimfileID.set(sessionChart?.simfileId ?? null);
	store.currentSimfile.set(sessionChart?.simfile ?? null);
	store.currentDtxFile.set(dtx);
	store.currentDifficulty.set(level.label);
	store.currentSoundChip.set(chips);
	current = level.id;
	queueImport({ notes, bpmNotes });
};

// Shared tail of open/switchDifficulty: a stale load resolves silently, a
// current one caches the parse on the level and commits through applyLevel.
const applyLoaded = async (level: ChartLevel, seq: number): Promise<void> => {
	try {
		const dtx = await loadLevel(level);
		if (seq !== loadSeq) return;
		level.dtx = dtx;
		loading = false;
		applyLevel(level, dtx);
		publish();
	} catch (error) {
		if (seq !== loadSeq) return;
		loading = false;
		publish();
		throw error;
	}
};

const connect = (): (() => void) => {
	connections++;
	if (connections === 1) {
		EventBus.on(EventType.EDITOR_LOADED, handleEditorLoaded);
		EventBus.on(EventType.VALIDATION_ERROR, handleValidationError);
	}
	let disconnected = false;
	return () => {
		if (disconnected) return;
		disconnected = true;
		connections--;
		// Every disconnect invalidates the session work started under it: bump
		// the sequence so late loads resolve silently, drop queued imports and
		// clear loading so nothing stale applies or gets inherited.
		loadSeq++;
		pendingImport = null;
		loading = false;
		if (connections === 0) {
			// No shell remains: the Editor handshake is gone with the last
			// connection, so the next connect waits for a fresh EDITOR_LOADED.
			// While a connection survives, the Editor is still loaded — keep
			// editorLoaded/importInFlight so its next import dispatches
			// immediately instead of queueing forever.
			importInFlight = false;
			editorLoaded = false;
			EventBus.off(EventType.EDITOR_LOADED, handleEditorLoaded);
			EventBus.off(EventType.VALIDATION_ERROR, handleValidationError);
		}
		publish();
	};
};

const open = async (chart: EditorChart): Promise<void> => {
	if (chart.levels.length === 0) {
		throw new Error('Cannot open a chart with no levels');
	}
	const seq = ++loadSeq;
	sessionChart = {
		levels: chart.levels,
		simfileId: chart.simfileId ?? null,
		simfile: chart.simfile ?? null,
		localSamplePaths: chart.localSamplePaths ?? false
	};
	levels = chart.levels;
	loading = true;
	publish();
	await applyLoaded(chart.levels[0], seq);
};

const switchDifficulty = async (id: string): Promise<void> => {
	const level = sessionChart?.levels.find((l) => l.id === id);
	if (!level) {
		throw new Error(`Unknown level id: ${id}`);
	}
	const seq = ++loadSeq;
	loading = true;
	publish();
	await applyLoaded(level, seq);
};

const reset = (dtx?: DTXFile, difficulty?: string | null): void => {
	loadSeq++;
	sessionChart = null;
	levels = [];
	current = null;
	loading = false;
	store.currentSimfileID.set(null);
	store.currentSimfile.set(null);
	store.currentDtxFile.set(dtx ?? null);
	store.currentDifficulty.set(difficulty ?? null);
	store.editorNotes.set({});
	store.currentSoundChip.set([]);
	store.measureCount.set(10);
	store.isPreviewing.set(false);
	queueImport({ notes: [], bpmNotes: {}, measureCount: 10 });
};

const setSoundChips = (chips: SoundChip[]): void => {
	store.currentSoundChip.set(chips);
};

export const editorSession: {
	state: Readable<EditorSessionState>;
	connect(): () => void;
	open(chart: EditorChart): Promise<void>;
	switchDifficulty(id: string): Promise<void>;
	reset(dtx?: DTXFile, difficulty?: string | null): void;
	setSoundChips(chips: SoundChip[]): void;
} = {
	state,
	connect,
	open,
	switchDifficulty,
	reset,
	setSoundChips
};
