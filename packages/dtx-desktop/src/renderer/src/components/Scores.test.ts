import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { get } from 'svelte/store';

const host = vi.hoisted(() => ({
	assetUrl: vi.fn((path: string) => `asset://${path}`),
	defaultDtxmaniaDbPath: vi.fn(),
	selectDtxmaniaDb: vi.fn(),
	parseDtxmaniaScores: vi.fn(),
	uploadScores: vi.fn(),
	readScoreSongLinks: vi.fn(),
	writeScoreSongLinks: vi.fn()
}));
vi.mock('@/services/desktopHost', () => ({ desktopHost: host }));

import { cloudSong, localChart, localSong } from '../lib/scoreTestData';
import { authStore } from '../stores/authStore';
import { simFileStore } from '../stores/simFileStore';
import { toastStore } from '../stores/toastStore';
import Scores from './Scores.svelte';

const stormBasic = localChart('BASIC', { level: [40, 0], rate: 90 });
const stormMaster = localChart('MASTER', { level: [90, 0], rate: 80 });
const library = [
	localSong('Storm', 'Band', [stormBasic, stormMaster], '/songs/storm.png'),
	localSong('Rain', 'Band', [localChart('BASIC', { level: [50, 0], rate: 70 })]),
	localSong('Never Played', 'Band', [localChart('BASIC', { rate: null })])
];
const stormCloud = cloudSong(1, 'Storm', 'Band', [
	[10, 'BASIC', 40],
	[11, 'MASTER', 90]
]);
const snowCloud = cloudSong(2, 'Snow', 'Band', [[20, 'BASIC', 50]]);

const signIn = (id = 'user-1') => authStore.setUser({ id, email: 'player@example.com' });
const loadCloud = (songs = [stormCloud, snowCloud]) => simFileStore.setUserSimFiles(songs);

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const linkCount = () => screen.queryByTestId('score-link-count')?.textContent?.trim();
/** The page is ready when the songs are counted into the skill. */
const openPage = async () => {
	const view = render(Scores);
	await screen.findByTestId('score-skill');
	return view;
};
const openSong = async (title: string) => {
	await click('Songs');
	await click(title);
};
const openDialog = async (title: string) => {
	await openSong(title);
	await click(/cloud song/i);
	return within(screen.getByRole('dialog'));
};
const uploadedChartIds = () =>
	host.uploadScores.mock.calls.flatMap(([{ charts }]) =>
		charts.map(({ chartId }: { chartId: string }) => chartId)
	);

beforeEach(() => {
	Object.values(host).forEach((fn) => fn.mockReset());
	host.assetUrl.mockImplementation((path) => `asset://${path}`);
	host.defaultDtxmaniaDbPath.mockResolvedValue('/default/songs.db');
	host.parseDtxmaniaScores.mockResolvedValue(library);
	host.readScoreSongLinks.mockResolvedValue({});
	host.writeScoreSongLinks.mockResolvedValue(undefined);
	host.uploadScores.mockResolvedValue({
		success: true,
		data: { updatedCharts: 2, insertedScores: 4, skipped: [] }
	});
	authStore.reset();
	simFileStore.reset();
	toastStore.reset();
});

afterEach(() => cleanup());

