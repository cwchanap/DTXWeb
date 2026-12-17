import { describe, it, expect, beforeEach, vi } from 'vitest';
import { get } from 'svelte/store';
import type { SimfileModel } from '@dtx/common';
import type { TreeNode } from './workspaceStore';

// Mock linkageCacheService before importing workspaceStore
vi.mock('../services/linkageCacheService', () => ({
	linkageCacheService: {
		getLinkage: vi.fn().mockReturnValue(null),
		saveLinkage: vi.fn(),
		removeLinkage: vi.fn(),
		clearCache: vi.fn()
	}
}));

const { workspaceStore } = await import('./workspaceStore');
const { linkageCacheService } = await import('../services/linkageCacheService');

const makeSimFile = (id: number): SimfileModel => ({
	id,
	title: `Song ${id}`,
	artist: 'Artist',
	bpm: 120,
	previewUrl: null,
	downloadUrl: null,
	isPublished: false,
	displayId: null,
	publishDate: '2024-01-01',
	videoPreviewUrl: null,
	createdAt: '2024-01-01T00:00:00Z',
	updatedAt: '2024-01-01T00:00:00Z',
	userId: 'test-user',
	googleDriveFileId: null,
	dtxFiles: []
});

const makeTreeNode = (name: string, path: string, children = []) => ({
	name,
	path,
	isExpanded: false,
	isLoading: false,
	children,
	hasChildren: false
});

