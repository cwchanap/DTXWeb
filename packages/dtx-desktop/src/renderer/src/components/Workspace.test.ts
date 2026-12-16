import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/svelte';
import type { SimfileModel } from '@dtx/common';
import type { TreeNode, ShellSection } from '../stores/workspaceStore';

vi.mock('@lucide/svelte');

vi.mock('../stores/workspaceStore', () => {
	let state = {
		path: null as string | null,
		libraryView: { query: '', scrollTop: 0 },
		currentSubWorkspace: null as string | null,
		subWorkspaces: [] as string[],
		treeStructure: [] as TreeNode[],
		isLoading: false,
		error: null as string | null,
		selectedSong: null as TreeNode | null,
		selectedCloudSimFile: null as SimfileModel | null,
		showCloudSongDetails: false,
		showNewSong: false,
		activeSection: 'library' as ShellSection,
		driveCandidates: [] as Array<Record<string, unknown>>,
		driveLoadedSongCount: 0,
		driveRestoreCandidates: [] as Array<Record<string, unknown>>
	};
	const listeners: Array<(s: typeof state) => void> = [];

	return {
		workspaceStore: {
			subscribe: vi.fn((cb: (s: typeof state) => void) => {
				cb(state);
				listeners.push(cb);
				return () => listeners.splice(listeners.indexOf(cb), 1);
			}),
			setState: (newState: Partial<typeof state>) => {
				state = { ...state, ...newState };
				listeners.forEach((cb) => cb(state));
			},
			reset: () => {
				state = {
					path: null,
					libraryView: { query: '', scrollTop: 0 },
					currentSubWorkspace: null,
					subWorkspaces: [],
					treeStructure: [],
					isLoading: false,
					error: null,
					selectedSong: null,
					selectedCloudSimFile: null,
					showCloudSongDetails: false,
					showNewSong: false,
					activeSection: 'library',
					driveCandidates: [],
					driveLoadedSongCount: 0,
					driveRestoreCandidates: []
				};
				listeners.forEach((cb) => cb(state));
			},
			saveLibraryView: vi.fn(),
			showNewSongForm: vi.fn()
		}
	};
});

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
			!!(c.linkedSimfileId ?? c.candidateSimfileId),
		confirmCandidates: vi.fn().mockResolvedValue({ linked: [], failed: [] }),
		confirmRestoreCandidates: vi
			.fn()
			.mockResolvedValue({ linked: [], failed: [], stopped: false }),
		captureGeneration: vi.fn().mockReturnValue(1),
		isGenerationCurrent: vi.fn().mockReturnValue(true)
	}
}));

vi.mock('../services/workspaceService', () => ({
	workspaceService: {
		selectWorkspace: vi.fn(),
		loadSubWorkspaces: vi.fn().mockResolvedValue(undefined),
		loadTreeStructure: vi.fn().mockResolvedValue(undefined),
		clearWorkspace: vi.fn()
	}
}));

vi.mock('./WorkspaceTree.svelte', () => ({ default: vi.fn() }));
vi.mock('./SubWorkspaceItem.svelte', () => ({ default: vi.fn() }));

vi.mock('../stores/bookmarkStore', () => {
	let value: Array<{ path: string; name: string }> = [];
	const listeners: Array<(v: typeof value) => void> = [];
	return {
		bookmarkStore: {
			subscribe: vi.fn((cb: (v: typeof value) => void) => {
				cb(value);
				listeners.push(cb);
				return () => listeners.splice(listeners.indexOf(cb), 1);
			}),
			setValue: (next: typeof value) => {
				value = next;
				listeners.forEach((cb) => cb(value));
			},
			add: vi.fn(),
			remove: vi.fn(),
			rename: vi.fn()
		},
		basename: (p: string) => p.split('/').pop() ?? p
	};
});

vi.mock('./WorkspaceBookmarksMenu.svelte', () => ({ default: vi.fn() }));

import Workspace from './Workspace.svelte';
import { workspaceStore } from '../stores/workspaceStore';

const makeNode = (
	name: string,
	path = `/test/${name}`,
	overrides: Partial<TreeNode> = {}
): TreeNode => ({
	name,
	path,
	isExpanded: false,
	isLoading: false,
	children: [],
	hasChildren: false,
	containsDtxFiles: false,
	songTitle: null,
	linkedSimFileId: null,
	linkedSimFile: null,
	...overrides
});