describe('reading songs.db', () => {
	it('shows the played songs of the default database, with their covers', async () => {
		const { container } = await openPage();
		expect(host.parseDtxmaniaScores).toHaveBeenCalledWith('/default/songs.db');

		await click('Songs');
		expect(screen.getAllByTestId('score-song-row')).toHaveLength(2);
		expect(
			container.querySelector('tbody img[src="asset:///songs/storm.png"]')
		).toBeInTheDocument();
	});

	it('asks for a database when there is none, and reads the chosen one', async () => {
		host.defaultDtxmaniaDbPath.mockResolvedValue(null);
		host.selectDtxmaniaDb.mockResolvedValue({ canceled: false, filePaths: ['/my/songs.db'] });
		render(Scores);
		expect(await screen.findByText(/No DTXManiaCX songs.db found/)).toBeInTheDocument();

		await click('Choose songs.db');
		await screen.findByTestId('score-skill');
		expect(host.parseDtxmaniaScores.mock.calls).toEqual([['/my/songs.db']]);
	});

	it('keeps the page when no other database is chosen', async () => {
		host.selectDtxmaniaDb.mockResolvedValue({ canceled: true, filePaths: [] });
		await openPage();
		await click('Choose songs.db');

		expect(screen.getByTestId('score-skill')).toBeInTheDocument();
		expect(host.parseDtxmaniaScores).toHaveBeenCalledTimes(1);
	});

	it('ignores a default database that answers after one was chosen', async () => {
		let answerDefault = (_path: string) => {};
		host.defaultDtxmaniaDbPath.mockReturnValue(
			new Promise<string>((resolve) => (answerDefault = resolve))
		);
		host.selectDtxmaniaDb.mockResolvedValue({ canceled: false, filePaths: ['/my/songs.db'] });
		render(Scores);
		await click('Choose songs.db');
		await screen.findByTestId('score-skill');

		answerDefault('/default/songs.db');
		await Promise.resolve();
		expect(host.parseDtxmaniaScores.mock.calls).toEqual([['/my/songs.db']]);
	});

	it('shows why reading failed, and can read again', async () => {
		host.parseDtxmaniaScores.mockRejectedValueOnce('database is locked');
		render(Scores);
		expect(await screen.findByText('database is locked')).toBeInTheDocument();

		await click('Read songs.db again');
		expect(await screen.findByTestId('score-skill')).toBeInTheDocument();
	});

	it('says when nothing was played yet', async () => {
		host.parseDtxmaniaScores.mockResolvedValue([library[2]]);
		render(Scores);
		expect(await screen.findByText(/No drum scores found/)).toBeInTheDocument();
	});
});

describe('signed out or without the cloud songs', () => {
	const expectNoCloudHints = async () => {
		expect(linkCount()).toBeUndefined();
		expect(screen.queryByRole('button', { name: 'Upload' })).not.toBeInTheDocument();
		await openSong('Rain');
		expect(screen.queryByRole('button', { name: /cloud song/i })).not.toBeInTheDocument();
		await click('Back to songs');
		expect(screen.queryByRole('img', { name: /not linked/i })).not.toBeInTheDocument();
	};

	it('shows the scores without any cloud hint', async () => {
		await openPage();
		await expectNoCloudHints();
	});

	it('stays that way when the cloud songs could not be loaded', async () => {
		signIn();
		simFileStore.setError('offline');
		await openPage();
		await expectNoCloudHints();
	});

	it('adds and removes the hints as the player signs in and out', async () => {
		await openPage();
		signIn();
		loadCloud();
		await waitFor(() => expect(linkCount()).toBe('1 / 2'));

		authStore.logout();
		simFileStore.reset();
		await waitFor(() => expect(linkCount()).toBeUndefined());
	});
});

