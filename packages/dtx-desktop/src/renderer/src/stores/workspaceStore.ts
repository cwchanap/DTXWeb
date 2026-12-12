import { derived, writable } from 'svelte/store';
import type { SimfileModel } from '@dtx/common';
import { expandSongParents, matchesLibrarySearch } from '../lib/libraryTree';
import { linkageCacheService } from '../services/linkageCacheService';

export type ShellSection = 'library' | 'cloud' | 'templates' | 'settings' | 'scores';

export interface TreeNode {
	name: string;
	path: string;
	isExpanded: boolean;
	isLoading: boolean;
	children: TreeNode[];
	hasChildren: boolean;
	containsDtxFiles?: boolean; // New property to identify folders with .dtx files
	songTitle?: string | null; // Song title from SET.def file
	linkedSimFileId?: string | null; // ID of linked remote simFile
	linkedSimFile?: SimfileModel | null; // Full linked remote simFile data
}

type LibraryView = { query: string; scrollTop: number };

export interface WorkspaceState {
	libraryView: LibraryView;
	selectionRevision: number;
	path: string | null;
	// The native bookmark id of the current trusted root, or null when the
	// current root has not been bookmarked. Display-only metadata hydrated
	// from native; never used as a trust anchor.
	rootId: string | null;
	currentSubWorkspace: string | null;
	subWorkspaces: string[];
	treeStructure: TreeNode[];
	isLoading: boolean;
	error: string | null;
	selectedSong: TreeNode | null;
	selectedCloudSimFile: SimfileModel | null;
	showCloudSongDetails: boolean;
	showNewSong: boolean;
	activeSection: ShellSection;
}

export type GoogleDriveFields = {
	googleDriveFileId?: string;
	downloadUrl?: string;
};

const initialState: WorkspaceState = {
	libraryView: { query: '', scrollTop: 0 },
	selectionRevision: 0,
	path: null,
	rootId: null,
	currentSubWorkspace: null,
	subWorkspaces: [],
	treeStructure: [],
	isLoading: false,
	error: null,
	selectedSong: null,
	selectedCloudSimFile: null,
	showCloudSongDetails: false,
	showNewSong: false,
	activeSection: 'library'
};

// Helper function to update tree nodes recursively
function updateTreeNodeRecursive(
	nodes: TreeNode[],
	targetPath: string,
	updates: Partial<TreeNode>
): TreeNode[] {
	return nodes.map((node) => {
		if (node.path === targetPath) {
			return { ...node, ...updates };
		}
		if (node.children.length > 0) {
			return {
				...node,
				children: updateTreeNodeRecursive(node.children, targetPath, updates)
			};
		}
		return node;
	});
}

