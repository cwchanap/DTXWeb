import { get, writable, type Readable } from 'svelte/store';
import store from '../store';
import { EventBus } from '../game/EventBus';
import EventType from '../game/EventType';
import { getFileProvider } from './fileProvider';
import { DTXFile, SoundChip } from '../chart/dtx';
import type { SimFile } from '../chart/simFile';
import { LaneMeasureNote } from '../chart/note';
import { containedPathWavDirectory } from '../chart/dtxReferences';

export interface ChartLevel {
	id: string; // unique per chart: the SET.def slot on web remote charts, the file name elsewhere
	label: string; // shown in pickers; written to currentDifficulty
	fileName: string; // path read through IFileProvider when dtx is absent (may repeat across slots)
	dtx?: DTXFile; // already parsed reusable source; the session clones it before exposing it to the editor
	sampleDir?: string; // web remote: the chart's folder inside the simfile, e.g. 'song'
}

export interface EditorChart {
	levels: ChartLevel[]; // non-empty; levels[0] opens first unless initialLevelId names another
	initialLevelId?: string; // level to open first, used when retrying a chart whose preferred level failed
	simfileId?: string | null; // IFileProvider key and currentSimfileID (null = local)
	simfile?: SimFile | null;
	localSamplePaths?: boolean; // desktop: chip names honour #PATH_WAV
}

export interface EditorOpenOptions {
	waitForImport?: boolean; // resolve only after the Editor accepts the import; reject if it fails or is superseded
}

/**
 * The platform-supplied destination for {@link editorSession.save}. The
 * session owns the order of the steps; the target only touches platform
 * files. Desktop implements this over the Tauri write command.
 */
export interface ChartSaveTarget {
	/**
	 * Copies sounds added in the editor (each carries its picked `file`) into
	 * the song folder or the `#PATH_WAV` folder. Sounds already copied are
	 * recognised by content and reused, so a retry never adds duplicates and
	 * never replaces a different file — a taken name is avoided with a free
	 * name such as `kick_2.wav`.
	 *
	 * Returns only the renames, keyed by the CHIP OBJECT (occurrence identity):
	 * chip -> the fileName the copy was written under, for every sound that
	 * had to be renamed. Duplicate definitions of one id are separate chips,
	 * so an id-keyed map could not carry both renames. `fileName` is the open
	 * level's ChartLevel.fileName: the sounds land in that folder or its
	 * contained `#PATH_WAV`, so a target must treat it as the write's
	 * destination when guarding the save. `soundDirectory` is the contained
	 * `#PATH_WAV` folder captured from the chart SNAPSHOT at save start (''
	 * when there is none): a target must use it for the copies instead of
	 * re-reading live editor state, which a concurrent chart switch would
	 * already have moved.
	 */
	copyAddedSounds(
		chips: SoundChip[],
		fileName: string,
		soundDirectory: string
	): Promise<Map<SoundChip, string>>;
	/** Replaces the open chart's file with `text`, written atomically.
	 * `fileName` is the open level's ChartLevel.fileName. */
	writeChart(fileName: string, text: string): Promise<void>;
}

export interface EditorSessionState {
	levels: ChartLevel[];
	current: string | null; // id of the open level
	loading: boolean;
	ready: boolean; // the Editor scene has drawn the current chart
	hasUnsavedChanges: boolean; // the open chart has edits not yet saved
}

interface PendingImport {
	notes: LaneMeasureNote[];
	bpmNotes: Record<string, number>;
	measureCount?: number;
	transaction?: ImportTransaction;
	outcome?: ImportOutcome;
}

interface SessionChart {
	levels: ChartLevel[];
	simfileId: string | null;
	simfile: SimFile | null;
	localSamplePaths: boolean;
	// Level-less blank chart only: immutable reset defaults used to restore
	// metadata when a fresh Editor is remounted. The stores get clones; users
	// edit those clones in place.
	blank?: {
		dtx: DTXFile | null;
		difficulty: string | null;
	};
}

interface ChartSnapshot {
	sessionChart: SessionChart | null;
	levels: ChartLevel[];
	current: string | null;
	committedChart: boolean;
	simfileId: string | null;
	simfile: SimFile | null;
	dtxFile: DTXFile | null;
	difficulty: string | null;
	soundChips: SoundChip[];
	editorNotes: Record<string, LaneMeasureNote[]>;
	measureCount: number;
	editCount: number;
	savedEditCount: number;
}

interface ImportTransaction {
	levelId: string;
	dtx: DTXFile;
	rollback: ChartSnapshot;
}

