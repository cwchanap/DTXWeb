import { workspaceStore, type TreeNode, type WorkspaceState } from '../stores/workspaceStore';
import { simFileStore } from '../stores/simFileStore';
import { authStore } from '../stores/authStore';
import { linkingService } from './linkingService';
import { linkageCacheService } from './linkageCacheService';
import type { WorkspaceBookmark } from '../stores/bookmarkStore';
import { desktopHost } from './desktopHost';
import { get } from 'svelte/store';

let switchOwner: number | null = null;
let nextSwitchOwner = 0;
let workspaceTransitionGeneration = 0;
let operationLifecycle = 0;
let trustTransitionQueue: Promise<void> = Promise.resolve();
let loadingOwner: number | null = null;
let subWorkspaceRequest = 0;
let treeRequest = 0;
let nextExpansionRequest = 0n;
const expandRequests = new Map<string, bigint>();
// Latest-wins discovery sequence for hydrateDriveLinks: a discovery #2
// starting after #1's internal stale check (microtask gap) must stop #1
// from committing candidates or spawning restore collection.
let discoveryRequestSeq = 0;

const invalidateExpansionRequests = (): void => {
	const pendingNodes = [...expandRequests.keys()];
	expandRequests.clear();
	for (const nodePath of pendingNodes) {
		workspaceStore.updateTreeNode(nodePath, { isLoading: false });
	}
};

const beginWorkspaceTransition = (): number => {
	workspaceTransitionGeneration += 1;
	subWorkspaceRequest += 1;
	treeRequest += 1;
	invalidateExpansionRequests();
	// A previous root/view's Drive candidates must never linger into the new
	// view, where "Link all" could confirm songs the user is not looking at.
	workspaceStore.clearDriveCandidates();
	// Also supersede the offer identity so an in-flight restore confirmation
	// cannot apply or repopulate state under the new view.
	linkingService.invalidateRestoreOfferSet();
	workspaceStore.setDriveRestoreCandidates([]);
	return workspaceTransitionGeneration;
};

const beginLoading = (generation: number): void => {
	if (generation !== workspaceTransitionGeneration) return;
	loadingOwner = generation;
	workspaceStore.setLoading(true);
};

const restoreLoading = (generation: number): void => {
	if (loadingOwner === generation && generation === workspaceTransitionGeneration) {
		workspaceStore.setLoading(true);
	}
};

const finishLoading = (generation: number): void => {
	if (loadingOwner !== generation) return;
	loadingOwner = null;
	if (generation === workspaceTransitionGeneration) {
		workspaceStore.setLoading(false);
	}
};

const queueTransition = <T>(
	operation: (generation: number) => Promise<T>,
	onDiscarded: () => T,
	startLoading: boolean
): Promise<T> => {
	const lifecycle = operationLifecycle;
	const run = (): T | Promise<T> => {
		if (lifecycle !== operationLifecycle) return onDiscarded();
		const generation = beginWorkspaceTransition();
		if (startLoading) beginLoading(generation);
		return operation(generation);
	};
	const queued = trustTransitionQueue.then(run, run);
	trustTransitionQueue = queued.then(
		() => undefined,
		() => undefined
	);
	return queued;
};

const queueTrustTransition = <T>(
	operation: (generation: number) => Promise<T>,
	onDiscarded: () => T
): Promise<T> => queueTransition(operation, onDiscarded, true);

const queueViewTransition = <T>(
	operation: (generation: number) => Promise<T>,
	onDiscarded: () => T
): Promise<T> => queueTransition(operation, onDiscarded, false);

const getWorkspaceSnapshot = (): Pick<WorkspaceState, 'path' | 'currentSubWorkspace'> => {
	const state = get(workspaceStore);
	return {
		path: state.path,
		currentSubWorkspace: state.currentSubWorkspace
	};
};

const isWorkspaceSnapshotCurrent = (
	snapshot: Pick<WorkspaceState, 'path' | 'currentSubWorkspace'>
): boolean => {
	const current = getWorkspaceSnapshot();
	return (
		current.path === snapshot.path &&
		current.currentSubWorkspace === snapshot.currentSubWorkspace
	);
};

