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

export interface DriveFolderCandidateVm {
	folderId: string;
	folderName: string | null;
	linkedSimfileId: string | null;
}

/**
 * One discovered Drive-backup candidate row for a loaded local song folder.
 * Discovery never writes: a row becomes a real link only through explicit
 * confirmation (`linkedSimfileId` from the server, or an owner-validated
 * v2-cache `candidateSimfileId`).
 */
export interface DriveLinkCandidate {
	path: string;
	name: string;
	status: string;
	folderId: string | null;
	folderName: string | null;
	linkedSimfileId: string | null;
	candidates: DriveFolderCandidateVm[];
	candidateSimfileId: string | null;
	/** Local device link id when it disagrees with the server-linked id. */
	conflictSimfileId: string | null;
}

/**
 * One previously-linked song offered by the restore step (upgrade path):
 * an owner-validated id that is not yet in native song_links. Nothing is
 * written until the user confirms the restore preview.
 */
export interface DriveRestoreCandidate {
	path: string;
	name: string;
	simfileId: string;
	folderId: string | null;
	folderName: string | null;
	/** Account that owner-validated this id when it was collected. */
	ownerId: string;
	/** Workspace root the validation ran under. */
	workspacePath: string;
	/** Offer-set generation: a newer collection supersedes this offer. */
	offerGeneration: number;
}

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
	driveCandidates: DriveLinkCandidate[];
	driveLoadedSongCount: number;
	driveRestoreCandidates: DriveRestoreCandidate[];
	// Bumped whenever a Drive backup association is written through the
	// service layer (batch or individual confirmations), so an open
	// SongDetails panel can invalidate its cached backup status.
	driveLinkMutationSeq: number;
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
	activeSection: 'library',
	driveCandidates: [],
	driveLoadedSongCount: 0,
	driveRestoreCandidates: [],
	driveLinkMutationSeq: 0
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

function updateLinkedModelRecursive(
	nodes: TreeNode[],
	targetPath: string,
	simfileId: string,
	linkedSimFile: SimfileModel
): TreeNode[] {
	return nodes.map((node) => {
		if (node.path === targetPath && String(node.linkedSimFileId ?? '') === simfileId) {
			return { ...node, linkedSimFile };
		}
		if (node.children.length > 0) {
			return {
				...node,
				children: updateLinkedModelRecursive(
					node.children,
					targetPath,
					simfileId,
					linkedSimFile
				)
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
			// The v2 linkage cache is disposable display data only; it never
			// hydrates identity. Real links arrive via native song_links,
			// server discovery, or explicit user confirmation.
			update((state) => {
				return { ...state, treeStructure, error: null };
			});
		},
		setDriveCandidates: (candidates: DriveLinkCandidate[], loadedSongCount: number) =>
			update((state) => ({
				...state,
				driveCandidates: candidates,
				driveLoadedSongCount: loadedSongCount
			})),
		clearDriveCandidates: () =>
			update((state) => ({ ...state, driveCandidates: [], driveLoadedSongCount: 0 })),
		setDriveRestoreCandidates: (candidates: DriveRestoreCandidate[]) =>
			update((state) => ({ ...state, driveRestoreCandidates: candidates })),
		removeDriveCandidate: (folderPath: string) =>
			update((state) => ({
				...state,
				driveCandidates: state.driveCandidates.filter((c) => c.path !== folderPath)
			})),
		bumpDriveLinkMutationSeq: () =>
			update((state) => ({ ...state, driveLinkMutationSeq: state.driveLinkMutationSeq + 1 })),
		applySongLinkIds: (
			linksByPath: Record<string, string>,
			modelsById: Map<string, SimfileModel>
		) => {
			update((state) => {
				const applyNode = (node: TreeNode): TreeNode => {
					const simfileId = linksByPath[node.path];
					let next = node;
					if (simfileId) {
						// Never pair a new id with the previous song's model:
						// keep the existing model only when it belongs to the
						// same simfile; otherwise clear it (SongDetails
						// refetches by id).
						const keepModel =
							node.linkedSimFile && String(node.linkedSimFile.id) === simfileId
								? node.linkedSimFile
								: null;
						next = {
							...node,
							linkedSimFileId: simfileId,
							linkedSimFile: modelsById.get(simfileId) ?? keepModel
						};
					}
					if (next.children.length > 0) {
						next = { ...next, children: next.children.map(applyNode) };
					}
					return next;
				};
				const treeStructure = state.treeStructure.map(applyNode);
				const selectedSong =
					state.selectedSong && linksByPath[state.selectedSong.path]
						? applyNode(state.selectedSong)
						: state.selectedSong;
				return { ...state, treeStructure, selectedSong };
			});
		},
		updateTreeNode: (nodePath: string, updates: Partial<TreeNode>) => {
			update((state) => ({
				...state,
				treeStructure: updateTreeNodeRecursive(state.treeStructure, nodePath, updates)
			}));
		},
		setLinkedSimFileModel: (
			folderPath: string,
			simfileId: string,
			linkedSimFile: SimfileModel
		) => {
			update((state) => ({
				...state,
				treeStructure: updateLinkedModelRecursive(
					state.treeStructure,
					folderPath,
					simfileId,
					linkedSimFile
				),
				selectedSong:
					state.selectedSong?.path === folderPath &&
					String(state.selectedSong.linkedSimFileId ?? '') === simfileId
						? { ...state.selectedSong, linkedSimFile }
						: state.selectedSong
			}));
		},
		setLoading: (isLoading: boolean) => update((state) => ({ ...state, isLoading })),
		setError: (error: string) => update((state) => ({ ...state, error })),
		clearWorkspace: () => {
			localStorage.removeItem('workspace_path');
			// The disposable v2 linkage cache is deliberately NOT cleared:
			// its ids survive as one-time discovery candidates (owner-validated
			// before any use). Durable native song_links live outside
			// localStorage entirely and are likewise preserved.
			update((state) => ({
				...state,
				libraryView: { ...initialState.libraryView },
				driveCandidates: [],
				driveLoadedSongCount: 0,
				driveRestoreCandidates: [],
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
		unlinkSimFileFromFolder: (folderPath: string, expectedSimfileId?: string) => {
			// With an expected id, only clear when the node still points at
			// that simfile — an association changed while an async unlink
			// was pending must survive. The open details copy is cleared
			// together with the tree node (see setLink).
			update((state) => {
				let cleared = false;
				const clearNode = (node: TreeNode): TreeNode => {
					let next = node;
					if (
						node.path === folderPath &&
						(!expectedSimfileId || node.linkedSimFileId === expectedSimfileId)
					) {
						cleared = true;
						next = { ...node, linkedSimFileId: null, linkedSimFile: null };
					}
					if (next.children.length > 0) {
						next = { ...next, children: next.children.map(clearNode) };
					}
					return next;
				};
				const treeStructure = state.treeStructure.map(clearNode);
				const selectedSong =
					state.selectedSong?.path === folderPath &&
					(!expectedSimfileId || state.selectedSong.linkedSimFileId === expectedSimfileId)
						? { ...state.selectedSong, linkedSimFileId: null, linkedSimFile: null }
						: state.selectedSong;
				if (!cleared && selectedSong === state.selectedSong) return state;
				linkageCacheService.removeLinkage(folderPath);
				return { ...state, treeStructure, selectedSong };
			});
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
