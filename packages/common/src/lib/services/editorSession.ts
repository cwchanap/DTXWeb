import { get, writable, type Readable } from 'svelte/store';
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

export interface EditorChartOrigin {
	/** Which shell surface opened the chart. */
	kind: 'remote' | 'workspace' | 'import' | 'local';
	/** For kind 'workspace': name of the workspace the chart was opened from. */
	workspace?: string;
	/** For kind 'workspace': workspace-relative DTX path opened as currentDTX. */
	file?: string;
}

export interface EditorChart {
	levels: ChartLevel[]; // non-empty; levels[0] opens first
	simfileId?: string | null; // IFileProvider key and currentSimfileID (null = local)
	simfile?: SimFile | null;
	localSamplePaths?: boolean; // desktop: chip names honour #PATH_WAV
	origin?: EditorChartOrigin | null; // shell-recorded provenance, echoed in state
}

export interface EditorSessionState {
	levels: ChartLevel[];
	current: string | null; // id of the open level
	loading: boolean;
	ready: boolean; // the Editor scene has drawn the current chart
	origin: EditorChartOrigin | null; // provenance of the committed chart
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
	origin: EditorChartOrigin | null;
}

const state = writable<EditorSessionState>({
	levels: [],
	current: null,
	loading: false,
	ready: false,
	origin: null
});

let levels: ChartLevel[] = [];
let current: string | null = null;
let loading = false;
// Bumped by open/switchDifficulty/reset/disconnect; a load that finishes
// after the number changed is dropped so a late caller writes nothing.
let loadSeq = 0;
let sessionChart: SessionChart | null = null;
// Provenance of the chart whose stores are committed. sessionChart swaps
// eagerly at open() so levels/loading publish during the load, but origin
// must only move when the chart actually commits — otherwise a failed or
// superseded open would report the incoming chart's origin against the
// still-live outgoing chart's stores.
let committedOrigin: EditorChartOrigin | null = null;
// Set when a shell signals a chart replacement is coming (noteChartIntent
// before its fetch/parse, or open/switchDifficulty once their own load
// starts). While set, a fresh Editor instance must not rehydrate the
// outgoing chart — its notes would be editable only to be overwritten by
// the incoming load — and ready stays false because the fresh scene has
// nothing drawn. Cleared when the replacement commits (applyLevel), fails
// (applyLoaded), is cancelled (reset/cancelChartIntent), or a disconnect
// drops the load that carried the intent.
let chartIntentPending = false;
let pendingImport: PendingImport | null = null;
// Selected for dispatch: ready:false has been published but NOTE_IMPORT has
// not been emitted yet. A reset/disconnect (importSeq bump) or a newer
// queued import cancels it before emit; a reentrant EDITOR_LOADED is only a
// fresh loaded signal and leaves it alone, and neither does a replacement
// load merely starting — its import can only queue behind once it applies.
let reservedImport: PendingImport | null = null;
// Emitted through NOTE_IMPORT, awaiting acknowledgement by EDITOR_LOADED or
// failure through VALIDATION_ERROR.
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
// notes are gone and the committed chart must be re-dispatched.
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
			!chartIntentPending &&
			editorLoaded &&
			pendingImport === null &&
			reservedImport === null &&
			inFlightImport === null,
		origin: committedOrigin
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

// Rebuilds the committed level's import for a fresh Editor instance from
// the LIVE draft: store.editorNotes is the scene's note map synced on every
// edit and store.measureCount the live count, so reparsing the file would
// silently drop unsaved edits and the edited measure count. bpmNotes are
// file-derived and never user-edited, so they still come from the
// committed level's dtx.
const requeueChartImport = () => {
	const level = sessionChart?.levels.find((l) => l.id === current);
	const dtx = level?.dtx ?? get(store.currentDtxFile);
	if (!dtx) return;
	try {
		pendingImport = {
			notes: Object.values(get(store.editorNotes)).flat(),
			bpmNotes: dtx.parseBPMChanges(),
			measureCount: get(store.measureCount)
		};
	} catch (error) {
		console.error('[editorSession] could not rebuild the chart import:', error);
	}
};

