import { beforeEach, describe, expect, it, vi } from 'vitest';

// Override the global @testing-library/svelte mock from setup.ts with the real implementation
vi.mock('@testing-library/svelte', async () => await vi.importActual('@testing-library/svelte'));

import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import ScorePages from './ScorePages.svelte';
import { chart, song } from './testData';
import type { ScoreLocale, ScoreSong, ScoreView } from './types';

const songs: ScoreSong[] = [
	song({
		id: 'storm',
		title: 'Perfect Storm',
		artist: 'Test Band',
		coverUrl: 'cover.png',
		charts: [
			chart({ id: 'storm-basic', label: 'BASIC', level: 4 }),
			chart({
				id: 'storm-extreme',
				label: 'EXTREME',
				level: 8.13,
				plays: 9,
				clears: 8,
				fullCombo: true,
				maxCombo: 1812,
				bestRate: 100,
				bestRank: 'SS',
				highScore: 1000000,
				clearMeter: '0123'.repeat(16)
			})
		]
	}),
	song({
		id: 'aurora',
		title: 'Aurora Drive',
		artist: 'Loop Pedal',
		linked: false,
		charts: [
			chart({
				id: 'aurora-basic',
				label: 'BASIC',
				level: 3,
				plays: 6,
				clears: 6,
				bestRate: 90,
				bestRank: 'S',
				highScore: 912345
			}),
			chart({ id: 'aurora-master', label: 'MASTER', level: 9, plays: 2, bestRate: 40 })
		]
	})
];

const onNavigate = vi.fn();
const open = (view: ScoreView, props: { songs?: ScoreSong[]; locale?: ScoreLocale } = {}) =>
	render(ScorePages, { props: { songs, locale: 'en', view, onNavigate, ...props } });

const titles = () =>
	screen
		.queryAllByTestId('score-song-row')
		.map((row) => within(row).getByRole('button').textContent);

beforeEach(() => {
	cleanup();
	onNavigate.mockClear();
});

describe('Overview', () => {
	it('shows the skill, the medals and the cleared songs per level', () => {
		open({ page: 'overview' });

		// 100 x 8.13 x 0.2 + 90 x 3 x 0.2
		expect(screen.getByTestId('score-skill')).toHaveTextContent('216.60');
		expect(screen.getByTestId('score-medal-clear')).toHaveTextContent('8.13');
		expect(screen.getByTestId('score-medal-clear')).toHaveTextContent('2');
		expect(screen.getByTestId('score-medal-excellent')).toHaveTextContent('8.13');

		const ranges = screen.getAllByTestId('score-level-range');
		expect(ranges).toHaveLength(18);
		expect(ranges[14]).toHaveTextContent('8.00–8.49');
		expect(ranges.filter((range) => range.querySelector('.count'))).toHaveLength(2);
	});

	it('opens the skill page and the song behind a medal', async () => {
		open({ page: 'overview' });

		await fireEvent.click(screen.getByTestId('score-skill'));
		expect(onNavigate).toHaveBeenLastCalledWith({ page: 'skill' });
		await fireEvent.click(screen.getByTestId('score-medal-fullCombo'));
		expect(onNavigate).toHaveBeenLastCalledWith({ page: 'song', songId: 'storm' });
	});

	it('has no level for a medal nobody earned', () => {
		open({ page: 'overview' }, { songs: [songs[1]] });

		const card = screen.getByTestId('score-medal-excellent');
		expect(card).toBeDisabled();
		expect(card).toHaveTextContent('–');
	});
});