interface ImportOutcome {
	promise: Promise<void>;
	resolve: () => void;
	reject: (error: Error) => void;
}

// One save request: its caller's target plus the chart it was requested
// for, captured at call time. A queued follow-up runs only if this chart
// is still the active working instance when the attempt starts, and the
// level list it captured tells a remount's re-apply whether this save is
// its own chart's.
interface SaveRequest {
	target: ChartSaveTarget;
	levelId: string | null;
	dtx: DTXFile | null;
	levels: ChartLevel[];
	// Assigned before this request's attempt starts, and resolved from that
	// attempt's finally — slightly before the attempt promise itself
	// settles. It marks the attempt's settlement, success or failure.
	settled?: Promise<void>;
	// Set when the attempt failed: a remount's deferred re-apply needs the
	// OUTCOME, not just the settlement, to decide between the draft (failed
	// save — the working copy must stay) and the stored copy.
	failed?: boolean;
}

const state = writable<EditorSessionState>({
	levels: [],
	current: null,
	loading: false,
	ready: false,
	hasUnsavedChanges: false
});

let levels: ChartLevel[] = [];
let current: string | null = null;
let loading = false;
// Bumped by every apply — applyLoaded (open/switchDifficulty), a remount
// re-apply's applyLevel, reset and the disconnect path. A remount re-apply
// waiting on its chart's save captures the number and applies only if it
// still matches, so any later apply supersedes the waiter.
let applySeq = 0;
// Bumped by open/switchDifficulty/reset/disconnect; a load that finishes
// after the number changed is dropped so a late caller writes nothing.
// Save completion never reads it — completion is bound to chart identity
// (the working instance the save started from).
let loadSeq = 0;
let sessionChart: SessionChart | null = null;
// Set once a chart commits to the stores this browser session — applyLevel
// for a level, reset for the blank chart. Disconnect retains it; only an
// import rollback for the first commit restores false. Mount paths read it
// to tell a retained chart apart from "never committed", where remount
// rehydration skips while informal draft edits can still accumulate in the
// stores.
let committedChart = false;
// Unsaved tracking: every user edit bumps the count, a save records the
// count from when it started, and the chart is unsaved while the two
// differ — so an edit made during a save keeps the chart unsaved, which a
// plain flag could not express. Loading and resetting start clean.
let editCount = 0;
let savedEditCount = 0;
// One save runs at a time. Saves pressed while one runs queue ONE follow-up
// that picks up the latest edits; the queued attempt carries its own target
// and chart, and each call settles with its attempt's outcome — an older
// failure is never hidden by a newer run. Requests for the SAME chart
// identity, target AND working instance coalesce into the queued entry (a
// platform's repeated Ctrl+S stays one write); an incompatible request —
// another chart, another target, a new working instance after a
// switch-and-return — REPLACES the queued one, so the newest save intent is
// what runs and the queue never accumulates entries.
let saveRunning = false;
let queuedSave: {
	request: SaveRequest;
	promise: Promise<void>;
	handoff: (attempt: Promise<void>) => void;
	/** Settles THIS entry's promise with its own rejection when a newer
	 * request takes the slot (R13′: a caller never receives the outcome of an
	 * attempt that began before its call). */
	reject: (reason?: unknown) => void;
} | null = null;
const sameSaveKey = (a: SaveRequest, b: SaveRequest): boolean =>
	a.target === b.target &&
	a.levelId === b.levelId &&
	a.levels === b.levels &&
	// The working instance is part of the identity: a stale follow-up for a
	// superseded instance (switch away and back clones the chart) must never
	// swallow a save pressed for the fresh one.
	a.dtx === b.dtx;
// The running attempt's request: a remount re-apply defers only for a
// save bound to its own chart — the level id and level list it captured —
// and waits on that request's settled promise, then on any same-chart
// follow-up that started behind it, never on a foreign chart's request.
let saveRequest: SaveRequest | null = null;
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
// A fresh Editor arrived while a replacement load was in flight. If that
// load fails, no import will arrive to fill the blank scene, so the failure
// path owes it the previously committed chart.
let deferredRehydration = false;
let connections = 0;
// Serializes dispatch: publish() notifies subscribers synchronously and one
// may queueImport/emit EDITOR_LOADED/reset/disconnect reentrantly. Nested
// calls only flag dispatchPending; the outer loop drains the newest work —
// recursive emits are not allowed.
let dispatching = false;
let dispatchPending = false;