const handleEditorLoaded = (scene?: object) => {
	// EDITOR_LOADED carries the Editor scene instance. A different instance
	// means the previous scene died with its game (remount): its notes are
	// gone, so with no chart work already queued the committed chart must be
	// re-dispatched or the fresh scene draws an empty grid. A scene.restart()
	// reuses the instance — its notes survived — so only a new instance
	// rehydrates; emits without a scene stay conservative. A load still in
	// flight will deliver its own import, so it suppresses rehydration too.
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
		!chartIntentPending &&
		pendingImport === null &&
		reservedImport === null &&
		sessionChart !== null &&
		current !== null
	) {
		requeueChartImport();
	}
	dispatch();
};

const handleValidationError = () => {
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
	// The chart's provenance commits with its stores: a load that fails or
	// is superseded before this point leaves committedOrigin on the chart
	// that is still live.
	committedOrigin = sessionChart?.origin ?? null;
	chartIntentPending = false;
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
		// This load's intent evaporated with it: the outgoing chart is still
		// committed, so rehydration/readiness may resume for it.
		chartIntentPending = false;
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
		// both sequences so late loads resolve silently and any not-yet-emitted
		// import is cancelled at its next re-check, drop queued and reserved
		// imports and clear loading so nothing stale applies or gets inherited.
		loadSeq++;
		importSeq++;
		pendingImport = null;
		reservedImport = null;
		loading = false;
		// The intent died with the connection that carried it: a later mount
		// may rehydrate the retained chart again.
		chartIntentPending = false;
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
	// The incoming chart's own load window is intent too: until applyLevel
	// commits, a fresh Editor instance must not rehydrate the outgoing
	// chart's draft into edits this load will overwrite.
	chartIntentPending = true;
	sessionChart = {
		levels: chart.levels,
		simfileId: chart.simfileId ?? null,
		simfile: chart.simfile ?? null,
		localSamplePaths: chart.localSamplePaths ?? false,
		origin: chart.origin ?? null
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
	chartIntentPending = true;
	loading = true;
	publish();
	await applyLoaded(level, seq);
};

const reset = (dtx?: DTXFile, difficulty?: string | null): void => {
	loadSeq++;
	importSeq++;
	sessionChart = null;
	levels = [];
	current = null;
	loading = false;
	committedOrigin = null;
	chartIntentPending = false;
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

// A shell calls this before starting the async work that precedes
// open()/reset() — the web page ahead of its remote fetch or file decode —
// so the session knows a different chart is coming while that work runs.
// Without it a fresh Editor instance could rehydrate the outgoing chart
// and mark it ready, letting the user edit notes the incoming load will
// overwrite. open/switchDifficulty raise the same flag for their own
// load; it clears on commit, failure, reset, cancel, or disconnect.
const noteChartIntent = (): void => {
	if (chartIntentPending) return;
	chartIntentPending = true;
	publish();
};

// Cancels an intent whose replacement will never arrive — e.g. a file
// import that failed to decode or parse before open() was reached. Must
// not be called for a superseded intent: the newer one owns the flag.
const cancelChartIntent = (): void => {
	if (!chartIntentPending) return;
	chartIntentPending = false;
	publish();
};

export const editorSession: {
	state: Readable<EditorSessionState>;
	connect(): () => void;
	open(chart: EditorChart): Promise<void>;
	switchDifficulty(id: string): Promise<void>;
	reset(dtx?: DTXFile, difficulty?: string | null): void;
	setSoundChips(chips: SoundChip[]): void;
	noteChartIntent(): void;
	cancelChartIntent(): void;
} = {
	state,
	connect,
	open,
	switchDifficulty,
	reset,
	setSoundChips,
	noteChartIntent,
	cancelChartIntent
};
