import { LaneMeasureNote } from './note';
import { readChartText, encodeChartText } from './encoding-utils';
import {
	containedPathWavDirectory,
	parseDtxDirective,
	parseDtxPathWav,
	parseNoteLineHeader
} from './dtxReferences';
import { patchChartText } from './dtxWriter';

/** One-up source of SoundChip occurrence uids. */
let nextChipUid = 0;

/**
 * Optional controls for {@link DTXFile.toDtxText}. Editor save omits the
 * chart-derived ones so values are recovered from the source lines; MIDI
 * import supplies them explicitly on a fresh DTXFile.
 */
export interface DtxExportControls {
	/** Extended `#BPMxx` definitions keyed by two-char ID — same shape as parseBPMChanges(). */
	bpmChanges?: Record<string, number>;
	/** Channel-02 bar lengths: measure index -> decimal multiplier of 4/4. */
	measureLengths?: Map<number, number>;
	/** Receives nonfatal serialization warnings (e.g. merged note cells). Defaults to console.warn. */
	onWarning?: (message: string) => void;
	/** The current sounds, passed from the editor store so sounds added or
	 * edited in the Sound tab are written; falls back to the parsed chips. */
	sounds?: SoundChip[];
}

export class SoundChip {
	label: string;
	id: number;
	volume: number;
	/** Stereo placement in the written `#PAN` line, -100 (left) to 100 (right). */
	pan: number;
	/** The authored name with its original spelling — what the writer emits. */
	fileName: string;
	/** Stable per-occurrence key: duplicate #WAV lines of one id are separate
	 * occurrences, and a replacement that edits one occurrence carries its uid
	 * over so keyed rows (and their focused inputs) survive in the UI.
	 * Non-enumerable: occurrence identity is not part of a chip's VALUE, so
	 * deep comparisons of separately parsed charts stay equal. Assigned in
	 * the constructor via defineProperty. */
	uid!: number;
	/** Lookup path set by parseSoundChips: the lowercase key on the web, or
	 * the contained `#PATH_WAV` folder plus authored name with localPaths
	 * (desktop). Every file lookup uses this, never fileName. */
	path = '';
	/** The user picked or removed this slot's file (add → pick → remove is an
	 * edit even with every value back at its default), so the writer persists
	 * the otherwise-placeholder slot. Source-loaded chips are never touched. */
	fileTouched = false;
	file?: File;

	constructor(
		label: string,
		id: number,
		volume: number,
		pan: number,
		fileName: string,
		file?: File
	) {
		this.label = label;
		this.id = id;
		this.volume = volume;
		this.pan = pan;
		this.fileName = fileName;
		Object.defineProperty(this, 'uid', {
			value: nextChipUid++,
			writable: true,
			enumerable: false,
			configurable: true
		});

		if (file) {
			this.file = file;
		}
	}
}

export class DTXFile {
	level!: number;
	artist!: string;
	title!: string;
	bpm!: number;
	preview!: string;
	soundPreview!: string;
	pathWav?: string;
	comment!: string;
	soundChips!: SoundChip[];
	// Initialized empty so a fresh `new DTXFile()` used for MIDI import can
	// call the control parsers and serializer without a prior parse().
	lines: string[] = [];
	/** The raw source text with its line endings; the writer patches it
	 * instead of rebuilding the file. Empty for charts without a source
	 * (new file, MIDI import), which keep the full write. */
	sourceText = '';
	/** The chart reader could only decode the source bytes tolerantly (no
	 * strict encoding reads them); a lossless write-back would destroy the
	 * bytes it could not read. String sources are never damaged. */
	hasDamagedBytes = false;

	constructor(
		private file?: File | string,
		public difficulty?: string
	) {}