describe('Workspace – empty state', () => {
	afterEach(() => {
		cleanup();
		vi.mocked(workspaceStore).reset();
	});

	it('does not render a standalone Select Folder button when no workspace path is set', () => {
		// The empty state only shows the WorkspaceBookmarksMenu dropdown; the
		// browse action lives inside that menu's "Browse for folder…" entry.
		render(Workspace);
		expect(
			screen.queryByRole('button', { name: /select workspace folder/i })
		).not.toBeInTheDocument();
	});

	it('does not show New Song or Refresh buttons when no workspace is set', () => {
		render(Workspace);
		expect(screen.queryByRole('button', { name: /create new song/i })).not.toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: /refresh workspace/i })
		).not.toBeInTheDocument();
	});

	it('renders WorkspaceBookmarksMenu in the empty state so bookmarks are accessible', async () => {
		const WorkspaceBookmarksMenu = (await import('./WorkspaceBookmarksMenu.svelte')).default;
		render(Workspace);
		expect(WorkspaceBookmarksMenu).toHaveBeenCalled();
	});
});

describe('Workspace – with workspace path', () => {
	beforeEach(() => {
		vi.mocked(workspaceStore).setState({ path: '/workspace/test' });
	});

	afterEach(() => {
		cleanup();
		vi.mocked(workspaceStore).reset();
	});

	it('shows New Song, Refresh and Clear buttons when workspace is set', () => {
		render(Workspace);
		expect(screen.getByRole('button', { name: /create new song/i })).toBeInTheDocument();
		expect(screen.getByRole('button', { name: /refresh workspace/i })).toBeInTheDocument();
		expect(screen.getByRole('button', { name: /clear workspace/i })).toBeInTheDocument();
	});

	it('shows search input when workspace is set', () => {
		render(Workspace);
		expect(screen.getByPlaceholderText(/search songs and folders/i)).toBeInTheDocument();
	});

	it('shows clear search button when search query is non-empty', async () => {
		render(Workspace);
		const input = screen.getByPlaceholderText(/search songs and folders/i);
		await fireEvent.input(input, { target: { value: 'test query' } });
		expect(screen.getByRole('button', { name: /clear search/i })).toBeInTheDocument();
	});

	it('scrolls the selected row into view after restoring the saved scroll offset', async () => {
		const song = makeNode('SongA', '/ws/SongA', { containsDtxFiles: true });
		vi.mocked(workspaceStore).setState({
			path: '/workspace/test',
			treeStructure: [song],
			selectedSong: song,
			libraryView: { query: '', scrollTop: 120 }
		});
		render(Workspace);
		const contents = screen.getByRole('region', { name: 'Library contents' });
		const row = document.createElement('button');
		row.dataset.songPath = '/ws/SongA';
		const scrollIntoView = vi.fn();
		Object.defineProperty(row, 'scrollIntoView', { value: scrollIntoView });
		contents.append(row);

		// A library-view change re-runs the restore effect (as on a reveal remount).
		vi.mocked(workspaceStore).setState({ libraryView: { query: '', scrollTop: 0 } });

		await waitFor(() => expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' }));
	});

	it('hides clear search button when search is empty', () => {
		render(Workspace);
		expect(screen.queryByRole('button', { name: /clear search/i })).not.toBeInTheDocument();
	});
});

describe('Workspace – loading state', () => {
	afterEach(() => {
		cleanup();
		vi.mocked(workspaceStore).reset();
	});

	it('shows loading indicator when isLoading is true', () => {
		vi.mocked(workspaceStore).setState({ path: '/workspace/test', isLoading: true });
		render(Workspace);
		expect(screen.getByText(/loading workspace/i)).toBeInTheDocument();
	});
});

describe('Workspace – error state', () => {
	afterEach(() => {
		cleanup();
		vi.mocked(workspaceStore).reset();
	});

	it('shows error message and Try Again button when error is set', () => {
		vi.mocked(workspaceStore).setState({
			path: '/workspace/test',
			error: 'Failed to load workspace'
		});
		render(Workspace);
		expect(screen.getByText('Failed to load workspace')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: /try again/i })).toBeInTheDocument();
	});
});