const hydrateRootIdIfCurrent = async (transition: number): Promise<void> => {
	// rootId is display-only metadata; a lookup failure must not abort the
	// surrounding workspace load. Catch here, leave rootId null, and continue.
	let rootId: string | null = null;
	try {
		rootId = await desktopHost.getCurrentWorkspaceRootId();
	} catch (error) {
		console.error('Failed to hydrate workspace root id:', error);
	}
	if (workspaceService.isTransitionCurrent(transition)) {
		workspaceStore.hydrateRootId(rootId);
	}
};

const queueAuthoritativeWorkspaceReconciliation = (): void => {
	void queueTrustTransition(
		async (transition) => {
			try {
				const authoritativeRoot = await desktopHost.getWorkspaceRoot();
				if (!workspaceService.isTransitionCurrent(transition)) return;

				workspaceStore.reset();
				restoreLoading(transition);
				if (!authoritativeRoot) {
					workspaceStore.clearWorkspace();
					return;
				}

				workspaceStore.setPath(authoritativeRoot);
				await hydrateRootIdIfCurrent(transition);
				if (!workspaceService.isTransitionCurrent(transition)) return;
				await workspaceService.loadSubWorkspaces();
				if (!workspaceService.isTransitionCurrent(transition)) return;
				await workspaceService.loadTreeStructure();
			} catch (error) {
				console.error('Failed to reconcile authoritative workspace:', error);
				if (workspaceService.isTransitionCurrent(transition)) {
					workspaceStore.setError('Failed to load workspace directory');
				}
			} finally {
				finishLoading(transition);
			}
		},
		() => undefined
	);
};

