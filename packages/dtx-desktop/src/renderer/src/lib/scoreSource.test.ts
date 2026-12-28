import { describe, expect, it } from 'vitest';
import {
	choicesOf,
	LEAVE_UNLINKED,
	linkSongs,
	matchSongCharts,
	mergeCopies,
	setChoice,
	songKey,
	toScoreSongs
} from './scoreSource';
import { cloudSong, localChart, localSong } from './scoreTestData';

const NO_CHOICES = new Map<string, string>();
const url = (path: string) => `asset:${path}`;

/** Local title and artist → linked cloud song id. */
const linksOf = (
	songs: Parameters<typeof mergeCopies>[0],
	cloud: Parameters<typeof linkSongs>[1],
	choices: ReadonlyMap<string, string> = NO_CHOICES
) => {
	const merged = mergeCopies(songs);
	const links = linkSongs(merged, cloud, choices);
	return Object.fromEntries(
		merged.map(({ id, title, artist }) => [`${title}/${artist}`, links.get(id)?.id])
	);
};

describe('mergeCopies', () => {
	it('joins songs whose title and artist differ only in width, case and spaces', () => {
		const merged = mergeCopies([
			localSong('Aurora Drive', 'Test Band'),
			localSong(' ＡＵＲＯＲＡ  drive', 'test band'),
			localSong('Aurora Drive', 'Other Band')
		]);

		expect(merged.map(({ title, artist }) => [title, artist])).toEqual([
			['Aurora Drive', 'Test Band'],
			['Aurora Drive', 'Other Band']
		]);
	});

	it('keeps the whole better record of a difficulty and does not add up plays', () => {
		const failed = localChart('BASIC', { rate: 95, plays: 9, clears: 0 });
		const lower = localChart('ADVANCED', { rate: 90, plays: 5 });
		const cleared = localChart('basic ', { rate: 60, plays: 2, clears: 1, score: 600000 });
		const higher = localChart('ADVANCED', { rate: 91, plays: 1 });
		const unplayed = localChart('EXTREME', { rate: null });

		const [song] = mergeCopies([
			localSong('A', 'B', [failed, higher]),
			localSong('A', 'B', [cleared, lower, unplayed])
		]);

		expect(song.charts).toEqual([cleared, higher, unplayed]);
	});

	it('pairs a chart without a label by level, and keeps the label it knows', () => {
		const first = localChart('BASIC', { level: [55, 0], rate: 70 });
		const same = localChart('', { level: [550, 0], rate: 80 });
		const other = localChart('', { level: [60, 0], rate: 90 });

		const [song] = mergeCopies([
			localSong('A', 'B', [first]),
			localSong('A', 'B', [other, same])
		]);

		expect(song.charts).toEqual([{ ...same, difficultyLabel: 'BASIC' }, other]);
	});

	it('never joins two charts of one copy', () => {
		const easy = localChart('FULL', { level: [70, 0], rate: 80 });
		const hard = localChart('FULL', { level: [90, 0], rate: 70 });
		const hardAgain = localChart('FULL', { level: [90, 0], rate: 75 });
		const easyAgain = localChart('FULL', { level: [70, 0], rate: 85 });

		expect(mergeCopies([localSong('A', 'B', [easy, hard])])[0].charts).toEqual([easy, hard]);
		expect(
			mergeCopies([
				localSong('A', 'B', [easy, hard]),
				localSong('A', 'B', [hardAgain, easyAgain])
			])[0].charts
		).toEqual([easyAgain, hardAgain]);
	});

	it.each<[string, [number, number], [number, number]]>([
		['equal', [80, 0], [70, 0]],
		['changed', [91, 0], [71, 0]]
	])('pairs the closest levels of a repeated label, with %s levels', (_name, other, near) => {
		const easy = localChart('FULL', { level: [70, 0], rate: 95 });
		const hard = localChart('FULL', { level: [90, 0], rate: 80 });
		const unplayed = localChart('FULL', { level: other, rate: null });
		const easyAgain = localChart('FULL', { level: near, rate: 90 });
		const first = localSong('A', 'B', [easy, hard]);

		for (const copy of [
			[unplayed, easyAgain],
			[easyAgain, unplayed]
		]) {
			const second = localSong('A', 'B', copy);
			expect(mergeCopies([first, second])[0].charts).toEqual([easy, hard]);
			expect(new Set(mergeCopies([second, first])[0].charts)).toEqual(new Set([easy, hard]));
		}
	});

	it('takes the cover from the first copy that has one', () => {
		const [song] = mergeCopies([
			localSong('A', 'B', undefined, null),
			localSong('A', 'B', undefined, '/2.png'),
			localSong('A', 'B', undefined, '/3.png')
		]);

		expect(song.coverPath).toBe('/2.png');
	});
});