	/** Copies the parsed chart so callers can edit one instance without mutating its source. */
	public clone(): DTXFile {
		const copy = new DTXFile(this.file, this.difficulty);
		copy.level = this.level;
		copy.artist = this.artist;
		copy.title = this.title;
		copy.bpm = this.bpm;
		copy.preview = this.preview;
		copy.soundPreview = this.soundPreview;
		copy.pathWav = this.pathWav;
		copy.comment = this.comment;
		copy.lines = [...this.lines];
		copy.sourceText = this.sourceText;
		if (this.soundChips) {
			copy.soundChips = this.soundChips.map((chip) => {
				const chipCopy = new SoundChip(
					chip.label,
					chip.id,
					chip.volume,
					chip.pan,
					chip.fileName,
					chip.file
				);
				chipCopy.path = chip.path;
				chipCopy.uid = chip.uid;
				chipCopy.fileTouched = chip.fileTouched;
				return chipCopy;
			});
		}
		copy.hasDamagedBytes = this.hasDamagedBytes;
		return copy;
	}

	/**
	 * Get the filename from the original file
	 * @returns The filename if available, null otherwise
	 */
	public getFileName(): string | null {
		if (this.file instanceof File) {
			return this.file.name;
		}
		return null;
	}

	/** Every source goes through one reader: File bytes are decoded by the
	 * shared chart reader (BOM, strict UTF-8, Shift-JIS, tolerant on damage);
	 * string sources are parsed as-is. */
	async parse() {
		if (typeof this.file === 'string') {
			this.parseFromText(this.file);
		} else if (this.file instanceof File) {
			this.parseFromText(await this.parseWithChartReader());
		} else {
			console.error('File is not set');
			return;
		}
	}

	/** All chart bytes go through the shared reader: BOM, strict UTF-8,
	 * Shift-JIS, with the tolerant-damage flag set from its result. */
	private async parseWithChartReader(): Promise<string> {
		if (!(this.file instanceof File)) {
			throw new Error('File is not set');
		}

		const { text, damaged } = readChartText(await this.file.arrayBuffer());
		this.hasDamagedBytes = damaged;
		return text;
	}

	async parseFromText(text: string) {
		this.sourceText = text;
		const lines = text.split(/\r?\n/);

		// Header values are read by exact command via parseDtxDirective, so a
		// directive like #TITLE_EXTRA can no longer feed the title and `;`
		// comments split off the value.
		const directiveValue = (command: string): string => {
			const line = lines.find((l) => parseDtxDirective(l).command.toUpperCase() === command);
			return line === undefined ? '' : parseDtxDirective(line).value;
		};

		this.title = directiveValue('TITLE');
		this.comment = directiveValue('COMMENT');
		this.artist = directiveValue('ARTIST');
		this.level = parseInt(directiveValue('DLEVEL')) || 0;
		// Base BPM must be the exact `#BPM` directive: an earlier `#BPMxx`
		// definition (e.g. `#BPM01: 200`) must not shadow it. parseFloat keeps
		// decimal BPMs alive; the positive/finite validation stops a malformed
		// value from poisoning the timing builder with NaN/Infinity.
		const baseBpm = parseFloat(directiveValue('BPM'));
		this.bpm = Number.isFinite(baseBpm) && baseBpm > 0 ? baseBpm : 0;
		this.preview = directiveValue('PREIMAGE');
		this.soundPreview = directiveValue('PREVIEW');

		this.pathWav = parseDtxPathWav(lines);

		this.lines = lines;
	}

