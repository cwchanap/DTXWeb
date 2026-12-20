/**
 * Seam test: real WebFileProvider + real SoundTab + real @dtx/common store.
 *
 * The global setup mocks @dtx/common, svelte/store and the FileManager
 * service; this file opts back into the real modules so a chip audition
 * exercises the whole remote-sample path: SoundTab -> getFileProvider ->
 * WebFileProvider -> dedupedFetch -> FileManager cache -> Audio playback.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';
import { SoundChip, setFileProvider, store } from '@dtx/common';
import { SoundTab } from '@dtx/common/components';
import * as FileManager from '@dtx/common/services/fileManager';
import { WebFileProvider } from './webFileProvider';

vi.mock('@dtx/common', async () => await vi.importActual('@dtx/common'));
vi.mock(
	'@dtx/common/services/fileManager',
	async () => await vi.importActual('@dtx/common/services/fileManager')
);
vi.mock('svelte/store', async () => await vi.importActual('svelte/store'));

describe('WebFileProvider SoundTab seam', () => {
	const fetchMock = vi.fn();
	const playMock = vi.fn().mockResolvedValue(undefined);

	beforeEach(() => {
		FileManager.clear();
		setFileProvider(new WebFileProvider('https://bucket.test/'));
		store.currentSoundChip.set([]);
		store.currentSimfile.set(null);
		store.activeNote.set('01');

		fetchMock.mockImplementation(() =>
			Promise.resolve(new Response(new Blob(['audio-bytes']), { status: 200 }))
		);
		vi.stubGlobal('fetch', fetchMock);
		(URL as unknown as Record<string, unknown>).createObjectURL = vi.fn(() => 'blob:mock-url');
		(URL as unknown as Record<string, unknown>).revokeObjectURL = vi.fn();
		vi.stubGlobal(
			'Audio',
			vi.fn(function (this: object) {
				Object.assign(this, {
					volume: 1,
					play: playMock,
					addEventListener: vi.fn()
				});
			})
		);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('fetches a remote chip sample by its path and plays it', async () => {
		const chip = new SoundChip('kick', 1, 100, 0, 'kick.wav');
		chip.path = 'song/kick.wav';
		store.currentSoundChip.set([chip]);

		render(SoundTab, { props: { simfileID: '42', hasSimfile: true } });
		await fireEvent.click(screen.getByRole('button', { name: 'kick.wav' }));

		await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
		expect(fetchMock).toHaveBeenCalledWith('https://bucket.test/42/song/kick.wav', undefined);
		await waitFor(() => expect(playMock).toHaveBeenCalled());
	});
});
