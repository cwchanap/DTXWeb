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
	dtx?: DTXFile; // already parsed reusable source; the session clones it before exposing it to the editor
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
// Set once a chart commits to the stores this browser session — applyLevel
// for a level, reset for the blank chart. Never cleared: disconnect
// retains the session, and only a fresh module instance (a new browser
// session) starts false again. Mount paths read it to tell a retained
// chart apart from "never committed", where remount rehydration skips
// while informal draft edits can still accumulate in the stores.
let committedChart = false;
let pendingImport: PendingImport | null = null;
// Selected for dispatch: ready:false has been published but NOTE_IMPORT has
// not been emitted yet. A reset/disconnect (importSeq bump) or a newer
// queued import cancels it before emit; a reentrant EDITOR_LOADED is only a
// fresh loaded signal and leaves it alone, and neither does a replacement
// load merely starting — its import can only queue behind once it applies.
let reservedImport: PendingImport | null = null;
// Emitted through NOTE_IMPORT, awaiting acknowledgement by EDITOR_LOADED or
// failure through NOTE_IMPORT_ERROR. VALIDATION_ERROR is user-input feedback
// too, so it cannot acknowledge this lifecycle.
let inFlightImport: PendingImport | null = null;
// Bumped only by reset/disconnect — the events that cancel not-yet-emitted
// work. Starting a replacement load (open/switchDifficulty) is not a
// cancellation: if that load fails the previous chart's reserved import
// must still go out, so a reservation is released only by these events or
// by a newer queued import superseding it.
let importSeq = 0;
// An EDITOR_LOADED has been heard since the last disconnect, so the Editor
// scene is listening and can take a NOTE_IMPORT right now.
let editorLoaded = false;
// The Editor scene instance that most recently emitted EDITOR_LOADED. A
// different instance means the previous scene died with its game, so its
// notes are gone and the committed chart must be re-applied.
let loadedScene: object | null = null;
let connections = 0;
// Serializes dispatch: publish() notifies subscribers synchronously and one
// may queueImport/emit EDITOR_LOADED/reset/disconnect reentrantly. Nested
// calls only flag dispatchPending; the outer loop drains the newest work —
// recursive emits are not allowed.
let dispatching = false;
let dispatchPending = false;

const publish = () => {
	state.set({
		levels,
		current,
		loading,
		ready:
			editorLoaded &&
			pendingImport === null &&
			reservedImport === null &&
			inFlightImport === null
	});
};

// Drains queued imports to the Editor. Dispatch requires the loaded
// handshake, no emitted import still awaiting acknowledgement, and at least
// one NOTE_IMPORT listener — Editor.restart() removes its listeners
// synchronously in tearDown() while scene.restart() completes
// asynchronously, and editorLoaded stays true through that window, so an
// emit with no listener would be lost while EDITOR_LOADED then wrongly
// acknowledges it. The count is only a pre-check: a state subscriber can
// still remove the last listener during the pre-dispatch publish, so the
// emit's own boolean result is authoritative — a false return means the
// import was never seen and is rolled back to pending. The loop publishes
// ready:false while an import is reserved-but-unemitted, then re-checks the
// cancellation generation before EventBus.emit so work cancelled,
// superseded or disconnected during that publish is never sent.
const dispatch = () => {
	if (dispatching) {
		dispatchPending = true;
		return;
	}
	dispatching = true;
	try {
		do {
			dispatchPending = false;
			while (
				editorLoaded &&
				inFlightImport === null &&
				pendingImport !== null &&
				EventBus.listenerCount(EventType.NOTE_IMPORT) > 0
			) {
				const imp = pendingImport;
				pendingImport = null;
				reservedImport = imp;
				const seq = importSeq;
				publish();
				if (importSeq !== seq || !editorLoaded || pendingImport !== null) {
					// Cancelled or superseded during the pre-dispatch publish:
					// release the reservation and let the loop take the newest
					// pending import, if the handshake still holds.
					reservedImport = null;
					continue;
				}
				reservedImport = null;
				inFlightImport = imp;
				const delivered =
					imp.measureCount !== undefined
						? EventBus.emit(
								EventType.NOTE_IMPORT,
								imp.notes,
								imp.bpmNotes,
								imp.measureCount
							)
						: EventBus.emit(EventType.NOTE_IMPORT, imp.notes, imp.bpmNotes);
				if (!delivered) {
					// The listener vanished between the count check and the
					// emit (e.g. a subscriber tore the scene down during
					// publish): the import never reached the Editor, so it is
					// not in-flight — roll it back to pending for the next
					// dispatch instead of letting a later EDITOR_LOADED
					// acknowledge work that never ran.
					inFlightImport = null;
					pendingImport = imp;
					publish();
					break;
				}
				publish();
			}
			publish();
		} while (dispatchPending);
	} finally {
		dispatching = false;
	}
};

// Newest import wins; it goes out only once the Editor handshake allows —
// immediately when loaded and idle, otherwise on EDITOR_LOADED.
const queueImport = (imp: PendingImport) => {
	pendingImport = imp;
	dispatch();
};

// Re-applies the committed chart to a fresh Editor instance. Level charts go
// back through applyLevel with the cached source: store.currentDtxFile is
// mutable editor state (MainTab edits its metadata in place), so it cannot be
// the restore source. A level-less session is the reset blank chart: reset()
// always commits the same empty import, so it is re-sent verbatim and draft
// note or measure-count edits die on remount. On a level chart, applyLevel
// also restores the cached metadata, matching the pre-session behavior where
// a remount rebuilt the scene from the committed file.
const reapplyCommittedChart = () => {
	if (sessionChart !== null && sessionChart.levels.length === 0) {
		queueImport({ notes: [], bpmNotes: {}, measureCount: 10 });
		return;
	}
	const level = sessionChart?.levels.find((candidate) => candidate.id === current);
	if (!level?.dtx) return;
	applyLevel(level, level.dtx);
};