describe('linkSongs', () => {
	it('links by title and artist before the title alone', () => {
		expect(
			linksOf(
				[localSong('Storm', 'Band A'), localSong('Storm', 'Band B')],
				[cloudSong(1, 'ＳＴＯＲＭ', 'band b'), cloudSong(2, 'Storm', 'Band A')]
			)
		).toEqual({ 'Storm/Band A': 2, 'Storm/Band B': 1 });
	});

	it('links by title when only one song on each side has it', () => {
		expect(
			linksOf([localSong('Storm', 'Band A')], [cloudSong(1, 'Storm', 'バンド A')])
		).toEqual({ 'Storm/Band A': 1 });
	});

	it('leaves songs unlinked when more than one fits', () => {
		const twoLocal = [localSong('Storm', 'Band A'), localSong('Storm', 'Band B')];
		expect(linksOf(twoLocal, [cloudSong(1, 'Storm', 'Band C')])).toEqual({
			'Storm/Band A': undefined,
			'Storm/Band B': undefined
		});
		// The one that fits is taken, which doesn't make it a match for the other.
		expect(linksOf(twoLocal, [cloudSong(1, 'Storm', 'Band B')])).toEqual({
			'Storm/Band A': undefined,
			'Storm/Band B': 1
		});
		expect(
			linksOf(
				[localSong('Storm', 'Band A')],
				[cloudSong(1, 'Storm', 'Band A'), cloudSong(2, 'Storm', 'Band A')]
			)
		).toEqual({ 'Storm/Band A': undefined });
	});

	it('lets a choice win and claims the chosen cloud song', () => {
		const songs = [localSong('Storm', 'Band'), localSong('Rain', 'Band')];
		const cloud = [cloudSong(1, 'Storm', 'Band'), cloudSong(2, 'Snow', 'Band')];

		expect(linksOf(songs, cloud, new Map([[songKey('Rain', 'Band'), '1']]))).toEqual({
			'Storm/Band': undefined,
			'Rain/Band': 1
		});
	});

	it('keeps a song unlinked when the player chose that', () => {
		expect(
			linksOf(
				[localSong('Storm', 'Band')],
				[cloudSong(1, 'Storm', 'Band')],
				new Map([[songKey('Storm', 'Band'), LEAVE_UNLINKED]])
			)
		).toEqual({ 'Storm/Band': undefined });
	});

	it('does not pass the cloud song of a settled song on to one with the same title', () => {
		const songs = [localSong('Storm', 'Band A'), localSong('Storm', 'Band B')];
		const cloud = [cloudSong(1, 'Storm', 'Band A'), cloudSong(2, 'Snow', 'Band')];
		const choose = (choice: string) => new Map([[songKey('Storm', 'Band A'), choice]]);

		expect(linksOf(songs, cloud, choose(LEAVE_UNLINKED))).toEqual({
			'Storm/Band A': undefined,
			'Storm/Band B': undefined
		});
		expect(linksOf(songs, cloud, choose('2'))).toEqual({
			'Storm/Band A': 2,
			'Storm/Band B': undefined
		});
	});

	it('matches automatically again when the chosen cloud song is gone', () => {
		expect(
			linksOf(
				[localSong('Storm', 'Band')],
				[cloudSong(1, 'Storm', 'Band')],
				new Map([[songKey('Storm', 'Band'), '99']])
			)
		).toEqual({ 'Storm/Band': 1 });
	});
});