const createImportOutcome = (): ImportOutcome => {
	let resolve!: () => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<void>((promiseResolve, promiseReject) => {
		resolve = promiseResolve;
		reject = promiseReject;
	});
	return { promise, resolve, reject };
};

const supersededImportError = (): Error => new Error('Chart import was superseded');

const settleImportOutcome = (outcome: ImportOutcome | undefined, error?: Error) => {
	if (!outcome) return;
	// Promise settlement is first-write-wins, which is exactly the import
	// outcome's semantics when teardown and supersession race.
	if (error) outcome.reject(error);
	else outcome.resolve();
};

const cancelImport = (imp: PendingImport | null) => {
	if (imp) settleImportOutcome(imp.outcome, supersededImportError());
};

// Only acceptance-gated imports roll back on disconnect: their callers defer
// workspace selection and sample publication until the Editor acknowledges the
// import. Ordinary opens remain committed once applied, so the identity check
// must not clobber a newer intentional state.
const rollbackCanceledImport = (imp: PendingImport | null) => {
	const transaction = imp?.outcome ? imp.transaction : undefined;
	if (!transaction) return;
	if (current === transaction.levelId && get(store.currentDtxFile) === transaction.dtx) {
		restoreChartSnapshot(transaction.rollback);
	}
};

// Whether the editor scene currently holds THIS chart: the loaded handshake
// exists and no import is queued, reserved or still awaiting acknowledgement.
// Until that, store.editorNotes still holds whatever was open before (often
// nothing) — a save would write it over the file and erase the chart's notes
// on disk, so save and the platforms' Save controls read this.
const isChartReady = (): boolean =>
	editorLoaded && pendingImport === null && reservedImport === null && inFlightImport === null;

const publish = () => {
	state.set({
		levels,
		current,
		loading,
		ready: isChartReady(),
		hasUnsavedChanges: editCount !== savedEditCount
	});
};

const captureChartSnapshot = (): ChartSnapshot => ({
	sessionChart,
	levels,
	current,
	committedChart,
	simfileId: get(store.currentSimfileID),
	simfile: get(store.currentSimfile),
	dtxFile: get(store.currentDtxFile),
	difficulty: get(store.currentDifficulty),
	soundChips: get(store.currentSoundChip),
	editorNotes: get(store.editorNotes),
	measureCount: get(store.measureCount),
	editCount,
	savedEditCount
});

const restoreChartSnapshot = (snapshot: ChartSnapshot) => {
	sessionChart = snapshot.sessionChart;
	levels = snapshot.levels;
	current = snapshot.current;
	committedChart = snapshot.committedChart;
	store.currentSimfileID.set(snapshot.simfileId);
	store.currentSimfile.set(snapshot.simfile);
	store.currentDtxFile.set(snapshot.dtxFile);
	store.currentDifficulty.set(snapshot.difficulty);
	store.currentSoundChip.set(snapshot.soundChips);
	store.editorNotes.set(snapshot.editorNotes);
	store.measureCount.set(snapshot.measureCount);
	editCount = snapshot.editCount;
	savedEditCount = snapshot.savedEditCount;
};

