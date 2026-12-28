import { describe, expect, it } from 'vitest';
import {
	chartColumn,
	chartSkill,
	clearedByLevel,
	compareRecords,
	defaultChart,
	medals,
	sortCharts,
	topSkills,
	totalSkill
} from './stats';
import { chart, song } from './testData';

const cleared = (level: number | null, bestRate: number, overrides = {}) =>
	chart({ level, bestRate, plays: 1, clears: 1, ...overrides });

describe('chartSkill', () => {
	it('is rate times level times 0.2', () => {
		expect(chartSkill(cleared(8.13, 90))).toBeCloseTo(146.34);
	});

	it('is 0 for a chart that was only failed, or has no level', () => {
		expect(chartSkill(chart({ level: 8, bestRate: 90, plays: 3, clears: 0 }))).toBe(0);
		expect(chartSkill(cleared(null, 90))).toBe(0);
	});
});

describe('topSkills', () => {
	it('counts each song once, by its best chart, highest first', () => {
		const top = topSkills([
			song({ id: 'low', charts: [cleared(3, 80)] }),
			song({ id: 'high', charts: [cleared(5, 90), cleared(8, 70), cleared(9, 40)] })
		]);

		expect(top.map(({ song, chart, skill }) => [song.id, chart.level, skill])).toEqual([
			['high', 8, expect.closeTo(112)],
			['low', 3, expect.closeTo(48)]
		]);
	});

	it('leaves out songs without skill and keeps the best 50', () => {
		const songs = Array.from({ length: 60 }, (_, index) =>
			song({ id: `${index}`, charts: [cleared(5, index)] })
		);
		const top = topSkills(songs);

		expect(top).toHaveLength(50);
		expect(top[49].song.id).toBe('10');
		expect(totalSkill(top)).toBeCloseTo(((59 + 10) / 2) * 50);
		expect(topSkills([song({ charts: [chart()] })])).toEqual([]);
	});
});

describe('medals', () => {
	it('finds the highest level and the number of songs for each medal', () => {
		const songs = [
			song({
				id: 'a',
				charts: [cleared(5, 88, { fullCombo: true }), cleared(8.5, 81)]
			}),
			song({ id: 'b', charts: [cleared(6, 100, { fullCombo: true })] }),
			song({ id: 'c', charts: [chart({ level: 9.9, bestRate: 60, plays: 2 })] })
		];

		expect(medals(songs)).toEqual({
			clear: { count: 2, level: 8.5, song: songs[0] },
			fullCombo: { count: 2, level: 6, song: songs[1] },
			excellent: { count: 1, level: 6, song: songs[1] }
		});
	});

	it('needs exactly 100% for an excellent, even when 99.996% is shown as 100.00%', () => {
		expect(medals([song({ charts: [cleared(6, 99.996)] })]).excellent).toEqual({
			count: 0,
			level: null,
			song: null
		});
	});

	it('counts a cleared chart without a level', () => {
		const songs = [song({ charts: [cleared(null, 90)] })];
		expect(medals(songs).clear).toEqual({ count: 1, level: null, song: songs[0] });
	});
});

describe('clearedByLevel', () => {
	const countsOf = (...levels: (number | null)[]) =>
		clearedByLevel(levels.map((level) => song({ charts: [cleared(level, 80)] })));

	it('has 18 ranges of 0.50 from 1.00 to 9.50', () => {
		const ranges = countsOf();
		expect(ranges).toHaveLength(18);
		expect(ranges[0]).toEqual({ from: 1, count: 0 });
		expect(ranges[17]).toEqual({ from: 9.5, count: 0 });
	});

	it('puts both ends of a range in it', () => {
		const ranges = countsOf(1, 1.49, 1.5, 7.8 + 0.33, 9.5, 9.99);
		const filled = ranges.filter(({ count }) => count > 0);
		expect(filled).toEqual([
			{ from: 1, count: 2 },
			{ from: 1.5, count: 1 },
			{ from: 8, count: 1 },
			{ from: 9.5, count: 2 }
		]);
	});

	it('leaves out levels below 1.00, missing levels and failed charts', () => {
		const ranges = clearedByLevel([
			song({ charts: [cleared(0.99, 80), cleared(null, 80)] }),
			song({ charts: [chart({ level: 5, plays: 2, bestRate: 70 })] })
		]);
		expect(ranges.every(({ count }) => count === 0)).toBe(true);
	});

	it('counts a song once in each range it reaches', () => {
		const ranges = clearedByLevel([
			song({ charts: [cleared(5, 80), cleared(5.2, 80), cleared(7, 80)] })
		]);
		expect(ranges.filter(({ count }) => count > 0)).toEqual([
			{ from: 5, count: 1 },
			{ from: 7, count: 1 }
		]);
	});
});

describe('columns and order', () => {
	it.each([
		['BASIC', 1],
		['advanced', 2],
		[' Extreme ', 3],
		['MASTER', 4],
		['FULL', 5],
		['REAL', 5],
		['DKDK', 5],
		['', 5]
	])('puts %j in column %i', (label, column) => {
		expect(chartColumn(chart({ label }))).toBe(column);
	});

	it('orders charts by column, then by level', () => {
		const charts = [
			chart({ id: 'real', label: 'REAL', level: 9 }),
			chart({ id: 'full', label: 'FULL', level: 8 }),
			chart({ id: 'extreme', label: 'EXTREME', level: 9.5 }),
			chart({ id: 'basic', label: 'BASIC', level: null })
		];
		expect(sortCharts(charts).map(({ id }) => id)).toEqual([
			'basic',
			'extreme',
			'full',
			'real'
		]);
	});
});

describe('records', () => {
	it('prefers cleared, then failed, then unplayed, then the higher rate', () => {
		const records = {
			unplayed: chart(),
			failed: chart({ plays: 1, bestRate: 99 }),
			low: cleared(5, 50),
			high: cleared(5, 60)
		};
		const names = Object.keys(records) as (keyof typeof records)[];
		expect(names.sort((a, b) => compareRecords(records[a], records[b]))).toEqual([
			'high',
			'low',
			'failed',
			'unplayed'
		]);
	});

	it('opens a song on its highest skill, or else on its best record', () => {
		const best = cleared(9, 80);
		expect(defaultChart(song({ charts: [cleared(5, 95), best, chart()] }))).toBe(best);

		const failed = chart({ plays: 2, bestRate: 40 });
		expect(defaultChart(song({ charts: [chart(), failed] }))).toBe(failed);
	});
});
