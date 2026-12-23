export interface LaneConfig {
	name: string;
	noteColor: number;
	id: string;
	playable: boolean;
	iconFrameIndex?: number;
	width?: number; // Width of the note in pixels for animated notes
}

/**
 * The lane ids the editor shows — the ids of BaseGame.laneConfigs, in its
 * display order: BPM (08), the drum lanes, BGM (01). Kept in this Phaser-free
 * module so chart code (dtxWriter) and server-side consumers share the one
 * list with the scene; BaseGame.test.ts proves laneConfigs' ids stay equal.
 */
export const EDITOR_LANE_IDS = [
	'08',
	'1A',
	'18',
	'11',
	'1B',
	'1C',
	'12',
	'14',
	'13',
	'15',
	'17',
	'16',
	'19',
	'01'
] as const;

export enum AssetName {
	LANE_ICONS = 'lane-icons',
	DRUM_CHIPS = 'drum-chips'
}
