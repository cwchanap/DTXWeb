import { normalizeLevel, type SimfileModel } from '@dtx/common';
import {
	compareRecords,
	normalizeText,
	type ScoreChart,
	type ScoreRank,
	type ScoreSong
} from '@dtx/common/score';
import type { DtxmaniaChart, DtxmaniaSong } from './generated/native-api-contracts';
import { matchCharts } from './scoreMatching';

/** One song of the library, with the best record of all its copies. */
export type LibrarySong = {
	/** Title and artist, so it stays the same when songs.db is rebuilt. */
	id: string;
	title: string;
	artist: string;
	coverPath: string | null;
	charts: DtxmaniaChart[];
};

/** A saved choice that keeps a song off the cloud. Every other choice is a cloud song id. */
export const LEAVE_UNLINKED = 'unlinked';

// Unit separator, which can't be part of an account id, a title or an artist.
const KEY_SEPARATOR = '\u001f';

export const songKey = (title: string, artist: string): string =>
	normalizeText(title) + KEY_SEPARATOR + normalizeText(artist);

/** Two decimals, so 78 with 33 is 8.13 and equals 813. */
const levelOf = ({ drumLevel, drumLevelDec }: DtxmaniaChart): number =>
	Math.round(normalizeLevel(drumLevel, drumLevelDec) * 100) / 100;

const recordOf = ({ aggregate }: DtxmaniaChart) => ({
	plays: aggregate.playCount,
	clears: aggregate.clearCount,
	bestRate: aggregate.bestAchievementRate
});

type ChartTest = (a: DtxmaniaChart, b: DtxmaniaChart) => boolean;

const isSameLevel: ChartTest = (a, b) => levelOf(a) === levelOf(b);
const isSameLabel: ChartTest = (a, b) =>
	normalizeText(a.difficultyLabel) === normalizeText(b.difficultyLabel);
const isLabelMissing: ChartTest = (a, b) =>
	!normalizeText(a.difficultyLabel) || !normalizeText(b.difficultyLabel);

/** What makes two charts the same difficulty, from the surest to the weakest sign. */
const PAIRINGS: ChartTest[] = [
	(a, b) => isSameLevel(a, b) && isSameLabel(a, b),
	(a, b) => isSameLevel(a, b) && isLabelMissing(a, b),
	(a, b) => isSameLabel(a, b) && !isLabelMissing(a, b)
];

/** Pairs the charts of another copy with `charts` and keeps the better record of each pair. */
const mergeCharts = (charts: DtxmaniaChart[], copy: DtxmaniaChart[]): DtxmaniaChart[] => {
	const merged = [...charts];
	// Charts of one copy are never joined, so each chart is paired once.
	const freePlaces = new Set(charts.keys());
	const unpaired = new Set(copy);
	for (const isPair of PAIRINGS) {
		for (const chart of unpaired) {
			const place = [...freePlaces].find((candidate) => isPair(charts[candidate], chart));
			if (place === undefined) continue;
			freePlaces.delete(place);
			unpaired.delete(chart);
			const current = charts[place];
			const [kept, other] =
				compareRecords(recordOf(chart), recordOf(current)) < 0
					? [chart, current]
					: [current, chart];
			merged[place] = {
				...kept,
				difficultyLabel: kept.difficultyLabel || other.difficultyLabel
			};
		}
	}
	return [...merged, ...unpaired];
};

/** Joins the songs that are in the library more than once. */
export const mergeCopies = (songs: DtxmaniaSong[]): LibrarySong[] => {
	const merged = new Map<string, LibrarySong>();
	for (const { title, artist, coverPath, charts } of songs) {
		const id = songKey(title, artist);
		const song = merged.get(id);
		if (song) {
			song.charts = mergeCharts(song.charts, charts);
			song.coverPath ??= coverPath;
		} else {
			merged.set(id, { id, title, artist, coverPath, charts });
		}
	}
	return [...merged.values()];
};

/** The saved choices of one account: song id to cloud song id or `LEAVE_UNLINKED`. */
export const choicesOf = (
	saved: Record<string, string>,
	account: string
): ReadonlyMap<string, string> => {
	const prefix = account + KEY_SEPARATOR;
	return new Map(
		Object.entries(saved)
			.filter(([key]) => key.startsWith(prefix))
			.map(([key, choice]) => [key.slice(prefix.length), choice])
	);
};

/**
 * Saves a choice, or removes it when `choice` is null. A cloud song belongs to
 * one song of an account, so the last choice takes it from the others.
 */
export const setChoice = (
	saved: Record<string, string>,
	account: string,
	songId: string,
	choice: string | null
): Record<string, string> => {
	const prefix = account + KEY_SEPARATOR;
	const key = prefix + songId;
	const kept = Object.entries(saved).filter(
		([other, value]) =>
			other !== key &&
			!(other.startsWith(prefix) && value === choice && choice !== LEAVE_UNLINKED)
	);
	return Object.fromEntries(choice === null ? kept : [...kept, [key, choice]]);
};

