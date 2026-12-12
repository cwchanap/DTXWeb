import type { LaneMeasureNote } from '../../chart/note';
import { buildChartTiming, type ChartTiming } from '../../notation/timing';

// Mirrors Preview.bpmNoteID. Duplicated here (rather than imported from Preview.ts)
// to keep this module Phaser-free and avoid a circular import with Preview.ts.
const BPM_NOTE_ID = '08';

export interface PreviewCalculationsHashInput {
	bpm: number;
	measureCount: number;
	measureLength: number[];
	bpmNotes: Record<string, number>;
}

export interface PreviewCalculationsData {
	bpm: number;
	notes: Record<string, LaneMeasureNote[]>;
	bpmNotes: Record<string, number>;
	measureCount: number;
	measureLength: number[];
}

export interface PreviewCalculationsConfig extends PreviewCalculationsData {
	cellHeight: number;
	cellsPerMeasure: number;
}

/**
 * Generate a hash of the data that affects timing/measure calculations,
 * used to detect when the performance caches need to be invalidated.
 */
export function generateDataHash(data: PreviewCalculationsHashInput): string {
	return JSON.stringify({
		bpm: data.bpm,
		measureCount: data.measureCount,
		measureLength: data.measureLength,
		bpmNotes: data.bpmNotes
	});
}

/**
 * Phaser-free timing/measure-offset calculations extracted from Preview.
 * Holds its own copy of the chart data, refreshed explicitly via update()
 * (mirroring the sync points Preview.ts already had: init() and updateData()).
 */
export class PreviewCalculations {
	private bpm: number;
	private notes: Record<string, LaneMeasureNote[]>;
	private bpmNotes: Record<string, number>;
	private measureCount: number;
	private measureLength: number[];
	private readonly cellHeight: number;
	private readonly cellsPerMeasure: number;

	// Performance caches for expensive calculations
	private timeElapsedCache = new Map<number, number>();
	private measureOffsetCache = new Map<number, number>();
	private lastDataHash = '';
	private timing: ChartTiming | null = null;

	constructor(config: PreviewCalculationsConfig) {
		this.bpm = config.bpm;
		this.notes = config.notes;
		this.bpmNotes = config.bpmNotes;
		this.measureCount = config.measureCount;
		this.measureLength = config.measureLength;
		this.cellHeight = config.cellHeight;
		this.cellsPerMeasure = config.cellsPerMeasure;
	}

	/**
	 * Refresh the chart data used for calculations and invalidate the caches.
	 * Mirrors the data-refresh portion of Preview.updateData().
	 */
	update(data: PreviewCalculationsData): void {
		this.bpm = data.bpm;
		this.notes = data.notes;
		this.bpmNotes = data.bpmNotes;
		this.measureCount = data.measureCount;
		this.measureLength = data.measureLength;
		this.invalidate();
	}

	/**
	 * Invalidate performance caches when data changes
	 */
	invalidate(): void {
		this.timeElapsedCache.clear();
		this.measureOffsetCache.clear();
		this.lastDataHash = '';
		this.timing = null;
	}

	/**
	 * Validate cache and update if needed
	 */
	private validateCache(): void {
		const currentHash = this.generateDataHash();
		if (this.lastDataHash !== currentHash) {
			this.invalidate();
			this.lastDataHash = currentHash;
		}
	}

	generateDataHash(): string {
		return generateDataHash({
			bpm: this.bpm,
			measureCount: this.measureCount,
			measureLength: this.measureLength,
			bpmNotes: this.bpmNotes
		});
	}

	getTimeElapsed(measure: number, noteChipPosition: number = 0): number {
		this.validateCache();

		// Use cache for measure-level calculations (when noteChipPosition is 0)
		if (noteChipPosition === 0) {
			const cached = this.timeElapsedCache.get(measure);
			if (cached !== undefined) {
				return cached;
			}
		}

		if (!this.timing) {
			this.timing = buildChartTiming({
				bpm: this.bpm,
				bpmValueMap: this.bpmNotes,
				bpmChanges: this.notes[BPM_NOTE_ID] ?? [],
				measureCount: this.measureCount,
				measureLengths: this.measureLength
			});
		}
		const elapsedTime = this.timing.positionToTime(measure, noteChipPosition);
		if (noteChipPosition === 0) this.timeElapsedCache.set(measure, elapsedTime);
		return elapsedTime;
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

	/**
	 * Caches the scroll offset for a measure boundary.
	 */
	getCachedMeasureOffset(measure: number, compute: () => number): number {
		this.validateCache();

		const cached = this.measureOffsetCache.get(measure);
		if (cached !== undefined) {
			return cached;
		}

		const result = compute();
		this.measureOffsetCache.set(measure, result);
		return result;
	}
}