const handleEditorLoaded = (scene?: object) => {
	// EDITOR_LOADED carries the Editor scene instance. A different instance
	// means the previous scene died with its game (remount): its notes are
	// gone, so with no chart work already queued the committed chart must be
	// re-applied or the fresh scene draws an empty grid while the stores
	// keep the draft — exporting would then write notes the user cannot
	// see. A scene.restart() reuses the instance — its notes survived — so
	// only a new instance re-applies; emits without a scene stay
	// conservative. A load still in flight will deliver its own import, so
	// it suppresses re-application too. sessionChart is non-null for both
	// level charts and the reset blank chart; only a session that never
	// committed anything (null) skips, where stores and scene are both
	// pristine.
	const freshInstance = scene !== undefined && scene !== loadedScene;
	if (scene !== undefined) loadedScene = scene;
	editorLoaded = true;
	// Acks an emitted import. A reserved-but-unemitted import is not
	// in-flight, so this can neither cancel nor acknowledge it — dispatch
	// proceeds exactly once in the outer loop.
	inFlightImport = null;
	if (
		freshInstance &&
		!loading &&
		pendingImport === null &&
		reservedImport === null &&
		sessionChart !== null
	) {
		reapplyCommittedChart();
	}
	dispatch();
};

const handleNoteImportError = () => {
	// Only an emitted import can fail. The Editor reports the error and does
	// not restart, so the chart it still shows is ready again and a later
	// queued import can go out now.
	if (inFlightImport === null) return;
	inFlightImport = null;
	dispatch();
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
	// reject with the previous chart still selected. The cached level source
	// stays immutable; MainTab edits metadata in place on the cloned editor
	// copy, so cloning here is what lets a later switch or remount restore
	// committed metadata rather than the abandoned draft.
	const editableDtx = dtx.clone();
	editableDtx.bpm ||= 120;
	const notes = editableDtx.parseNotes();
	const bpmNotes = editableDtx.parseBPMChanges();
	const chips = editableDtx.parseSoundChips({
		localPaths: sessionChart?.localSamplePaths ?? false
	});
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
	store.currentDtxFile.set(editableDtx);
	store.currentDifficulty.set(level.label);
	store.currentSoundChip.set(chips);
	current = level.id;
	committedChart = true;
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
		EventBus.on(EventType.NOTE_IMPORT_ERROR, handleNoteImportError);
	}
	let disconnected = false;
	return () => {
		if (disconnected) return;
		disconnected = true;
		connections--;
		// Every disconnect invalidates the session work started under it: bump
		// both sequences so late loads resolve silently and any not-yet-emitted
		// import is cancelled at its next re-check, drop queued and reserved
		// imports and clear loading so nothing stale applies or gets inherited.
		loadSeq++;
		importSeq++;
		pendingImport = null;
		reservedImport = null;
		loading = false;
		if (connections === 0) {
			// No shell remains: the Editor handshake is gone with the last
			// connection — an emitted import can never be acknowledged, so it
			// is released too — and the next connect waits for a fresh
			// EDITOR_LOADED. While a connection survives the Editor is still
			// loaded, so editorLoaded/inFlightImport are preserved and its
			// next import dispatches immediately instead of queueing forever.
			// loadedScene drops its reference to the dead scene so the next
			// EDITOR_LOADED reads as a fresh instance. isPreviewing goes false
			// too: the Preview scene died with the game, so a retained true
			// would leave the next mount's transport claiming a live preview.
			inFlightImport = null;
			editorLoaded = false;
			loadedScene = null;
			store.isPreviewing.set(false);
			EventBus.off(EventType.EDITOR_LOADED, handleEditorLoaded);
			EventBus.off(EventType.NOTE_IMPORT_ERROR, handleNoteImportError);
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
	importSeq++;
	// The blank chart is committed state like any other: keep a level-less
	// sessionChart so a remount re-applies the empty import and draft edits
	// cannot survive into a scene that never saw them.
	sessionChart = { levels: [], simfileId: null, simfile: null, localSamplePaths: false };
	committedChart = true;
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
	// queueImport only flags dispatchPending when called reentrantly, so a
	// reset inside a dispatch publish would otherwise return with
	// editorSession.state still showing the previous chart next to the
	// already-cleared stores. Publish here: the mutation is synchronous even
	// though the blank import's emission stays serialized.
	publish();
};

const setSoundChips = (chips: SoundChip[]): void => {
	store.currentSoundChip.set(chips);
};

// Whether any chart has committed to the stores this browser session —
// the committed blank from reset() counts. False only before the first
// commit, where remount rehydration has nothing to re-apply.
const hasCommittedChart = (): boolean => committedChart;

export const editorSession: {
	state: Readable<EditorSessionState>;
	connect(): () => void;
	open(chart: EditorChart): Promise<void>;
	switchDifficulty(id: string): Promise<void>;
	reset(dtx?: DTXFile, difficulty?: string | null): void;
	setSoundChips(chips: SoundChip[]): void;
	hasCommittedChart(): boolean;
} = {
	state,
	connect,
	open,
	switchDifficulty,
	reset,
	setSoundChips,
	hasCommittedChart
};
