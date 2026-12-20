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
	const imp = pendingImport;
	if (!imp) return;
	pendingImport = null;
	// ready goes false before the emit so a synchronous VALIDATION_ERROR —
	// a failed import never restarts the Editor — can restore it.
	importInFlight = true;
	if (imp.measureCount !== undefined) {
		EventBus.emit(EventType.NOTE_IMPORT, imp.notes, imp.bpmNotes, imp.measureCount);
	} else {
		EventBus.emit(EventType.NOTE_IMPORT, imp.notes, imp.bpmNotes);
	}
	publish();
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
	level.dtx = dtx;
	return dtx;
};

const applyLevel = (level: ChartLevel, dtx: DTXFile) => {
	EventBus.emit(EventType.STOP_PREVIEW);
	store.isPreviewing.set(false);
	dtx.bpm ||= 120;
	const chips = dtx.parseSoundChips({ localPaths: sessionChart?.localSamplePaths ?? false });
	if (level.sampleDir) {
		for (const chip of chips) {
			chip.path = `${level.sampleDir}/${chip.fileName}`;
		}
	}
	// The id lands before the chips so Preview resolves them against the new
	// simfile, as DTXSwitcherModal requires.
	store.currentSimfileID.set(sessionChart?.simfileId ?? null);
	store.currentSimfile.set(sessionChart?.simfile ?? null);
	store.currentDtxFile.set(dtx);
	store.currentDifficulty.set(level.label);
	store.currentSoundChip.set(chips);
	current = level.id;
	queueImport({ notes: dtx.parseNotes(), bpmNotes: dtx.parseBPMChanges() });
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
		if (connections > 0) return;
		EventBus.off(EventType.EDITOR_LOADED, handleEditorLoaded);
		EventBus.off(EventType.VALIDATION_ERROR, handleValidationError);
		// Drop in-flight work and anything still queued for the next shell.
		loadSeq++;
		pendingImport = null;
		importInFlight = false;
		editorLoaded = false;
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
	const level = chart.levels[0];
	try {
		const dtx = await loadLevel(level);
		if (seq !== loadSeq) return;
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

const switchDifficulty = async (id: string): Promise<void> => {
	const level = sessionChart?.levels.find((l) => l.id === id);
	if (!level) {
		throw new Error(`Unknown level id: ${id}`);
	}
	const seq = ++loadSeq;
	loading = true;
	publish();
	try {
		const dtx = await loadLevel(level);
		if (seq !== loadSeq) return;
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