	parseSoundChips({ localPaths = false } = {}) {
		// Only a #PATH_WAV that stays inside the song folder prefixes local
		// samples. Absolute author-machine paths and `..` escapes are ignored
		// so bare file names next to the .dtx keep resolving.
		const dir = localPaths ? containedPathWavDirectory(this.pathWav) : undefined;

		// Numeric value of an exact sound-line command (e.g. VOLUME01), or
		// undefined when the line is absent or its value does not parse.
		const soundValue = (command: string): number | undefined => {
			const line = this.lines.find(
				(l) => parseDtxDirective(l).command.toUpperCase() === command
			);
			if (line === undefined) return undefined;
			const value = parseInt(parseDtxDirective(line).value);
			return Number.isNaN(value) ? undefined : value;
		};

		// Sound lines are matched by exact command, so the older volume/pan
		// spellings (#WAVVOL/#WAVPAN) no longer turn up as sounds. #PAN and its
		// older name #WAVPAN feed pan; #POSITION stays an unknown line.
		this.soundChips = this.lines.flatMap((line) => {
			// The command carries the ID (#WAV01, #WAVA1). The value is read the way
			// DTXMania reads it: after a colon or a space, ending at a `;` comment;
			// the comment is the sound's label.
			const { command, value: soundFile, comment } = parseDtxDirective(line);
			const name = command.toUpperCase();
			if (!/^WAV[0-9A-Z]{2}$/.test(name)) return [];
			const id = name.slice(3);
			const volume = soundValue(`VOLUME${id}`) ?? soundValue(`WAVVOL${id}`) ?? 100;
			const pan = soundValue(`PAN${id}`) ?? soundValue(`WAVPAN${id}`) ?? 0;
			const chip = new SoundChip(comment, parseInt(id, 36), volume, pan, soundFile);
			// fileName keeps the authored spelling; path is the one lookup key:
			// lowercase on the web (uploads and workspace files are stored
			// lowercase), or the contained #PATH_WAV folder plus the authored
			// name with localPaths for the local provider's containment checks.
			chip.path = localPaths
				? dir
					? `${dir}/${soundFile}`
					: soundFile
				: soundFile.toLowerCase();
			return [chip];
		});

		return this.soundChips;
	}

	parseBPMChanges() {
		const bpmLines = this.lines.filter((line) => line.startsWith('#BPM'));
		const bpmNotes: Record<string, number> = {};
		bpmLines.forEach((line) => {
			// Split on the first colon, tolerating both `: ` (standard DTX)
			// and `:` (no-space, e.g. `#BPMAA:240`), matching parseNotes'
			// colon handling. The strict `': '` split left `bpm` undefined for
			// the no-space form, so parseFloat(undefined) recorded NaN — and
			// feeding that into the timing builder turned totalDuration/cursor
			// times into NaN (NaN ?? bpm is NaN; `??` does not catch NaN).
			const colonIndex = line.indexOf(':');
			if (colonIndex === -1) return;
			// Only `#BPM` (base directive, keyed '') and exactly two-character
			// `#BPMxx` ids are valid; a longer header like `#BPM01_EXTRA` must
			// not alias the `01` definition via slice(4, 6).
			const idMatch = /^#BPM([0-9A-Z]{2})?$/i.exec(line.slice(0, colonIndex).trim());
			if (!idMatch) return;
			const noteID = idMatch[1] ?? '';
			const value = parseFloat(line.slice(colonIndex + 1).trim());
			// Skip unparseable or non-finite values so a malformed line does not
			// inject NaN/Infinity into the bpm map and poison the timing builder.
			// `parseFloat('Infinity')` and `parseFloat('1e309')` (which overflows
			// to Infinity) pass `!isNaN`, so the `isFinite` guard mirrors
			// parseMeasureLengths' finite-number check.
			if (isNaN(value) || !isFinite(value)) return;
			// DTX ids are case-insensitive, so `#BPMAA` and `#BPMAa` name one
			// tempo and the later directive wins. Reassigning an existing key
			// keeps its original property position, which would let a
			// case-variant spelling defined in between outrank the final
			// definition once consumers fold ids to one case. Re-inserting moves
			// the key to the end so insertion order is definition order.
			delete bpmNotes[noteID];
			bpmNotes[noteID] = value;
		});
		return bpmNotes;
	}