describe('Workspace – filterTreeNodes (via search)', () => {
	const leafNode = makeNode('SongA', '/ws/SongA', { containsDtxFiles: true });
	const noMatchNode = makeNode('SongB', '/ws/SongB');
	const parentNode = makeNode('ParentFolder', '/ws/Parent', {
		children: [
			makeNode('ChildMatch', '/ws/Parent/Child'),
			makeNode('ChildNoMatch', '/ws/Parent/NoChild')
		]
	});

	beforeEach(() => {
		vi.mocked(workspaceStore).setState({
			path: '/workspace/test',
			treeStructure: [leafNode, noMatchNode, parentNode]
		});
	});

	afterEach(() => {
		cleanup();
		vi.mocked(workspaceStore).reset();
	});

	it('shows "No folders found" when tree structure is empty with no search', () => {
		vi.mocked(workspaceStore).setState({ path: '/workspace/test', treeStructure: [] });
		render(Workspace);
		expect(screen.getByText('No folders found')).toBeInTheDocument();
	});

	it('shows "No results found" message when search matches nothing', async () => {
		render(Workspace);
		const input = screen.getByPlaceholderText(/search songs and folders/i);
		await fireEvent.input(input, { target: { value: 'xyznonexistent' } });
		expect(screen.getByText(/no results found for/i)).toBeInTheDocument();
	});

	it('clears the search field when clear button is clicked', async () => {
		render(Workspace);
		const input = screen.getByPlaceholderText(/search songs and folders/i) as HTMLInputElement;
		await fireEvent.input(input, { target: { value: 'SongA' } });
		const clearBtn = screen.getByRole('button', { name: /clear search/i });
		await fireEvent.click(clearBtn);
		expect(input.value).toBe('');
	});
});

describe('Workspace – button interactions', () => {
	afterEach(() => {
		cleanup();
		vi.mocked(workspaceStore).reset();
	});

	it('calls workspaceStore.showNewSongForm when New Song is clicked', async () => {
		vi.mocked(workspaceStore).setState({ path: '/workspace/test' });
		render(Workspace);
		await fireEvent.click(screen.getByRole('button', { name: /create new song/i }));
		expect(workspaceStore.showNewSongForm).toHaveBeenCalledOnce();
	});

	it('calls workspaceService.clearWorkspace when Clear button is clicked', async () => {
		const { workspaceService } = await import('../services/workspaceService');
		vi.mocked(workspaceStore).setState({ path: '/workspace/test' });
		render(Workspace);
		await fireEvent.click(screen.getByRole('button', { name: /clear workspace/i }));
		expect(workspaceService.clearWorkspace).toHaveBeenCalledOnce();
	});

	it('calls workspaceService.loadSubWorkspaces and loadTreeStructure when Refresh is clicked', async () => {
		const { workspaceService } = await import('../services/workspaceService');
		vi.mocked(workspaceStore).setState({ path: '/workspace/test' });
		render(Workspace);
		await fireEvent.click(screen.getByRole('button', { name: /refresh workspace/i }));
		expect(workspaceService.loadSubWorkspaces).toHaveBeenCalled();
		expect(workspaceService.loadTreeStructure).toHaveBeenCalled();
	});
});

