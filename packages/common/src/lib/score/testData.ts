import type { ScoreChart, ScoreSong } from './types';

/** An unplayed chart, unless the overrides say otherwise. */
export const chart = (overrides: Partial<ScoreChart> = {}): ScoreChart => ({
	id: 'chart',
	label: 'BASIC',
	level: 5,
	plays: 0,
	clears: 0,
	fullCombo: false,
	maxCombo: 0,
	bestRate: null,
	bestRank: null,
	highScore: 0,
	clearMeter: null,
	...overrides
});

export const song = (overrides: Partial<ScoreSong> = {}): ScoreSong => ({
	id: 'song',
	title: 'Song',
	artist: 'Artist',
	coverUrl: null,
	charts: [],
	...overrides
});
