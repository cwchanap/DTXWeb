import type { DTXFile } from '../../chart/dtx';
import type { LaneMeasureNote } from '../../chart/note';
import { buildTimingInput } from '../../notation/quantize';
import { buildChartTiming, type ChartTiming, type TimingInput } from '../../notation/timing';

/**
 * Build the editor preview's TimingInput: the file supplies base BPM, #BPMxx
 * definitions, channel-02 lengths and legacy channel-03 tempo changes, while
 * the editor's live lanes supply the channel-08/03 change positions.
 */
export const editorTimingInput = (
	dtx: DTXFile,
	data: {
		bpm: number;
		notes: Record<string, LaneMeasureNote[]>;
		bpmNotes: Record<string, number>;
		measureCount: number;
	}
): TimingInput => {
	// `flat` only sizes measureCount, which is passed explicitly; [] skips dtx.parseNotes().
	const input = buildTimingInput(dtx, [], data.notes, data.measureCount);
	return {
		...input,
		bpm: data.bpm || input.bpm,
		bpmValueMap: { ...input.bpmValueMap, ...data.bpmNotes }
	};
};

/**
 * Phaser-free timing/measure-offset calculations extracted from Preview.
 * Holds a single ChartTiming, rebuilt via update() at the same points Preview
 * refreshes its chart data (init() and updateData()).
 */
export class PreviewCalculations {
	private timing: ChartTiming;
	private readonly cellHeight: number;
	private readonly cellsPerMeasure: number;

	constructor(config: { cellHeight: number; cellsPerMeasure: number }) {
		this.cellHeight = config.cellHeight;
		this.cellsPerMeasure = config.cellsPerMeasure;
		this.timing = buildChartTiming({
			bpm: 120,
			bpmValueMap: {},
			bpmChanges: [],
			measureLengths: [],
			measureCount: 0
		});
	}

	update(input: TimingInput): void {
		this.timing = buildChartTiming(input);
	}

	getTimeElapsed(measure: number, noteChipPosition: number = 0): number {
		return this.timing.positionToTime(measure, noteChipPosition);
	}

	// A full measure at the reference tempo of 120 BPM takes two seconds.
	// Use the same timeline for the grid, note sprites, scroll distance and audio.
	getPositionOffset(measure: number, fraction = 0): number {
		return (
			(this.getTimeElapsed(measure, fraction) * this.cellHeight * this.cellsPerMeasure) / 2
		);
	}

	getCellHeight(measure: number, cell: number): number {
		return (
			this.getPositionOffset(measure, (cell + 1) / this.cellsPerMeasure) -
			this.getPositionOffset(measure, cell / this.cellsPerMeasure)
		);
	}
}