function createWorkspaceStore() {
	const { subscribe, set, update } = writable<WorkspaceState>(initialState);

	const applyPath = (state: WorkspaceState, path: string | null): WorkspaceState => ({
		...state,
		path,
		libraryView: state.path === path ? state.libraryView : { ...initialState.libraryView },
		// A path change invalidates the previous root's bookmark id; the caller
		// re-hydrates rootId from native after the transition settles.
		rootId: null,
		error: null
	});

	// A filtered row may be a copy of the original node. Match by path so
	// the open details and the tree change together without re-selecting it.
	const setLink = (folderPath: string, linkedSimFile: SimfileModel | null) => {
		const fields = {
			linkedSimFile,
			linkedSimFileId: linkedSimFile ? String(linkedSimFile.id) : null
		};
		update((state) => ({
			...state,
			treeStructure: updateTreeNodeRecursive(state.treeStructure, folderPath, fields),
			selectedSong:
				state.selectedSong?.path === folderPath
					? { ...state.selectedSong, ...fields }
					: state.selectedSong
		}));
	};

	const getRevealUpdates = (
		state: WorkspaceState,
		song: TreeNode
	): Pick<WorkspaceState, 'activeSection' | 'treeStructure' | 'libraryView'> => ({
		activeSection: 'library',
		treeStructure: expandSongParents(state.treeStructure, song.path) ?? state.treeStructure,
		libraryView: matchesLibrarySearch(song, state.libraryView.query.trim().toLowerCase())
			? state.libraryView
			: { ...initialState.libraryView }
	});

	return {
		subscribe,
		saveLibraryView: (libraryView: LibraryView) =>
			update((state) => ({ ...state, libraryView })),
		setPath: (path: string) => update((state) => applyPath(state, path)),
		hydratePath: (path: string | null) => update((state) => applyPath(state, path)),
		hydrateRootId: (rootId: string | null) =>
			update((state) => ({ ...state, rootId, error: null })),
		setCurrentSubWorkspace: (subWorkspace: string | null) => {
			update((state) => ({
				...state,
				currentSubWorkspace: subWorkspace,
				libraryView:
					state.currentSubWorkspace === subWorkspace
						? state.libraryView
						: { ...initialState.libraryView }
			}));
		},
		setSubWorkspaces: (subWorkspaces: string[]) =>
			update((state) => ({ ...state, subWorkspaces, error: null })),
		setTreeStructure: (treeStructure: TreeNode[]) => {
			// Recursive function to apply cached linkage to all nodes
			const applyCachedLinkageRecursive = (nodes: TreeNode[]): TreeNode[] => {
				return nodes.map((node) => {
					const cachedLinkage = linkageCacheService.getLinkage(node.path);

					let enrichedNode = { ...node };

					if (cachedLinkage) {
						enrichedNode = {
							...enrichedNode,
							linkedSimFileId: String(cachedLinkage.linkedSimFileId), // Ensure it's a string
							linkedSimFile: cachedLinkage.cloudSongData
						};
					}

					// Recursively apply to children
					if (node.children.length > 0) {
						enrichedNode.children = applyCachedLinkageRecursive(node.children);
					}

					return enrichedNode;
				});
			};

			// Load cached linkage data and apply to tree nodes recursively
			const enrichedTreeStructure = applyCachedLinkageRecursive(treeStructure);

			update((state) => {
				return { ...state, treeStructure: enrichedTreeStructure, error: null };
			});
		},
		updateTreeNode: (nodePath: string, updates: Partial<TreeNode>) => {
			update((state) => ({
				...state,
				treeStructure: updateTreeNodeRecursive(state.treeStructure, nodePath, updates)
			}));
		},
		setLoading: (isLoading: boolean) => update((state) => ({ ...state, isLoading })),
		setError: (error: string) => update((state) => ({ ...state, error })),
		clearWorkspace: () => {
			localStorage.removeItem('workspace_path');
			// Also clear linkage cache when workspace is cleared
			linkageCacheService.clearCache();
			update((state) => ({
				...state,
				libraryView: { ...initialState.libraryView },
				path: null,
				rootId: null,
				currentSubWorkspace: null,
				subWorkspaces: [],
				treeStructure: [],
				error: null,
				selectedSong: null,
				selectedCloudSimFile: null,
				showCloudSongDetails: false,
				showNewSong: false
			}));
		},
		revealSong: (song: TreeNode) => {
			update((state) => ({
				...state,
				...getRevealUpdates(state, song),
				showNewSong: false
			}));
		},
		selectSong: (song: TreeNode, { reveal = false } = {}) => {
			update((state) => ({
				...state,
				...(reveal ? getRevealUpdates(state, song) : {}),
				selectionRevision: state.selectionRevision + 1,
				selectedSong: song,
				showNewSong: false,
				// Local and cloud selections are mutually exclusive.
				selectedCloudSimFile: null,
				showCloudSongDetails: false
			}));
		},
		selectCloudSimFile: (simFile: SimfileModel) => {
			update((state) => ({
				...state,
				selectionRevision: state.selectionRevision + 1,
				selectedCloudSimFile: simFile,
				showCloudSongDetails: true,
				// Local and cloud selections are mutually exclusive.
				selectedSong: null,
				showNewSong: false
			}));
		},
		closeCloudSongDetails: () => {
			update((state) => ({
				...state,
				selectedCloudSimFile: null,
				showCloudSongDetails: false
			}));
		},
		closeSongDetails: () => {
			update((state) => ({
				...state,
				selectedSong: null
			}));
		},
		showNewSongForm: () => {
			update((state) => ({
				...state,
				showNewSong: true,
				// AppShell renders Settings/Templates before it checks showNewSong,
				// so the flag alone does nothing there. NewSong creates a local
				// workspace folder, so it always belongs in the library section;
				// switch to it to guarantee the form is actually shown.
				activeSection: 'library',
				selectedSong: null,
				selectedCloudSimFile: null,
				showCloudSongDetails: false
			}));
		},
		closeNewSongForm: () => {
			update((state) => ({
				...state,
				showNewSong: false
			}));
		},
		linkSimFileToFolder: (folderPath: string, simFile: SimfileModel) => {
			// Save to localStorage cache
			linkageCacheService.saveLinkage(folderPath, simFile.id, simFile);

			setLink(folderPath, simFile);
		},
		mergeGoogleDriveFields: (
			folderPath: string,
			simfileId: string,
			fields: GoogleDriveFields
		) => {
			const driveUpdates: Partial<SimfileModel> = {};
			if (fields.googleDriveFileId) {
				driveUpdates.googleDriveFileId = fields.googleDriveFileId;
			}
			if (fields.downloadUrl) {
				driveUpdates.downloadUrl = fields.downloadUrl;
			}
			if (Object.keys(driveUpdates).length === 0) return;

			update((state) => {
				let mergedSimfile: SimfileModel | null = null;
				const mergeNode = (node: TreeNode): TreeNode => {
					let mergedNode = node;
					if (
						node.path === folderPath &&
						node.linkedSimFile &&
						String(node.linkedSimFile.id) === simfileId
					) {
						mergedSimfile = { ...node.linkedSimFile, ...driveUpdates };
						mergedNode = {
							...node,
							linkedSimFileId: simfileId,
							linkedSimFile: mergedSimfile
						};
					}

					if (node.children.length > 0) {
						mergedNode = {
							...mergedNode,
							children: node.children.map(mergeNode)
						};
					}
					return mergedNode;
				};

				const treeStructure = state.treeStructure.map(mergeNode);
				let selectedSong = state.selectedSong;
				if (
					selectedSong?.path === folderPath &&
					selectedSong.linkedSimFile &&
					String(selectedSong.linkedSimFile.id) === simfileId
				) {
					const selectedSimfile = { ...selectedSong.linkedSimFile, ...driveUpdates };
					selectedSong = {
						...selectedSong,
						linkedSimFileId: simfileId,
						linkedSimFile: selectedSimfile
					};
					mergedSimfile ??= selectedSimfile;
				}

				if (!mergedSimfile) return state;
				linkageCacheService.saveLinkage(folderPath, mergedSimfile.id, mergedSimfile);
				return { ...state, treeStructure, selectedSong };
			});
		},
		unlinkSimFileFromFolder: (folderPath: string) => {
			// Remove from localStorage cache
			linkageCacheService.removeLinkage(folderPath);

			setLink(folderPath, null);
		},
		setActiveSection: (section: ShellSection) =>
			update((state) => {
				// Re-clicking the already-active section is a no-op: it must not
				// discard an open selection (otherwise the detail pane snaps shut).
				// Transient state only resets on an actual section change.
				if (section === state.activeSection) return state;
				return {
					...state,
					activeSection: section,
					selectedSong: null,
					selectedCloudSimFile: null,
					showCloudSongDetails: false,
					showNewSong: false
				};
			}),
		reset: () => set(initialState)
	};
}

export const workspaceStore = createWorkspaceStore();

// Index loaded folders once for the cloud list and details, instead of
// walking the whole tree separately for every visible cloud row.
export const linkedSongs = derived(workspaceStore, ({ treeStructure }) => {
	const songs = new Map<string, TreeNode>();
	function visit(nodes: TreeNode[]) {
		for (const node of nodes) {
			if (node.linkedSimFileId && !songs.has(node.linkedSimFileId)) {
				songs.set(node.linkedSimFileId, node);
			}
			visit(node.children);
		}
	}
	visit(treeStructure);
	return songs;
});