describe('Workspace – sub-workspaces section', () => {
	afterEach(() => {
		cleanup();
		vi.mocked(workspaceStore).reset();
	});

	it('renders sub-workspaces when subWorkspaces are present', () => {
		vi.mocked(workspaceStore).setState({
			path: '/workspace/test',
			subWorkspaces: ['DTXFiles.Rock', 'DTXFiles.Pop'],
			treeStructure: [makeNode('SongA', '/ws/SongA', { containsDtxFiles: true })]
		});
		render(Workspace);
		// SubWorkspaceItem is mocked but tree has nodes so "No folders found" should be absent
		expect(screen.queryByText('No folders found')).not.toBeInTheDocument();
	});

	it('shows tree structure with currentSubWorkspace label', () => {
		vi.mocked(workspaceStore).setState({
			path: '/workspace/test',
			currentSubWorkspace: 'DTXFiles.Rock',
			treeStructure: [makeNode('SongA', '/ws/SongA', { containsDtxFiles: true })]
		});
		render(Workspace);
		expect(screen.getByText(/Tree: Rock/i)).toBeInTheDocument();
	});

	it('shows "Workspace Tree" label when no subWorkspace is active', () => {
		vi.mocked(workspaceStore).setState({
			path: '/workspace/test',
			treeStructure: [makeNode('SongA', '/ws/SongA', { containsDtxFiles: true })]
		});
		render(Workspace);
		expect(screen.getByText('Workspace Tree')).toBeInTheDocument();
	});

	it('shows "Showing contents of selected sub-workspace" when subWorkspace is active', () => {
		vi.mocked(workspaceStore).setState({
			path: '/workspace/test',
			currentSubWorkspace: 'DTXFiles.Rock',
			treeStructure: [makeNode('SongA', '/ws/SongA')]
		});
		render(Workspace);
		expect(screen.getByText(/Showing contents of selected sub-workspace/i)).toBeInTheDocument();
	});

	it('shows "Showing all folders in workspace" when no subWorkspace is active', () => {
		vi.mocked(workspaceStore).setState({
			path: '/workspace/test',
			treeStructure: [makeNode('SongA', '/ws/SongA')]
		});
		render(Workspace);
		expect(screen.getByText(/Showing all folders in workspace/i)).toBeInTheDocument();
	});

	it('renders WorkspaceBookmarksMenu in place of the legacy Change folder link when a path is set', async () => {
		const WorkspaceBookmarksMenu = (await import('./WorkspaceBookmarksMenu.svelte')).default;

		(workspaceStore as any).setState({ path: '/test/workspace' });
		render(Workspace);

		expect(screen.queryByRole('link', { name: /change folder/i })).toBeNull();
		expect(WorkspaceBookmarksMenu).toHaveBeenCalled();
	});
});

describe('Workspace – filterTreeNodes edge cases', () => {
	const makeFullNode = (
		name: string,
		path = `/ws/${name}`,
		overrides: Partial<TreeNode> = {}
	): TreeNode => makeNode(name, path, overrides);

	afterEach(() => {
		cleanup();
		vi.mocked(workspaceStore).reset();
	});

	it('shows matching nodes when search term matches song title', async () => {
		const song = makeFullNode('FolderName', '/ws/FolderName', {
			songTitle: 'My Unique Song Title',
			containsDtxFiles: true
		});
		vi.mocked(workspaceStore).setState({
			path: '/workspace/test',
			treeStructure: [song]
		});
		render(Workspace);
		const input = screen.getByPlaceholderText(/search songs and folders/i);
		await fireEvent.input(input, { target: { value: 'Unique Song' } });
		expect(screen.queryByText(/no results found/i)).not.toBeInTheDocument();
	});

	it('includes parent nodes in results when a child name matches the search', async () => {
		const childMatch = makeFullNode('ChildMatch', '/ws/Parent/ChildMatch');
		const parent = makeFullNode('ParentFolder', '/ws/Parent', {
			children: [childMatch],
			hasChildren: true
		});
		vi.mocked(workspaceStore).setState({
			path: '/workspace/test',
			treeStructure: [parent]
		});
		render(Workspace);
		const input = screen.getByPlaceholderText(/search songs and folders/i);
		await fireEvent.input(input, { target: { value: 'ChildMatch' } });
		// The tree is rendered but WorkspaceTree is mocked – just check no error
		expect(screen.queryByText(/no results found/i)).not.toBeInTheDocument();
	});

	it('filters out nodes that do not match', async () => {
		const noMatch = makeFullNode('ZZZNoMatch', '/ws/ZZZNoMatch');
		vi.mocked(workspaceStore).setState({
			path: '/workspace/test',
			treeStructure: [noMatch]
		});
		render(Workspace);
		const input = screen.getByPlaceholderText(/search songs and folders/i);
		await fireEvent.input(input, { target: { value: 'ChildMatch' } });
		expect(screen.getByText(/no results found for "ChildMatch"/i)).toBeInTheDocument();
	});
});