	/**
	 * Parse channel 02 (bar-length change) entries. In DTX, channel 02
	 * specifies the measure length as a decimal multiplier of 4/4 time
	 * (e.g. 0.75 = 3/4, 2 = 8/4). Unlike BMS where the effect lasts one
	 * measure, DTX bar-length changes are sticky: once set, all subsequent
	 * measures use that length until another channel 02 line appears.
	 *
	 * Returns a map of measure index -> length multiplier for measures that
	 * explicitly set a length. Callers must apply the sticky semantics when
	 * building a full per-measure array.
	 */
	parseMeasureLengths(): Map<number, number> {
		const result = new Map<number, number>();
		for (const line of this.lines) {
			// Channel 02 lines: #NNN02: value. Split on the first colon and trim,
			// matching parseNotes'/bpmLines' colon handling (tolerates both `: `
			// and `:`). Avoids a `\s*(.+)` regex whose overlapping whitespace
			// classes trigger CodeQL js/polynomial-redos on untrusted input.
			const colonIndex = line.indexOf(':');
			if (colonIndex === -1) continue;
			const header = line.slice(0, colonIndex);
			// Fixed `{3}` quantifier — no backtracking ambiguity.
			if (!/^#\d{3}02$/.test(header)) continue;
			const measure = parseInt(header.slice(1, 4), 10);
			const length = parseFloat(line.slice(colonIndex + 1).trim());
			if (!isNaN(length) && isFinite(length) && length > 0) {
				result.set(measure, length);
			}
		}
		return result;
	}

	parseNotes(): LaneMeasureNote[] {
		// Recognition and header parsing go through the shared note-line helper,
		// so the writer manages exactly what this method parses.
		const notes = this.lines.flatMap((line) => {
			const header = parseNoteLineHeader(line);
			if (!header) return [];
			// A trailing `;comment` names the sound, not a run of hits:
			// `0001 ;snare` is one hit, so the comment is dropped before the
			// pattern is read.
			const pattern = parseDtxDirective(line).value;
			const parsedNotes = LaneMeasureNote.parseFromPattern(pattern);
			return [new LaneMeasureNote(header.measure, header.laneID, parsedNotes)];
		});
		if (notes.length === 0) console.log('No note line found.');
		return notes;
	}

	/**
	 * Serialize this chart to DTX text. Pure counterpart of export() — safe
	 * to call without a DOM, e.g. for MIDI import on a fresh DTXFile.
	 *
	 * A chart parsed from source is written by patching that source (see
	 * dtxWriter.ts); a chart without a source keeps the full write.
	 */
	toDtxText(notes?: Record<string, LaneMeasureNote[]>, controls?: DtxExportControls): string {
		// Values ride DTX lines, where a `;` starts a comment: an authored value
		// containing one would come back truncated (and grow or misreference on
		// every later save). Source-loaded values cannot contain `;` — the
		// reader splits it off as a comment — so only an authored edit can trip
		// this. Every serialization path (desktop Save's preflight, web Export
		// File, MIDI to DTX) refuses here, before anything is produced.
		for (const [field, value] of [
			['title', this.title],
			['artist', this.artist],
			['comment', this.comment],
			['preview path', this.preview],
			['sound preview path', this.soundPreview]
		] as [string, string][]) {
			if ((value ?? '').includes(';')) {
				throw new Error(
					`The chart's ${field} contains ";" which the DTX format cannot store. Nothing was written.`
				);
			}
		}
		const sounds = controls?.sounds ?? this.soundChips ?? [];
		for (const chip of sounds) {
			if (chip.fileName.includes(';')) {
				throw new Error(
					`The sound file name "${chip.fileName}" contains ";" which the DTX format cannot store. Nothing was written.`
				);
			}
		}

		if (this.sourceText) {
			return patchChartText(this, {
				notes,
				sounds
			});
		}
		const content: string[] = [];

		// Add header information
		content.push(`#TITLE: ${this.title || ''}`);
		content.push(`#ARTIST: ${this.artist || ''}`);
		content.push(`#DLEVEL: ${this.level || 0}`);
		// Base #BPM is emitted exactly once, here — never via the '' key that
		// parseBPMChanges() reports for the base directive.
		content.push(`#BPM: ${this.bpm || 120}`);

		// Extended #BPMxx definitions: parsed lines on editor save, supplied
		// controls on MIDI import. Only two-char IDs are definitions.
		const bpmChanges = controls?.bpmChanges ?? this.parseBPMChanges();
		for (const [id, value] of Object.entries(bpmChanges)) {
			if (/^[0-9A-Z]{2}$/i.test(id)) content.push(`#BPM${id}: ${value}`);
		}

		if (this.preview) content.push(`#PREIMAGE: ${this.preview}`);
		if (this.soundPreview) content.push(`#PREVIEW: ${this.soundPreview}`);
		if (this.comment) content.push(`#COMMENT: ${this.comment}`);

		// Add sound chips; the label rides the line's `;` comment like the
		// patch writer emits it, so reopening restores it (R6).
		if (sounds.length > 0) {
			sounds.forEach((chip) => {
				const id = chip.id.toString(36).toUpperCase().padStart(2, '0');
				content.push(
					`#WAV${id}: ${chip.fileName}` + (chip.label ? ` ; ${chip.label}` : '')
				);
				if (chip.volume !== 100) {
					content.push(`#VOLUME${id}: ${chip.volume}`);
				}
				if (chip.pan !== 0) {
					content.push(`#PAN${id}: ${chip.pan}`);
				}
			});
		}

		const allMeasureNotes: { measure: number; laneID: string; pattern: string }[] = [];

		// Collect all notes and convert to patterns when provided. Channel 02
		// is a decimal bar-length channel, not a pattern channel — its parsed
		// "notes" are garbage pairs ('0.75' -> '0.', '75') that toPattern()
		// would corrupt; #NNN02 is emitted from the length map below.
		if (notes) {
			for (const [laneID, laneMeasureNotes] of Object.entries(notes)) {
				if (laneID === '02') continue;
				laneMeasureNotes.forEach((laneMeasureNote) => {
					const pattern = laneMeasureNote.toPattern(controls?.onWarning);
					if (pattern) {
						allMeasureNotes.push({
							measure: laneMeasureNote.measure,
							laneID: laneID,
							pattern: pattern
						});
					}
				});
			}
		}

		// Measure lengths emit whether or not note patterns were supplied —
		// controls-only or parsed-lines exports must not drop #NNN02.
		const measureLengths = controls?.measureLengths ?? this.parseMeasureLengths();
		for (const [measure, length] of measureLengths) {
			allMeasureNotes.push({ measure, laneID: '02', pattern: `${length}` });
		}

		// Sort by measure then by lane ID for consistent output
		allMeasureNotes.sort((a, b) => {
			if (a.measure !== b.measure) return a.measure - b.measure;
			return a.laneID.localeCompare(b.laneID);
		});

		// Add note lines
		allMeasureNotes.forEach(({ measure, laneID, pattern }) => {
			const measureStr = measure.toString().padStart(3, '0');
			content.push(`#${measureStr}${laneID}: ${pattern}`);
		});

		return content.join('\r\n');
	}

	async export(
		notes?: Record<string, LaneMeasureNote[]>,
		controls?: DtxExportControls
	): Promise<void> {
		const fileContent = this.toDtxText(notes, controls);

		// Written through the shared encoder: Shift-JIS bytes, or UTF-8 with a
		// byte order mark when a character does not fit (the BOM string is
		// UTF-8-encoded by the Blob).
		const encoded = encodeChartText(fileContent);
		// The charset declares what the bytes ARE: Shift-JIS bytes, or the
		// UTF-8-with-BOM fallback (a string) — never utf-8 for both.
		const blob = new Blob([encoded as BlobPart], {
			type:
				typeof encoded === 'string'
					? 'text/plain;charset=utf-8'
					: 'text/plain;charset=shift-jis'
		});

		const url = URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = url;
		a.download = `${this.title || 'exported'}.dtx`;
		document.body.appendChild(a);
		a.click();
		document.body.removeChild(a);
		URL.revokeObjectURL(url);
	}
}
