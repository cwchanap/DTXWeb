import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/svelte';
import { simFileStore } from '../stores/simFileStore';
import { workspaceStore } from '../stores/workspaceStore';
import type { SimfileModel } from '@dtx/common';

vi.mock('@lucide/svelte');

vi.mock('../services/simFileService', () => ({
	simFileService: {
		refreshUserSimFiles: vi.fn(),
		hasPendingFetch: vi.fn(() => false)
	}
}));

vi.mock('@skeletonlabs/skeleton-svelte');

import SimFileList from './SimFileList.svelte';
import { simFileService } from '../services/simFileService';

const makeSimFile = (overrides: Partial<SimfileModel> = {}): SimfileModel =>
	({
		id: 1,
		title: 'Test Song',
		artist: 'Test Artist',
		bpm: 120,
		isPublished: false,
		publishDate: null,
		dtxFiles: [],
		...overrides
	}) as SimfileModel;

describe('SimFileList', () => {
	beforeEach(() => {
		simFileStore.reset();
		workspaceStore.reset();
		vi.clearAllMocks();
		vi.mocked(simFileService.refreshUserSimFiles).mockReset();
	});

	afterEach(() => {
		cleanup();
	});

	describe('empty state', () => {
		it('renders My SimFiles heading', () => {
			render(SimFileList);
			expect(screen.getByText(/My SimFiles/i)).toBeInTheDocument();
		});

		it('shows empty state message when no simFiles', () => {
			render(SimFileList);
			expect(screen.getByText('No simFiles found')).toBeInTheDocument();
		});

		it('shows Refresh button', () => {
			render(SimFileList);
			expect(screen.getByRole('button', { name: /Refresh/i })).toBeInTheDocument();
		});
	});

	describe('loading state', () => {
		it('shows loading indicator when isLoading is true', () => {
			simFileStore.setLoading(true);
			render(SimFileList);
			expect(screen.getByText('Loading simFiles...')).toBeInTheDocument();
		});

		it('Refresh button is disabled when loading', () => {
			simFileStore.setLoading(true);
			render(SimFileList);
			expect(screen.getByRole('button', { name: /Refresh/i })).toBeDisabled();
		});
	});

	describe('error state', () => {
		it('shows error message when there is an error', () => {
			simFileStore.setError('Network error');
			render(SimFileList);
			expect(screen.getByText('Network error')).toBeInTheDocument();
		});
	});

	describe('with simfiles', () => {
		it('renders simFile cards with title and artist', () => {
			simFileStore.setUserSimFiles([
				makeSimFile({ id: 1, title: 'Song One', artist: 'Artist One' }),
				makeSimFile({ id: 2, title: 'Song Two', artist: 'Artist Two' })
			]);
			render(SimFileList);
			expect(screen.getByText('Song One')).toBeInTheDocument();
			expect(screen.getByText('Artist One')).toBeInTheDocument();
			expect(screen.getByText('Song Two')).toBeInTheDocument();
		});

		it('shows Published badge for published simFiles', () => {
			simFileStore.setUserSimFiles([makeSimFile({ id: 1, isPublished: true })]);
			render(SimFileList);
			expect(screen.getByText('Published')).toBeInTheDocument();
		});

		it('shows Draft badge for unpublished simFiles', () => {
			simFileStore.setUserSimFiles([makeSimFile({ id: 1, isPublished: false })]);
			render(SimFileList);
			expect(screen.getByText('Draft')).toBeInTheDocument();
		});

		it('shows BPM value', () => {
			simFileStore.setUserSimFiles([makeSimFile({ id: 1, bpm: 180 })]);
			render(SimFileList);
			expect(screen.getByText('180 BPM')).toBeInTheDocument();
		});

		it('shows cached data indicator when fromCache is true', () => {
			simFileStore.setUserSimFiles([makeSimFile()], true);
			render(SimFileList);
			expect(screen.getByText('Cached data')).toBeInTheDocument();
		});

		it('shows Linked badge when simFile is linked to a workspace folder', () => {
			simFileStore.setUserSimFiles([makeSimFile({ id: 42 })]);
			workspaceStore.setTreeStructure([
				{
					name: 'Song Folder',
					path: '/songs/folder',
					isExpanded: false,
					isLoading: false,
					children: [],
					hasChildren: false,
					containsDtxFiles: true,
					linkedSimFileId: '42'
				}
			]);
			render(SimFileList);
			expect(screen.getByText('Linked')).toBeInTheDocument();
		});
	});

	describe('selection', () => {
		it('selects the cloud simfile when a card is clicked', async () => {
			simFileStore.setUserSimFiles([makeSimFile({ id: 9, title: 'Pick Me' })]);
			render(SimFileList);
			const card = screen.getByRole('button', { name: /View details for Pick Me/i });
			await fireEvent.click(card);
			const { get } = await import('svelte/store');
			expect(card).toHaveAttribute('aria-current', 'true');
			expect(get(workspaceStore).selectedCloudSimFile?.id).toBe(9);
			expect(get(workspaceStore).showCloudSongDetails).toBe(true);
		});

		it('selects the cloud simfile when a card is focused and Enter is pressed', async () => {
			simFileStore.setUserSimFiles([makeSimFile({ id: 9, title: 'Pick Me' })]);
			render(SimFileList);
			const card = screen.getByRole('button', { name: /View details for Pick Me/i });
			await fireEvent.keyDown(card, { key: 'Enter' });
			const { get } = await import('svelte/store');
			expect(get(workspaceStore).selectedCloudSimFile?.id).toBe(9);
		});
	});

	describe('search functionality', () => {
		it('renders search input', () => {
			render(SimFileList);
			expect(
				screen.getByPlaceholderText(/Search by song title or artist/i)
			).toBeInTheDocument();
		});

		it('trims the search term and clears the filter with Escape', async () => {
			simFileStore.setUserSimFiles([makeSimFile(), makeSimFile({ id: 2, title: 'B Side' })]);
			render(SimFileList);
			const input = screen.getByPlaceholderText(/Search by song title or artist/i);
			await fireEvent.input(input, { target: { value: '  Test Song  ' } });
			expect(screen.getByText('Test Song')).toBeInTheDocument();
			expect(screen.queryByText('B Side')).toBeNull();
			await fireEvent.keyDown(input, { key: 'Escape' });
			expect(input).toHaveValue('');
			expect(screen.getByText('B Side')).toBeInTheDocument();
		});

		it('displays date-only publish dates in the local calendar', () => {
			simFileStore.setUserSimFiles([makeSimFile({ publishDate: '2026-04-12' })]);
			render(SimFileList);
			expect(
				screen.getByText(new Date(2026, 3, 12).toLocaleDateString())
			).toBeInTheDocument();
		});

		it('filters simFiles by title when searching', async () => {
			simFileStore.setUserSimFiles([
				makeSimFile({ id: 1, title: 'Rock Anthem', artist: 'Band One' }),
				makeSimFile({ id: 2, title: 'Jazz Ballad', artist: 'Band Two' })
			]);
			render(SimFileList);
			const searchInput = screen.getByPlaceholderText(/Search by song title or artist/i);
			await fireEvent.input(searchInput, { target: { value: 'Rock' } });
			expect(screen.getByText('Rock Anthem')).toBeInTheDocument();
			expect(screen.queryByText('Jazz Ballad')).not.toBeInTheDocument();
		});

		it('filters simFiles by artist when searching', async () => {
			simFileStore.setUserSimFiles([
				makeSimFile({ id: 1, title: 'Song A', artist: 'The Beatles' }),
				makeSimFile({ id: 2, title: 'Song B', artist: 'Led Zeppelin' })
			]);
			render(SimFileList);
			const searchInput = screen.getByPlaceholderText(/Search by song title or artist/i);
			await fireEvent.input(searchInput, { target: { value: 'beatles' } });
			expect(screen.getByText('Song A')).toBeInTheDocument();
			expect(screen.queryByText('Song B')).not.toBeInTheDocument();
		});

		it('shows no results message when search finds nothing', async () => {
			simFileStore.setUserSimFiles([
				makeSimFile({ id: 1, title: 'My Song', artist: 'Artist' })
			]);
			render(SimFileList);
			const searchInput = screen.getByPlaceholderText(/Search by song title or artist/i);
			await fireEvent.input(searchInput, { target: { value: 'xyz_no_match' } });
			expect(screen.getByText(/No simFiles found for/i)).toBeInTheDocument();
		});

		it('shows clear search button when search query is set', async () => {
			render(SimFileList);
			const searchInput = screen.getByPlaceholderText(/Search by song title or artist/i);
			await fireEvent.input(searchInput, { target: { value: 'query' } });
			expect(screen.getByRole('button', { name: /Clear search/i })).toBeInTheDocument();
		});

		it('clears search when clear button is clicked', async () => {
			simFileStore.setUserSimFiles([
				makeSimFile({ id: 1, title: 'A Song', artist: 'Artist' })
			]);
			render(SimFileList);
			const searchInput = screen.getByPlaceholderText(/Search by song title or artist/i);
			await fireEvent.input(searchInput, { target: { value: 'A Song' } });
			const clearBtn = screen.getByRole('button', { name: /Clear search/i });
			await fireEvent.click(clearBtn);
			expect(screen.queryByRole('button', { name: /Clear search/i })).not.toBeInTheDocument();
		});
	});

	describe('refresh functionality', () => {
		it('calls simFileService.refreshUserSimFiles when Refresh is clicked', async () => {
			vi.mocked(simFileService.refreshUserSimFiles).mockResolvedValue({
				data: [],
				error: null,
				fromCache: false
			});
			render(SimFileList);
			await fireEvent.click(screen.getByRole('button', { name: /Refresh/i }));
			await waitFor(() => {
				expect(simFileService.refreshUserSimFiles).toHaveBeenCalled();
			});
		});

		it('sets error in store when refresh returns an error', async () => {
			vi.mocked(simFileService.refreshUserSimFiles).mockResolvedValue({
				data: [],
				error: 'API error',
				fromCache: false
			});
			render(SimFileList);
			await fireEvent.click(screen.getByRole('button', { name: /Refresh/i }));
			await waitFor(() => {
				expect(screen.getByText('API error')).toBeInTheDocument();
			});
		});

		it('handles refresh network error gracefully', async () => {
			vi.mocked(simFileService.refreshUserSimFiles).mockRejectedValue(
				new Error('Network failure')
			);
			render(SimFileList);
			await fireEvent.click(screen.getByRole('button', { name: /Refresh/i }));
			await waitFor(() => {
				expect(screen.getByText('Network failure')).toBeInTheDocument();
			});
		});

		it('does not commit a stale refresh result over the current owner data', async () => {
			const { get } = await import('svelte/store');
			simFileStore.setUserSimFiles([
				makeSimFile({ id: 7, title: 'Current Owner Song', artist: 'Current' })
			]);
			// The previous owner's refresh resolved after logout/refresh
			// superseded it: the service marks it stale and the component must
			// not commit the foreign catalog over the current owner's data.
			vi.mocked(simFileService.refreshUserSimFiles).mockResolvedValue({
				data: [makeSimFile({ id: 8, title: 'Previous Owner Song', artist: 'Old' })],
				error: null,
				fromCache: false,
				stale: true
			});
			render(SimFileList);
			await fireEvent.click(screen.getByRole('button', { name: /Refresh/i }));
			await waitFor(() => {
				expect(simFileService.refreshUserSimFiles).toHaveBeenCalled();
			});
			await waitFor(() => {
				expect(get(simFileStore).isLoading).toBe(false);
			});
			expect(get(simFileStore).userSimFiles.map((f) => f.title)).toEqual([
				'Current Owner Song'
			]);
			expect(screen.queryByText('Previous Owner Song')).not.toBeInTheDocument();
		});

		it('keeps loading state when a stale refresh result has a pending successor', async () => {
			const { get } = await import('svelte/store');
			vi.mocked(simFileService.refreshUserSimFiles).mockResolvedValue({
				data: [],
				error: null,
				fromCache: false,
				stale: true
			});
			// A newer fetch is still in flight and owns the loading state.
			vi.mocked(simFileService.hasPendingFetch).mockReturnValueOnce(true);
			render(SimFileList);
			await fireEvent.click(screen.getByRole('button', { name: /Refresh/i }));
			await waitFor(() => {
				expect(simFileService.refreshUserSimFiles).toHaveBeenCalled();
			});
			await waitFor(() => {
				expect(get(simFileStore).isLoading).toBe(true);
			});
		});
	});
});
