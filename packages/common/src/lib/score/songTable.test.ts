import { describe, expect, it } from 'vitest';
import { sortSongs, TITLE_COLUMN } from './songTable';
import { chart, song } from './testData';

const cleared = (label: string, bestRate: number) =>
	chart({ label, bestRate, plays: 1, clears: 1 });

const songs = [
	song({ id: 'c', title: 'Charlie', artist: 'Zed', charts: [cleared('BASIC', 80)] }),
	song({ id: 'a', title: 'alpha', artist: 'Yan', charts: [cleared('BASIC', 95)] }),
	song({
		id: 'b',
		title: 'Bravo',
		artist: 'Charlie Band',
		charts: [chart({ label: 'BASIC', plays: 2, bestRate: 99 })]
	})
];

const ids = (state: Partial<Parameters<typeof sortSongs>[1]>) =>
	sortSongs(songs, { query: '', column: TITLE_COLUMN, reversed: false, ...state }).map(
		({ id }) => id
	);

describe('sortSongs', () => {
	it('sorts by title, ignoring case, in both directions', () => {
		expect(ids({})).toEqual(['a', 'b', 'c']);
		expect(ids({ reversed: true })).toEqual(['c', 'b', 'a']);
	});

	it('sorts a difficulty by rate and keeps songs without a clear last', () => {
		expect(ids({ column: 1 })).toEqual(['a', 'c', 'b']);
		expect(ids({ column: 1, reversed: true })).toEqual(['c', 'a', 'b']);
	});

	it('finds songs by title and by artist', () => {
		expect(ids({ query: ' ALPHA ' })).toEqual(['a']);
		expect(ids({ query: 'charlie' })).toEqual(['b', 'c']);
		expect(ids({ query: 'nothing' })).toEqual([]);
	});

	it('finds a full-width title by its plain letters, and the other way round', () => {
		const wide = [
			song({ id: 'wide', title: 'ＡＵＲＯＲＡ　Ⅱ' }),
			song({ id: 'plain', title: 'Aurora II' })
		];
		for (const query of ['aurora ii', 'ａｕｒｏｒａ　ｉｉ']) {
			const found = sortSongs(wide, { query, column: TITLE_COLUMN, reversed: false });
			expect(found).toHaveLength(2);
		}
	});

	it('uses the better record when a column has two charts', () => {
		const twoReals = [
			song({ id: 'one', title: 'A', charts: [cleared('FULL', 80)] }),
			song({
				id: 'two',
				title: 'B',
				charts: [cleared('FULL', 70), cleared('REAL', 90)]
			})
		];
		const sorted = sortSongs(twoReals, { query: '', column: 5, reversed: false });
		expect(sorted.map(({ id }) => id)).toEqual(['two', 'one']);
	});
});
