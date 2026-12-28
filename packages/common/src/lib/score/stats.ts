import type { ScoreChart, ScoreSong } from './types';

export const TOP_SONGS = 50;

/** Level ranges of the bar chart: 1.00, 1.50 and so on up to 9.50. */
const FIRST_LEVEL = 1;
const LEVEL_STEP = 0.5;
const LEVEL_RANGES = 18;

const COLUMN_LABELS = ['BASIC', 'ADVANCED', 'EXTREME', 'MASTER'];
/** The column of every label that isn't one of the four above, such as FULL or REAL. */
export const OTHER_COLUMN = COLUMN_LABELS.length + 1;

export type MedalKind = 'clear' | 'fullCombo' | 'excellent';

export type Medal = {
	/** Songs with at least one chart that earned the medal. */
	count: number;
	/** Highest level it was earned on, and the song it was earned with. */
	level: number | null;
	song: ScoreSong | null;
};

export type SkillEntry = { song: ScoreSong; chart: ScoreChart; skill: number };

export type LevelRange = { from: number; count: number };

type PlayRecord = Pick<ScoreChart, 'plays' | 'clears' | 'bestRate'>;

export const isCleared = ({ clears }: Pick<ScoreChart, 'clears'>): boolean => clears > 0;

/** The raw rate counts: 99.996% is shown as 100.00% but isn't an excellent. */
export const isExcellent = (chart: ScoreChart): boolean =>
	isCleared(chart) && chart.bestRate !== null && chart.bestRate >= 100;

const isFullCombo = (chart: ScoreChart): boolean => isCleared(chart) && chart.fullCombo;

export const chartSkill = (chart: ScoreChart): number =>
	isCleared(chart) ? (chart.bestRate ?? 0) * (chart.level ?? 0) * 0.2 : 0;

const recordRank = ({ plays, clears }: PlayRecord): number => (clears > 0 ? 2 : plays > 0 ? 1 : 0);

/** Sorts the better record first: cleared, failed, unplayed, and then the higher rate. */
export const compareRecords = (a: PlayRecord, b: PlayRecord): number =>
	recordRank(b) - recordRank(a) || (b.bestRate ?? 0) - (a.bestRate ?? 0);

/** The chart a song page opens on. */
export const defaultChart = (song: ScoreSong): ScoreChart =>
	song.charts.reduce((best, chart) =>
		(chartSkill(best) - chartSkill(chart) || compareRecords(chart, best)) < 0 ? chart : best
	);

/** The songs that make up the total skill, highest first. */
export const topSkills = (songs: ScoreSong[]): SkillEntry[] =>
	songs
		.map((song) => {
			const chart = defaultChart(song);
			return { song, chart, skill: chartSkill(chart) };
		})
		.filter(({ skill }) => skill > 0)
		.sort((a, b) => b.skill - a.skill)
		.slice(0, TOP_SONGS);

export const totalSkill = (top: SkillEntry[]): number =>
	top.reduce((total, { skill }) => total + skill, 0);

const findMedal = (songs: ScoreSong[], earned: (chart: ScoreChart) => boolean): Medal => {
	const medal: Medal = { count: 0, level: null, song: null };
	for (const song of songs) {
		const charts = song.charts.filter(earned);
		if (charts.length === 0) continue;
		medal.count += 1;
		medal.song ??= song;
		for (const { level } of charts) {
			if (level !== null && (medal.level === null || level > medal.level)) {
				medal.level = level;
				medal.song = song;
			}
		}
	}
	return medal;
};

export const medals = (songs: ScoreSong[]): Record<MedalKind, Medal> => ({
	clear: findMedal(songs, isCleared),
	fullCombo: findMedal(songs, isFullCombo),
	excellent: findMedal(songs, isExcellent)
});

/** The index of a level's range, or null when it is below the first one. */
const levelRange = (level: number): number | null => {
	// Levels are sums such as 7.8 + 0.33, so allow for a tiny shortfall.
	const index = Math.floor((level - FIRST_LEVEL) / LEVEL_STEP + 1e-9);
	return index < 0 ? null : Math.min(index, LEVEL_RANGES - 1);
};

/** Cleared songs per level range. A song counts once in each range it reaches. */
export const clearedByLevel = (songs: ScoreSong[]): LevelRange[] => {
	const ranges = Array.from({ length: LEVEL_RANGES }, (_, index) => ({
		from: FIRST_LEVEL + index * LEVEL_STEP,
		count: 0
	}));
	for (const song of songs) {
		const reached = new Set(
			song.charts
				.filter(isCleared)
				.map(({ level }) => (level === null ? null : levelRange(level)))
		);
		for (const index of reached) {
			if (index !== null) ranges[index].count += 1;
		}
	}
	return ranges;
};

/** Table column of a chart, from 1 to 5. */
export const chartColumn = ({ label }: Pick<ScoreChart, 'label'>): number =>
	COLUMN_LABELS.indexOf(label.trim().toUpperCase()) + 1 || OTHER_COLUMN;

export const sortCharts = (charts: ScoreChart[]): ScoreChart[] =>
	[...charts].sort((a, b) => chartColumn(a) - chartColumn(b) || (a.level ?? 0) - (b.level ?? 0));

/** The best record in a table column, or undefined when the song has no chart there. */
export const chartInColumn = (song: ScoreSong, column: number): ScoreChart | undefined =>
	song.charts.filter((chart) => chartColumn(chart) === column).sort(compareRecords)[0];