describe('linking', () => {
	beforeEach(() => {
		signIn();
		loadCloud();
	});

	it('links by title and artist without saving anything', async () => {
		await openPage();
		expect(linkCount()).toBe('1 / 2');
		await click('Songs');
		expect(screen.getAllByRole('img', { name: 'Not linked to a cloud song' })).toHaveLength(1);
		expect(host.writeScoreSongLinks).not.toHaveBeenCalled();
	});

	it('links a song that the player searched for, and restores it next time', async () => {
		await openPage();
		const dialog = await openDialog('Rain');
		await fireEvent.input(dialog.getByRole('searchbox'), { target: { value: 'sno' } });
		expect(dialog.queryByRole('button', { name: /Storm/ })).not.toBeInTheDocument();
		await fireEvent.click(dialog.getByRole('button', { name: /Snow/ }));

		expect(linkCount()).toBe('2 / 2');
		expect(host.writeScoreSongLinks).toHaveBeenCalledTimes(1);

		cleanup();
		host.readScoreSongLinks.mockResolvedValue(host.writeScoreSongLinks.mock.calls[0][0]);
		await openPage();
		await waitFor(() => expect(linkCount()).toBe('2 / 2'));
	});

	it('leaves a song unlinked until automatic matching is chosen again', async () => {
		await openPage();
		const dialog = await openDialog('Storm');
		const automatic = dialog.getByRole('button', { name: 'Use automatic matching' });
		expect(automatic).toBeDisabled();

		await fireEvent.click(dialog.getByRole('button', { name: 'Leave unlinked' }));
		expect(linkCount()).toBe('0 / 2');
		await fireEvent.click(automatic);
		expect(linkCount()).toBe('1 / 2');
		expect(host.writeScoreSongLinks).toHaveBeenLastCalledWith({});
	});

	it('names the song that a cloud song is already linked to', async () => {
		await openPage();
		const dialog = await openDialog('Rain');
		expect(dialog.getByRole('button', { name: /Storm/ })).toHaveTextContent('Linked: Storm');
	});

	it('does not name a song without plays, which the list leaves out', async () => {
		loadCloud([stormCloud, cloudSong(3, 'Never Played', 'Band', [[30, 'BASIC', 50]])]);
		await openPage();
		const dialog = await openDialog('Rain');
		expect(dialog.getByRole('button', { name: /Never Played/ })).not.toHaveTextContent(
			'Linked'
		);
	});

	it('keeps the choices of another account', async () => {
		const { rerender } = await openPage();
		await fireEvent.click(
			(await openDialog('Storm')).getByRole('button', { name: 'Leave unlinked' })
		);
		signIn('user-2');
		await rerender({});
		await waitFor(() => expect(linkCount()).toBe('1 / 2'));

		signIn('user-1');
		await waitFor(() => expect(linkCount()).toBe('0 / 2'));
	});

	it('says when a choice could not be saved', async () => {
		host.writeScoreSongLinks.mockRejectedValue(new Error('disk full'));
		await openPage();
		const dialog = await openDialog('Storm');
		await fireEvent.click(dialog.getByRole('button', { name: 'Leave unlinked' }));

		await waitFor(() =>
			expect(get(toastStore).map(({ message }) => message)).toEqual([
				'Could not save song links'
			])
		);
	});

	it.each([
		['the close button', () => click('Close')],
		['Escape', () => fireEvent.keyDown(document.body, { key: 'Escape' })]
	])('closes the dialog with %s', async (_name, close) => {
		await openPage();
		await openDialog('Storm');
		await close();
		expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
	});

	it('returns the focus to the link button when the dialog closes', async () => {
		await openPage();
		await openSong('Storm');
		const button = screen.getByRole('button', { name: /cloud song/i });
		button.focus();
		await fireEvent.click(button);
		expect(screen.getByRole('searchbox')).toHaveFocus();

		await fireEvent.keyDown(document.body, { key: 'Escape' });
		expect(button).toHaveFocus();
	});

	it('keeps Tab inside the dialog', async () => {
		await openPage();
		const dialog = await openDialog('Rain');
		const close = dialog.getByRole('button', { name: 'Close' });
		const last = dialog.getByRole('button', { name: 'Leave unlinked' });

		last.focus();
		await fireEvent.keyDown(last, { key: 'Tab' });
		expect(close).toHaveFocus();
		await fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
		expect(last).toHaveFocus();

		// The focus leaves the dialog when the focused button turns disabled.
		last.blur();
		await fireEvent.keyDown(document.body, { key: 'Tab' });
		expect(close).toHaveFocus();
	});

	it('does not open the dialog again after signing out and in', async () => {
		await openPage();
		await openDialog('Storm');
		authStore.reset();
		await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

		signIn();
		await waitFor(() => expect(linkCount()).toBe('1 / 2'));
		expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
	});

	it('stays open when Escape only cancels Japanese text input', async () => {
		await openPage();
		const dialog = await openDialog('Rain');
		await fireEvent.keyDown(dialog.getByRole('searchbox'), {
			key: 'Escape',
			isComposing: true
		});
		expect(screen.getByRole('dialog')).toBeInTheDocument();
	});
});