describe('Workspace – Drive backup batch banner', () => {
	it('gates Link all behind the preview and only offers paths in the current tree', async () => {
		const { linkingService } = await import('../services/linkingService');
		const song = {
			name: 'SongA',
			path: '/ws/SongA',
			isExpanded: false,
			isLoading: false,
			children: [],
			hasChildren: false,
			containsDtxFiles: true,
			songTitle: null,
			linkedSimFileId: null,
			linkedSimFile: null
		};
		vi.mocked(workspaceStore).setState({
			path: '/ws',
			treeStructure: [song],
			driveLoadedSongCount: 5,
			driveCandidates: [
				{
					path: '/ws/SongA',
					name: 'SongA',
					status: 'UNIQUE',
					folderId: 'folder-1',
					folderName: 'SongA',
					linkedSimfileId: 'sim-1',
					candidates: [],
					candidateSimfileId: null,
					conflictSimfileId: null
				},
				{
					path: '/ws/SongB',
					name: 'SongB',
					status: 'AMBIGUOUS',
					folderId: null,
					folderName: null,
					linkedSimfileId: null,
					candidates: [],
					candidateSimfileId: null,
					conflictSimfileId: null
				},
				{
					// Stale candidate from a previous view: path absent from the
					// current tree, must never be offered or confirmed here.
					path: '/ws/Ghost',
					name: 'Ghost',
					status: 'UNIQUE',
					folderId: 'folder-ghost',
					folderName: 'Ghost',
					linkedSimfileId: 'sim-ghost',
					candidates: [],
					candidateSimfileId: null,
					conflictSimfileId: null
				}
			]
		});
		render(Workspace);
		// Banner counts only the confirmable exact match in the current tree,
		// labelled against loaded songs (5), not a whole-library claim.
		expect(screen.getByText(/1.*5.*loaded/i)).toBeInTheDocument();
		// No writes possible before reviewing the preview.
		expect(screen.queryByRole('button', { name: /Link all/i })).not.toBeInTheDocument();
		expect(linkingService.confirmCandidates).not.toHaveBeenCalled();
		await fireEvent.click(screen.getByRole('button', { name: /Review/i }));
		expect(screen.queryByText(/Ghost/)).not.toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: /Link all/i }));
		expect(linkingService.confirmCandidates).toHaveBeenCalledWith(
			[expect.objectContaining({ path: '/ws/SongA' })],
			expect.any(Function)
		);
	});

	it('offers batch confirmation for a device-only link whose folder has no server association yet', async () => {
		const { linkingService } = await import('../services/linkingService');
		const song = {
			name: 'SongA',
			path: '/ws/SongA',
			isExpanded: false,
			isLoading: false,
			children: [],
			hasChildren: false,
			containsDtxFiles: true,
			songTitle: null,
			// Durable device/catalog link, but no server Drive association:
			// discovery surfaces the id as candidateSimfileId only.
			linkedSimFileId: 'sim-1',
			linkedSimFile: null
		};
		vi.mocked(workspaceStore).setState({
			path: '/ws',
			treeStructure: [song],
			driveLoadedSongCount: 5,
			driveCandidates: [
				{
					path: '/ws/SongA',
					name: 'SongA',
					status: 'UNIQUE',
					folderId: 'folder-1',
					folderName: 'SongA',
					linkedSimfileId: null,
					candidates: [],
					candidateSimfileId: 'sim-1',
					conflictSimfileId: null
				}
			]
		});
		render(Workspace);
		expect(screen.getByText(/1.*5.*loaded/i)).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: /Review/i }));
		await fireEvent.click(screen.getByRole('button', { name: /Link all/i }));
		expect(linkingService.confirmCandidates).toHaveBeenCalledWith(
			[expect.objectContaining({ path: '/ws/SongA', candidateSimfileId: 'sim-1' })],
			expect.any(Function)
		);
	});

	it('excludes a stale batch candidate whose target disagrees with the tree device link', async () => {
		const { linkingService } = await import('../services/linkingService');
		const songA = {
			name: 'SongA',
			path: '/ws/SongA',
			isExpanded: false,
			isLoading: false,
			children: [],
			hasChildren: false,
			containsDtxFiles: true,
			songTitle: null,
			linkedSimFileId: 'sim-manual',
			linkedSimFile: null
		};
		const songB = {
			...songA,
			name: 'SongB',
			path: '/ws/SongB',
			linkedSimFileId: 'sim-valid'
		};
		vi.mocked(workspaceStore).setState({
			path: '/ws',
			treeStructure: [songA, songB],
			driveLoadedSongCount: 2,
			driveCandidates: [
				{
					path: '/ws/SongA',
					name: 'SongA',
					status: 'UNIQUE',
					folderId: 'folder-a',
					folderName: 'SongA',
					linkedSimfileId: null,
					candidates: [],
					candidateSimfileId: 'sim-stale',
					conflictSimfileId: null
				},
				{
					path: '/ws/SongB',
					name: 'SongB',
					status: 'UNIQUE',
					folderId: 'folder-b',
					folderName: 'SongB',
					linkedSimfileId: null,
					candidates: [],
					candidateSimfileId: 'sim-valid',
					conflictSimfileId: null
				}
			]
		});
		render(Workspace);
		expect(screen.getByText(/1.*2.*loaded/i)).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: /Review/i }));
		await fireEvent.click(screen.getByRole('button', { name: /Link all/i }));
		expect(linkingService.confirmCandidates).toHaveBeenCalledWith(
			[expect.objectContaining({ path: '/ws/SongB' })],
			expect.any(Function)
		);
	});

	it('restore step previews validated candidates and confirms only on explicit action', async () => {
		const { linkingService } = await import('../services/linkingService');
		const song = {
			name: 'SongA',
			path: '/ws/SongA',
			isExpanded: false,
			isLoading: false,
			children: [],
			hasChildren: false,
			containsDtxFiles: true,
			songTitle: null,
			linkedSimFileId: null,
			linkedSimFile: null
		};
		vi.mocked(workspaceStore).setState({
			path: '/ws',
			treeStructure: [song],
			driveCandidates: [],
			driveRestoreCandidates: [
				{
					path: '/ws/SongA',
					name: 'SongA',
					simfileId: 'sim-1',
					folderId: 'folder-1',
					folderName: 'SongA'
				},
				{
					// Stale offer from a previous view: not in the loaded tree.
					path: '/ws/Ghost',
					name: 'Ghost',
					simfileId: 'sim-ghost',
					folderId: 'folder-ghost',
					folderName: 'Ghost'
				}
			]
		});
		render(Workspace);

		expect(screen.getByText(/Restore 1 previously linked songs/i)).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: /Restore links/i })).not.toBeInTheDocument();
		expect(linkingService.confirmRestoreCandidates).not.toHaveBeenCalled();

		await fireEvent.click(screen.getByRole('button', { name: /Review/i }));
		expect(screen.queryByText(/Ghost/)).not.toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: /Restore links/i }));
		expect(linkingService.confirmRestoreCandidates).toHaveBeenCalledWith(
			[expect.objectContaining({ path: '/ws/SongA', simfileId: 'sim-1' })],
			expect.any(Function)
		);
	});

	it('shows restore failures when no batch candidates exist (consent gate off)', async () => {
		const { linkingService } = await import('../services/linkingService');
		vi.mocked(linkingService.confirmRestoreCandidates).mockResolvedValueOnce({
			linked: [],
			failed: ['/ws/SongA'],
			stopped: false
		});
		const song = {
			name: 'SongA',
			path: '/ws/SongA',
			isExpanded: false,
			isLoading: false,
			children: [],
			hasChildren: false,
			containsDtxFiles: true,
			songTitle: null,
			linkedSimFileId: null,
			linkedSimFile: null
		};
		vi.mocked(workspaceStore).setState({
			path: '/ws',
			treeStructure: [song],
			driveCandidates: [],
			driveRestoreCandidates: [
				{
					path: '/ws/SongA',
					name: 'SongA',
					simfileId: 'sim-1',
					folderId: 'folder-1',
					folderName: 'SongA'
				}
			]
		});
		render(Workspace);

		await fireEvent.click(screen.getByRole('button', { name: /Review/i }));
		await fireEvent.click(screen.getByRole('button', { name: /Restore links/i }));

		// With no batch candidates the error must still render (it used to
		// live inside the batch-only block and restore failures were silent).
		expect(await screen.findByText(/restore\(s\) failed/i)).toBeInTheDocument();
	});
});