describe('workspaceStore', () => {
	beforeEach(() => {
		window.localStorage.clear();
		vi.clearAllMocks();
		(linkageCacheService.getLinkage as ReturnType<typeof vi.fn>).mockReturnValue(null);
		workspaceStore.reset();
	});

	it('does not hydrate a workspace path from renderer localStorage during import', async () => {
		window.localStorage.setItem('workspace_path', JSON.stringify('/spoofed/path'));
		vi.resetModules();

		const { workspaceStore: importedStore } = await import('./workspaceStore');

		expect(get(importedStore).path).toBeNull();
		expect(window.localStorage.getItem).not.toHaveBeenCalledWith('workspace_path');
	});

	it('should initialize with default state', () => {
		const state = get(workspaceStore);
		expect(state.path).toBeNull();
		expect(state.rootId).toBeNull();
		expect(state.currentSubWorkspace).toBeNull();
		expect(state.subWorkspaces).toEqual([]);
		expect(state.treeStructure).toEqual([]);
		expect(state.isLoading).toBe(false);
		expect(state.error).toBeNull();
		expect(state.selectedSong).toBeNull();
		expect(state.showNewSong).toBe(false);
	});

	describe('setPath', () => {
		it('should set the workspace path', () => {
			workspaceStore.setPath('/workspace/path');

			const state = get(workspaceStore);
			expect(state.path).toBe('/workspace/path');
			expect(state.error).toBeNull();
		});

		it('keeps the path in memory without persisting it to localStorage', () => {
			workspaceStore.setPath('/workspace/path');

			expect(window.localStorage.setItem).not.toHaveBeenCalled();
		});

		it('replaces the display path with native hydrated state', () => {
			workspaceStore.setPath('/stale/display/path');

			workspaceStore.hydratePath('/native/canonical/path');

			expect(get(workspaceStore).path).toBe('/native/canonical/path');
		});

		it('resets rootId to null on setPath (caller must re-hydrate from native)', () => {
			workspaceStore.hydrateRootId('bm-1');
			workspaceStore.setPath('/new/path');

			expect(get(workspaceStore).rootId).toBeNull();
		});
	});

	describe('hydrateRootId', () => {
		it('sets the native bookmark id of the current root', () => {
			workspaceStore.hydrateRootId('bm-42');

			expect(get(workspaceStore).rootId).toBe('bm-42');
		});

		it('clears rootId when passed null', () => {
			workspaceStore.hydrateRootId('bm-42');
			workspaceStore.hydrateRootId(null);

			expect(get(workspaceStore).rootId).toBeNull();
		});
	});

	describe('setCurrentSubWorkspace', () => {
		it('should set the current sub-workspace', () => {
			workspaceStore.setCurrentSubWorkspace('DTXFiles.SubWorkspace');

			expect(get(workspaceStore).currentSubWorkspace).toBe('DTXFiles.SubWorkspace');
		});

		it('should allow setting to null', () => {
			workspaceStore.setCurrentSubWorkspace('DTXFiles.SubWorkspace');
			workspaceStore.setCurrentSubWorkspace(null);

			expect(get(workspaceStore).currentSubWorkspace).toBeNull();
		});
	});

	describe('setSubWorkspaces', () => {
		it('should set the list of sub-workspaces', () => {
			const subWorkspaces = ['DTXFiles.A', 'DTXFiles.B'];
			workspaceStore.setSubWorkspaces(subWorkspaces);

			const state = get(workspaceStore);
			expect(state.subWorkspaces).toEqual(subWorkspaces);
			expect(state.error).toBeNull();
		});
	});

	describe('setTreeStructure', () => {
		it('should set the tree structure', () => {
			const nodes = [makeTreeNode('Song1', '/path/Song1')];
			workspaceStore.setTreeStructure(nodes);

			const state = get(workspaceStore);
			expect(state.treeStructure).toHaveLength(1);
			expect(state.treeStructure[0].name).toBe('Song1');
		});

		it('does not hydrate identity from the v2 cache (candidates only)', () => {
			const simFile = makeSimFile(1);
			(linkageCacheService.getLinkage as ReturnType<typeof vi.fn>).mockImplementation(
				(path: string) => {
					if (path === '/path/Song1') {
						return { linkedSimFileId: '1', cloudSongData: simFile };
					}
					return null;
				}
			);

			const nodes = [makeTreeNode('Song1', '/path/Song1')];
			workspaceStore.setTreeStructure(nodes);

			const state = get(workspaceStore);
			expect(state.treeStructure[0].linkedSimFileId).toBeUndefined();
			expect(state.treeStructure[0].linkedSimFile).toBeUndefined();
		});

		it('applySongLinkIds applies device/server ids recursively with models', () => {
			const simFile = makeSimFile(2);
			const childNode = makeTreeNode('Child', '/path/Parent/Child');
			const parentNode = { ...makeTreeNode('Parent', '/path/Parent'), children: [childNode] };
			workspaceStore.setTreeStructure([parentNode]);

			workspaceStore.applySongLinkIds(
				{ '/path/Parent/Child': '2' },
				new Map([['2', simFile]])
			);

			const state = get(workspaceStore);
			expect(state.treeStructure[0].children[0].linkedSimFileId).toBe('2');
			expect(state.treeStructure[0].children[0].linkedSimFile).toEqual(simFile);
		});

		it('should not apply linkage when no cache exists', () => {
			(linkageCacheService.getLinkage as ReturnType<typeof vi.fn>).mockReturnValue(null);

			const nodes = [makeTreeNode('Song1', '/path/Song1')];
			workspaceStore.setTreeStructure(nodes);

			const state = get(workspaceStore);
			expect(state.treeStructure[0].linkedSimFileId).toBeUndefined();
		});
	});

	describe('updateTreeNode', () => {
		it('should update a node in the tree structure', () => {
			workspaceStore.setTreeStructure([makeTreeNode('Song1', '/path/Song1')]);

			workspaceStore.updateTreeNode('/path/Song1', { isExpanded: true });

			const state = get(workspaceStore);
			expect(state.treeStructure[0].isExpanded).toBe(true);
		});

		it('should update nested nodes recursively', () => {
			const childNode = makeTreeNode('Child', '/path/Parent/Child');
			const parentNode = { ...makeTreeNode('Parent', '/path/Parent'), children: [childNode] };
			workspaceStore.setTreeStructure([parentNode]);

			workspaceStore.updateTreeNode('/path/Parent/Child', { isExpanded: true });

			const state = get(workspaceStore);
			expect(state.treeStructure[0].children[0].isExpanded).toBe(true);
		});

		it('should not affect other nodes', () => {
			workspaceStore.setTreeStructure([
				makeTreeNode('Song1', '/path/Song1'),
				makeTreeNode('Song2', '/path/Song2')
			]);

			workspaceStore.updateTreeNode('/path/Song1', { isLoading: true });

			const state = get(workspaceStore);
			expect(state.treeStructure[0].isLoading).toBe(true);
			expect(state.treeStructure[1].isLoading).toBe(false);
		});
	});

	describe('setLinkedSimFileModel', () => {
		it('updates the matching nested node and selected song together', () => {
			const model = makeSimFile(7);
			const child = {
				...makeTreeNode('Child', '/path/Parent/Child'),
				linkedSimFileId: '7',
				linkedSimFile: null
			} as TreeNode;
			const parent = {
				...makeTreeNode('Parent', '/path/Parent'),
				children: [child]
			} as TreeNode;
			workspaceStore.setTreeStructure([parent]);
			workspaceStore.selectSong({ ...child });

			workspaceStore.setLinkedSimFileModel('/path/Parent/Child', '7', model);

			const state = get(workspaceStore);
			expect(state.treeStructure[0].children[0].linkedSimFile).toEqual(model);
			expect(state.selectedSong?.linkedSimFile).toEqual(model);
		});

		it('ignores a stale model for a different path or id', () => {
			const current = makeSimFile(9);
			const node = {
				...makeTreeNode('Song', '/path/Song'),
				linkedSimFileId: '9',
				linkedSimFile: current
			} as TreeNode;
			workspaceStore.setTreeStructure([node]);
			workspaceStore.selectSong({ ...node });

			workspaceStore.setLinkedSimFileModel('/path/Song', '7', makeSimFile(7));

			const state = get(workspaceStore);
			expect(state.treeStructure[0].linkedSimFile).toEqual(current);
			expect(state.selectedSong?.linkedSimFile).toEqual(current);
		});
	});

	describe('setLoading', () => {
		it('should set loading state', () => {
			workspaceStore.setLoading(true);
			expect(get(workspaceStore).isLoading).toBe(true);

			workspaceStore.setLoading(false);
			expect(get(workspaceStore).isLoading).toBe(false);
		});
	});

	describe('setError', () => {
		it('should set error message', () => {
			workspaceStore.setError('Failed to load workspace');
			expect(get(workspaceStore).error).toBe('Failed to load workspace');
		});
	});

	describe('clearWorkspace', () => {
		it('should reset workspace-related state', () => {
			workspaceStore.setPath('/workspace');
			workspaceStore.setSubWorkspaces(['DTXFiles.A']);
			workspaceStore.setTreeStructure([makeTreeNode('Song1', '/path')]);
			workspaceStore.selectSong(makeTreeNode('Song1', '/path'));

			workspaceStore.clearWorkspace();

			const state = get(workspaceStore);
			expect(state.path).toBeNull();
			expect(state.currentSubWorkspace).toBeNull();
			expect(state.subWorkspaces).toEqual([]);
			expect(state.treeStructure).toEqual([]);
			expect(state.selectedSong).toBeNull();
			expect(state.error).toBeNull();
		});

		it('removes a stale legacy key as cleanup without establishing trust', () => {
			window.localStorage.setItem('workspace_path', JSON.stringify('/spoofed/path'));
			workspaceStore.clearWorkspace();
			expect(window.localStorage.removeItem).toHaveBeenCalledWith('workspace_path');
			expect(get(workspaceStore).path).toBeNull();
		});

		it('preserves the v2 candidate cache and clears drive candidates', () => {
			workspaceStore.setDriveCandidates(
				[
					{
						path: '/path/Song1',
						name: 'Song1',
						status: 'UNIQUE',
						folderId: 'folder-1',
						folderName: 'Song1',
						linkedSimfileId: '1',
						candidates: [],
						candidateSimfileId: null,
						conflictSimfileId: null
					}
				],
				3
			);
			workspaceStore.clearWorkspace();
			expect(linkageCacheService.clearCache).not.toHaveBeenCalled();
			expect(get(workspaceStore).driveCandidates).toEqual([]);
			expect(get(workspaceStore).driveLoadedSongCount).toBe(0);
		});
	});

	describe('revealSong', () => {
		it('expands ancestors and clears a nonmatching filter without selecting the song', () => {
			const child = makeTreeNode('Daybreak', '/workspace/Parent/Daybreak') as TreeNode;
			const parent = {
				...makeTreeNode('Parent', '/workspace/Parent'),
				children: [child],
				hasChildren: true
			} as TreeNode;
			workspaceStore.setTreeStructure([parent]);
			workspaceStore.saveLibraryView({ query: 'hours', scrollTop: 125 });
			workspaceStore.showNewSongForm();

			workspaceStore.revealSong(child);

			const state = get(workspaceStore);
			expect(state.treeStructure[0].isExpanded).toBe(true);
			expect(state.libraryView).toEqual({ query: '', scrollTop: 0 });
			expect(state.selectedSong).toBeNull();
			expect(state.showNewSong).toBe(false);
			expect(state.activeSection).toBe('library');
		});

		it('keeps a filter that already matches the revealed song', () => {
			const song = makeTreeNode('Daybreak', '/workspace/Daybreak') as TreeNode;
			workspaceStore.saveLibraryView({ query: 'day', scrollTop: 125 });

			workspaceStore.revealSong(song);

			expect(get(workspaceStore).libraryView).toEqual({ query: 'day', scrollTop: 125 });
		});
	});

	describe('selectSong', () => {
		it('should set the selected song', () => {
			const song = makeTreeNode('My Song', '/path/My Song');
			workspaceStore.selectSong(song);

			const state = get(workspaceStore);
			expect(state.selectedSong).toEqual(song);
			expect(state.showNewSong).toBe(false);
		});
	});

	describe('closeSongDetails', () => {
		it('should clear the selected song', () => {
			workspaceStore.selectSong(makeTreeNode('My Song', '/path'));
			workspaceStore.closeSongDetails();

			const state = get(workspaceStore);
			expect(state.selectedSong).toBeNull();
		});
	});

	describe('selectCloudSimFile', () => {
		it('should set the selected cloud simfile and show its details', () => {
			const sim = makeSimFile(7);
			workspaceStore.selectCloudSimFile(sim);

			const state = get(workspaceStore);
			expect(state.selectedCloudSimFile).toEqual(sim);
			expect(state.showCloudSongDetails).toBe(true);
		});

		it('should clear the local song selection (mutually exclusive)', () => {
			workspaceStore.selectSong(makeTreeNode('Local', '/local'));
			workspaceStore.selectCloudSimFile(makeSimFile(7));

			const state = get(workspaceStore);
			expect(state.selectedSong).toBeNull();
			expect(state.selectedCloudSimFile).not.toBeNull();
		});

		it('selectSong should clear the cloud selection (mutually exclusive)', () => {
			workspaceStore.selectCloudSimFile(makeSimFile(7));
			workspaceStore.selectSong(makeTreeNode('Local', '/local'));

			const state = get(workspaceStore);
			expect(state.selectedCloudSimFile).toBeNull();
			expect(state.showCloudSongDetails).toBe(false);
			expect(state.selectedSong).not.toBeNull();
		});
	});

	describe('closeCloudSongDetails', () => {
		it('should clear the selected cloud simfile and hide its details', () => {
			workspaceStore.selectCloudSimFile(makeSimFile(7));
			workspaceStore.closeCloudSongDetails();

			const state = get(workspaceStore);
			expect(state.selectedCloudSimFile).toBeNull();
			expect(state.showCloudSongDetails).toBe(false);
		});
	});

	describe('showNewSongForm', () => {
		it('should show new song form and hide other panels', () => {
			workspaceStore.selectSong(makeTreeNode('My Song', '/path'));
			workspaceStore.showNewSongForm();

			const state = get(workspaceStore);
			expect(state.showNewSong).toBe(true);
			expect(state.selectedSong).toBeNull();
			// The form must land in the library section: AppShell renders
			// Settings/Templates before it checks showNewSong, so the flag alone
			// would be invisible from those sections.
			expect(state.activeSection).toBe('library');
		});

		it('switches to library when opened from a non-list section', () => {
			// Simulate running the New Song command while on Settings/Templates,
			// where the form would otherwise never render.
			workspaceStore.setActiveSection('settings');
			workspaceStore.setActiveSection('templates');
			workspaceStore.showNewSongForm();

			const state = get(workspaceStore);
			expect(state.activeSection).toBe('library');
			expect(state.showNewSong).toBe(true);
		});
	});

	describe('closeNewSongForm', () => {
		it('should hide the new song form', () => {
			workspaceStore.showNewSongForm();
			workspaceStore.closeNewSongForm();

			expect(get(workspaceStore).showNewSong).toBe(false);
		});
	});

	describe('linkSimFileToFolder', () => {
		it('keeps the selected song in sync with link and unlink without reselecting it', () => {
			const song = makeTreeNode('Song1', '/path/Song1');
			workspaceStore.setTreeStructure([song]);
			workspaceStore.selectSong({ ...song });
			const revision = get(workspaceStore).selectionRevision;
			const simFile = makeSimFile(7);
			workspaceStore.linkSimFileToFolder(song.path, simFile);
			expect(get(workspaceStore).selectedSong).toMatchObject({
				linkedSimFileId: '7',
				linkedSimFile: simFile
			});
			workspaceStore.unlinkSimFileFromFolder(song.path);
			expect(get(workspaceStore).selectedSong).toMatchObject({
				linkedSimFileId: null,
				linkedSimFile: null
			});
			expect(get(workspaceStore).selectionRevision).toBe(revision);
		});

		it('leaves a different selection alone when linking in the background', () => {
			const other = makeTreeNode('Other', '/path/Other');
			workspaceStore.selectSong(other);
			workspaceStore.linkSimFileToFolder('/path/Song1', makeSimFile(1));
			expect(get(workspaceStore).selectedSong).toBe(other);
		});

		it('should link a simFile to a folder in the tree', () => {
			workspaceStore.setTreeStructure([makeTreeNode('Song1', '/path/Song1')]);

			const simFile = makeSimFile(1);
			workspaceStore.linkSimFileToFolder('/path/Song1', simFile);

			const state = get(workspaceStore);
			expect(state.treeStructure[0].linkedSimFileId).toBe('1');
			expect(state.treeStructure[0].linkedSimFile).toEqual(simFile);
		});

		it('should save linkage to cache', () => {
			workspaceStore.setTreeStructure([makeTreeNode('Song1', '/path/Song1')]);

			const simFile = makeSimFile(1);
			workspaceStore.linkSimFileToFolder('/path/Song1', simFile);

			expect(linkageCacheService.saveLinkage).toHaveBeenCalledWith('/path/Song1', 1, simFile);
		});

		it('should convert simFile id to string for linkedSimFileId', () => {
			workspaceStore.setTreeStructure([makeTreeNode('Song1', '/path/Song1')]);

			const simFile = makeSimFile(42);
			workspaceStore.linkSimFileToFolder('/path/Song1', simFile);

			expect(get(workspaceStore).treeStructure[0].linkedSimFileId).toBe('42');
		});
	});

	describe('mergeGoogleDriveFields', () => {
		it('merges only returned Drive fields into the linked tree and cache', () => {
			const old = {
				...makeSimFile(42),
				googleDriveFileId: 'drive-old',
				downloadUrl: 'https://example.com/old.zip',
				title: 'Fresh cloud title'
			};
			workspaceStore.setTreeStructure([makeTreeNode('Song1', '/path/Song1')]);
			workspaceStore.linkSimFileToFolder('/path/Song1', old);
			vi.clearAllMocks();

			workspaceStore.mergeGoogleDriveFields('/path/Song1', '42', {
				googleDriveFileId: 'drive-new',
				downloadUrl: 'https://drive.google.com/uc?id=drive-new'
			});

			const linked = get(workspaceStore).treeStructure[0].linkedSimFile;
			expect(linked).toEqual({
				...old,
				googleDriveFileId: 'drive-new',
				downloadUrl: 'https://drive.google.com/uc?id=drive-new'
			});
			expect(linkageCacheService.saveLinkage).toHaveBeenCalledWith('/path/Song1', 42, linked);
		});

		it('does not clear an old Drive ID or URL when successful output omits a field', () => {
			const old = {
				...makeSimFile(42),
				googleDriveFileId: 'drive-old',
				downloadUrl: 'https://example.com/old.zip'
			};
			workspaceStore.setTreeStructure([makeTreeNode('Song1', '/path/Song1')]);
			workspaceStore.linkSimFileToFolder('/path/Song1', old);

			workspaceStore.mergeGoogleDriveFields('/path/Song1', '42', {});

			expect(get(workspaceStore).treeStructure[0].linkedSimFile).toEqual(old);
		});

		it('ignores a stale result for a different linked simfile', () => {
			const current = {
				...makeSimFile(99),
				googleDriveFileId: 'current-drive',
				downloadUrl: 'https://example.com/current.zip'
			};
			workspaceStore.setTreeStructure([makeTreeNode('Song1', '/path/Song1')]);
			workspaceStore.linkSimFileToFolder('/path/Song1', current);
			vi.clearAllMocks();

			workspaceStore.mergeGoogleDriveFields('/path/Song1', '42', {
				googleDriveFileId: 'stale-drive',
				downloadUrl: 'https://example.com/stale.zip'
			});

			expect(get(workspaceStore).treeStructure[0].linkedSimFile).toEqual(current);
			expect(linkageCacheService.saveLinkage).not.toHaveBeenCalled();
		});
	});

	describe('unlinkSimFileFromFolder', () => {
		it('should unlink a simFile from a folder', () => {
			workspaceStore.setTreeStructure([makeTreeNode('Song1', '/path/Song1')]);
			workspaceStore.linkSimFileToFolder('/path/Song1', makeSimFile(1));

			workspaceStore.unlinkSimFileFromFolder('/path/Song1');

			const state = get(workspaceStore);
			expect(state.treeStructure[0].linkedSimFileId).toBeNull();
			expect(state.treeStructure[0].linkedSimFile).toBeNull();
		});

		it('should remove linkage from cache', () => {
			workspaceStore.setTreeStructure([makeTreeNode('Song1', '/path/Song1')]);
			workspaceStore.unlinkSimFileFromFolder('/path/Song1');

			expect(linkageCacheService.removeLinkage).toHaveBeenCalledWith('/path/Song1');
		});

		it('changing the id without a loaded model clears the previous song model', () => {
			workspaceStore.setTreeStructure([makeTreeNode('Song1', '/path/Song1')]);
			workspaceStore.linkSimFileToFolder('/path/Song1', makeSimFile(1));

			// Conflict resolution applies a different server id with no
			// fetched model: the old song's metadata must not be retained.
			workspaceStore.applySongLinkIds({ '/path/Song1': '2' }, new Map());

			const state = get(workspaceStore);
			expect(state.treeStructure[0].linkedSimFileId).toBe('2');
			expect(state.treeStructure[0].linkedSimFile).toBeNull();
		});

		it('clears the selected song cloud identity on matching unlink only', () => {
			const node = makeTreeNode('Song1', '/path/Song1');
			workspaceStore.setTreeStructure([node]);
			workspaceStore.linkSimFileToFolder('/path/Song1', makeSimFile(1));
			workspaceStore.selectSong(get(workspaceStore).treeStructure[0]);

			workspaceStore.unlinkSimFileFromFolder('/path/Song1', '1');

			const state = get(workspaceStore);
			expect(state.selectedSong?.linkedSimFileId).toBeNull();
			expect(state.selectedSong?.linkedSimFile).toBeNull();
		});

		it('conditional unlink keeps a changed association', () => {
			workspaceStore.setTreeStructure([makeTreeNode('Song1', '/path/Song1')]);
			workspaceStore.linkSimFileToFolder('/path/Song1', makeSimFile(9));

			workspaceStore.unlinkSimFileFromFolder('/path/Song1', 'sim-old');

			const state = get(workspaceStore);
			expect(state.treeStructure[0].linkedSimFileId).toBe('9');
			expect(linkageCacheService.removeLinkage).not.toHaveBeenCalledWith('/path/Song1');
		});
	});

	describe('reset', () => {
		it('should return to initial state', () => {
			workspaceStore.setPath('/workspace');
			workspaceStore.setLoading(true);
			workspaceStore.setError('error');
			workspaceStore.reset();

			const state = get(workspaceStore);
			expect(state.path).toBeNull();
			expect(state.isLoading).toBe(false);
			expect(state.error).toBeNull();
		});
	});

	describe('activeSection', () => {
		beforeEach(() => workspaceStore.reset());

		it('defaults to library', () => {
			const s = get(workspaceStore);
			expect(s.activeSection).toBe('library');
		});

		it('setActiveSection switches section and clears song selection', () => {
			workspaceStore.selectSong({ name: 'x', path: '/x' } as TreeNode);
			workspaceStore.setActiveSection('cloud');
			const s = get(workspaceStore);
			expect(s.activeSection).toBe('cloud');
			expect(s.selectedSong).toBeNull();
		});

		it('setActiveSection("templates") sets activeSection to templates', () => {
			workspaceStore.setActiveSection('templates');
			expect(get(workspaceStore).activeSection).toBe('templates');
		});

		it('switching from cloud to library clears the cloud simfile selection', () => {
			// Realistic flow: cloud selection only happens while in the cloud
			// section (the command palette switches section before selecting).
			workspaceStore.setActiveSection('cloud');
			workspaceStore.selectCloudSimFile(makeSimFile(3));
			workspaceStore.setActiveSection('library'); // cloud → library: real change
			const s = get(workspaceStore);
			expect(s.selectedCloudSimFile).toBeNull();
			expect(s.showCloudSongDetails).toBe(false);
		});

		it('re-clicking the active section is a no-op (keeps selection)', () => {
			// default activeSection is 'library'
			workspaceStore.selectSong({ name: 'x', path: '/x' } as TreeNode);
			workspaceStore.setActiveSection('library'); // same section → no-op
			const s = get(workspaceStore);
			expect(s.activeSection).toBe('library');
			expect(s.selectedSong).not.toBeNull(); // selection preserved
		});

		it('switching to a different section still clears selection', () => {
			workspaceStore.selectSong({ name: 'x', path: '/x' } as TreeNode);
			workspaceStore.setActiveSection('cloud'); // real change → clears
			const s = get(workspaceStore);
			expect(s.activeSection).toBe('cloud');
			expect(s.selectedSong).toBeNull();
		});
	});
});