describe('Songs', () => {
	it('searches by title and artist', async () => {
		open({ page: 'songs' });
		const search = screen.getByRole('searchbox');

		await fireEvent.input(search, { target: { value: 'loop' } });
		expect(titles()).toEqual(['Aurora Drive']);
		expect(screen.getByTestId('score-song-count')).toHaveTextContent('1');

		await fireEvent.input(search, { target: { value: 'nothing here' } });
		expect(titles()).toEqual([]);
		expect(screen.getByText('No songs found')).toBeInTheDocument();
	});

	it('sorts by a column, and the other way on a second click', async () => {
		open({ page: 'songs' });
		expect(titles()).toEqual(['Aurora Drive', 'Perfect Storm']);

		const title = screen.getByRole('button', { name: 'Song' });
		await fireEvent.click(title);
		expect(titles()).toEqual(['Perfect Storm', 'Aurora Drive']);

		await fireEvent.click(screen.getByRole('button', { name: 'EXTREME' }));
		expect(titles()).toEqual(['Perfect Storm', 'Aurora Drive']);
		expect(screen.getByRole('columnheader', { name: 'EXTREME' })).toHaveAttribute(
			'aria-sort',
			'descending'
		);
	});

	it('keeps the search and the order after visiting a song', async () => {
		const { rerender } = open({ page: 'songs' });
		await fireEvent.click(screen.getByRole('button', { name: 'Song' }));
		await fireEvent.input(screen.getByRole('searchbox'), { target: { value: 'r' } });

		await rerender({ view: { page: 'song', songId: 'storm' } });
		await rerender({ view: { page: 'songs' } });

		expect(screen.getByRole('searchbox')).toHaveValue('r');
		expect(titles()).toEqual(['Perfect Storm', 'Aurora Drive']);
	});

	it('opens a song once from its title or its row', async () => {
		open({ page: 'songs' });

		await fireEvent.click(screen.getByRole('button', { name: 'Aurora Drive' }));
		await fireEvent.click(screen.getAllByTestId('score-song-row')[1]);
		expect(onNavigate.mock.calls).toEqual([
			[{ page: 'song', songId: 'aurora' }],
			[{ page: 'song', songId: 'storm' }]
		]);
	});

	it('marks rates, unplayed and failed charts, and unlinked songs', () => {
		open({ page: 'songs' });
		const [aurora, storm] = screen.getAllByTestId('score-song-row');

		expect(aurora).toHaveTextContent('90.00%');
		expect(within(aurora).getByRole('img', { name: 'S' })).toBeInTheDocument();
		expect(within(aurora).getByRole('img', { name: 'Failed' })).toBeInTheDocument();
		expect(within(storm).getByRole('img', { name: 'Not played' })).toBeInTheDocument();
		expect(within(storm).getByRole('img', { name: 'Excellent' })).toBeInTheDocument();
		expect(
			within(aurora).getByRole('img', { name: 'Not linked to a cloud song' })
		).toBeInTheDocument();
		// Unknown is not the same as unlinked.
		expect(within(storm).queryByRole('img', { name: /linked/ })).not.toBeInTheDocument();
	});
});

describe('Song', () => {
	const openStorm = () => open({ page: 'song', songId: 'storm' });

	it('opens on the best difficulty and shows its record', () => {
		const { container } = openStorm();
		const record = screen.getByTestId('score-record');

		expect(screen.getByRole('button', { name: /EXTREME/ })).toHaveAttribute(
			'aria-pressed',
			'true'
		);
		for (const text of ['100.00%', '1,000,000', '1,812', '9', '8', 'Full combo']) {
			expect(record).toHaveTextContent(text);
		}
		expect(within(record).getByRole('img', { name: 'Clear meter' }).children).toHaveLength(64);
		expect(container.querySelector('header img.picture')).toHaveAttribute('src', 'cover.png');
	});

	it('shows another difficulty when it is chosen', async () => {
		openStorm();
		await fireEvent.click(screen.getByRole('button', { name: /BASIC/ }));

		expect(screen.getByTestId('score-record')).toHaveTextContent('Not played');
		expect(screen.queryByRole('img', { name: 'Clear meter' })).not.toBeInTheDocument();
	});

	it('shows a failed chart, a missing meter and a missing cover', async () => {
		open({ page: 'song', songId: 'aurora' });
		expect(screen.queryByRole('img', { name: 'Clear meter' })).not.toBeInTheDocument();
		expect(screen.getByTestId('cover-placeholder')).toBeInTheDocument();

		await fireEvent.click(screen.getByRole('button', { name: /MASTER/ }));
		expect(screen.getByTestId('score-record')).toHaveTextContent('Failed');
	});

	it('uses the placeholder when the cover does not load', async () => {
		const { container } = openStorm();
		await fireEvent.error(container.querySelector('header img.picture')!);

		expect(screen.getByTestId('cover-placeholder')).toBeInTheDocument();
	});

	it('goes back to the list, also when the song is gone', async () => {
		openStorm();
		await fireEvent.click(screen.getByRole('button', { name: 'Back to songs' }));
		expect(onNavigate).toHaveBeenLastCalledWith({ page: 'songs' });

		cleanup();
		open({ page: 'song', songId: 'gone' });
		expect(titles()).toHaveLength(2);
	});
});