describe('saved choices', () => {
	const storm = songKey('Storm', 'Band');

	it('keeps the choices of every account', () => {
		let saved = setChoice({}, 'A', storm, '1');
		saved = setChoice(saved, 'B', storm, LEAVE_UNLINKED);

		expect(choicesOf(saved, 'A').get(storm)).toBe('1');
		expect(choicesOf(saved, 'B').get(storm)).toBe(LEAVE_UNLINKED);

		saved = setChoice(saved, 'A', storm, null);
		expect(choicesOf(saved, 'A').has(storm)).toBe(false);
		expect(choicesOf(saved, 'B').get(storm)).toBe(LEAVE_UNLINKED);
	});

	it('gives a cloud song to the last song it was chosen for', () => {
		const rain = songKey('Rain', 'Band');
		let saved = setChoice({}, 'A', storm, '1');
		saved = setChoice(saved, 'B', storm, '1');
		saved = setChoice(saved, 'A', rain, '1');

		expect([...choicesOf(saved, 'A')]).toEqual([[rain, '1']]);
		expect([...choicesOf(saved, 'B')]).toEqual([[storm, '1']]);
	});

	it('lets several songs be left unlinked', () => {
		const saved = setChoice(
			setChoice({}, 'A', storm, LEAVE_UNLINKED),
			'A',
			songKey('Rain', 'Band'),
			LEAVE_UNLINKED
		);
		expect(choicesOf(saved, 'A').size).toBe(2);
	});
});

describe('matchSongCharts', () => {
	const basic = localChart('BASIC', { level: [40, 0] });
	const master = localChart('MASTER', { level: [90, 0] });
	const [song] = mergeCopies([localSong('Storm', 'Band', [basic, master])]);
	const cloud = cloudSong(1, 'Storm', 'Band', [
		[10, 'BASIC', 40],
		[11, 'MASTER', 90]
	]);

	it('matches by level and label', () => {
		expect(matchSongCharts(song, cloud)).toEqual(['10', '11']);
	});

	it('uses the picked charts, each cloud chart once', () => {
		expect(matchSongCharts(song, cloud, { [basic.chartId]: '11' })).toEqual(['11', null]);
		expect(matchSongCharts(song, cloud, { [basic.chartId]: '' })).toEqual(['', '11']);
		expect(matchSongCharts(song, cloud, { [basic.chartId]: '', [master.chartId]: '' })).toEqual(
			['', '']
		);
	});

	it('forgets a pick whose cloud chart is gone', () => {
		expect(matchSongCharts(song, cloud, { [basic.chartId]: '99' })).toEqual(['10', '11']);
	});
});

describe('toScoreSongs', () => {
	const levels = (...raw: [number, number][]) =>
		toScoreSongs(
			mergeCopies(
				raw.map((level, index) =>
					localSong(`Song ${index}`, '', [localChart('FULL', { level })])
				)
			),
			null,
			url
		).map(({ charts }) => charts[0].level);

	it('decodes each level once', () => {
		expect(levels([80, 0], [800, 0], [78, 33], [0, 0])).toEqual([8, 8, 8.13, null]);
	});

	it('leaves out songs that were never played', () => {
		const songs = mergeCopies([
			localSong('Never', '', [localChart('BASIC', { rate: null })]),
			localSong('Failed', '', [
				localChart('BASIC', { rate: null }),
				localChart('ADVANCED', { rate: 30, clears: 0 })
			])
		]);
		const result = toScoreSongs(songs, null, url);
		expect(result.map(({ title }) => title)).toEqual(['Failed']);
		expect(result[0].charts).toHaveLength(2);
	});

	it('passes the record, the cover and the link on', () => {
		const meter = '2'.repeat(64);
		const played = localChart('MASTER', {
			level: [78, 33],
			rate: 94.996,
			rank: 'SS',
			plays: 4,
			clears: 2,
			score: 912345,
			clearMeter: meter
		});
		const songs = mergeCopies([
			localSong('Storm', 'Band', [played], '/cover.png'),
			localSong('Rain', 'Band')
		]);
		const links = linkSongs(songs, [cloudSong(1, 'Storm', 'Band')], NO_CHOICES);
		const [storm, rain] = toScoreSongs(songs, links, url);

		expect(storm).toEqual({
			id: songKey('Storm', 'Band'),
			title: 'Storm',
			artist: 'Band',
			coverUrl: 'asset:/cover.png',
			linked: true,
			charts: [
				{
					id: String(played.chartId),
					label: 'MASTER',
					level: 8.13,
					plays: 4,
					clears: 2,
					fullCombo: false,
					maxCombo: 0,
					bestRate: 94.996,
					bestRank: 'SS',
					highScore: 912345,
					clearMeter: meter
				}
			]
		});
		expect(rain.linked).toBe(false);
		expect(rain.coverUrl).toBeNull();
	});

	it('gives no cloud hint before the cloud songs are loaded', () => {
		const [song] = toScoreSongs(mergeCopies([localSong('Storm', 'Band')]), null, url);
		expect(song.linked).toBeUndefined();
	});
});
