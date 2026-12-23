import { parseDtxDirective } from './dtxReferences';
import { LaneMeasureNote } from './note';
import { isSameCellOffset } from '../utils/position';
import type { DTXFile, SoundChip } from './dtx';

/**
 * The patching half of the chart writer. `DTXFile.toDtxText` hands a parsed
 * chart's raw source text here; every line the current notes and sounds do not
 * contradict comes back byte-for-byte, so comments, blank lines, DTXC_*
 * settings, images, video, guitar and bass lanes, bar lengths, #BPMxx
 * definitions, line endings and the final newline all survive a save.
 */

/** The lanes the editor shows and can rewrite: BGM, the drum lanes, BPM (08). */
const EDITOR_LANES = new Set([
	'01',
	'08',
	'11',
	'12',
	'13',
	'14',
	'15',
	'16',
	'17',
	'18',
	'19',
	'1A',
	'1B',
	'1C'
]);

const NOTE_HEADER = /^#(\d{3})([0-9A-Z]{2})$/;
const SOUND_COMMAND = /^(WAV|VOLUME|WAVVOL|PAN|WAVPAN)([0-9A-Z]{2})$/;
/** Everything before a directive's value: `#TITLE: `, `#WAV01  `, `#BPM:`. */
const VALUE_PREFIX = /^\s*#[^\s:;]*(?:\s*:|\s)?/;
const HEADER_VALUES: [command: string, key: keyof DTXFile, fallback: string][] = [
	['TITLE', 'title', ''],
	['ARTIST', 'artist', ''],
	['DLEVEL', 'level', '0'],
	['BPM', 'bpm', '120'],
	['PREIMAGE', 'preview', ''],
	['PREVIEW', 'soundPreview', ''],
	['COMMENT', 'comment', '']
];

interface NoteShape {
	noteID: string;
	position: number;
}

interface SourceLine {
	text: string;
	eol: string;
}

/** Splits keeping every line's own terminator so rewrites preserve it. */
const splitLines = (text: string): SourceLine[] => {
	const lines: SourceLine[] = [];
	let start = 0;
	for (let i = 0; i < text.length; i++) {
		const char = text[i];
		if (char !== '\n' && char !== '\r') continue;
		const eol = char === '\r' && text[i + 1] === '\n' ? '\r\n' : char;
		lines.push({ text: text.slice(start, i), eol });
		i += eol.length - 1;
		start = i + 1;
	}
	if (start < text.length) lines.push({ text: text.slice(start), eol: '' });
	return lines;
};

/** The line with `value` in place of the old one; prefix and `;` comment kept. */
const rewriteValue = (line: string, value: string): string => {
	const match = VALUE_PREFIX.exec(line);
	const prefix = match ? match[0] : '';
	const rest = line.slice(prefix.length);
	const semi = rest.indexOf(';');
	if (semi === -1) {
		const leading = rest.slice(0, rest.length - rest.trimStart().length);
		return prefix + leading + value;
	}
	const valuePart = rest.slice(0, semi);
	const leading = valuePart.slice(0, valuePart.length - valuePart.trimStart().length);
	const trailing = valuePart.slice(valuePart.trimEnd().length);
	return prefix + leading + value + trailing + rest.slice(semi);
};

const byPosition = (a: NoteShape, b: NoteShape): number => a.position - b.position;

const sameNotes = (a: NoteShape[], b: NoteShape[]): boolean => {
	if (a.length !== b.length) return false;
	const left = [...a].sort(byPosition);
	const right = [...b].sort(byPosition);
	return left.every(
		(note, i) =>
			note.noteID === right[i].noteID && isSameCellOffset(note.position, right[i].position)
	);
};

export interface PatchDtxOptions {
	/** Current notes per lane, as the editor store holds them. A lane key
	 * present here is authoritative: bars without an entry lost their notes.
	 * Lanes missing from the map are left untouched. */
	notes?: Record<string, LaneMeasureNote[]>;
	/** Current sounds (the editor store's chips, not the parsed ones). */
	sounds: SoundChip[];
}

/** Writes `dtx` by patching its raw source text; see module doc. Throws when a
 * rewritten bar cannot be written back with the same notes at the same
 * positions — before anything is produced. */