describe('upload', () => {
	beforeEach(() => {
		signIn();
		loadCloud();
	});

	it('sends the charts of the linked songs and reports the result', async () => {
		await openPage();
		await click('Upload');

		expect(await screen.findByText('Uploaded 2 chart(s), 4 score(s).')).toBeInTheDocument();
		expect(host.uploadScores).toHaveBeenCalledWith({
			charts: [
				{ chartId: '10', ...stormBasic.aggregate, scores: [stormBasic.best] },
				{ chartId: '11', ...stormMaster.aggregate, scores: [stormMaster.best] }
			]
		});

		await click('Close');
		expect(screen.queryByText(/^Uploaded/)).not.toBeInTheDocument();
	});

	it('uses the cloud chart that the player picked', async () => {
		await openPage();
		const dialog = await openDialog('Storm');
		await fireEvent.change(dialog.getByRole('combobox', { name: /BASIC/ }), {
			target: { value: '11' }
		});
		expect(dialog.getByRole('combobox', { name: /MASTER/ })).toHaveValue('');

		await click('Upload');
		await waitFor(() => expect(uploadedChartIds()).toEqual(['11']));
	});

	it('gives a cloud chart to the last chart it was picked for', async () => {
		await openPage();
		const dialog = await openDialog('Storm');
		const basic = dialog.getByRole('combobox', { name: /BASIC/ });
		const master = dialog.getByRole('combobox', { name: /MASTER/ });
		await fireEvent.change(master, { target: { value: '10' } });
		await fireEvent.change(basic, { target: { value: '10' } });
		expect(basic).toHaveValue('10');
		expect(master).toHaveValue('11');

		await click('Upload');
		await waitFor(() =>
			expect(host.uploadScores).toHaveBeenCalledWith({
				charts: [
					{ chartId: '10', ...stormBasic.aggregate, scores: [stormBasic.best] },
					{ chartId: '11', ...stormMaster.aggregate, scores: [stormMaster.best] }
				]
			})
		);
	});

	it('does not use cloud charts that are gone after the cloud songs were loaded again', async () => {
		host.parseDtxmaniaScores.mockResolvedValue([
			...library,
			localSong('Snow', 'Band', [localChart('BASIC', { level: [50, 0] })])
		]);
		await openPage();
		expect(linkCount()).toBe('2 / 3');

		// Storm was made again with new charts, and Snow was renamed.
		loadCloud([
			cloudSong(3, 'Storm', 'Band', [[30, 'BASIC', 40]]),
			{ ...snowCloud, title: 'Hail' }
		]);
		await waitFor(() => expect(linkCount()).toBe('1 / 3'));
		await click('Upload');
		await waitFor(() => expect(uploadedChartIds()).toEqual(['30']));
	});

	it('has nothing to send without a linked song', async () => {
		loadCloud([]);
		await openPage();
		await click('Upload');

		expect(await screen.findByText(/^Nothing to upload/)).toBeInTheDocument();
		expect(host.uploadScores).not.toHaveBeenCalled();
	});

	it('names the played charts of linked songs that found no cloud chart', async () => {
		const unmatched = '“Storm” MASTER was not uploaded: no matching cloud chart';
		loadCloud([
			cloudSong(1, 'Storm', 'Band', [
				[10, 'BASIC', 40],
				[11, 'MASTER', 80]
			])
		]);
		await openPage();
		await click('Upload');
		expect(await screen.findByText(/^Uploaded/)).toBeInTheDocument();
		// Rain has scores too, but it isn't linked.
		const report = within(screen.getByRole('status'));
		expect(report.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
			unmatched
		]);

		loadCloud([cloudSong(1, 'Storm', 'Band', [])]);
		await click('Upload');
		expect(await screen.findByText(/^Nothing to upload/)).toBeInTheDocument();
		expect(screen.getByText(unmatched)).toBeInTheDocument();
	});

	it('explains the charts that the server skipped', async () => {
		host.uploadScores.mockResolvedValue({
			success: true,
			data: {
				updatedCharts: 0,
				insertedScores: 0,
				skipped: [
					{ chartId: '10', reason: 'chart not found' },
					{ chartId: '11', reason: 'too many scores (max 10)' },
					{ chartId: '12', reason: 'something new' }
				]
			}
		});
		await openPage();
		await click('Upload');

		for (const text of [
			'Chart 10 skipped: Chart not found on the server',
			'Chart 11 skipped: Too many score rows for one chart',
			'Chart 12 skipped: something new'
		]) {
			expect(await screen.findByText(text)).toBeInTheDocument();
		}
	});

	it('reports a failure, and what was sent before it', async () => {
		host.uploadScores.mockResolvedValue({ success: false, error: 'Rate limited' });
		await openPage();
		await click('Upload');
		expect(await screen.findByText('Rate limited')).toBeInTheDocument();

		const charts = Array.from({ length: 101 }, () => localChart('BASIC', { level: [40, 0] }));
		host.parseDtxmaniaScores.mockResolvedValue([localSong('Storm', 'Band', charts)]);
		loadCloud([
			cloudSong(
				1,
				'Storm',
				'Band',
				charts.map((_, index) => [1000 + index, 'BASIC', 40])
			)
		]);
		host.uploadScores.mockReset();
		host.uploadScores
			.mockResolvedValueOnce({
				success: true,
				data: { updatedCharts: 100, insertedScores: 200, skipped: [] }
			})
			.mockResolvedValueOnce({ success: false });
		await click('Read songs.db again');
		await waitFor(() => expect(linkCount()).toBe('1 / 1'));
		await click('Upload');
		expect(
			await screen.findByText(
				'Upload failed. Partial upload: 100 chart(s), 200 score(s) committed before failure.'
			)
		).toBeInTheDocument();
	});

	it('shows a report only to the account that uploaded', async () => {
		let finish = (_result: unknown) => {};
		host.uploadScores.mockReturnValue(new Promise((resolve) => (finish = resolve)));
		await openPage();
		await click('Upload');
		expect(screen.getByText('Uploading…')).toBeInTheDocument();

		signIn('user-2');
		await waitFor(() => expect(screen.queryByText('Uploading…')).not.toBeInTheDocument());
		finish({ success: true, data: { updatedCharts: 2, insertedScores: 4, skipped: [] } });
		await waitFor(() => expect(screen.getByRole('button', { name: 'Upload' })).toBeEnabled());
		expect(screen.queryByText(/Uploaded/)).not.toBeInTheDocument();

		signIn();
		expect(await screen.findByText('Uploaded 2 chart(s), 4 score(s).')).toBeInTheDocument();
	});

	it('locks the controls while sending', async () => {
		let finish = (_result: unknown) => {};
		host.uploadScores.mockReturnValue(new Promise((resolve) => (finish = resolve)));
		await openPage();
		await openSong('Storm');
		await click('Upload');

		const names = ['Upload', 'Choose songs.db', 'Read songs.db again', /cloud song/i];
		for (const name of names) expect(screen.getByRole('button', { name })).toBeDisabled();

		finish({ success: false, error: 'Offline' });
		await waitFor(() => {
			for (const name of names) expect(screen.getByRole('button', { name })).toBeEnabled();
		});
	});
});
