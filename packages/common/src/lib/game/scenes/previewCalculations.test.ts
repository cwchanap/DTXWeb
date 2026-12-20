import { describe, it, expect } from 'vitest';
import { PreviewCalculations, editorTimingInput } from './previewCalculations';
import { LaneMeasureNote } from '../../chart/note';
import { DTXFile } from '../../chart/dtx';
import { buildChartTiming, type TimingInput } from '../../notation/timing';
import { buildNotationChart, groupNotesByLane } from '../../notation/quantize';

const makeCalculations = (overrides: { cellHeight?: number; cellsPerMeasure?: number } = {}) => {
	return new PreviewCalculations({ cellHeight: 50, cellsPerMeasure: 16, ...overrides });
};

const timingInput = (overrides: Partial<TimingInput> = {}): TimingInput => ({
	bpm: 120,
	bpmValueMap: {},
	bpmChanges: [],
	measureLengths: [],
	measureCount: 5,
	...overrides
});

const bpmChange = (measure: number, noteID: string, position: number) =>
	new LaneMeasureNote(measure, '08', [{ noteID, position }]);

describe('PreviewCalculations.getTimeElapsed', () => {
	it('returns 0 for measure 0 with no note offset', () => {
		const calc = makeCalculations();
		calc.update(timingInput());
		expect(calc.getTimeElapsed(0)).toBe(0);
	});

	it('calculates time for a single measure at 120 BPM (2 seconds)', () => {
		const calc = makeCalculations();
		calc.update(timingInput());
		expect(calc.getTimeElapsed(1)).toBeCloseTo(2, 5);
	});

	it('calculates time for multiple measures', () => {
		const calc = makeCalculations();
		calc.update(timingInput());
		expect(calc.getTimeElapsed(3)).toBeCloseTo(6, 5);
	});

	it('calculates in-measure time when noteChipPosition is provided', () => {
		const calc = makeCalculations();
		calc.update(timingInput());
		expect(calc.getTimeElapsed(0, 0.5)).toBeCloseTo(1, 5);
	});

	it('handles BPM changes within a measure', () => {
		const calc = makeCalculations();
		calc.update(
			timingInput({
				bpmChanges: [bpmChange(0, 'bpm150', 0.5)],
				bpmValueMap: { bpm150: 150 }
			})
		);
		const elapsed = calc.getTimeElapsed(1);
		expect(elapsed).toBeCloseTo(1.8, 5);
	});

	it('applies measure length to the playback clock without moving a tempo change on export', () => {
		const bpmNote = bpmChange(0, 'AA', 0.5);
		const pattern = bpmNote.toPattern();
		const calc = makeCalculations();
		calc.update(
			timingInput({
				bpmChanges: [bpmNote],
				bpmValueMap: { AA: 150 },
				measureLengths: [3]
			})
		);

		expect(calc.getTimeElapsed(1)).toBeCloseTo(5.4);
		expect(bpmNote.toPattern()).toBe(pattern);
	});

	it('does not overwrite an already-set (non-1) bpmNote measureLength', () => {
		const bpmNote = new LaneMeasureNote(0, '08', [{ noteID: 'bpm150', position: 0.5 }], 7);
		const calc = makeCalculations();
		calc.update(
			timingInput({
				bpmChanges: [bpmNote],
				bpmValueMap: { bpm150: 150 },
				measureLengths: [3]
			})
		);

		calc.getTimeElapsed(1);

		expect(bpmNote.measureLength).toBe(7);
	});

	it('skips noteID 00 when calculating in-measure time up to noteChipPosition', () => {
		const calc = makeCalculations();
		calc.update(
			timingInput({
				bpmChanges: [bpmChange(0, '00', 0.25)]
			})
		);
		const elapsed = calc.getTimeElapsed(0, 0.5);
		expect(elapsed).toBeCloseTo(1.0, 5);
	});

	it('recomputes timing when update() is called with new data', () => {
		const calc = makeCalculations();
		calc.update(timingInput());
		const originalTime = calc.getTimeElapsed(1);

		calc.update(timingInput({ bpm: 240 }));

		const newTime = calc.getTimeElapsed(1);
		expect(newTime).toBeCloseTo(originalTime / 2, 5);
	});
});