const stopPreview = () => {
	EventBus.emit(EventType.STOP_PREVIEW);
	store.isPreviewing.set(false);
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
					cancelImport(imp);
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
	cancelImport(pendingImport);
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
		// The blank re-apply is an apply: it supersedes remount re-apply
		// waiters captured before it, like any other apply.
		applySeq++;
		store.currentDtxFile.set(sessionChart.blank?.dtx?.clone() ?? null);
		store.currentDifficulty.set(sessionChart.blank?.difficulty ?? null);
		store.currentSoundChip.set([]);
		// The re-applied blank is the committed chart: draft edits died with
		// the previous scene, so the session reads as saved again.
		editCount = 0;
		savedEditCount = 0;
		queueImport({ notes: [], bpmNotes: {}, measureCount: 10 });
		return;
	}
	const chart = sessionChart;
	const levelId = current;
	const level = chart?.levels.find((candidate) => candidate.id === levelId);
	if (!chart || !level?.dtx || levelId === null) return;
	// A remount re-apply defers only when the in-flight save belongs to the
	// chart being re-applied — the level identity and level list the save
	// captured. A remount of a different chart applies immediately and never
	// waits on a foreign save.
	const request = saveRunning ? saveRequest : null;
	if (!request || request.levelId !== levelId || request.levels !== chart.levels) {
		applyLevel(level, level.dtx, chart);
		return;
	}
	// This chart's own save may be about to replace the stored copy this
	// re-apply would show (its written text lands in level.dtx). Wait on
	// THIS chart's whole save chain — the running request, then any
	// same-chart follow-up that started behind it, success or failure — so
	// what is applied is exactly what the file ends up holding: an edit
	// made during the window that the user also saved is on disk and
	// therefore shown; an unsaved one follows the remount semantic. A
	// request of another chart is never awaited.
	const seq = applySeq;
	void (async () => {
		let pending: SaveRequest | null = request;
		let failed = false;
		while (pending) {
			try {
				await pending.settled;
			} catch {
				// settled never rejects; the outcome rides request.failed.
			}
			failed = pending.failed === true;
			// A same-chart follow-up that started meanwhile is part of this
			// chart's chain and is waited on too. The request just awaited is
			// gone from saveRequest at this point — its handoff replaced it or
			// the chain ended — so this never re-awaits a settled request.
			const next = saveRunning ? saveRequest : null;
			pending =
				next && next.levelId === levelId && next.levels === chart.levels ? next : null;
		}
		// A later apply — a load, a reset, the fresh scene's own re-apply,
		// a disconnect — superseded this waiter: drop it silently, there is
		// no state to clean up.
		if (seq !== applySeq) return;
		// A load, reset, newer chart or disconnect took over while waiting:
		// its own import fills the fresh scene instead. The deferred
		// re-apply belongs to this chart only — a chart change drops it
		// without side effects (the switch already applied the new chart).
		if (
			loading ||
			sessionChart !== chart ||
			current !== levelId ||
			pendingImport !== null ||
			reservedImport !== null ||
			!editorLoaded
		) {
			return;
		}
		// The waited-for save FAILED and this chart is still current: the
		// working copy the user was editing is NOT what is on disk, so the
		// stale stored copy must not replace it. Re-apply the draft — read
		// now, so edits made during the wait are on it — and keep the unsaved
		// counts (narrowing R16: a failed same-chart save no longer reads
		// clean; the draft stays recoverable and unsaved).
		if (failed) {
			const draft = get(store.currentDtxFile);
			if (!draft) return;
			const counts = { editCount, savedEditCount };
			// The DRAFT plus the store-only edits read at apply time: the live
			// note map becomes the fresh scene's import and the live chips stay
			// in the store — re-parsing the draft's source lines would lose the
			// note and sound work (I3).
			applyLevel(level, draft, chart, false, {
				notes: get(store.editorNotes),
				chips: get(store.currentSoundChip)
			});
			editCount = counts.editCount;
			savedEditCount = counts.savedEditCount;
			publish();
			return;
		}
		// Read now, not at capture time: a save that settled during the
		// wait contributed its written copy to level.dtx.
		const appliedDtx = level.dtx;
		if (!appliedDtx) return;
		applyLevel(level, appliedDtx, chart);
	})();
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
	if (inFlightImport) settleImportOutcome(inFlightImport.outcome);
	inFlightImport = null;
	if (freshInstance && loading && sessionChart !== null) {
		deferredRehydration = true;
	}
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

const handleNoteImportError = (message?: unknown) => {
	// Only an emitted import can fail. The Editor reports the error and does
	// not restart, so the chart it still shows is ready again and a later
	// queued import can go out now.
	if (inFlightImport === null) return;
	const failed = inFlightImport;
	inFlightImport = null;
	settleImportOutcome(
		failed.outcome,
		message instanceof Error
			? message
			: new Error(typeof message === 'string' ? message : 'Chart import failed')
	);
	// applyLevel commits optimistically so the shell can draw the new chart as
	// soon as the import acknowledgement arrives. If the import fails instead,
	// restore the chart that was consistent before that optimistic commit — but
	// never over a newer reset/chart application that has already replaced it.
	if (
		failed.transaction &&
		current === failed.transaction.levelId &&
		get(store.currentDtxFile) === failed.transaction.dtx
	) {
		restoreChartSnapshot(failed.transaction.rollback);
	}
	// NOTE_IMPORT_ERROR is emitted reentrantly from the Editor's NOTE_IMPORT
	// handler, so dispatch() below can only flag work for the outer loop.
	// Publish the rollback now: later error listeners (the shell pickers) run
	// before that outer loop and must not read the failed chart selection.
	publish();
	dispatch();
};

const loadLevel = async (level: ChartLevel, chart: SessionChart): Promise<DTXFile> => {
	if (level.dtx) return level.dtx;
	const file = await getFileProvider().getFile(chart.simfileId, level.fileName);
	if (!file) {
		throw new Error(`Could not read ${level.fileName}`);
	}
	const dtx = new DTXFile(file, level.label);
	await dtx.parse();
	// The caller caches level.dtx only after its sequence check passes, so a
	// stale load cannot overwrite the cache with another simfile's chart.
	return dtx;
};

