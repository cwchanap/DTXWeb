import {
	indexSoundControls,
	parseDtxDirective,
	parseDtxLevel,
	parseNoteLineHeader
} from './dtxReferences';
import { LaneMeasureNote } from './note';
import { isSameCellOffset } from '../utils/position';
import { EDITOR_LANE_IDS } from '../game/interface';
import type { DTXFile, SoundChip } from './dtx';

/**
 * The patching half of the chart writer. `DTXFile.toDtxText` hands a parsed
 * chart's raw source text here; every line the current notes and sounds do not
 * contradict comes back byte-for-byte, so comments, blank lines, DTXC_*
 * settings, images, video, guitar and bass lanes, bar lengths, #BPMxx
 * definitions, line endings and the final newline all survive a save.
 */

/** The lanes the editor shows and can rewrite: BGM, the drum lanes, BPM (08).
 * One source of truth with the scene: both derive from LANE_CONFIGS in
 * game/interface.ts. */
const EDITOR_LANES = new Set<string>(EDITOR_LANE_IDS);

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

/** Splits keeping every line's own terminator (none / `\n` / `\r\n`) so
 * rewrites preserve it. The boundary is exactly the reader's `\r?\n`: a
 * bare CR is line content, never a boundary. */
const splitLines = (text: string): SourceLine[] => {
	const lines: SourceLine[] = [];
	const boundary = /\r?\n/g;
	let start = 0;
	for (let match = boundary.exec(text); match !== null; match = boundary.exec(text)) {
		lines.push({ text: text.slice(start, match.index), eol: match[0] });
		start = match.index + match[0].length;
	}
	if (start < text.length) lines.push({ text: text.slice(start), eol: '' });
	return lines;
};

/** The line with `value` in place of the old one; prefix and `;` comment kept.
 * A carrier without a colon (`#VOLUME01`) cannot take a value by
 * concatenation — the rewrite emits the canonical `COMMAND: value` form and
 * keeps any trailing comment. */