export const workspaceService = {
	/**
	 * Opens a folder selection dialog and sets the selected path as the workspace
	 */
	selectWorkspace: (): Promise<void> =>
		queueTrustTransition(
			async (transition) => {
				let nativeMutationCommitted = false;
				try {
					// This dialog establishes the native managed workspace root.
					const result = await desktopHost.selectWorkspaceFolder();
					nativeMutationCommitted = !result.canceled && Boolean(result.filePaths[0]);
					if (!workspaceService.isTransitionCurrent(transition)) return;

					if (result.canceled) {
						return;
					}

					const selectedPath = result.filePaths[0];
					workspaceStore.reset();
					restoreLoading(transition);
					workspaceStore.setPath(selectedPath);
					await hydrateRootIdIfCurrent(transition);
					if (!workspaceService.isTransitionCurrent(transition)) return;

					// Load sub-workspaces and tree structure in the selected directory
					await workspaceService.loadSubWorkspaces();
					if (!workspaceService.isTransitionCurrent(transition)) return;
					await workspaceService.loadTreeStructure();
				} catch (error) {
					console.error('Failed to select workspace:', error);
					if (workspaceService.isTransitionCurrent(transition)) {
						workspaceStore.setError('Failed to select workspace directory');
					}
				} finally {
					if (
						nativeMutationCommitted &&
						!workspaceService.isTransitionCurrent(transition)
					) {
						queueAuthoritativeWorkspaceReconciliation();
					}
					finishLoading(transition);
				}
			},
			() => undefined
		),

	/**
	 * Switches to a saved workspace bookmark by asking native to switch the
	 * trusted root to the bookmark identified by its opaque native id. The
	 * renderer never sends a path; native canonicalizes/verifies the
	 * bookmarked directory and returns a structured outcome:
	 *   - ok: root switched; load the tree.
	 *   - unknownId: the bookmark is no longer in the native trust pool (e.g.
	 *     removed from another surface). No path — the renderer already holds
	 *     the bookmark it tried to switch to.
	 *   - notAccessible: the bookmarked directory is missing/inaccessible.
	 *     Carries the canonical path so the UI can offer to remove the stale
	 *     bookmark.
	 * Transient native failures (persistence, IPC) reject the promise with a
	 * generic error and no path, so the UI never offers "Remove bookmark" for
	 * a transient failure (the P2 regression).
	 */
	switchToBookmark: async (
		bookmark: WorkspaceBookmark
	): Promise<
		{ ok: true } | { ok: false; error: string; path: string } | { ok: false; error: string }
	> => {
		// Guard against concurrent switches
		if (switchOwner !== null) {
			return { ok: false, error: 'A workspace switch is already in progress' };
		}
		const owner = ++nextSwitchOwner;
		switchOwner = owner;
		const releaseSwitch = () => {
			if (switchOwner !== owner) return;
			switchOwner = null;
		};
		return queueTrustTransition<
			{ ok: true } | { ok: false; error: string; path: string } | { ok: false; error: string }
		>(
			async (transition) => {
				let nativeMutationCommitted = false;
				try {
					let outcome;
					try {
						outcome = await desktopHost.switchTrustedWorkspace(bookmark.id);
					} catch {
						// Transient native failure (persistence, IPC). Surface a
						// generic error WITHOUT a path so the UI does not offer
						// "Remove bookmark" — the bookmark may be perfectly valid.
						return {
							ok: false,
							error: 'Could not switch to the bookmarked workspace. Try again.'
						};
					}

					if (!workspaceService.isTransitionCurrent(transition)) {
						return { ok: false, error: 'Workspace selection was superseded' };
					}

					if (outcome.outcome === 'unknownId') {
						return {
							ok: false,
							error: 'This bookmark is no longer available. Remove it and re-add the folder.'
						};
					}

					if (outcome.outcome === 'notAccessible') {
						return {
							ok: false,
							error: 'The bookmarked folder is missing or not accessible. Remove it and re-add the folder.',
							path: outcome.path
						};
					}

					nativeMutationCommitted = true;
					const selectedPath = outcome.path;
					workspaceStore.reset();
					restoreLoading(transition);
					workspaceStore.setPath(selectedPath);
					// After a successful switch by id, the bookmark id IS the
					// authoritative root id. Hydrate synchronously without another
					// IPC round-trip whose rejection would abort the load after the
					// native root has already changed.
					workspaceStore.hydrateRootId(bookmark.id);
					if (!workspaceService.isTransitionCurrent(transition)) {
						return { ok: false, error: 'Workspace selection was superseded' };
					}
					await workspaceService.loadSubWorkspaces();
					if (!workspaceService.isTransitionCurrent(transition)) {
						return { ok: false, error: 'Workspace selection was superseded' };
					}
					await workspaceService.loadTreeStructure();

					// Check if any loader set an error during loading
					let loadError: string | null = null;
					const unsubscribe = workspaceStore.subscribe((s) => {
						loadError = s.error;
					});
					unsubscribe();

					if (loadError) {
						return { ok: false, error: loadError };
					}

					return { ok: true };
				} finally {
					if (
						nativeMutationCommitted &&
						!workspaceService.isTransitionCurrent(transition)
					) {
						queueAuthoritativeWorkspaceReconciliation();
					}
					finishLoading(transition);
					releaseSwitch();
				}
			},
			() => {
				releaseSwitch();
				return { ok: false, error: 'Workspace selection was superseded' };
			}
		);
	},

	/**
	 * Loads the list of sub-workspaces (folders with DTXFiles. prefix) in the current workspace
	 */
	loadSubWorkspaces: async (): Promise<void> => {
		const transition = workspaceTransitionGeneration;
		const request = ++subWorkspaceRequest;
		const snapshot = getWorkspaceSnapshot();
		try {
			if (!snapshot.path) {
				if (
					workspaceService.isTransitionCurrent(transition) &&
					request === subWorkspaceRequest &&
					isWorkspaceSnapshotCurrent(snapshot)
				) {
					workspaceStore.setSubWorkspaces([]);
				}
				return;
			}

			const folders = await desktopHost.listDirectories(snapshot.path);
			if (
				!workspaceService.isTransitionCurrent(transition) ||
				request !== subWorkspaceRequest ||
				!isWorkspaceSnapshotCurrent(snapshot)
			)
				return;

			// Filter only sub-workspaces (folders with DTXFiles. prefix)
			const subWorkspaces = folders.filter((folder: string) =>
				folder.startsWith('DTXFiles.')
			);
			workspaceStore.setSubWorkspaces(subWorkspaces);
		} catch (error) {
			console.error('Failed to load sub-workspaces:', error);
			if (
				workspaceService.isTransitionCurrent(transition) &&
				request === subWorkspaceRequest &&
				isWorkspaceSnapshotCurrent(snapshot)
			) {
				workspaceStore.setError('Failed to load sub-workspaces');
			}
		}
	},

	/**
	 * Loads the tree structure for the current workspace or sub-workspace
	 * Shows all folders in workspace, or contents of selected sub-workspace
	 */
	loadTreeStructure: async (isCallerCurrent: () => boolean = () => true): Promise<void> => {
		const transition = workspaceTransitionGeneration;
		const request = ++treeRequest;
		invalidateExpansionRequests();
		const snapshot = getWorkspaceSnapshot();
		const canCommit = () =>
			isCallerCurrent() &&
			workspaceService.isTransitionCurrent(transition) &&
			request === treeRequest &&
			isWorkspaceSnapshotCurrent(snapshot);
		try {
			if (!snapshot.path) {
				if (canCommit()) {
					workspaceStore.setTreeStructure([]);
					workspaceStore.clearDriveCandidates();
				}
				return;
			}

			if (snapshot.currentSubWorkspace) {
				// If a sub-workspace is selected, show its contents
				const treeData = await desktopHost.loadTreeStructure<TreeNode[]>(
					snapshot.path,
					snapshot.currentSubWorkspace
				);
				if (!canCommit()) return;
				workspaceStore.setTreeStructure(treeData);

				// Read-only discovery for the loaded songs (never writes).
				workspaceService.hydrateDriveLinks(treeData);
			} else {
				// If no sub-workspace is selected, show all folders in the workspace
				const treeData = await desktopHost.loadTreeStructure<TreeNode[]>(snapshot.path);
				if (!canCommit()) return;
				workspaceStore.setTreeStructure(treeData);

				// Read-only discovery for the loaded songs (never writes).
				workspaceService.hydrateDriveLinks(treeData);
			}
		} catch (error) {
			console.error('Failed to load tree structure:', error);
			if (canCommit()) {
				workspaceStore.setError('Failed to load tree structure');
			}
		}
	},

	/**
	 * Hydrates device song links and runs read-only Drive discovery for the
	 * given (just-loaded) nodes. Discovery never writes; results are dropped
	 * when the owner, root, or view changed while the request was in flight.
	 */
	hydrateDriveLinks: (nodes: TreeNode[], mode: 'replace' | 'merge' = 'replace'): void => {
		const transition = workspaceTransitionGeneration;
		const snapshot = getWorkspaceSnapshot();
		const userId = get(authStore).user?.id ?? null;
		if (!userId || !snapshot.path) return;
		// Scope generation: an A→B→A owner/workspace switch inside this
		// request window discards the response even though every value
		// comparison would pass again. (Read-request latest-wins is handled
		// inside discoverCandidates/collectRestoreCandidates.)
		const linkingGeneration = linkingService.captureGeneration?.() ?? null;
		const isCurrent = () =>
			workspaceService.isTransitionCurrent(transition) &&
			isWorkspaceSnapshotCurrent(snapshot) &&
			get(authStore).user?.id === userId &&
			(linkingGeneration === null ||
				linkingService.isGenerationCurrent?.(linkingGeneration) !== false);

		const songNodes = linkingService.collectLoadedSongNodes(nodes);
		if (songNodes.length === 0) {
			// Empty view (e.g. an empty subworkspace): no stale candidates.
			if (mode === 'replace') workspaceStore.clearDriveCandidates();
			return;
		}
		const paths = songNodes.map((n) => n.path);
		// Per-path association snapshot BEFORE the native read: a local
		// unlink/relink landing while the read is in flight must not be
		// overwritten by the read's pre-mutation map.
		const associationSnapshot = new Map(
			songNodes.map((n) => [n.path, n.linkedSimFileId ? String(n.linkedSimFileId) : null])
		);

		void (async () => {
			try {
				const localLinks = await desktopHost.readWorkspaceSongLinks(paths);
				if (!isCurrent()) return;
				// Drop entries whose association changed during the read
				// (the mutated association is newer than this snapshot).
				const currentAssociations = new Map(
					linkingService
						.collectLoadedSongNodes(get(workspaceStore).treeStructure)
						.map((n) => [n.path, n.linkedSimFileId ? String(n.linkedSimFileId) : null])
				);
				const unchangedLocalLinks = Object.fromEntries(
					Object.entries(localLinks).filter(
						([p]) => currentAssociations.get(p) === associationSnapshot.get(p)
					)
				);
				// Display models only: fetched simfiles win; the disposable v2
				// cache supplies a model solely when its stored id matches an
				// authoritatively applied id (never as identity itself).
				const buildModels = (): Map<string, import('@dtx/common').SimfileModel> => {
					const models = new Map<string, import('@dtx/common').SimfileModel>();
					for (const p of paths) {
						const cached = linkageCacheService.getLinkage(p);
						if (cached?.cloudSongData) {
							models.set(String(cached.linkedSimFileId), cached.cloudSongData);
						}
					}
					for (const s of simFileStore.getCurrentState().userSimFiles) {
						models.set(String(s.id), s);
					}
					return models;
				};
				if (Object.keys(unchangedLocalLinks).length > 0) {
					workspaceStore.applySongLinkIds(unchangedLocalLinks, buildModels());
				}

				// Re-read nodes so server conflicts compare against the
				// just-applied device links. Discovery always covers the
				// ENTIRE loaded tree, in both modes: a request must cover
				// everything a superseded/newer one would have, otherwise
				// the earlier expansion's songs never get candidates (and
				// re-expanding will not retry — already loaded). Filtering
				// replace mode to its original paths lost exactly this
				// race: a slow native read let a merge hydration from a
				// folder expansion complete first, then the replace pass
				// overwrote its candidates with only the original paths.
				const currentTree = get(workspaceStore).treeStructure;
				const currentSongNodes = linkingService.collectLoadedSongNodes(currentTree);
				// Per-song link snapshot at discovery start: a link change
				// landing while discovery is in flight (e.g. an unlink)
				// invalidates that song's pending result below.
				const linkSnapshotByPath = new Map(
					currentSongNodes.map((n) => [
						n.path,
						n.linkedSimFileId ? String(n.linkedSimFileId) : null
					])
				);
				const discoveryToken = ++discoveryRequestSeq;
				const discoveryIsCurrent = () =>
					isCurrent() && discoveryRequestSeq === discoveryToken;
				const discovered = await linkingService.discoverCandidates(
					currentSongNodes.length > 0 ? currentSongNodes : songNodes,
					discoveryIsCurrent
				);
				// A superseded discovery belongs to an older request/view:
				// discard it WITHOUT fallback. Clearing candidates or starting
				// restore collection here would cancel the newer discovery
				// that superseded it.
				if (discovered === 'stale') return;
				// Re-verify the discovery token after the await: a newer
				// discovery that began in the microtask gap after this one's
				// own stale check owns the commit/spawn that follows.
				if (!discoveryIsCurrent()) return;
				const candidates = discovered
					? discovered.filter((candidate) => {
							// Invalidate only on positive evidence of a link
							// change: a snapshot entry whose current node now
							// carries a different id (e.g. unlinked mid-flight).
							if (!linkSnapshotByPath.has(candidate.path)) return true;
							const now = linkingService
								.collectLoadedSongNodes(get(workspaceStore).treeStructure)
								.find((n) => n.path === candidate.path);
							if (!now) return true;
							const nowId = now.linkedSimFileId ? String(now.linkedSimFileId) : null;
							return nowId === linkSnapshotByPath.get(candidate.path);
						})
					: discovered;
				if (!candidates) {
					// Discovery unavailable (e.g. gated off): failed discovery
					// must not leave a previous view's confirmable list
					// actionable, but previously-linked songs must not simply
					// vanish on upgrades — offer the owner-validated restore
					// step instead (preview + explicit confirm writes native
					// song_links; collection itself writes nothing).
					if (discoveryIsCurrent()) {
						if (mode === 'replace') {
							workspaceStore.clearDriveCandidates();
						}
						void linkingService
							.collectRestoreCandidates(
								currentSongNodes.length > 0 ? currentSongNodes : songNodes,
								discoveryIsCurrent
							)
							.then((restore) => {
								if (restore && discoveryIsCurrent()) {
									workspaceStore.setDriveRestoreCandidates(restore);
								}
							})
							.catch(() => undefined);
					}
					return;
				}
				if (!discoveryIsCurrent()) return;
				// Discovery restored server links directly; any restore-step
				// offer from a previous (gated-off) pass is now superseded.
				// Advance the offer identity BEFORE clearing so a confirmation
				// already in flight fails its post-await guard.
				linkingService.invalidateRestoreOfferSet();
				workspaceStore.setDriveRestoreCandidates([]);

				// A fresh tree load (initial/subworkspace view) replaces the
				// candidate set; an expansion merges into it. Either way the
				// batch is labelled with the total loaded-song count.
				const existing = mode === 'merge' ? get(workspaceStore).driveCandidates : [];
				const freshPaths = new Set(candidates.map((c) => c.path));
				const loadedCount = linkingService.collectLoadedSongNodes(
					get(workspaceStore).treeStructure
				).length;
				workspaceStore.setDriveCandidates(
					[...existing.filter((c) => !freshPaths.has(c.path)), ...candidates],
					loadedCount > 0 ? loadedCount : paths.length
				);
				// Existing server links restore by folder id (folder ids
				// survive Drive renames); conflicts stay unresolved until
				// the user chooses explicitly.
				const models = buildModels();
				const restore: Record<string, string> = {};
				for (const candidate of candidates) {
					if (
						candidate.status === 'UNIQUE' &&
						candidate.linkedSimfileId &&
						!candidate.conflictSimfileId
					) {
						restore[candidate.path] = candidate.linkedSimfileId;
					}
				}
				if (Object.keys(restore).length > 0) {
					workspaceStore.applySongLinkIds(restore, models);
				}
				// Discovery gave no usable id to some songs (MISSING /
				// AMBIGUOUS with no server link) whose v2-cached association
				// survives on upgraded installs without native song_links:
				// offer the same owner-validated restore step as the
				// gated-off branch instead of dropping the cached link.
				const candidateByPath = new Map(candidates.map((c) => [c.path, c]));
				const restorableNodes = (
					currentSongNodes.length > 0 ? currentSongNodes : songNodes
				).filter((node) => {
					const candidate = candidateByPath.get(node.path);
					return (
						!candidate || (!candidate.linkedSimfileId && !candidate.candidateSimfileId)
					);
				});
				if (restorableNodes.length > 0 && discoveryIsCurrent()) {
					void linkingService
						.collectRestoreCandidates(restorableNodes, discoveryIsCurrent)
						.then((restoreOffers) => {
							if (restoreOffers && discoveryIsCurrent()) {
								workspaceStore.setDriveRestoreCandidates(restoreOffers);
							}
						})
						.catch(() => undefined);
				}
			} catch (error) {
				console.warn('Drive link hydration skipped:', error);
			}
		})();
	},

	/** Re-runs hydration/discovery over the whole currently loaded tree. */
	refreshDriveLinks: (): void => {
		const tree = get(workspaceStore).treeStructure;
		if (tree.length > 0) workspaceService.hydrateDriveLinks(tree);
	},

	/**
	 * Expands a tree node and loads its children
	 */
	expandTreeNode: async (nodePath: string): Promise<void> => {
		const transition = workspaceTransitionGeneration;
		const request = ++nextExpansionRequest;
		const snapshot = getWorkspaceSnapshot();
		expandRequests.set(nodePath, request);
		const canCommit = () =>
			workspaceService.isTransitionCurrent(transition) &&
			expandRequests.get(nodePath) === request &&
			isWorkspaceSnapshotCurrent(snapshot);
		try {
			// Get current node state to check if children are already loaded
			let currentNode: TreeNode | null = null;
			const unsubscribe = workspaceStore.subscribe((state) => {
				const findNode = (nodes: TreeNode[], path: string): TreeNode | null => {
					for (const node of nodes) {
						if (node.path === path) return node;
						const found = findNode(node.children, path);
						if (found) return found;
					}
					return null;
				};
				currentNode = findNode(state.treeStructure, nodePath);
			});
			unsubscribe();

			if (!currentNode || !canCommit()) return;

			// If children are already loaded, just expand
			if (currentNode.children.length > 0) {
				workspaceStore.updateTreeNode(nodePath, { isExpanded: true });
				if (expandRequests.get(nodePath) === request) {
					expandRequests.delete(nodePath);
				}
				return;
			}

			// Set loading state for the node
			workspaceStore.updateTreeNode(nodePath, { isLoading: true });

			const children = await desktopHost.loadTreeStructure<TreeNode[]>(nodePath);
			if (!canCommit()) return;

			// Update the node with newly loaded children and expanded state.
			// (No cached-identity hydration: device/server links are applied
			// by hydrateDriveLinks below.)
			workspaceStore.updateTreeNode(nodePath, {
				isExpanded: true,
				isLoading: false,
				children,
				hasChildren: children.length > 0
			});

			if (expandRequests.get(nodePath) === request) {
				expandRequests.delete(nodePath);
			}

			// Read-only discovery for the newly loaded songs.
			workspaceService.hydrateDriveLinks(children, 'merge');
		} catch (error) {
			console.error('Failed to expand tree node:', error);
			if (canCommit()) {
				workspaceStore.updateTreeNode(nodePath, { isLoading: false });
			}
		}
	},

	/**
	 * Collapses a tree node
	 */
	collapseTreeNode: (nodePath: string): void => {
		workspaceStore.updateTreeNode(nodePath, { isExpanded: false });
	},

	/**
	 * Sets the current sub-workspace
	 */
	setCurrentSubWorkspace: async (subWorkspace: string | null): Promise<void> => {
		await queueViewTransition(
			async () => {
				workspaceStore.setCurrentSubWorkspace(subWorkspace);
				await workspaceService.loadTreeStructure();
				// Note: loadTreeStructure already runs discovery, so no need to call it again here
			},
			() => undefined
		);
	},

	/**
	 * Clears the current workspace selection
	 */
	clearWorkspace: (): Promise<void> =>
		queueTrustTransition(
			async (transition) => {
				let nativeMutationCommitted = false;
				try {
					await desktopHost.clearWorkspaceRoot();
					nativeMutationCommitted = true;
					if (workspaceService.isTransitionCurrent(transition)) {
						workspaceStore.clearWorkspace();
					}
				} catch (error) {
					console.error('Failed to clear workspace:', error);
					if (workspaceService.isTransitionCurrent(transition)) {
						workspaceStore.setError('Failed to clear workspace directory');
					}
				} finally {
					if (
						nativeMutationCommitted &&
						!workspaceService.isTransitionCurrent(transition)
					) {
						queueAuthoritativeWorkspaceReconciliation();
					}
					finishLoading(transition);
				}
			},
			() => undefined
		),

	/**
	 * Selects a song and shows song details
	 */
	selectSong: (song: TreeNode): void => {
		workspaceStore.selectSong(song);
	},

	/**
	 * Closes song details and returns to workspace view
	 */
	closeSongDetails: (): void => {
		workspaceStore.closeSongDetails();
	},

	getTransitionGeneration: (): number => workspaceTransitionGeneration,

	isTransitionCurrent: (transition: number): boolean =>
		transition === workspaceTransitionGeneration,

	disposeOperations: (): void => {
		operationLifecycle += 1;
		beginWorkspaceTransition();
		loadingOwner = null;
		switchOwner = null;
		workspaceStore.setLoading(false);
	}
};