export const patchChartText = (dtx: DTXFile, options: PatchDtxOptions): string => {
	const lines = splitLines(dtx.sourceText);
	const directives = lines.map((line) => parseDtxDirective(line.text));
	const edits = new Map<number, string>();
	const deletions = new Set<number>();
	/** Complete lines (with their terminator) placed after an anchor line. */
	const insertsAfter = new Map<number, string[]>();
	const prefixLines: string[] = [];
	/** The terminator for lines inserted after `anchor`: the anchor's own
	 * ending, or CRLF when the anchor is an unterminated final line. */
	const insertEol = (anchor: number): string => lines[anchor]?.eol || '\r\n';
	const appendInserts = (anchor: number, added: string[]): void => {
		if (added.length === 0 || anchor < 0) return;
		const eol = insertEol(anchor);
		insertsAfter.set(anchor, [
			...(insertsAfter.get(anchor) ?? []),
			...added.map((line) => line + eol)
		]);
	};

	// --- Headers: rewritten only when the value differs; defaults never add. ---
	let lastHeaderLine = -1;
	const headerInserts: string[] = [];
	for (const [command, key, fallback] of HEADER_VALUES) {
		// The editor fills defaults into the model (BPM 120, level 0); they do
		// not count as edits.
		const desired =
			command === 'BPM' || command === 'DLEVEL'
				? `${Number(dtx[key]) || Number(fallback)}`
				: `${dtx[key] ?? ''}`;
		const idx = directives.findIndex(
			(directive) => directive.command.toUpperCase() === command
		);
		if (idx !== -1) {
			lastHeaderLine = Math.max(lastHeaderLine, idx);
			const current = directives[idx].value;
			const differs =
				command === 'DLEVEL' || command === 'BPM'
					? parseFloat(current) !== parseFloat(desired)
					: current !== desired;
			if (differs) edits.set(idx, rewriteValue(lines[idx].text, desired));
			continue;
		}
		if (desired === '' || desired === fallback) continue;
		headerInserts.push(`#${command}: ${desired}`);
	}
	if (headerInserts.length > 0) {
		if (lastHeaderLine >= 0) appendInserts(lastHeaderLine, headerInserts);
		else prefixLines.push(...headerInserts.map((line) => line + '\r\n'));
	}

	// --- Sound lines: #WAV carries the authored name; volume/pan rewrite in
	// place; nothing is ever deleted. ---
	const chips = new Map<number, SoundChip>();
	for (const chip of options.sounds) chips.set(chip.id, chip);
	const hasVolumeLine = new Set<number>();
	const hasPanLine = new Set<number>();
	const wavLineIndex = new Map<number, number>();
	let lastSoundLine = -1;
	lines.forEach((line, idx) => {
		const match = SOUND_COMMAND.exec(directives[idx].command.toUpperCase());
		if (!match) return;
		lastSoundLine = Math.max(lastSoundLine, idx);
		const chip = chips.get(parseInt(match[2], 36));
		if (!chip) return;
		const kind = match[1];
		if (kind === 'WAV') {
			wavLineIndex.set(chip.id, idx);
			if (directives[idx].value !== chip.fileName) {
				edits.set(idx, rewriteValue(line.text, chip.fileName));
			}
			return;
		}
		const isVolume = kind === 'VOLUME' || kind === 'WAVVOL';
		(isVolume ? hasVolumeLine : hasPanLine).add(chip.id);
		const desired = isVolume ? chip.volume : chip.pan;
		if (parseInt(directives[idx].value, 10) !== desired) {
			edits.set(idx, rewriteValue(line.text, `${desired}`));
		}
	});

	// New lines go next to lines of the same kind. Defaults (100 / 0) and
	// nameless chips without a source line add nothing.
	const chipLine = (chip: SoundChip, command: string, value: string | number): string =>
		`#${command}${chip.id.toString(36).toUpperCase().padStart(2, '0')}: ${value}`;
	for (const chip of [...chips.values()].sort((a, b) => a.id - b.id)) {
		const wavIdx = wavLineIndex.get(chip.id);
		if (wavIdx === undefined) {
			if (chip.fileName === '') continue;
			const added = [chipLine(chip, 'WAV', chip.fileName)];
			if (chip.volume !== 100) added.push(chipLine(chip, 'VOLUME', chip.volume));
			if (chip.pan !== 0) added.push(chipLine(chip, 'PAN', chip.pan));
			if (lastSoundLine >= 0) appendInserts(lastSoundLine, added);
			else if (lastHeaderLine >= 0) appendInserts(lastHeaderLine, added);
			else prefixLines.push(...added.map((line) => line + '\r\n'));
			continue;
		}
		const added: string[] = [];
		if (chip.volume !== 100 && !hasVolumeLine.has(chip.id)) {
			added.push(chipLine(chip, 'VOLUME', chip.volume));
		}
		if (chip.pan !== 0 && !hasPanLine.has(chip.id)) {
			added.push(chipLine(chip, 'PAN', chip.pan));
		}
		appendInserts(wavIdx, added);
	}

	// --- Note lines, compared per bar and lane for the lanes the editor shows. ---
	const desired = new Map<string, { notes: NoteShape[]; measureLength: number }>();
	if (options.notes) {
		for (const [laneID, groups] of Object.entries(options.notes)) {
			const lane = laneID.toUpperCase();
			if (!EDITOR_LANES.has(lane)) continue;
			for (const group of groups) {
				const key = `${group.measure}:${lane}`;
				const entry = desired.get(key) ?? {
					notes: [],
					measureLength: group.measureLength || 1
				};
				entry.notes.push(...group.notes);
				desired.set(key, entry);
			}
		}
	}

	// A lane in the notes map is authoritative: every source line of that
	// lane is collected, so a bar the map no longer holds loses its line.
	const managedLanes = new Set([...desired.keys()].map((key) => key.split(':')[1]));
	const sourceGroups = new Map<string, number[]>();
	let lastNoteLine = -1;
	lines.forEach((line, idx) => {
		const colon = line.text.indexOf(':');
		if (colon === -1) return;
		const match = NOTE_HEADER.exec(line.text.slice(0, colon).trim());
		if (!match) return;
		const lane = match[2].toUpperCase();
		if (!EDITOR_LANES.has(lane)) return;
		lastNoteLine = Math.max(lastNoteLine, idx);
		if (!managedLanes.has(lane)) return;
		const key = `${parseInt(match[1], 10)}:${lane}`;
		const group = sourceGroups.get(key) ?? [];
		group.push(idx);
		sourceGroups.set(key, group);
	});

	/** Pattern lines that read back to exactly `notes`, split over several
	 * lines when no single grid holds them. Throws when even that fails. */
	const buildPatternLines = (
		notes: NoteShape[],
		measureLength: number,
		measure: number,
		lane: string
	): string[] => {
		const sorted = [...notes].sort(byPosition);
		const readsBack = (pattern: string, expected: NoteShape[]): boolean =>
			sameNotes(LaneMeasureNote.parseFromPattern(pattern, measureLength), expected);
		const single = new LaneMeasureNote(measure, lane, sorted, measureLength).toPattern();
		if (single && readsBack(single, sorted)) return [single];
		const split = (part: NoteShape[]): string[] => {
			if (part.length === 1) {
				const pattern = new LaneMeasureNote(measure, lane, part, measureLength).toPattern();
				if (!pattern || !readsBack(pattern, part)) {
					throw new Error(
						`Cannot write measure ${measure} lane ${lane}: the note at position ${part[0].position} fits no pattern line`
					);
				}
				return [pattern];
			}
			const mid = Math.floor(part.length / 2);
			return [...split(part.slice(0, mid)), ...split(part.slice(mid))];
		};
		return split(sorted);
	};

	const patternLine = (measure: number, lane: string, pattern: string): string =>
		`#${measure.toString().padStart(3, '0')}${lane}: ${pattern}`;
	/** Bars with no source line yet, appended after the last note line. */
	const newBarLines: string[] = [];
	const keys = [...new Set([...sourceGroups.keys(), ...desired.keys()])];
	// Numeric measure order so several new bars of one lane emit in sequence.
	keys.sort(
		(a, b) =>
			parseInt(a, 10) - parseInt(b, 10) ||
			a.slice(a.indexOf(':') + 1).localeCompare(b.slice(b.indexOf(':') + 1))
	);
	for (const key of keys) {
		const idxs = sourceGroups.get(key) ?? [];
		const group = desired.get(key);
		const notes = group?.notes ?? [];
		const measureLength = group?.measureLength ?? 1;
		if (idxs.length > 0) {
			const readBack = idxs.flatMap((idx) =>
				LaneMeasureNote.parseFromPattern(
					parseDtxDirective(lines[idx].text).value,
					measureLength
				)
			);
			if (sameNotes(readBack, notes)) continue;
			idxs.forEach((idx) => deletions.add(idx));
			if (notes.length === 0) continue;
		}
		const [measure, lane] = key.split(':');
		const patternLines = buildPatternLines(notes, measureLength, parseInt(measure, 10), lane);
		if (idxs.length > 0) {
			edits.set(idxs[0], rewriteValue(lines[idxs[0]].text, patternLines[0]));
			// The first line is replaced, not deleted; only the extras go.
			deletions.delete(idxs[0]);
			appendInserts(
				idxs[0],
				patternLines
					.slice(1)
					.map((pattern) => patternLine(parseInt(measure, 10), lane, pattern))
			);
		} else {
			newBarLines.push(
				...patternLines.map((pattern) => patternLine(parseInt(measure, 10), lane, pattern))
			);
		}
	}
	appendInserts(lastNoteLine, newBarLines);
	if (newBarLines.length > 0 && lastNoteLine < 0) {
		if (lastSoundLine >= 0) appendInserts(lastSoundLine, newBarLines);
		else prefixLines.push(...newBarLines.map((line) => line + '\r\n'));
	}

	// --- Assemble: edits and deletions in place, inserts after their anchor
	// (a deleted anchor still delivers its inserts). ---
	const out: string[] = [...prefixLines];
	for (let i = 0; i < lines.length; i++) {
		if (!deletions.has(i)) out.push((edits.get(i) ?? lines[i].text) + lines[i].eol);
		const inserted = insertsAfter.get(i);
		if (inserted) out.push(...inserted);
	}
	return out.join('');
};