const applyLevel = (
	level: ChartLevel,
	dtx: DTXFile,
	chart: SessionChart,
	waitForImport = false,
	/** The working draft's store-only state (I3): when supplied, the import
	 * carries THESE notes and the store gets THESE chips instead of what
	 * re-parsing `dtx`'s source lines would find — edits that never reached
	 * the source survive a re-apply. */
	working?: { notes: Record<string, LaneMeasureNote[]>; chips: SoundChip[] }
): ImportOutcome | undefined => {
	// All parse work runs before any session or store write: a parse failure
	// must reject with the previous chart still selected. The cached
	// level source stays immutable; MainTab edits metadata in place on the
	// cloned editor copy, so cloning here is what lets a later switch or
	// remount restore committed metadata rather than the abandoned draft.
	const editableDtx = dtx.clone();
	editableDtx.bpm ||= 120;
	// The import speaks flat notes; the store holds them lane-grouped.
	const notes = working ? Object.values(working.notes).flat() : editableDtx.parseNotes();
	const bpmNotes = editableDtx.parseBPMChanges();
	const chips = (() => {
		if (working) return working.chips;
		const parsed = editableDtx.parseSoundChips({ localPaths: chart.localSamplePaths });
		if (level.sampleDir) {
			for (const chip of parsed) {
				// parseSoundChips set the lookup path (bare lowercase name on the
				// web, contained #PATH_WAV folder with localPaths); the chart's
				// sub-folder goes in front of it — never rebuilt from fileName.
				if (chip.path) chip.path = `${level.sampleDir}/${chip.path}`;
			}
		}
		return parsed;
	})();
	// A queued import has not reached the scene, so its optimistic stores are
	// not a consistent rollback target. Anchor to the chart that queued import
	// itself would have rolled back to — the last chart actually delivered.
	const rollback = pendingImport?.transaction?.rollback ?? captureChartSnapshot();
	// Every apply supersedes remount re-apply waiters captured earlier.
	applySeq++;
	// The new chart starts clean; the rollback snapshot above keeps the
	// previous chart's counts so a failed import restores its unsaved state.
	editCount = 0;
	savedEditCount = 0;
	sessionChart = chart;
	levels = chart.levels;
	// The id lands before the chips so Preview resolves them against the new
	// simfile, as DTXSwitcherModal requires.
	store.currentSimfileID.set(chart.simfileId);
	store.currentSimfile.set(chart.simfile);
	store.currentDtxFile.set(editableDtx);
	store.currentDifficulty.set(level.label);
	store.currentSoundChip.set(chips);
	current = level.id;
	committedChart = true;
	const outcome = waitForImport ? createImportOutcome() : undefined;
	queueImport({
		notes,
		bpmNotes,
		transaction: { levelId: level.id, dtx: editableDtx, rollback },
		outcome
	});
	deferredRehydration = false;
	return outcome;
};

