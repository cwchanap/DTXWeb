import { chartInColumn, isCleared } from './stats';
import { normalizeText } from './text';
import type { ScoreSong } from './types';

export const TITLE_COLUMN = 0;

export type SongTableState = {
	query: string;
	/** `TITLE_COLUMN`, or a difficulty column from 1 to 5. */
	column: number;
	/** Titles start from A and rates from the highest, unless reversed. */
	reversed: boolean;
};

const titleOrder = new Intl.Collator('ja').compare;

/** The songs that match the search, in table order. */
export const sortSongs = (
	songs: ScoreSong[],
	{ query, column, reversed }: SongTableState
): ScoreSong[] => {
	const needle = normalizeText(query);
	const found = songs
		.filter(({ title, artist }) => normalizeText(`${title} ${artist}`).includes(needle))
		.sort((a, b) => titleOrder(a.title, b.title));

	if (column === TITLE_COLUMN) return reversed ? found.reverse() : found;

	const rate = (song: ScoreSong): number | null => {
		const chart = chartInColumn(song, column);
		return chart && isCleared(chart) ? chart.bestRate : null;
	};
	return found
		.map((song) => ({ song, rate: rate(song) }))
		.sort((a, b) => {
			// Songs without a clear stay last in both directions.
			if (a.rate === null || b.rate === null) {
				return Number(a.rate === null) - Number(b.rate === null);
			}
			return reversed ? a.rate - b.rate : b.rate - a.rate;
		})
		.map(({ song }) => song);
};
