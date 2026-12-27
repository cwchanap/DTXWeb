import { describe, it, expect } from 'vitest';
import { DTXFile, SoundChip } from './dtx';
import { LaneMeasureNote } from './note';

// The patching writer keeps every source line it was not asked to change, so
// most tests assert the whole output text — a changed line elsewhere fails.

const L = (text: string, eol = '\r\n'): string => text + eol;

const RICH_SOURCE =
	L('; a full-line comment stays') +
	L('#TITLE: Round Trip') +
	L('#ARTIST: Tester') +
	L('#BPM: 145.5') +
	L('#BPM01: 200') +
	L('#DLEVEL: 55') +
	L('#PATH_WAV: samples') +
	L('#DTXC_GENRE: 5') +
	L('#WAV01: Kick.WAV ; Kick Drum') +
	L('#VOLUME01: 80') +
	L('#PAN01: -30') +
	L('#WAV02: crash.wav') +
	L('#00002: 0.75') +
	L('#00104: 00010000') +
	L('#00111: 01000100 ; snare line') +
	L('#00111: 00000001') +
	// One LF-terminated line in a CRLF chart: rewrites must keep their own EOL.
	L('#00108: 0100', '\n') +
	L('#00120: 0101') +
	L('#00411: 0100 ; crash ride') +
	L('#00211: 0100');

const groupByLane = (dtx: DTXFile): Record<string, LaneMeasureNote[]> => {
	const notes: Record<string, LaneMeasureNote[]> = {};
	for (const note of dtx.parseNotes()) {
		(notes[note.laneID] ??= []).push(note);
	}
	return notes;
};

const parsedRich = async (): Promise<DTXFile> => {
	const dtx = new DTXFile(RICH_SOURCE);
	await dtx.parse();
	return dtx;
};

const richWithEdits = async (
	edit: (dtx: DTXFile, sounds: SoundChip[]) => void
): Promise<string> => {
	const dtx = await parsedRich();
	const notes = groupByLane(dtx);
	const sounds = dtx.parseSoundChips();
	edit(dtx, sounds);
	return dtx.toDtxText(notes, { sounds });
};