describe('Skill 50', () => {
	it('lists the songs by skill, with the same total as the overview', async () => {
		open({ page: 'skill' });

		expect(screen.getByTestId('score-skill')).toHaveTextContent('216.60');
		const entries = screen.getAllByTestId('score-skill-song');
		expect(entries.map((entry) => entry.querySelector('b')?.textContent)).toEqual([
			'162.60',
			'54.00'
		]);
		await fireEvent.click(entries[1]);
		expect(onNavigate).toHaveBeenLastCalledWith({ page: 'song', songId: 'aurora' });
	});

	it('says that no song qualifies when nothing was cleared', () => {
		const failed = song({ charts: [chart({ plays: 1, bestRate: 40 })] });
		open({ page: 'skill' }, { songs: [failed] });
		expect(screen.getByText('No songs qualify for Skill 50 yet')).toBeInTheDocument();
	});

	it('numbers the songs after the top three from 4', async () => {
		const played = [9, 8, 7, 6, 5].map((level) =>
			song({
				id: `level-${level}`,
				title: `Level ${level}`,
				charts: [chart({ level, plays: 1, clears: 1, bestRate: 80, bestRank: 'S' })]
			})
		);
		const { container } = open({ page: 'skill' }, { songs: played });

		const rows = [...container.querySelectorAll('.list button')];
		expect(rows.map((row) => row.querySelector('.position')?.textContent)).toEqual(['4', '5']);
		expect(rows.map((row) => row.querySelector('b')?.textContent)).toEqual(['96.00', '80.00']);
		await fireEvent.click(rows[1]);
		expect(onNavigate).toHaveBeenLastCalledWith({ page: 'song', songId: 'level-5' });
	});
});

describe('every page', () => {
	it('switches pages from the tabs and marks the open one', async () => {
		open({ page: 'song', songId: 'storm' });
		const tabs = within(screen.getByRole('navigation'));

		expect(tabs.getByRole('button', { name: 'Songs' })).toHaveAttribute('aria-current', 'page');
		await fireEvent.click(tabs.getByRole('button', { name: 'Skill 50' }));
		expect(onNavigate).toHaveBeenLastCalledWith({ page: 'skill' });
	});

	it.each(['overview', 'songs', 'skill'] as const)('opens %s without any songs', (page) => {
		open({ page }, { songs: [] });
		expect(screen.getByRole('heading', { name: 'SCORES' })).toBeInTheDocument();
	});

	it('shows a message in place of a page', () => {
		render(ScorePages, {
			props: {
				songs: [],
				locale: 'en',
				view: { page: 'overview' },
				onNavigate,
				message: 'Reading'
			}
		});
		expect(screen.getByText('Reading')).toBeInTheDocument();
		expect(screen.queryByTestId('score-skill')).not.toBeInTheDocument();
	});

	it('is available in Japanese', () => {
		open({ page: 'song', songId: 'storm' }, { locale: 'ja' });
		expect(screen.getByRole('button', { name: '概要' })).toBeInTheDocument();
		expect(screen.getByText('ハイスコア')).toBeInTheDocument();
	});
});