const rewriteValue = (line: string, value: string): string => {
	const match = VALUE_PREFIX.exec(line);
	const prefix = match ? match[0] : '';
	if (!prefix.endsWith(':')) {
		const semi = line.indexOf(';');
		return `${prefix.trimEnd()}: ${value}${semi === -1 ? '' : ` ${line.slice(semi)}`}`;
	}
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

/** The line with `label` replacing the `;` comment (removed when empty). */
const setLabel = (line: string, label: string): string => {
	const semi = line.indexOf(';');
	if (label === '') return semi === -1 ? line : line.slice(0, semi).trimEnd();
	if (semi === -1) return `${line} ; ${label}`;
	return `${line.slice(0, semi + 1)} ${label}`;
};

/** The line carrying the comments of every replaced line, joined with one
 * space in source order. */
const withComments = (line: string, comments: string[]): string => {
	const joined = comments.filter((comment) => comment !== '').join(' ');
	if (joined === '') return line;
	const semi = line.indexOf(';');
	if (semi === -1) return `${line} ; ${joined}`;
	return `${line.slice(0, semi + 1)} ${joined}`;
};

const byPosition = (a: NoteShape, b: NoteShape): number => a.position - b.position;

/** The reader's base-BPM semantics: a positive finite decimal, else 0. */
const positiveFinite = (value: number): number => (Number.isFinite(value) && value > 0 ? value : 0);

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
	/** Current notes per lane, as the editor store holds them. When supplied,
	 * the map is authoritative for the lanes the editor shows: a bar+lane with
	 * no entry lost its notes and its lines must go. Omit it to leave every
	 * note line untouched. */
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
	/** Lines placed after an anchor line, each carrying its own terminator. */
	const insertsAfter = new Map<number, SourceLine[]>();
	const prefixLines: string[] = [];
	/** The terminator for lines inserted after `anchor`: the anchor's own
	 * ending, or CRLF when the anchor is an unterminated final line. */
	const insertEol = (anchor: number): string => lines[anchor]?.eol || '\r\n';
	const appendInserts = (anchor: number, added: string[]): void => {
		if (added.length === 0 || anchor < 0) return;
		const eol = insertEol(anchor);
		const existing = insertsAfter.get(anchor) ?? [];
		const appended = added.map((line) => ({ text: line, eol }));
		// The line model decides every terminator here, at build time: after
		// an unterminated anchor — the source's final line — only the LAST
		// inserted line stays bare, so the output keeps the source's
		// final-newline state. A later batch terminates the previous last line
		// and bares its own.
		if (lines[anchor].eol === '') {
			const prior = existing[existing.length - 1];
			if (prior) prior.eol = eol;
			appended[appended.length - 1].eol = '';
		}
		insertsAfter.set(anchor, [...existing, ...appended]);
	};

	// --- Headers: rewritten only when the value differs; defaults never add. ---
	// The comparison uses the value the READER loads from the source (same
	// parser + default semantics), not the raw line: the editor fills model
	// defaults (BPM 120, level 0), so `#BPM: 0`, an empty `#BPM:` or an empty
	// `#DLEVEL:` of an unedited chart stay byte-identical instead of being
	// normalized to the default.
	let lastHeaderLine = -1;
	const headerInserts: string[] = [];
	for (const [command, key, fallback] of HEADER_VALUES) {
		const idx = directives.findIndex(
			(directive) => directive.command.toUpperCase() === command
		);
		if (command === 'BPM' || command === 'DLEVEL') {
			const desired = `${Number(dtx[key]) || Number(fallback)}`;
			if (idx !== -1) {
				lastHeaderLine = Math.max(lastHeaderLine, idx);
				const raw = directives[idx].value;
				const loaded =
					command === 'BPM'
						? positiveFinite(parseFloat(raw)) || Number(fallback)
						: parseDtxLevel(raw);
				if (loaded !== Number(desired)) {
					edits.set(idx, rewriteValue(lines[idx].text, desired));
				}
				continue;
			}
			if (desired === '' || desired === fallback) continue;
			headerInserts.push(`#${command}: ${desired}`);
			continue;
		}
		const desired = `${dtx[key] ?? ''}`;
		if (idx !== -1) {
			lastHeaderLine = Math.max(lastHeaderLine, idx);
			if (directives[idx].value !== desired) {
				edits.set(idx, rewriteValue(lines[idx].text, desired));
			}
			continue;
		}
		if (desired === '' || desired === fallback) continue;
		headerInserts.push(`#${command}: ${desired}`);
	}
	if (headerInserts.length > 0) {
		if (lastHeaderLine >= 0) appendInserts(lastHeaderLine, headerInserts);
		else prefixLines.push(...headerInserts.map((line) => line + '\r\n'));
	}

	// --- Sound lines: #WAV carries the authored name and its label;
	// volume/pan rewrite in place; nothing is ever deleted. ---
	// parseSoundChips emits one chip per #WAV line, so duplicate source
	// definitions arrive as several chips of one id.
	// Volume/pan are one value per id; these indexes only feed the add
	// decision below (does the source have ANY line of the family for the
	// id) — the value/carrier lookup itself is the reader's shared
	// effectiveSoundControl, see patchSoundValue.
	const volumeLinesById = new Map<number, number[]>();
	const panLinesById = new Map<number, number[]>();
	const wavLineIndexes = new Map<number, number[]>();
	let lastSoundLine = -1;
	lines.forEach((line, idx) => {
		const match = SOUND_COMMAND.exec(directives[idx].command.toUpperCase());
		if (!match) return;
		lastSoundLine = Math.max(lastSoundLine, idx);
		const id = parseInt(match[2], 36);
		const kind = match[1];
		if (kind === 'WAV') {
			const idxs = wavLineIndexes.get(id);
			if (idxs) idxs.push(idx);
			else wavLineIndexes.set(id, [idx]);
			return;
		}
		const isVolume = kind === 'VOLUME' || kind === 'WAVVOL';
		const map = isVolume ? volumeLinesById : panLinesById;
		const idxs = map.get(id);
		if (idxs) idxs.push(idx);
		else map.set(id, [idx]);
	});
	// An untouched placeholder (a NEW slot: New Sound, nothing picked or
	// typed) is excluded BEFORE any patching: it owns no source line, so
	// patching its id's control lines with the defaults would overwrite
	// authored values. A chip is new iff, within its id group, its index is
	// at or above the source #WAV count for that id — the pairing below is
	// positional and new sounds come after the source definitions — so a
	// source-backed chip keeps its pairing and stays eligible for every edit
	// whatever its content, even an authored empty `#WAV01:`.
	const isPlaceholder = (chip: SoundChip): boolean =>
		!chip.fileTouched &&
		chip.fileName === '' &&
		chip.label === '' &&
		chip.volume === 100 &&
		chip.pan === 0;
	const chipsById = new Map<number, SoundChip[]>();
	const groupIndexById = new Map<number, number>();
	for (const chip of options.sounds) {
		const groupIndex = groupIndexById.get(chip.id) ?? 0;
		groupIndexById.set(chip.id, groupIndex + 1);
		if (groupIndex >= (wavLineIndexes.get(chip.id)?.length ?? 0) && isPlaceholder(chip)) {
			continue;
		}
		const chips = chipsById.get(chip.id);
		if (chips) chips.push(chip);
		else chipsById.set(chip.id, [chip]);
	}

	const rawLines = lines.map((line) => line.text);
	/** One pass over the source for every id's carrier/value lookup; see
	 * patchSoundValue. */
	const soundControls = indexSoundControls(rawLines);
	/** The carrier and loaded value come from the SAME lookup the reader loads
	 * by (effectiveSoundControl), so writer and reader cannot pick different
	 * occurrences of one spelling; only the line CARRYING that value is
	 * rewritten, and only when the model differs from it. */
	const patchSoundValue = (
		idText: string,
		family: 'VOLUME' | 'PAN',
		legacy: 'WAVVOL' | 'WAVPAN',
		model: number,
		fallback: number
	): void => {
		const { value, carrier } = soundControls.lookup(idText, family, legacy, fallback);
		if (value === model || carrier === null) return;
		edits.set(carrier, rewriteValue(lines[carrier].text, `${model}`));
	};
	for (const [id, chips] of chipsById) {
		// The store keeps every chip of an id in sync, so the last chip speaks
		// for all of them.
		const chip = chips[chips.length - 1];
		const idText = id.toString(36).toUpperCase().padStart(2, '0');
		patchSoundValue(idText, 'VOLUME', 'WAVVOL', chip.volume, 100);
		patchSoundValue(idText, 'PAN', 'WAVPAN', chip.pan, 0);
	}

	// Each #WAV line pairs with the chips of its id in order, so duplicate
	// source definitions survive untouched unless their own chip was edited.
	// A line is rewritten when its file name or its label differs.
	for (const [id, idxs] of wavLineIndexes) {
		const chips = chipsById.get(id) ?? [];
		idxs.forEach((idx, i) => {
			// No chip at this position: the store does not hold this
			// definition, so the line stays exactly as it is.
			const chip = chips[i];
			if (!chip) return;
			const nameEdited = directives[idx].value !== chip.fileName;
			const labelEdited = directives[idx].comment !== chip.label;
			if (!nameEdited && !labelEdited) return;
			let updated = rewriteValue(lines[idx].text, chip.fileName);
			if (labelEdited) updated = setLabel(updated, chip.label);
			edits.set(idx, updated);
		});
	}

	// New lines go next to lines of the same kind. Defaults (100 / 0) add
	// nothing. A new slot the user deliberately created or edited persists
	// even with an empty file name — the empty #WAV value keeps its number
	// and label — while a genuinely untouched placeholder stays transient.
	const chipLine = (chip: SoundChip, command: string, value: string | number): string =>
		`#${command}${chip.id.toString(36).toUpperCase().padStart(2, '0')}: ${value}`;
	for (const [id, chips] of [...chipsById].sort((a, b) => a[0] - b[0])) {
		const chip = chips[chips.length - 1];
		const wavIdx = wavLineIndexes.get(id)?.[0];
		if (wavIdx === undefined) {
			// The filter kept only unbacked slots the user deliberately created
			// or edited (fileTouched) — a source-backed chip always has its own
			// line — so each one persists even with an empty file name.
			const soundId = chip.id.toString(36).toUpperCase().padStart(2, '0');
			const added = [
				`#WAV${soundId}: ${chip.fileName}`.trimEnd() +
					(chip.label ? ` ; ${chip.label}` : '')
			];
			// Orphan control lines of the id already in the source were rewritten
			// in place by patchSoundValue — appending here would define them twice.
			if (chip.volume !== 100 && !(volumeLinesById.get(id)?.length ?? 0)) {
				added.push(chipLine(chip, 'VOLUME', chip.volume));
			}
			if (chip.pan !== 0 && !(panLinesById.get(id)?.length ?? 0)) {
				added.push(chipLine(chip, 'PAN', chip.pan));
			}
			if (lastSoundLine >= 0) appendInserts(lastSoundLine, added);
			else if (lastHeaderLine >= 0) appendInserts(lastHeaderLine, added);
			else prefixLines.push(...added.map((line) => line + '\r\n'));
			continue;
		}
		const added: string[] = [];
		if (chip.volume !== 100 && !(volumeLinesById.get(id)?.length ?? 0)) {
			added.push(chipLine(chip, 'VOLUME', chip.volume));
		}
		if (chip.pan !== 0 && !(panLinesById.get(id)?.length ?? 0)) {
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

	// Whenever notes are supplied, the lanes the editor shows are managed:
	// the editor's record covers every shown lane and deletes a lane's key
	// when its last note goes, so a bar+lane with no entry in the notes lost
	// its notes and its lines must go. Lanes the editor does not show stay
	// untouched. Without notes no line is managed.
	const notesSupplied = options.notes !== undefined;
	const sourceGroups = new Map<string, number[]>();
	let lastNoteLine = -1;
	lines.forEach((line, idx) => {
		// Same recognition as the reader (parseNotes): a note line starts at
		// `#` with no trim, so anything else — e.g. a whitespace-led line —
		// stays in place as "everything else".
		const parsed = parseNoteLineHeader(line.text);
		if (!parsed) return;
		const lane = parsed.laneID.toUpperCase();
		if (!EDITOR_LANES.has(lane)) return;
		lastNoteLine = Math.max(lastNoteLine, idx);
		if (!notesSupplied) return;
		const key = `${parsed.measure}:${lane}`;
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
			// The rewritten line carries the comments of every replaced line,
			// joined with one space in source order.
			const comments = idxs.map((idx) => directives[idx].comment);
			edits.set(
				idxs[0],
				withComments(rewriteValue(lines[idxs[0]].text, patternLines[0]), comments)
			);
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
	// The source's final-newline state survives removal too: when it ends
	// without a terminator and its trailing lines were deleted, the previous
	// line's terminator must not become the output's final newline.
	const sourceUnterminated = lines.length > 0 && lines[lines.length - 1].eol === '';
	for (let i = 0; i < lines.length; i++) {
		const inserted = insertsAfter.get(i);
		if (!deletions.has(i)) {
			// The source's last line may have no terminator: separate it from
			// its inserts with a newline — the inserted lines carry their own
			// terminators, the last one bare (decided in appendInserts).
			const eol = inserted && lines[i].eol === '' ? '\r\n' : lines[i].eol;
			out.push((edits.get(i) ?? lines[i].text) + eol);
		}
		if (inserted) out.push(...inserted.map((line) => line.text + line.eol));
	}
	let result = out.join('');
	if (sourceUnterminated) {
		// The deleted unterminated tail must not leave a final newline — but a
		// blank line's terminator IS the blank line, so it stays: exactly one
		// terminator goes, and only when the line it ends — as the reader
		// splits it — is not empty. A bare CR is content, never a boundary.
		const finalLines = splitLines(result);
		const finalLine = finalLines[finalLines.length - 1];
		if (finalLine && finalLine.eol !== '' && finalLine.text !== '') {
			result = result.slice(0, result.length - finalLine.eol.length);
		}
	}
	return result;
};