// Shared tail of open/switchDifficulty: a stale load resolves silently, a
// current one caches the parse on the level and commits through applyLevel.
// When the caller waits for import acceptance, applyLevel's outcome promise
// carries the Editor handshake result instead of settling at queue time.
const applyLoaded = async (
	level: ChartLevel,
	seq: number,
	chart: SessionChart,
	waitForImport = false
): Promise<void> => {
	let outcome: ImportOutcome | undefined;
	let stale = false;
	try {
		const dtx = await loadLevel(level, chart);
		if (seq !== loadSeq) {
			stale = true;
		} else {
			loading = false;
			outcome = applyLevel(level, dtx, chart, waitForImport);
			level.dtx = dtx;
			publish();
		}
	} catch (error) {
		if (seq !== loadSeq) {
			stale = true;
		} else {
			loading = false;
			if (deferredRehydration) {
				deferredRehydration = false;
				reapplyCommittedChart();
			}
			publish();
			throw error;
		}
	}
	if (stale) {
		if (waitForImport) throw supersededImportError();
		return;
	}
	if (outcome) await outcome.promise;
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
		// the sequences so late loads resolve silently, remount re-apply
		// waiters drop, and any not-yet-emitted import is cancelled at its
		// next re-check, drop queued and reserved imports and clear loading
		// so nothing stale applies or gets inherited.
		loadSeq++;
		importSeq++;
		applySeq++;
		cancelImport(pendingImport);
		rollbackCanceledImport(pendingImport);
		cancelImport(reservedImport);
		rollbackCanceledImport(reservedImport);
		pendingImport = null;
		reservedImport = null;
		loading = false;
		deferredRehydration = false;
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
			cancelImport(inFlightImport);
			rollbackCanceledImport(inFlightImport);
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

const open = async (chart: EditorChart, options: EditorOpenOptions = {}): Promise<void> => {
	if (chart.levels.length === 0) {
		throw new Error('Cannot open a chart with no levels');
	}
	const initialLevel =
		chart.initialLevelId === undefined
			? chart.levels[0]
			: chart.levels.find((level) => level.id === chart.initialLevelId);
	if (!initialLevel) {
		throw new Error(`Unknown level id: ${chart.initialLevelId}`);
	}
	// The candidate stays local until its first level applies. A failed or
	// stale open must not point the session's level list at a chart whose
	// notes never reached the editor.
	const nextChart: SessionChart = {
		levels: chart.levels,
		simfileId: chart.simfileId ?? null,
		simfile: chart.simfile ?? null,
		localSamplePaths: chart.localSamplePaths ?? false
	};
	const seq = ++loadSeq;
	stopPreview();
	loading = true;
	publish();
	await applyLoaded(initialLevel, seq, nextChart, options.waitForImport ?? false);
};

const switchDifficulty = async (id: string): Promise<void> => {
	const chart = sessionChart;
	const level = chart?.levels.find((l) => l.id === id);
	if (!chart || !level) {
		throw new Error(`Unknown level id: ${id}`);
	}
	const seq = ++loadSeq;
	stopPreview();
	loading = true;
	publish();
	await applyLoaded(level, seq, chart);
};

const reset = (dtx?: DTXFile, difficulty?: string | null): void => {
	loadSeq++;
	importSeq++;
	applySeq++;
	// The blank chart is committed state like any other: keep a level-less
	// sessionChart so a remount re-applies the empty import and draft edits
	// cannot survive into a scene that never saw them.
	sessionChart = {
		levels: [],
		simfileId: null,
		simfile: null,
		localSamplePaths: false,
		blank: { dtx: dtx?.clone() ?? null, difficulty: difficulty ?? null }
	};
	committedChart = true;
	editCount = 0;
	savedEditCount = 0;
	levels = [];
	current = null;
	loading = false;
	deferredRehydration = false;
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

// Rebases the lookup path onto a renamed file the way SoundTab's changeFile
// does, so provider lookups keep working after a rename.
const rebaseChipPath = (chip: SoundChip, oldName: string): void => {
	if (!chip.path) return;
	const keepsPrefix =
		oldName.length === 0 || chip.path.toLowerCase().endsWith(oldName.toLowerCase());
	if (keepsPrefix) {
		chip.path =
			chip.path.slice(0, chip.path.length - oldName.length) + chip.fileName.toLowerCase();
	}
};

const copyChip = (chip: SoundChip): SoundChip => {
	const copy = new SoundChip(
		chip.label,
		chip.id,
		chip.volume,
		chip.pan,
		chip.fileName,
		chip.file
	);
	copy.path = chip.path;
	copy.uid = chip.uid;
	copy.fileTouched = chip.fileTouched;
	return copy;
};

// Deep-enough copy shielding the written text from edits made while the
// save is in flight: the editor mutates the shared LaneMeasureNote groups in
// place (addNote/removeNote push into or replace the nested note array), so
// each group and every note entry must be copied too.
const copyNotes = (notes: Record<string, LaneMeasureNote[]>): Record<string, LaneMeasureNote[]> =>
	Object.fromEntries(
		Object.entries(notes).map(([lane, laneNotes]) => [
			lane,
			laneNotes.map(
				(note) =>
					new LaneMeasureNote(
						note.measure,
						note.laneID,
						note.notes.map((entry) => ({ ...entry })),
						note.measureLength
					)
			)
		])
	);

const runSave = async (target: ChartSaveTarget): Promise<void> => {
	const liveDtx = get(store.currentDtxFile);
	const level = levels.find((candidate) => candidate.id === current);
	if (!liveDtx || !level) {
		throw new Error('No chart is open');
	}
	// The refusal must precede every target call: before the import lands the
	// store's notes are not this chart's, and writing them would erase the
	// notes on disk. Every attempt — first or queued follow-up — goes through
	// here, so every caller is covered.
	if (!isChartReady()) {
		throw new Error(
			'The chart is still loading; nothing was written. Try again once it has finished opening.'
		);
	}
	// Writing back would destroy the bytes the reader could not decode, and
	// the refusal must leave the song folder untouched.
	if (liveDtx.hasDamagedBytes) {
		throw new Error(
			'This chart has unreadable bytes and cannot be saved without losing data. Nothing was written.'
		);
	}
	// Values ride DTX lines, where a `;` starts a comment: unrepresentable
	// authored values are refused by the shared serialization path (I7) — the
	// preflight below throws before any target call, so nothing is copied or
	// written.
	// The save works on a copy of the fields, notes and sounds taken when it
	// starts; edits made meanwhile stay live and stay unsaved.
	const editCountAtStart = editCount;
	const snapshot = liveDtx.clone();
	const notes = copyNotes(get(store.editorNotes));
	const sounds = get(store.currentSoundChip).map(copyChip);
	// Preflight the note serialization BEFORE any target call: the exact
	// position check can refuse the chart, and refusing must leave the song
	// folder untouched — no sound copied, no chart written. The same text is
	// reused unless a copy rename changed a file name, in which case the
	// final serialization runs once more with the renamed chips.
	const preflightText = snapshot.toDtxText(notes, { sounds });
	// The copies' destination comes from the SNAPSHOT (contained #PATH_WAV
	// folder, '' when none) — captured before any await so a chart switched
	// mid-save cannot move where the sounds land (I1).
	const soundDirectory = containedPathWavDirectory(snapshot.pathWav) ?? '';
	const renames: { savedChip: SoundChip; fileName: string }[] = [];
	for (const [chip, fileName] of await target.copyAddedSounds(
		sounds.filter((chip) => chip.file),
		level.fileName,
		soundDirectory
	)) {
		// The rename is keyed by occurrence identity: find the snapshot chip
		// this target copied, not the first chip of its id.
		const savedChip = sounds.find((candidate) => candidate === chip);
		if (!savedChip || savedChip.fileName === fileName) continue;
		const oldName = savedChip.fileName;
		savedChip.fileName = fileName;
		rebaseChipPath(savedChip, oldName);
		renames.push({ savedChip, fileName });
	}
	const text = renames.length > 0 ? snapshot.toDtxText(notes, { sounds }) : preflightText;
	await target.writeChart(level.fileName, text);
	// Step 3 uses exactly the text that was written: the stored copy of the
	// chart that was saved is now exactly that text — whether or not the
	// chart is still the active one — so a later switch or remount restores
	// the saved version.
	const saved = new DTXFile(undefined, level.label);
	await saved.parseFromText(text);
	level.dtx = saved;
	// The live refresh and the saved mark belong to the working instance
	// the save started from: identity, not the load sequence, decides. A
	// disconnect or a failed open moves the load sequence without replacing
	// the chart, while a load or a remount re-apply exposes a different
	// instance whose counts are not this save's business.
	if (get(store.currentDtxFile) === liveDtx) {
		liveDtx.sourceText = text;
		liveDtx.lines = [...saved.lines];
		let liveRenamed = false;
		for (const { savedChip, fileName } of renames) {
			// A rename is applied to every live chip this save copied — the id
			// AND the same file: duplicate definitions of one id with different
			// files rename separately, identical twins rename together, and a
			// chip whose file this save never saw is left alone.
			for (const liveChip of get(store.currentSoundChip)) {
				if (
					liveChip.id !== savedChip.id ||
					liveChip.file !== savedChip.file ||
					liveChip.fileName === fileName
				) {
					continue;
				}
				const oldName = liveChip.fileName;
				liveChip.fileName = fileName;
				rebaseChipPath(liveChip, oldName);
				liveRenamed = true;
			}
		}
		if (liveRenamed) store.currentSoundChip.set([...get(store.currentSoundChip)]);
		// An edit made during the save bumped the count past editCountAtStart
		// and keeps the chart unsaved.
		savedEditCount = editCountAtStart;
	}
	publish();
};

// One attempt: the save runs on a snapshot of whatever chart is open when
// it starts, and a queued follow-up — which carries its own target and
// chart — starts right after it, whether it passed or failed.
const runAttempt = (request: SaveRequest): Promise<void> => {
	// The request and its settled promise are published BEFORE the attempt
	// starts: a remount triggered synchronously from inside the target (for
	// example from copyAddedSounds) already sees the running request and
	// waits on it instead of applying the pre-save stored copy.
	let settle!: () => void;
	const settled = new Promise<void>((resolve) => {
		settle = resolve;
	});
	request.settled = settled;
	saveRequest = request;
	const attempt = (async () => {
		request.failed = false;
		try {
			// The chart this request captured must still be the active
			// working instance when the attempt starts — otherwise nothing is
			// written through its target and the caller is told why.
			if (current !== request.levelId || get(store.currentDtxFile) !== request.dtx) {
				throw new Error('The chart changed before the save could run');
			}
			await runSave(request.target);
		} catch (error) {
			request.failed = true;
			throw error;
		} finally {
			// saveRunning stays true across the handoff, so no third save can
			// start between this attempt settling and the follow-up beginning.
			if (queuedSave) {
				const next = queuedSave;
				queuedSave = null;
				next.handoff(runAttempt(next.request));
			} else {
				saveRunning = false;
			}
			// Resolving `settled` here — while this body is still running, so
			// before the attempt promise settles — queues a waiter's
			// continuation ahead of every caller awaiting this attempt, and a
			// remount re-apply therefore lands before the caller resumes.
			settle();
		}
	})();
	return attempt;
};

/** A displaced queued request settles with this rejection (R13′) — expected
 * queuing behavior, not a write failure. Classified by identity, so a genuine
 * write failure that happens to carry the same message is never mistaken for
 * it; the notification path filters this type out while the promise keeps
 * rejecting. */
export class SaveSupersededError extends Error {
	constructor() {
		super('Superseded by a newer save');
		this.name = 'SaveSupersededError';
	}
}

/** Whether a save rejection is the session's OWN supersession outcome: a
 * queued request displaced by a newer one settles with this rejection (R13′)
 * — expected queuing behavior, not a write failure, so the notification path
 * filters it out while the promise keeps rejecting. */
export const isSupersededSaveError = (error: unknown): boolean =>
	error instanceof SaveSupersededError;

const save = (target: ChartSaveTarget): Promise<void> => {
	// The request binds to the chart open right now, so a queued follow-up
	// can never write a different chart through this target.
	const request: SaveRequest = {
		target,
		levelId: current,
		dtx: get(store.currentDtxFile),
		levels
	};
	if (saveRunning) {
		// The ONE follow-up slot: same chart, target and working instance
		// coalesce into the queued entry — later presses share it, and it
		// snapshots at its own start, so it still writes the newest edits.
		// An incompatible request replaces the queued one (the newest save
		// intent is what runs; a stale follow-up for a superseded working
		// instance is not kept).
		if (queuedSave) {
			if (sameSaveKey(queuedSave.request, request)) return queuedSave.promise;
			// R13′: the displaced request's caller settles with its OWN
			// rejection before the slot is reused — it must never receive the
			// replacement's outcome. The replacement gets its own promise.
			queuedSave.reject(new SaveSupersededError());
		}
		let handoff!: (attempt: Promise<void>) => void;
		let resolveQueued!: () => void;
		let rejectQueued!: (reason?: unknown) => void;
		const gate = new Promise<Promise<void>>((resolveGate) => (handoff = resolveGate));
		const promise = new Promise<void>((resolve, reject) => {
			resolveQueued = resolve;
			rejectQueued = reject;
		});
		// The gate ADOPTS the handed-off attempt promise (resolving a promise
		// with a thenable adopts it), so settling the gate settles this
		// promise with the queued attempt's own outcome — not the outcome of
		// the attempt now running. A supersede rejection wins first; the late
		// adoption settles the already rejected promise as a no-op.
		gate.then(resolveQueued, rejectQueued);
		queuedSave = { request, promise, handoff, reject: rejectQueued };
		return promise;
	}
	saveRunning = true;
	return runAttempt(request);
};

// One call for every user-reported edit: note edits, saved chart fields and
// sound edits all report through here.
const markUnsaved = (): void => {
	editCount++;
	publish();
};

// Whether any chart has committed to the stores this browser session —
// the committed blank from reset() counts. False only before the first
// commit, where remount rehydration has nothing to re-apply.
const hasCommittedChart = (): boolean => committedChart;

export const editorSession: {
	state: Readable<EditorSessionState>;
	connect(): () => void;
	open(chart: EditorChart, options?: EditorOpenOptions): Promise<void>;
	switchDifficulty(id: string): Promise<void>;
	reset(dtx?: DTXFile, difficulty?: string | null): void;
	setSoundChips(chips: SoundChip[]): void;
	hasCommittedChart(): boolean;
	markUnsaved(): void;
	save(target: ChartSaveTarget): Promise<void>;
} = {
	state,
	connect,
	open,
	switchDifficulty,
	reset,
	setSoundChips,
	hasCommittedChart,
	markUnsaved,
	save
};