describe('PreviewCalculations.getCellHeight', () => {
	it('returns scaled cellHeight when no bpm notes exist', () => {
		const calc = makeCalculations();
		calc.update(timingInput());
		expect(calc.getCellHeight(0, 0)).toBeCloseTo(50, 5);
	});

	it('returns half cellHeight at double BPM', () => {
		const calc = makeCalculations();
		calc.update(timingInput({ bpm: 240 }));
		expect(calc.getCellHeight(0, 0)).toBeCloseTo(50 * 0.5, 5);
	});

	it('uses bpm from a previous measure bpm note', () => {
		const calc = makeCalculations();
		calc.update(
			timingInput({
				bpmChanges: [bpmChange(0, 'bpm200', 0)],
				bpmValueMap: { bpm200: 200 }
			})
		);
		const result = calc.getCellHeight(1, 0);
		expect(result).toBeCloseTo(50 * (120 / 200), 5);
	});

	it('uses bpm from a current measure bpm note before the current cell', () => {
		const calc = makeCalculations();
		calc.update(
			timingInput({
				bpmChanges: [bpmChange(0, 'bpm180', 0.25)],
				bpmValueMap: { bpm180: 180 }
			})
		);
		const cellsPerMeasure = 16;
		const cellAfterChange = Math.floor(0.5 * cellsPerMeasure);
		const result = calc.getCellHeight(0, cellAfterChange);
		expect(result).toBeCloseTo(50 * (120 / 180), 5);
	});

	it('does not apply a BPM change that occurs after the current cell', () => {
		const calc = makeCalculations();
		calc.update(
			timingInput({
				bpmChanges: [bpmChange(0, 'bpm240', 0.75)],
				bpmValueMap: { bpm240: 240 }
			})
		);
		const cellsPerMeasure = 16;
		const cellBeforeChange = Math.floor(0.25 * cellsPerMeasure);
		const result = calc.getCellHeight(0, cellBeforeChange);
		expect(result).toBeCloseTo(50, 5);
	});

	it('handles two BPM notes sharing the same measure (sort comparator returns 0)', () => {
		const calc = makeCalculations();
		calc.update(
			timingInput({
				bpmChanges: [bpmChange(0, 'bpm150', 0.1), bpmChange(0, 'bpm160', 0.9)],
				bpmValueMap: { bpm150: 150, bpm160: 160 }
			})
		);
		expect(() => calc.getCellHeight(0, 15)).not.toThrow();
	});
});

describe('editorTimingInput', () => {
	it('builds the same timing as the preview page for the same chart', async () => {
		// #BPM01 is the channel-08 target; the channel-08 change lands halfway
		// through measure 1, channel 02 switches to 3/4 from measure 2 on, and
		// the channel-03 line is a legacy direct-hex BPM change (F0 = 240).
		const dtx = new DTXFile(
			[
				'#BPM:120',
				'#BPM01:180',
				'#00011: 01',
				'#00012: 0101',
				'#00013: 01',
				'#00108: 0001',
				'#00111: 0101',
				'#00112: 01',
				'#00113: 0101',
				'#00202: 0.75',
				'#00211: 01',
				'#00212: 0101',
				'#00213: 01',
				'#00303: F0',
				'#00311: 01',
				'#00312: 0101',
				'#00313: 01',
				'#00411: 0101',
				'#00412: 01',
				'#00413: 0101'
			].join('\n')
		);
		await dtx.parse();

		// The editor side, built the way the session and Editor build it:
		// NOTE_IMPORT carries dtx.parseNotes() flat, the Editor groups it by
		// lane, and parseBPMChanges() is the bpmNotes map.
		const flat = dtx.parseNotes();
		const notes = groupNotesByLane(flat);
		const measureCount = flat.reduce((max, note) => Math.max(max, note.measure), 0) + 1;
		const editorTiming = buildChartTiming(
			editorTimingInput(dtx, {
				bpm: dtx.bpm,
				notes,
				bpmNotes: dtx.parseBPMChanges(),
				measureCount
			})
		);
		const { timing: pageTiming } = buildNotationChart(dtx);

		expect(measureCount).toBe(5);
		expect(editorTiming.measureStartSeconds).toEqual(pageTiming.measureStartSeconds);
		expect(editorTiming.totalDuration).toBe(pageTiming.totalDuration);

		for (const lane of ['11', '12', '13']) {
			for (const laneMeasure of notes[lane] ?? []) {
				for (const note of laneMeasure.notes) {
					const editorTime = editorTiming.positionToTime(
						laneMeasure.measure,
						note.position
					);
					const pageTime = pageTiming.positionToTime(laneMeasure.measure, note.position);
					expect(Math.abs(editorTime - pageTime)).toBeLessThanOrEqual(1e-9);
				}
			}
		}
	});
});