describe('lossless writer (patching)', () => {
	it('returns an unedited chart byte-for-byte', async () => {
		const dtx = await parsedRich();
		const notes = groupByLane(dtx);
		const sounds = dtx.parseSoundChips();

		expect(dtx.toDtxText(notes, { sounds })).toBe(RICH_SOURCE);
	});

	it('changes only the edited title line and keeps its comment', async () => {
		const source = L('#TITLE: Old ; release') + L('#BPM: 120') + L('#WAV01: a.wav');
		const dtx = new DTXFile(source);
		await dtx.parse();
		dtx.title = 'New';

		expect(dtx.toDtxText()).toBe(
			L('#TITLE: New ; release') + L('#BPM: 120') + L('#WAV01: a.wav')
		);
	});

	it('rewrites the BPM line on a tempo edit and keeps #BPMxx definitions', async () => {
		const output = await richWithEdits((dtx) => {
			dtx.bpm = 150;
		});

		expect(output).toContain('#BPM: 150');
		expect(output).toContain('#BPM01: 200');
		expect(output).not.toContain('#BPM: 145.5');
	});

	it('does not add headers the chart does not have when values are defaults', async () => {
		const source = L('#TITLE: t') + L('#WAV01: a.wav');
		const dtx = new DTXFile(source);
		await dtx.parse();
		// editorSession fills bpm 120 into a chart without a #BPM line.
		dtx.bpm = 120;

		expect(dtx.toDtxText()).toBe(source);
	});

	it('rewrites an edited bar and keeps its comment, leaving every other line alone', async () => {
		const dtx = await parsedRich();
		const notes = groupByLane(dtx);
		const sounds = dtx.parseSoundChips();
		// The edit: measure 4 lane 11 becomes a single hit at 3/4.
		notes['11'] = notes['11'].filter((group) => group.measure !== 4);
		notes['11'].push(new LaneMeasureNote(4, '11', [{ noteID: '02', position: 0.75 }]));

		const edited = dtx.toDtxText(notes, { sounds });
		expect(edited).toBe(
			RICH_SOURCE.replace('#00411: 0100 ; crash ride', '#00411: 00000002 ; crash ride')
		);
	});

	it('carries the comments of every replaced line, joined with one space', async () => {
		const source =
			L('#TITLE: t') + L('#00111: 01000100 ; snare') + L('#00111: 00000001 ; accent');
		const dtx = new DTXFile(source);
		await dtx.parse();
		const notes = groupByLane(dtx);
		const sounds = dtx.parseSoundChips();
		notes['11'] = [new LaneMeasureNote(1, '11', [{ noteID: '01', position: 0 }])];

		expect(dtx.toDtxText(notes, { sounds })).toBe(
			L('#TITLE: t') + L('#00111: 01000000 ; snare accent')
		);
	});

	it('rewrites a lowercase drum-lane line in place instead of adding a second one', async () => {
		const source = L('#TITLE: t') + L('#0011a: 0100 ; ride bell');
		const dtx = new DTXFile(source);
		await dtx.parse();
		const sounds = dtx.parseSoundChips();
		// The editor holds the lane under its uppercase id.
		const notes = {
			'1A': [
				new LaneMeasureNote(1, '1A', [
					{ noteID: '01', position: 0 },
					{ noteID: '02', position: 0.5 }
				])
			]
		};

		expect(dtx.toDtxText(notes, { sounds })).toBe(
			L('#TITLE: t') + L('#0011a: 01000200 ; ride bell')
		);
	});

	it('replaces all repeated lines of an edited bar and lane with lines that read back the same notes', async () => {
		const dtx = await parsedRich();
		const notes = groupByLane(dtx);
		const sounds = dtx.parseSoundChips();
		notes['11'] = notes['11'].filter((group) => group.measure !== 1);
		notes['11'].push(
			new LaneMeasureNote(1, '11', [
				{ noteID: '02', position: 0 },
				{ noteID: '03', position: 0.875 }
			])
		);

		const edited = dtx.toDtxText(notes, { sounds });
		// 0.875 needs the 8-cell grid, so the two source lines collapse into one.
		expect(edited).toBe(
			RICH_SOURCE.replace(
				'#00111: 01000100 ; snare line\r\n#00111: 00000001\r\n',
				'#00111: 0200000000000003 ; snare line\r\n'
			)
		);

		const reparsed = new DTXFile(edited);
		await reparsed.parse();
		const rerun = reparsed
			.parseNotes()
			.filter((note) => note.laneID === '11' && note.measure === 1);
		expect(rerun[0].notes).toEqual([
			{ noteID: '02', position: 0 },
			{ noteID: '03', position: 0.875 }
		]);
	});

	it('removes the line when the last note of a bar is deleted', async () => {
		const dtx = await parsedRich();
		const notes = groupByLane(dtx);
		const sounds = dtx.parseSoundChips();
		notes['11'] = notes['11'].filter((group) => group.measure !== 2);

		const edited = dtx.toDtxText(notes, { sounds });
		expect(edited).toBe(RICH_SOURCE.replace('#00211: 0100\r\n', ''));
	});

	it('rewrites a BPM-lane edit, keeping its LF line ending and the #BPM lines', async () => {
		const dtx = await parsedRich();
		const notes = groupByLane(dtx);
		const sounds = dtx.parseSoundChips();
		notes['08'] = [new LaneMeasureNote(1, '08', [{ noteID: '02', position: 0.5 }])];

		const edited = dtx.toDtxText(notes, { sounds });
		expect(edited).toBe(RICH_SOURCE.replace('#00108: 0100\n', '#00108: 00000200\n'));
		expect(edited).toContain('#BPM: 145.5');
		expect(edited).toContain('#BPM01: 200');
	});

	it('removes every line of a shown lane whose key the editor deleted', async () => {
		// Editor.ts deletes the lane key when its last note goes, so the map
		// can lack the lane entirely: its lines must not come back.
		const dtx = await parsedRich();
		const notes = groupByLane(dtx);
		const sounds = dtx.parseSoundChips();
		delete notes['11'];

		const edited = dtx.toDtxText(notes, { sounds });
		expect(edited).toBe(
			RICH_SOURCE.replace(L('#00111: 01000100 ; snare line'), '')
				.replace(L('#00111: 00000001'), '')
				.replace(L('#00411: 0100 ; crash ride'), '')
				.replace(L('#00211: 0100'), '')
		);
	});

	it('leaves a whitespace-led note line in a shown lane byte-for-byte on an unrelated edit', async () => {
		// The reader only parses note lines that start at `#` (no trim), so
		// ` #00111` is "everything else" — an unrelated edit must not delete it
		// as a shown-lane line.
		const source = L('#TITLE: t') + L(' #00111: 01') + L('#00211: 0100');
		const dtx = new DTXFile(source);
		await dtx.parse();
		// parseNotes skips the whitespace line, so the editor's map has only
		// measure 2 — and no key whose absence could demand a deletion.
		const notes = groupByLane(dtx);
		const sounds = dtx.parseSoundChips();
		dtx.title = 'new';

		expect(dtx.toDtxText(notes, { sounds })).toBe(
			L('#TITLE: new') + L(' #00111: 01') + L('#00211: 0100')
		);
	});

	it('keeps lanes the editor does not show byte-identical and appends a new bar next to the note lines', async () => {
		// The editor's record covers every lane it shows; lanes 04/20 are not
		// shown, so they stay untouched even though the map is complete.
		const dtx = await parsedRich();
		const sounds = dtx.parseSoundChips();
		const notes = groupByLane(dtx);
		notes['12'] = [new LaneMeasureNote(5, '12', [{ noteID: '01', position: 0 }])]; // unshown

		const edited = dtx.toDtxText(notes, { sounds });
		// New lines use toPattern's canonical 4-cell minimum, as the full write does.
		expect(edited).toBe(RICH_SOURCE + L('#00512: 01000000'));
	});

	it('inserts a new header into a source whose final line has no newline, keeping it that way', async () => {
		const source = '#TITLE: Song'; // no trailing newline
		const dtx = new DTXFile(source);
		await dtx.parse();
		expect(dtx.toDtxText()).toBe(source);

		dtx.artist = 'The Band';
		expect(dtx.toDtxText()).toBe('#TITLE: Song\r\n#ARTIST: The Band');
	});

	it('inserts a header after an unterminated final line ending in a bare CR, keeping the CR as content', async () => {
		// The reader splits on LF/CRLF only, so `#TITLE: t\r` is ONE line whose
		// bare CR is content: the separator goes after the CR and the final
		// insert carries no terminator, so the output has no final newline.
		const source = '#TITLE: t\r';
		const dtx = new DTXFile(source);
		await dtx.parse();
		dtx.artist = 'The Band';

		expect(dtx.toDtxText()).toBe('#TITLE: t\r\r\n#ARTIST: The Band');
	});

	it('stays without a final newline when an unterminated final note line is deleted', async () => {
		const source = '#TITLE: t\n#00111: 01'; // LF endings, no trailing newline
		const dtx = new DTXFile(source);
		await dtx.parse();
		const notes = groupByLane(dtx);
		const sounds = dtx.parseSoundChips();
		delete notes['11']; // the editor removes the lane key with its last note

		expect(dtx.toDtxText(notes, { sounds })).toBe('#TITLE: t');
	});

	it('keeps the blank line when a mixed-ending chart loses its final note line', async () => {
		// `\r\n` is the blank line's own terminator: only the deleted line goes.
		const source = '#TITLE: t\n\r\n#00111: 01';
		const dtx = new DTXFile(source);
		await dtx.parse();
		const notes = groupByLane(dtx);
		const sounds = dtx.parseSoundChips();
		delete notes['11'];

		expect(dtx.toDtxText(notes, { sounds })).toBe('#TITLE: t\n\r\n');
	});

	it('strips the terminator a bare CR does not hide: an unterminated source stays unterminated', async () => {
		// The reader splits on LF/CRLF only, so `#TITLE: t\r` is ONE line whose
		// text ends in a bare CR — not a blank line. Its `\r\n` terminator goes
		// with the deleted note line, leaving the output unterminated like the
		// source.
		const source = '#TITLE: t\r\r\n#00111: 01';
		const dtx = new DTXFile(source);
		await dtx.parse();
		const notes = groupByLane(dtx);
		const sounds = dtx.parseSoundChips();
		delete notes['11'];

		expect(dtx.toDtxText(notes, { sounds })).toBe('#TITLE: t\r');
	});

	it('stays unterminated when the final note goes and a header is edited on a bare-CR line', async () => {
		// Same chart with the title rewritten: only the title value changes; the
		// source ends without a newline and so must the output. Asserting the
		// whole text covers every untouched byte.
		const source = '#TITLE: t\r\r\n#00111: 01';
		const dtx = new DTXFile(source);
		await dtx.parse();
		dtx.title = 'New';
		const notes = groupByLane(dtx);
		const sounds = dtx.parseSoundChips();
		delete notes['11'];

		expect(dtx.toDtxText(notes, { sounds })).toBe('#TITLE: New');
	});

	it('treats a bare CR as line content, like the reader, on an unrelated edit', async () => {
		// The reader splits only on LF/CRLF, so `01\r02` is ONE line of the
		// shown lane 11 with the CR as content — the writer must not see two
		// lines here, or it would rewrite the pattern into a different line.
		const source = '#TITLE: t\n#00111: 01\r02\n';
		const dtx = new DTXFile(source);
		await dtx.parse();
		dtx.title = 'New';
		const notes = groupByLane(dtx);
		const sounds = dtx.parseSoundChips();

		expect(dtx.toDtxText(notes, { sounds })).toBe('#TITLE: New\n#00111: 01\r02\n');
	});

	it('sees one line across a bare CR, so no shown-lane line is deleted', async () => {
		// The reader sees ONE line: lane 20, whose content runs to `#00111: 01`.
		// The old writer split at the CR and managed the `#00111: 01` rest as a
		// shown-lane line, deleting it whenever notes were supplied.
		const source = '#TITLE: t\n#00120: 00\r#00111: 01\n';
		const dtx = new DTXFile(source);
		await dtx.parse();
		const notes = groupByLane(dtx); // the reader parses lane 20 only
		const sounds = dtx.parseSoundChips();

		expect(dtx.toDtxText(notes, { sounds })).toBe(source);
	});

	it('preserves duplicate sound definitions of one id when nothing was edited', async () => {
		const source = L('#TITLE: t') + L('#WAV01: a.wav') + L('#WAV01: b.wav');
		const dtx = new DTXFile(source);
		await dtx.parse();
		const sounds = dtx.parseSoundChips();

		expect(dtx.toDtxText(undefined, { sounds })).toBe(source);
	});

	it('rewrites only the edited definition when duplicate sound ids exist', async () => {
		const source = L('#TITLE: t') + L('#WAV01: a.wav') + L('#WAV01: b.wav');
		const dtx = new DTXFile(source);
		await dtx.parse();
		const sounds = dtx.parseSoundChips();
		sounds[0].fileName = 'c.wav';

		expect(dtx.toDtxText(undefined, { sounds })).toBe(
			L('#TITLE: t') + L('#WAV01: c.wav') + L('#WAV01: b.wav')
		);
	});

	it('leaves definition lines with no chip at their position exactly as they are', async () => {
		const source =
			L('#TITLE: t') + L('#WAV01: a.wav') + L('#WAV01: b.wav') + L('#WAV01: c.wav');
		const dtx = new DTXFile(source);
		await dtx.parse();
		// Fewer chips than definitions: the third line has no chip at its
		// position and must not be rewritten with the id's last chip.
		const sounds = dtx.parseSoundChips().slice(0, 2);

		expect(dtx.toDtxText(undefined, { sounds })).toBe(source);
	});

	// C4: the writer compares the model value with the value the READER
	// loaded (same parser + default semantics), so an unedited chart's odd
	// numeric spellings stay byte-identical instead of being normalized.
	it('keeps a zero BPM line of an unedited chart byte-for-byte', async () => {
		const source = L('#TITLE: t') + L('#BPM: 0') + L('#WAV01: a.wav');
		const dtx = new DTXFile(source);
		await dtx.parse();
		// The editor pipeline fills the model default (applyLevel: bpm ||= 120).
		dtx.bpm ||= 120;

		expect(dtx.toDtxText(groupByLane(dtx), { sounds: dtx.parseSoundChips() })).toBe(source);
	});

	it('keeps an empty BPM line of an unedited chart byte-for-byte', async () => {
		const source = L('#TITLE: t') + L('#BPM:') + L('#WAV01: a.wav');
		const dtx = new DTXFile(source);
		await dtx.parse();
		dtx.bpm ||= 120;

		expect(dtx.toDtxText(groupByLane(dtx), { sounds: dtx.parseSoundChips() })).toBe(source);
	});

	it('keeps an empty DLEVEL line of an unedited chart byte-for-byte', async () => {
		const source = L('#TITLE: t') + L('#DLEVEL:') + L('#WAV01: a.wav');
		const dtx = new DTXFile(source);
		await dtx.parse();

		expect(dtx.toDtxText(groupByLane(dtx), { sounds: dtx.parseSoundChips() })).toBe(source);
	});

	it('keeps a decimal DLEVEL line of an unedited chart byte-for-byte', async () => {
		const source = L('#TITLE: t') + L('#DLEVEL: 7.50') + L('#WAV01: a.wav');
		const dtx = new DTXFile(source);
		await dtx.parse();

		expect(dtx.toDtxText(groupByLane(dtx), { sounds: dtx.parseSoundChips() })).toBe(source);
	});

	it('keeps a hexadecimal DLEVEL line of an unedited chart byte-for-byte and writes an edited level in decimal', async () => {
		const source = L('#TITLE: t') + L('#DLEVEL: 0x1A') + L('#BPM: 145.5') + L('#WAV01: a.wav');
		const dtx = new DTXFile(source);
		await dtx.parse();
		expect(dtx.level).toBe(26);

		expect(dtx.toDtxText(groupByLane(dtx), { sounds: dtx.parseSoundChips() })).toBe(source);

		dtx.level = 30;
		const edited = dtx.toDtxText(groupByLane(dtx), { sounds: dtx.parseSoundChips() });
		expect(edited).toContain('#DLEVEL: 30');
		// BPM parsing is untouched.
		expect(edited).toContain('#BPM: 145.5');
		const reparsed = new DTXFile(edited);
		await reparsed.parse();
		expect(reparsed.level).toBe(30);
	});

	it('keeps an empty VOLUME line of an unedited chart byte-for-byte', async () => {
		const source = L('#TITLE: t') + L('#WAV01: a.wav') + L('#VOLUME01:');
		const dtx = new DTXFile(source);
		await dtx.parse();

		expect(dtx.toDtxText(groupByLane(dtx), { sounds: dtx.parseSoundChips() })).toBe(source);
	});

	it('keeps repeated and mixed volume/pan lines of an unedited chart byte-for-byte', async () => {
		const source =
			L('#TITLE: t') +
			L('#WAV01: a.wav') +
			L('#VOLUME01: 80') +
			L('#VOLUME01: 90') +
			L('#WAVVOL01: 70') +
			L('#PAN01: -10') +
			L('#WAVPAN01: 20');
		const dtx = new DTXFile(source);
		await dtx.parse();

		expect(dtx.toDtxText(groupByLane(dtx), { sounds: dtx.parseSoundChips() })).toBe(source);
	});

	it('rewrites only the line carrying the loaded value when a mixed volume pair is edited', async () => {
		const source =
			L('#TITLE: t') + L('#WAV01: a.wav') + L('#VOLUME01: 80') + L('#WAVVOL01: 90');
		const dtx = new DTXFile(source);
		await dtx.parse();
		const sounds = dtx.parseSoundChips();
		// The reader loads 80 (first parseable #VOLUME); the edit targets the id.
		sounds[0].volume = 95;

		expect(dtx.toDtxText(undefined, { sounds })).toBe(
			L('#TITLE: t') + L('#WAV01: a.wav') + L('#VOLUME01: 95') + L('#WAVVOL01: 90')
		);
	});

	// N3: the carrier selection must mirror the reader — the first parseable
	// modern-spelling line wins, else the first legacy line — not the first
	// parseable line of any spelling.
	it('keeps a legacy volume line that precedes the modern carrier byte-for-byte', async () => {
		const source =
			L('#TITLE: t') + L('#WAV01: a.wav') + L('#WAVVOL01: 70') + L('#VOLUME01: 80');
		const dtx = new DTXFile(source);
		await dtx.parse();

		expect(dtx.toDtxText(undefined, { sounds: dtx.parseSoundChips() })).toBe(source);
	});

	it('keeps a modern pan line that precedes the legacy line byte-for-byte', async () => {
		const source = L('#TITLE: t') + L('#WAV01: a.wav') + L('#PAN01: -10') + L('#WAVPAN01: 20');
		const dtx = new DTXFile(source);
		await dtx.parse();

		expect(dtx.toDtxText(undefined, { sounds: dtx.parseSoundChips() })).toBe(source);
	});

	it('keeps a legacy pan line that precedes the modern carrier byte-for-byte', async () => {
		const source = L('#TITLE: t') + L('#WAV01: a.wav') + L('#WAVPAN01: 20') + L('#PAN01: -10');
		const dtx = new DTXFile(source);
		await dtx.parse();

		expect(dtx.toDtxText(undefined, { sounds: dtx.parseSoundChips() })).toBe(source);
	});

	it('rewrites the carrier the reader uses when a legacy volume line precedes the modern one', async () => {
		const source =
			L('#TITLE: t') + L('#WAV01: a.wav') + L('#WAVVOL01: 70') + L('#VOLUME01: 80');
		const dtx = new DTXFile(source);
		await dtx.parse();
		const sounds = dtx.parseSoundChips();
		sounds[0].volume = 95;

		expect(dtx.toDtxText(undefined, { sounds })).toBe(
			L('#TITLE: t') + L('#WAV01: a.wav') + L('#WAVVOL01: 70') + L('#VOLUME01: 95')
		);
	});

	it('rewrites the carrier the reader uses when a legacy pan line precedes the modern one', async () => {
		const source = L('#TITLE: t') + L('#WAV01: a.wav') + L('#WAVPAN01: 20') + L('#PAN01: -10');
		const dtx = new DTXFile(source);
		await dtx.parse();
		const sounds = dtx.parseSoundChips();
		sounds[0].pan = 40;

		expect(dtx.toDtxText(undefined, { sounds })).toBe(
			L('#TITLE: t') + L('#WAV01: a.wav') + L('#WAVPAN01: 20') + L('#PAN01: 40')
		);
	});

	it('rewrites the modern carrier when it precedes the legacy line', async () => {
		const source = L('#TITLE: t') + L('#WAV01: a.wav') + L('#PAN01: -10') + L('#WAVPAN01: 20');
		const dtx = new DTXFile(source);
		await dtx.parse();
		const sounds = dtx.parseSoundChips();
		sounds[0].pan = 40;

		expect(dtx.toDtxText(undefined, { sounds })).toBe(
			L('#TITLE: t') + L('#WAV01: a.wav') + L('#PAN01: 40') + L('#WAVPAN01: 20')
		);
	});

	// N3 (round 3): the reader examines only the FIRST occurrence of each
	// spelling — the modern spelling wins by lookup order, the legacy spelling
	// is the fallback when that first modern occurrence does not parse. R32
	// (round 4) pins the rewrite carrier: the FIRST modern occurrence is
	// filled whatever it holds, so the legacy line is rewritten only when no
	// modern line exists.
	it('keeps a legacy value behind an empty first modern line byte-for-byte', async () => {
		const source =
			L('#TITLE: t') +
			L('#WAV01: a.wav') +
			L('#WAVVOL01: 70') +
			L('#VOLUME01:') +
			L('#VOLUME01: 80');
		const dtx = new DTXFile(source);
		await dtx.parse();
		const sounds = dtx.parseSoundChips();
		expect(sounds[0].volume).toBe(70);

		expect(dtx.toDtxText(undefined, { sounds })).toBe(source);
	});

	it('rewrites the first modern line when it is empty and a legacy line carries the value', async () => {
		const source =
			L('#TITLE: t') +
			L('#WAV01: a.wav') +
			L('#WAVVOL01: 70') +
			L('#VOLUME01:') +
			L('#VOLUME01: 80');
		const dtx = new DTXFile(source);
		await dtx.parse();
		const sounds = dtx.parseSoundChips();
		sounds[0].volume = 80;

		const output = dtx.toDtxText(undefined, { sounds });
		// R32: the first modern line is filled; the legacy line keeps its
		// authored 70 byte-for-byte.
		expect(output).toBe(
			L('#TITLE: t') +
				L('#WAV01: a.wav') +
				L('#WAVVOL01: 70') +
				L('#VOLUME01:80') +
				L('#VOLUME01: 80')
		);

		// Reopening reads the edited value from the first modern line.
		const reopened = new DTXFile(output);
		await reopened.parse();
		expect(reopened.parseSoundChips()[0].volume).toBe(80);
	});

	it('keeps a legacy pan value behind an empty first modern line byte-for-byte', async () => {
		const source =
			L('#TITLE: t') +
			L('#WAV01: a.wav') +
			L('#WAVPAN01: -30') +
			L('#PAN01:') +
			L('#PAN01: 40');
		const dtx = new DTXFile(source);
		await dtx.parse();
		const sounds = dtx.parseSoundChips();
		expect(sounds[0].pan).toBe(-30);

		expect(dtx.toDtxText(undefined, { sounds })).toBe(source);
	});

	it('rewrites the first modern pan line when it is empty and a legacy line carries the value', async () => {
		const source =
			L('#TITLE: t') +
			L('#WAV01: a.wav') +
			L('#WAVPAN01: -30') +
			L('#PAN01:') +
			L('#PAN01: 40');
		const dtx = new DTXFile(source);
		await dtx.parse();
		const sounds = dtx.parseSoundChips();
		sounds[0].pan = 10;

		const output = dtx.toDtxText(undefined, { sounds });
		// R32: the first modern line is filled; the legacy line keeps its
		// authored -30 byte-for-byte.
		expect(output).toBe(
			L('#TITLE: t') +
				L('#WAV01: a.wav') +
				L('#WAVPAN01: -30') +
				L('#PAN01:10') +
				L('#PAN01: 40')
		);

		const reopened = new DTXFile(output);
		await reopened.parse();
		expect(reopened.parseSoundChips()[0].pan).toBe(10);
	});

	// R32 (round 4) matrix: volume/pan × line order × the first modern line's
	// content. Each case asserts (i) the unedited save is byte-identical and
	// (ii) an edit rewrites exactly the first modern line — the legacy line
	// only when no modern line exists — and reopening reads the edited value.
	it.each(
		(
			[
				{
					family: 'VOLUME',
					legacyLine: '#WAVVOL01: 70',
					validModern: '#VOLUME01: 80',
					edited: 95
				},
				{
					family: 'PAN',
					legacyLine: '#WAVPAN01: -30',
					validModern: '#PAN01: -10',
					edited: 40
				}
			] as const
		).flatMap(({ family, legacyLine, validModern, edited }) =>
			(
				[
					{
						form: 'valid',
						modernLine: validModern,
						rewritten: `#${family}01: ${edited}`
					},
					{
						form: 'empty with colon',
						modernLine: `#${family}01:`,
						rewritten: `#${family}01:${edited}`
					},
					{
						form: 'bare without colon',
						modernLine: `#${family}01`,
						rewritten: `#${family}01: ${edited}`
					}
				] as const
			).flatMap(({ form, modernLine, rewritten }) =>
				([true, false] as const).map((legacyFirst) => ({
					title: `${family}: ${legacyFirst ? 'legacy before modern' : 'modern before legacy'}, first modern ${form}`,
					legacyLine,
					modernLine,
					rewritten,
					legacyFirst,
					edited,
					field: family === 'VOLUME' ? ('volume' as const) : ('pan' as const)
				}))
			)
		)
	)('$title', async ({ legacyLine, modernLine, rewritten, legacyFirst, field, edited }) => {
		const lines = legacyFirst ? [legacyLine, modernLine] : [modernLine, legacyLine];
		const source = L('#TITLE: t') + L('#WAV01: a.wav') + lines.map((line) => L(line)).join('');
		const dtx = new DTXFile(source);
		await dtx.parse();
		const sounds = dtx.parseSoundChips();

		// (i) The unedited save is byte-identical.
		expect(dtx.toDtxText(undefined, { sounds })).toBe(source);

		// (ii) An edit rewrites exactly the first modern line; the legacy line
		// and every other line stay byte-identical; reopening reads the value.
		sounds[0][field] = edited;
		const output = dtx.toDtxText(undefined, { sounds });
		const expectedLines = lines.map((line) => (line === modernLine ? rewritten : line));
		expect(output).toBe(
			L('#TITLE: t') + L('#WAV01: a.wav') + expectedLines.map((line) => L(line)).join('')
		);

		const reopened = new DTXFile(output);
		await reopened.parse();
		expect(reopened.parseSoundChips()[0][field]).toBe(edited);
	});

	it('keeps an unparseable modern line followed by a valid modern line byte-for-byte', async () => {
		const source = L('#TITLE: t') + L('#WAV01: a.wav') + L('#VOLUME01:') + L('#VOLUME01: 80');
		const dtx = new DTXFile(source);
		await dtx.parse();
		const sounds = dtx.parseSoundChips();
		// No legacy line and no parseable modern one: the reader loads the default.
		expect(sounds[0].volume).toBe(100);

		expect(dtx.toDtxText(undefined, { sounds })).toBe(source);
	});

	it('rewrites the first modern line when no line parses and the value is edited off the default', async () => {
		const source = L('#TITLE: t') + L('#WAV01: a.wav') + L('#VOLUME01:') + L('#VOLUME01: 80');
		const dtx = new DTXFile(source);
		await dtx.parse();
		const sounds = dtx.parseSoundChips();
		sounds[0].volume = 90;

		// The first modern line is the only one the reader ever examines: the
		// rewrite must land there, not on the later parseable occurrence. The
		// line's own no-space prefix style is kept.
		const output = dtx.toDtxText(undefined, { sounds });
		expect(output).toBe(
			L('#TITLE: t') + L('#WAV01: a.wav') + L('#VOLUME01:90') + L('#VOLUME01: 80')
		);

		const reopened = new DTXFile(output);
		await reopened.parse();
		expect(reopened.parseSoundChips()[0].volume).toBe(90);
	});

	// R-B (round 4): a colon-less carrier line cannot take a value by
	// concatenation (#VOLUME0190 does not parse) — the rewrite must emit a
	// valid COMMAND: value line.
	it('rewrites a bare colon-less volume carrier into a valid COMMAND: value line', async () => {
		const source = L('#TITLE: t') + L('#WAV01: a.wav') + L('#VOLUME01') + L('#VOLUME01: 80');
		const dtx = new DTXFile(source);
		await dtx.parse();
		const sounds = dtx.parseSoundChips();
		sounds[0].volume = 90;

		const output = dtx.toDtxText(undefined, { sounds });
		expect(output).toBe(
			L('#TITLE: t') + L('#WAV01: a.wav') + L('#VOLUME01: 90') + L('#VOLUME01: 80')
		);

		// Reopening reads 90 from the rewritten line, not 80 from the later one.
		const reopened = new DTXFile(output);
		await reopened.parse();
		expect(reopened.parseSoundChips()[0].volume).toBe(90);
	});

	it('rewrites a bare colon-less pan carrier into a valid COMMAND: value line', async () => {
		const source = L('#TITLE: t') + L('#WAV01: a.wav') + L('#PAN01') + L('#PAN01: 80');
		const dtx = new DTXFile(source);
		await dtx.parse();
		const sounds = dtx.parseSoundChips();
		sounds[0].pan = 40;

		const output = dtx.toDtxText(undefined, { sounds });
		expect(output).toBe(
			L('#TITLE: t') + L('#WAV01: a.wav') + L('#PAN01: 40') + L('#PAN01: 80')
		);

		const reopened = new DTXFile(output);
		await reopened.parse();
		expect(reopened.parseSoundChips()[0].pan).toBe(40);
	});

	it('keeps the trailing comment when rewriting a colon-less carrier', async () => {
		const source =
			L('#TITLE: t') + L('#WAV01: a.wav') + L('#VOLUME01 ; old note') + L('#VOLUME01: 80');
		const dtx = new DTXFile(source);
		await dtx.parse();
		const sounds = dtx.parseSoundChips();
		sounds[0].volume = 90;

		expect(dtx.toDtxText(undefined, { sounds })).toBe(
			L('#TITLE: t') + L('#WAV01: a.wav') + L('#VOLUME01: 90 ; old note') + L('#VOLUME01: 80')
		);
	});

	// C5: a slot the user deliberately created or edited survives a save even
	// with an empty file name — the empty #WAV value keeps number and label.
	it('persists a deliberately created slot with an empty file name and its label', async () => {
		const source = L('#TITLE: t');
		const dtx = new DTXFile(source);
		await dtx.parse();
		const sounds = dtx.parseSoundChips();
		sounds.push(new SoundChip('Kick', 1, 100, 0, ''));

		const output = dtx.toDtxText(groupByLane(dtx), { sounds });
		expect(output).toContain('#WAV01: ; Kick');

		// Reopening keeps the slot: number and label survive.
		const reopened = new DTXFile(output);
		await reopened.parse();
		const chips = reopened.parseSoundChips();
		expect(chips).toHaveLength(1);
		expect(chips[0].label).toBe('Kick');
		expect(chips[0].fileName).toBe('');
	});

	it('writes volume and pan of an empty-name slot into their own lines', async () => {
		const source = L('#TITLE: t');
		const dtx = new DTXFile(source);
		await dtx.parse();
		const sounds = dtx.parseSoundChips();
		sounds.push(new SoundChip('', 1, 90, -20, ''));

		const output = dtx.toDtxText(groupByLane(dtx), { sounds });
		expect(output).toContain('#WAV01:');
		expect(output).toContain('#VOLUME01: 90');
		expect(output).toContain('#PAN01: -20');
	});

	// R-A (round 4): an untouched New Sound slot owns nothing in the source —
	// it must be excluded from control patching BEFORE any patching, or its
	// defaults overwrite authored lines before the placeholder check skips it.
	it('keeps control lines of an id whose only chip is an untouched placeholder byte-for-byte', async () => {
		const source = L('#TITLE: t') + L('#WAVVOL01: 70') + L('#VOLUME01:') + L('#VOLUME01: 100');
		const dtx = new DTXFile(source);
		await dtx.parse();
		// Pressing New Sound adds slot 01: empty name and label, default
		// volume and pan, never touched.
		const sounds = dtx.parseSoundChips();
		sounds.push(new SoundChip('', 1, 100, 0, ''));

		expect(dtx.toDtxText(undefined, { sounds })).toBe(source);
	});

	it('drops a genuinely untouched placeholder slot', async () => {
		const source = L('#TITLE: t');
		const dtx = new DTXFile(source);
		await dtx.parse();
		const sounds = dtx.parseSoundChips();
		sounds.push(new SoundChip('', 1, 100, 0, ''));

		expect(dtx.toDtxText(groupByLane(dtx), { sounds })).toBe(source);
	});

	// Round 4b: an authored empty #WAV definition parses to a chip that is
	// indistinguishable from a New Sound placeholder by content — but within
	// its id group it sits below the source #WAV count, so it is source-backed
	// and keeps its line, eligible for every edit whatever its content.
	it('keeps an unedited chart with an empty definition and a duplicate id byte-identical', async () => {
		const source = L('#TITLE: t') + L('#WAV01:') + L('#WAV01: b.wav');
		const dtx = new DTXFile(source);
		await dtx.parse();

		expect(dtx.toDtxText(groupByLane(dtx), { sounds: dtx.parseSoundChips() })).toBe(source);
	});

	it('rewrites a source-backed empty definition when its label is cleared', async () => {
		const source = L('#TITLE: t') + L('#WAV01: ; Kick');
		const dtx = new DTXFile(source);
		await dtx.parse();
		const sounds = dtx.parseSoundChips();
		sounds[0].label = '';

		const output = dtx.toDtxText(groupByLane(dtx), { sounds });
		expect(output).toContain(L('#WAV01:'));
		expect(output).not.toContain('Kick');
	});

	it('writes a source-backed empty definition when its volume is reset to the default', async () => {
		const source = L('#TITLE: t') + L('#WAV01:') + L('#VOLUME01: 70');
		const dtx = new DTXFile(source);
		await dtx.parse();
		const sounds = dtx.parseSoundChips();
		sounds[0].volume = 100;

		const output = dtx.toDtxText(groupByLane(dtx), { sounds });
		expect(output).toContain(L('#WAV01:'));
		expect(output).toContain(L('#VOLUME01: 100'));
		expect(output).not.toContain(L('#VOLUME01: 70'));
	});

	// C5: picking and then removing a file is an edit even though every value
	// is back at its default — the slot the user deliberately created must
	// survive the save with its (empty) name and label.
	it('persists a slot whose file was picked and then removed', async () => {
		const source = L('#TITLE: t');
		const dtx = new DTXFile(source);
		await dtx.parse();
		const sounds = dtx.parseSoundChips();
		// The chip exactly as add → pick → remove leaves it: empty name and
		// label, default volume and pan, but the user touched its file.
		const slot = new SoundChip('', 1, 100, 0, '');
		slot.fileTouched = true;
		sounds.push(slot);

		const output = dtx.toDtxText(groupByLane(dtx), { sounds });
		expect(output).toContain('#WAV01:');

		// Reopening keeps the slot.
		const reopened = new DTXFile(output);
		reopened.parseFromText(output);
		expect(reopened.parseSoundChips().map((chip) => chip.id)).toEqual([1]);
	});

	it('rewrites a sound line when its label is edited', async () => {
		const output = await richWithEdits((dtx, sounds) => {
			sounds[0].label = 'Kicked';
		});

		expect(output).toContain('#WAV01: Kick.WAV ; Kicked');
		expect(output).not.toContain('Kick Drum');
		// The untouched volume and pan lines stay as they are.
		expect(output).toContain('#VOLUME01: 80');
		expect(output).toContain('#PAN01: -30');
	});

	it('adds a label to a sound line that had none', async () => {
		const output = await richWithEdits((dtx, sounds) => {
			sounds[1].label = 'Crash Cymbal';
		});

		expect(output).toContain('#WAV02: crash.wav ; Crash Cymbal');
	});

	it('drops a cleared label from the sound line', async () => {
		const output = await richWithEdits((dtx, sounds) => {
			sounds[0].label = '';
		});

		expect(output).toContain(L('#WAV01: Kick.WAV'));
		expect(output).not.toContain('Kick Drum');
	});

	it('keeps sound labels when a volume edit rewrites the volume line', async () => {
		const output = await richWithEdits((dtx, sounds) => {
			sounds[0].volume = 90;
		});

		expect(output).toBe(RICH_SOURCE.replace('#VOLUME01: 80', '#VOLUME01: 90'));
		expect(output).toContain('#WAV01: Kick.WAV ; Kick Drum');
	});

	it('writes volume and pan set back to the default into the existing lines', async () => {
		const output = await richWithEdits((dtx, sounds) => {
			sounds[0].volume = 100;
			sounds[0].pan = 0;
		});

		expect(output).toContain('#VOLUME01: 100');
		expect(output).toContain('#PAN01: 0');
		expect(output).not.toContain('#VOLUME01: 80');
		expect(output).not.toContain('#PAN01: -30');
	});

	it('adds no volume or pan lines for defaults a chart does not have', async () => {
		const source = L('#TITLE: t') + L('#WAV01: a.wav');
		const dtx = new DTXFile(source);
		await dtx.parse();
		const sounds = dtx.parseSoundChips();

		expect(dtx.toDtxText(undefined, { sounds })).toBe(source);
	});

	it('keeps an empty #WAV line, with its label, for a sound whose file was removed', async () => {
		const dtx = await parsedRich();
		const notes = groupByLane(dtx);
		const sounds = dtx.parseSoundChips();
		sounds[0].fileName = '';

		const edited = dtx.toDtxText(notes, { sounds });

		const wavLine = edited.split('\r\n').find((line) => line.includes('; Kick Drum'));
		expect(wavLine).toBe('#WAV01:  ; Kick Drum');

		// Reading it back: the value is empty and the label survives.
		const reparsed = new DTXFile(edited);
		await reparsed.parse();
		const chips = reparsed.parseSoundChips();
		expect(chips[0].fileName).toBe('');
		expect(chips[0].label).toBe('Kick Drum');
	});

	it('rewrites orphan control lines in place when a sound is added for their id, and still appends for an id with no source lines', async () => {
		// `#VOLUME01: 70` / `#PAN01: -30` exist with no #WAV01: adding sound 01
		// must rewrite those lines, not append second definitions of them.
		const source =
			L('#TITLE: t') + L('#VOLUME01: 70') + L('#PAN01: -30') + L('#WAV02: crash.wav');
		const dtx = new DTXFile(source);
		await dtx.parse();
		const notes = groupByLane(dtx);
		const sounds = dtx.parseSoundChips();
		sounds.push(new SoundChip('Added', 1, 80, 20, 'added.wav'));
		// Id 3 has no source lines at all: its non-defaults still append.
		sounds.push(new SoundChip('New', 3, 70, 25, 'new.wav'));

		const edited = dtx.toDtxText(notes, { sounds });

		expect(edited.match(/#VOLUME01/g)).toEqual(['#VOLUME01']);
		expect(edited.match(/#PAN01/g)).toEqual(['#PAN01']);
		expect(edited).toContain(L('#VOLUME01: 80'));
		expect(edited).toContain(L('#PAN01: 20'));
		// The rewritten orphans stay in place, ahead of the untouched sound line.
		const pan = edited.indexOf('#PAN01: 20');
		expect(pan).toBeGreaterThan(edited.indexOf('#VOLUME01: 80'));
		expect(pan).toBeLessThan(edited.indexOf('#WAV02: crash.wav'));
		expect(edited).toContain(L('#VOLUME03: 70'));
		expect(edited).toContain(L('#PAN03: 25'));
		const reparsed = new DTXFile(edited);
		await reparsed.parse();
		const added = reparsed.parseSoundChips().find((chip) => chip.id === 1);
		expect(added?.volume).toBe(80);
		expect(added?.pan).toBe(20);
	});

	it('writes an added sound next to the sound lines, with its authored spelling', async () => {
		const dtx = await parsedRich();
		const notes = groupByLane(dtx);
		const sounds = dtx.parseSoundChips();
		sounds.push(new SoundChip('New Crash', 3, 70, 25, 'Crash_Sample.OGG'));

		const edited = dtx.toDtxText(notes, { sounds });

		expect(edited).toContain('#WAV03: Crash_Sample.OGG ; New Crash');
		expect(edited).toContain('#VOLUME03: 70');
		expect(edited).toContain('#PAN03: 25');
		const wav03 = edited.indexOf('#WAV03: Crash_Sample.OGG');
		expect(wav03).toBeGreaterThan(edited.indexOf('#WAV02: crash.wav'));
		expect(wav03).toBeLessThan(edited.indexOf('#00002: 0.75'));
		// The unedited sound lines stay byte-identical.
		expect(edited).toContain('#WAV01: Kick.WAV ; Kick Drum');
		expect(edited).toContain('#WAV02: crash.wav');
	});

	it('writes the sounds passed to the writer, not the parsed chips', async () => {
		const dtx = await parsedRich();
		const notes = groupByLane(dtx);
		const sounds = dtx.parseSoundChips();
		sounds[0].fileName = 'snare_roll.wav';

		const edited = dtx.toDtxText(notes, { sounds });

		expect(edited).toContain('#WAV01: snare_roll.wav ; Kick Drum');
		expect(edited).not.toContain('#WAV01: Kick.WAV');
	});

	it('splits a 1/64 hit added next to an existing 1/13 hit over two lines that read back the same notes', async () => {
		// The 1/13 hit already lives in the source; the 1/64 hit is added next
		// to it, so the existing line is patched, not a new bar built.
		const at1Of13 = new LaneMeasureNote(3, '11', [
			{ noteID: '11', position: 1 / 13 }
		]).toPattern();
		const source = RICH_SOURCE.replace(
			'#00411: 0100 ; crash ride',
			L(`#00311: ${at1Of13} ; thirteenth`) + '#00411: 0100 ; crash ride'
		);
		const dtx = new DTXFile(source);
		await dtx.parse();
		const notes = groupByLane(dtx);
		const sounds = dtx.parseSoundChips();
		notes['11'] = notes['11'].filter((group) => group.measure !== 3);
		notes['11'].push(
			new LaneMeasureNote(3, '11', [
				{ noteID: '11', position: 1 / 13 },
				{ noteID: '12', position: 5 / 64 }
			])
		);

		const edited = dtx.toDtxText(notes, { sounds });

		const splitLines = edited.split(/\r?\n/).filter((line) => line.startsWith('#00311:'));
		expect(splitLines).toHaveLength(2);
		// The patched line keeps the comment of the line it replaced.
		expect(splitLines[0]).toContain('; thirteenth');

		const reparsed = new DTXFile(edited);
		await reparsed.parse();
		const readBack = reparsed
			.parseNotes()
			.filter((note) => note.laneID === '11' && note.measure === 3)
			.flatMap((note) => note.notes)
			.sort((a, b) => a.position - b.position);
		// Expected positions built through the same canonicalizing parse path:
		// a 13-cell pattern with '11' at index 1, a 64-cell one with '12' at 5.
		// Sorted by position, the 1/13 hit comes first.
		const at1Of13ReadBack = LaneMeasureNote.parseFromPattern('00' + '11' + '0'.repeat(22));
		expect(readBack).toEqual([...at1Of13ReadBack, { noteID: '12', position: 5 / 64 }]);
	});

	it('throws before writing anything when a note fits no pattern line', async () => {
		const dtx = await parsedRich();
		const sounds = dtx.parseSoundChips();
		const notes = groupByLane(dtx);
		notes['11'] = [new LaneMeasureNote(1, '11', [{ noteID: '11', position: 1 / 1000 }])];

		expect(() => dtx.toDtxText(notes, { sounds })).toThrow(/measure 1 lane 11/);
	});
});
