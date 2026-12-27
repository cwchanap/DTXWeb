// Reexport your entry components here
export { SimFile } from './chart/simFile';
export { DTXFile, SoundChip, type DtxExportControls } from './chart/dtx';
export { LaneMeasureNote } from './chart/note';
export {
	decodeFileWithEncodingDetection,
	decodeArrayBufferWithBomDetection,
	readChartText,
	encodeChartText
} from './chart/encoding-utils';
export { containedPathWavDirectory } from './chart/dtxReferences';
export {
	parseSetDef,
	normalizeSetDefFileName,
	type ParsedSetDef,
	type SetDefLevel
} from './chart/setDef';

// Export utilities
export {
	normalizePosition,
	canonicalizeCellOffset,
	snapCellOffsetToBarline,
	parseNoteKey
} from './utils/position';
export { formatLevel, normalizeLevel } from './utils/level';
export { isUserTyping } from './utils/isUserTyping';
export { normalizeAudioReference } from './audio/reference';

// Export constants
export { VALID_DTX_FILE_EXTENSIONS, isValidDtxFileExtension, isValidDtxFile } from './constants';

// Export current simfile model (D1 row types live in dtx-api under src/db)
export type { SimfileModel, SimfileDtxFile, SimfileAssetFile } from './types/simfile';

// Game classes are exported in './game' to avoid SSR issues with Phaser
// Import from '@dtx/common/game' instead of '@dtx/common' for game classes

// Export store
export { default as store } from './store';

// Export file provider interface (implementations stay in respective packages)
export type { IFileProvider } from './services/fileProvider';
export { setFileProvider, getFileProvider } from './services/fileProvider';

// Shared editor session — plain TS over the stores/EventBus, no Phaser, so it
// stays safe in this SSR-clean barrel.
export {
	editorSession,
	isSupersededSaveError,
	SaveSupersededError,
	type ChartLevel,
	type ChartSaveTarget,
	type EditorChart,
	type EditorOpenOptions,
	type EditorSessionState
} from './services/editorSession';

// Notation model (pure; safe for SSR — no Phaser/Svelte)
export {
	laneToStaff,
	staffKey,
	PLAYABLE_DRUM_LANES,
	GM_IMPORT_LANE,
	type DrumStaff
} from './notation/drumMapping';
export {
	TICKS_PER_WHOLE,
	DURATION_TABLE,
	type NotationNoteEntry,
	type NotationRestEntry,
	type NotationEntry,
	type NotationTuplet,
	type NotationMeasure,
	type NotationChart
} from './notation/model';
export { buildChartTiming, type ChartTiming, type TimingInput } from './notation/timing';
export {
	ticksToDurations,
	quantizeMeasure,
	groupNotesByLane,
	buildNotationChart,
	buildTimingInput
} from './notation/quantize';
export { exportNotationChartToMusicXml, type MusicXmlMetadata } from './notation/musicxml';

// Shared MIDI parser + DTX converters (pure; no DOM/File APIs)
export {
	parseMidi,
	type MidiEvent,
	type MidiNote,
	type MidiTrack,
	type MidiTempoEvent,
	type MidiMeterEvent,
	type ParsedMidi
} from './midi/parser';
export {
	dtxToMidi,
	midiToDtx,
	MIDI_PPQ,
	type DtxToMidiResult,
	type MidiToDtxOptions,
	type MidiToDtxResult
} from './midi/convert';

// PreviewAudioEngine lives in the `./audio` subpath export to keep the main
// barrel free of browser-only audio modules. Import from `@dtx/common/audio`.
