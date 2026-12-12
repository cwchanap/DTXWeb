import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import { workspaceStore, type TreeNode } from '../stores/workspaceStore';
import { workspaceService } from '../services/workspaceService';
import Workspace from './Workspace.svelte';

vi.mock('@lucide/svelte');
vi.mock('./WorkspaceBookmarksMenu.svelte', () => ({ default: vi.fn() }));
// Workspace.svelte calls these in $deriveds at render; stub them faithfully
// (same semantics as Workspace.test.ts) so navigation assertions run for real.
vi.mock('../services/linkingService', () => ({
	linkingService: {
		collectLoadedSongNodes: (nodes: TreeNode[]): TreeNode[] => {
			const out: TreeNode[] = [];
			const walk = (list: TreeNode[]) =>
				list.forEach((n) => {
					if (n.containsDtxFiles) out.push(n);
					walk(n.children ?? []);
				});
			walk(nodes);
			return out;
		},
		isBatchConfirmable: (c: {
			status: string;
			conflictSimfileId: string | null;
			folderId: string | null;
			linkedSimfileId: string | null;
			candidateSimfileId: string | null;
		}) =>
			c.status === 'UNIQUE' &&
			c.conflictSimfileId === null &&
			!!c.folderId &&
			!!(c.linkedSimfileId ?? c.candidateSimfileId)
	}
}));
vi.mock('../services/workspaceService', () => ({
	workspaceService: {
		loadTreeStructure: vi.fn(),
		loadSubWorkspaces: vi.fn(),
		selectSong: vi.fn()
	}
}));

const song = {
	path: '/library/001',
	name: '001',
	songTitle: 'After Hours',
	containsDtxFiles: true,
	isLoading: false,
	isExpanded: false,
	hasChildren: false,
	children: []
};

describe('Library navigation', () => {
	beforeEach(() => {
		workspaceStore.reset();
		workspaceStore.setPath('/library');
		workspaceStore.setTreeStructure([
			song,
			{ ...song, name: '002', path: '/library/002', songTitle: 'Daybreak' }
		]);
		vi.clearAllMocks();
	});
	afterEach(cleanup);

	it('returns to the filtered list and its scroll position without scanning again', async () => {
		const view = render(Workspace);
		const input = screen.getByPlaceholderText(/search songs/i);
		await fireEvent.input(input, { target: { value: '  hours ' } });
		expect(screen.getByText('After Hours')).toBeInTheDocument();
		expect(screen.queryByText('Daybreak')).toBeNull();
		const list = screen.getByRole('region', { name: 'Library contents' });
		list.scrollTop = 72;
		await fireEvent.scroll(list);
		view.unmount();
		render(Workspace);
		expect(screen.getByPlaceholderText(/search songs/i)).toHaveValue('  hours ');
		expect(screen.getByRole('region', { name: 'Library contents' }).scrollTop).toBe(72);
		expect(workspaceService.loadTreeStructure).not.toHaveBeenCalled();
		expect(workspaceService.loadSubWorkspaces).not.toHaveBeenCalled();
	});

	it('clears the filter when the workspace changes', async () => {
		render(Workspace);
		await fireEvent.input(screen.getByPlaceholderText(/search songs/i), {
			target: { value: 'hours' }
		});
		workspaceStore.setPath('/other');
		await tick();
		expect(screen.getByPlaceholderText(/search songs/i)).toHaveValue('');
	});

	it('lets Escape clear the search and marks the selected song', async () => {
		render(Workspace);
		workspaceStore.selectSong(song);
		const input = screen.getByPlaceholderText(/search songs/i);
		await fireEvent.input(input, { target: { value: 'hours' } });
		await fireEvent.keyDown(input, { key: 'Escape' });
		expect(input).toHaveValue('');
		expect(screen.getByRole('button', { name: /After Hours/ })).toHaveAttribute(
			'aria-current',
			'true'
		);
		expect(screen.getByText('Daybreak')).toBeInTheDocument();
	});
});
