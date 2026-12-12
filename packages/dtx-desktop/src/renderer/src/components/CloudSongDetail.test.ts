import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/svelte';
import { get } from 'svelte/store';
import { workspaceStore } from '../stores/workspaceStore';
import type { SimfileModel } from '@dtx/common';

vi.mock('@lucide/svelte');
vi.mock('./SongDetails.svelte', () => ({ default: vi.fn() }));

vi.mock('../services/linkageCacheService', () => ({
	linkageCacheService: {
		getLinkage: vi.fn().mockReturnValue(null),
		saveLinkage: vi.fn(),
		removeLinkage: vi.fn(),
		clearCache: vi.fn()
	}
}));

import CloudSongDetail from './CloudSongDetail.svelte';
import DetailPane from './shell/DetailPane.svelte';

const makeSimFile = (overrides: Partial<SimfileModel> = {}): SimfileModel =>
	({
		id: 1,
		title: 'Spice & Wolf',
		artist: 'Yoshino',
		bpm: 145,
		isPublished: false,
		publishDate: '2024-05-01',
		dtxFiles: [{ level: 5, label: 'BASIC' }],
		...overrides
	}) as SimfileModel;

describe('CloudSongDetail', () => {
	beforeEach(() => {
		workspaceStore.reset();
	});
	afterEach(() => cleanup());

	it('renders the simfile title and artist', () => {
		render(CloudSongDetail, { simFile: makeSimFile() });
		expect(screen.getByText('Spice & Wolf')).toBeInTheDocument();
		expect(screen.getByText('Yoshino')).toBeInTheDocument();
	});

	it('renders BPM and sorted levels', () => {
		render(CloudSongDetail, {
			simFile: makeSimFile({ bpm: 160, dtxFiles: [{ level: 90 }, { level: 30 }] })
		});
		expect(screen.getByText('160')).toBeInTheDocument();
		expect(screen.getByText('3.00, 9.00')).toBeInTheDocument();
	});

	it('shows a Draft badge when unpublished', () => {
		render(CloudSongDetail, { simFile: makeSimFile({ isPublished: false }) });
		expect(screen.getByText('Draft')).toBeInTheDocument();
	});

	it('shows a Published badge when published', () => {
		render(CloudSongDetail, { simFile: makeSimFile({ isPublished: true }) });
		expect(screen.getByText('Published')).toBeInTheDocument();
	});

	it.each([
		['different song', ''],
		[' spice ', ' spice ']
	])('reveals a nested local song with saved filter "%s"', async (query, expected) => {
		workspaceStore.saveLibraryView({ query, scrollTop: 480 });
		workspaceStore.setActiveSection('cloud');
		workspaceStore.selectCloudSimFile(makeSimFile());
		const node = {
			name: 'Album',
			path: '/songs',
			isExpanded: false,
			isLoading: false,
			hasChildren: true,
			children: []
		};
		workspaceStore.setTreeStructure([
			{
				...node,
				children: [
					{
						...node,
						path: '/songs/1',
						name: '001',
						songTitle: 'Spice & Wolf',
						containsDtxFiles: true,
						hasChildren: false,
						linkedSimFileId: '1'
					}
				]
			}
		]);
		render(DetailPane);
		await fireEvent.click(screen.getByRole('button', { name: 'Open local song' }));
		const state = get(workspaceStore);
		expect(state.libraryView.query).toBe(expected);
		expect(state.treeStructure[0].isExpanded).toBe(true);
		expect(state.selectedSong?.path).toBe('/songs/1');
	});

	it('opens a linked song in the library from cloud details', async () => {
		workspaceStore.setActiveSection('cloud');
		workspaceStore.selectCloudSimFile(makeSimFile());
		workspaceStore.setTreeStructure([
			{
				name: 'Folder',
				path: '/songs/folder',
				isExpanded: false,
				isLoading: false,
				children: [],
				hasChildren: false,
				containsDtxFiles: true,
				linkedSimFileId: '1'
			}
		]);
		// The real parent clears the cloud prop immediately on a section change.
		render(DetailPane);
		expect(screen.getByText('Linked to workspace')).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: 'Open local song' }));
		expect(get(workspaceStore).activeSection).toBe('library');
		expect(get(workspaceStore).selectedSong?.path).toBe('/songs/folder');
		expect(get(workspaceStore).selectedCloudSimFile).toBeNull();
	});

	it('close button clears the cloud selection', async () => {
		const sim = makeSimFile();
		workspaceStore.selectCloudSimFile(sim);
		render(CloudSongDetail, { simFile: sim });
		await fireEvent.click(screen.getByRole('button', { name: /Close cloud song details/i }));
		expect(get(workspaceStore).selectedCloudSimFile).toBeNull();
		expect(get(workspaceStore).showCloudSongDetails).toBe(false);
	});
});
