export type ScoreRank = 'SS' | 'S' | 'A' | 'B' | 'C' | 'D' | 'E';

export type ScoreLocale = 'en' | 'ja';

/** One difficulty of a song, with the player's best record on it. */
export type ScoreChart = {
	id: string;
	label: string;
	/** Display scale, such as 8.13, or null when the chart has no level. */
	level: number | null;
	plays: number;
	clears: number;
	fullCombo: boolean;
	maxCombo: number;
	/** 0 to 100, not rounded. Null when never played. */
	bestRate: number | null;
	bestRank: ScoreRank | null;
	highScore: number;
	/** 64 characters: 0 not reached, 1 missed, 2 all hit, 3 no notes. */
	clearMeter: string | null;
};

export type ScoreSong = {
	id: string;
	title: string;
	artist: string;
	coverUrl: string | null;
	/** Left out when the app doesn't know, which hides every cloud hint. */
	linked?: boolean;
	/** At least one. */
	charts: ScoreChart[];
};

export type ScoreView =
	{ page: 'overview' } | { page: 'songs' } | { page: 'song'; songId: string } | { page: 'skill' };