/** The items that share their key with no other item, by key. */
const uniqueBy = <T>(items: Iterable<T>, keyOf: (item: T) => string): Map<string, T> => {
	const unique = new Map<string, T>();
	const seen = new Set<string>();
	for (const item of items) {
		const key = keyOf(item);
		if (seen.has(key)) unique.delete(key);
		else unique.set(key, item);
		seen.add(key);
	}
	return unique;
};

/** Finds the cloud song of each song: a saved choice, then title and artist, then the title. */
export const linkSongs = (
	songs: LibrarySong[],
	cloudSongs: SimfileModel[],
	choices: ReadonlyMap<string, string>
): Map<string, SimfileModel> => {
	const links = new Map<string, SimfileModel>();
	const freeCloudSongs = new Map(cloudSongs.map((cloud) => [String(cloud.id), cloud]));
	const undecided = new Set<LibrarySong>();

	for (const song of songs) {
		const choice = choices.get(song.id);
		if (choice === LEAVE_UNLINKED) continue;
		const chosen = choice === undefined ? undefined : freeCloudSongs.get(choice);
		if (chosen) {
			links.set(song.id, chosen);
			freeCloudSongs.delete(String(chosen.id));
		} else {
			undecided.add(song);
		}
	}

	const byKey = ({ title, artist }: LibrarySong | SimfileModel) => songKey(title, artist);
	const byTitle = ({ title }: LibrarySong | SimfileModel) => normalizeText(title);
	// Settled songs still count as rivals. Without them, "Leave unlinked" would
	// pass the cloud song on to another song with the same title.
	for (const keyOf of [byKey, byTitle]) {
		const cloudByKey = uniqueBy<SimfileModel>(cloudSongs, keyOf);
		for (const [key, song] of uniqueBy<LibrarySong>(songs, keyOf)) {
			const cloud = cloudByKey.get(key);
			if (!cloud || !freeCloudSongs.has(String(cloud.id))) continue;
			if (undecided.has(song) && !links.has(song.id)) links.set(song.id, cloud);
		}
	}
	return links;
};

/** Cloud chart ids picked by hand, by local chart id. An empty id is "no chart". */
export type ChartPicks = Record<string, string>;

/** Adds a pick. A cloud chart belongs to one chart, so the last pick takes it from the others. */
export const setPick = (
	picks: ChartPicks | undefined,
	chartId: string,
	cloudChartId: string
): ChartPicks => {
	const kept = Object.entries(picks ?? {}).filter(
		([, picked]) => picked === '' || picked !== cloudChartId
	);
	return { ...Object.fromEntries(kept), [chartId]: cloudChartId };
};

export const cloudChartsOf = ({ dtxFiles }: SimfileModel) =>
	dtxFiles.map(({ id, label, level }) => ({ id: String(id), label, level }));

/**
 * The cloud chart id of each chart of a song. It is null when no cloud chart was
 * found, and '' when the player picked none. Each cloud chart is used once.
 */
export const matchSongCharts = (
	song: LibrarySong,
	cloud: SimfileModel,
	picks: ChartPicks = {}
): (string | null)[] => {
	const cloudCharts = cloudChartsOf(cloud);
	const matches = matchCharts(song.charts, cloudCharts);
	song.charts.forEach(({ chartId }, index) => {
		const pick = picks[chartId];
		if (pick === undefined) return;
		if (pick !== '' && !cloudCharts.some(({ id }) => id === pick)) return;
		matches.forEach((match, other) => {
			if (match === pick) matches[other] = null;
		});
		matches[index] = pick;
	});
	return matches;
};

const toScoreChart = (chart: DtxmaniaChart): ScoreChart => ({
	id: String(chart.chartId),
	label: chart.difficultyLabel,
	level: levelOf(chart) || null,
	...recordOf(chart),
	fullCombo: chart.aggregate.fullCombo,
	maxCombo: chart.aggregate.maxCombo,
	bestRank: chart.aggregate.bestRankLabel as ScoreRank | null,
	highScore: chart.best?.score ?? 0,
	clearMeter: chart.clearMeter
});

/** The played songs, in the shape of the shared pages. `links` is null until the cloud is loaded. */
export const toScoreSongs = (
	songs: LibrarySong[],
	links: Map<string, SimfileModel> | null,
	coverUrl: (path: string) => string
): ScoreSong[] =>
	songs
		.filter(({ charts }) => charts.some(({ aggregate }) => aggregate.playCount > 0))
		.map(({ id, title, artist, coverPath, charts }) => ({
			id,
			title,
			artist,
			coverUrl: coverPath && coverUrl(coverPath),
			linked: links?.has(id),
			charts: charts.map(toScoreChart)
		}));
