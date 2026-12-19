import { get } from 'svelte/store';
import {
	workspaceStore,
	type DriveLinkCandidate,
	type DriveRestoreCandidate,
	type TreeNode
} from '../stores/workspaceStore';
import { authStore } from '../stores/authStore';
import { simFileStore } from '../stores/simFileStore';
import { linkageCacheService } from './linkageCacheService';
import { desktopHost } from './desktopHost';
import type { DriveBackupDiscoveryResult } from '$lib/lib/generated/native-api-contracts';
import { mapWithConcurrency } from '$lib/lib/concurrency';
import type { SimfileModel } from '@dtx/common';

// Scope captured before any await, passed to the native write as the
// comparison-only expected scope (native re-derives identity and refuses
// on mismatch if the account/workspace switched mid-flight).
const currentExpectedScope = (): { ownerId: string; workspacePath: string } => ({
	ownerId: String(get(authStore).user?.id ?? ''),
	workspacePath: get(workspaceStore).path || ''
});

// Two monotonic generations:
// - scope generation: bumped on every owner/workspace switch (observed via
//   store subscriptions, so a switch that lands and returns inside one
//   request window — A→B→A with identical values — is still detected).
//   Dependent writes use it to reject a superseded view.
// - request generation: bumped on every DISCOVERY request initiation
//   only, so overlapping same-scope discoveries are latest-wins. Read
//   responses carrying a stale request generation are discarded.
//   Restore collection has its own generation below and must NEVER bump
//   this counter: a collection spawned by discovery #1 would otherwise
//   supersede (and silently discard) a discovery #2 that started in the
//   microtask gap after #1's stale check.
let scopeGeneration = 0;
let requestGeneration = 0;
const scopeKeyOf = (scope: { ownerId: string; workspacePath: string }): string =>
	`${scope.ownerId}${String.fromCharCode(0)}${scope.workspacePath}${String.fromCharCode(0)}${
		get(workspaceStore).currentSubWorkspace ?? ''
	}`;
let trackedScopeKey: string | null = null;
let scopeTracking = false;
let scopeSubscriptionsInstalled = false;
const noteLinkingScope = (): void => {
	if (!scopeTracking) return;
	const key = scopeKeyOf(currentExpectedScope());
	if (trackedScopeKey === null) {
		trackedScopeKey = key;
		return;
	}
	if (key !== trackedScopeKey) {
		trackedScopeKey = key;
		scopeGeneration += 1;
		// Owner validations are per-owner display-cache entries: a scope
		// switch (login/logout/workspace) must never serve the previous
		// owner's cached entry.
		ownerValidationCache.clear();
	}
};
// Installed lazily on the first generation read: subscribing at module
// evaluation would read the stores before consumer test mocks initialize
// them. The synchronous initial emission is ignored; the first capture
// establishes the baseline.
const ensureScopeSubscriptions = (): void => {
	if (scopeSubscriptionsInstalled) return;
	scopeSubscriptionsInstalled = true;
	authStore.subscribe(noteLinkingScope);
	workspaceStore.subscribe(noteLinkingScope);
	scopeTracking = true;
};

/** Captures the current scope generation (write-flow stale-view guard). */
export const captureScopeGeneration = (): number => {
	ensureScopeSubscriptions();
	noteLinkingScope();
	return scopeGeneration;
};

export const isScopeGenerationCurrent = (generation: number): boolean => {
	ensureScopeSubscriptions();
	noteLinkingScope();
	return generation === scopeGeneration;
};

/**
 * Starts a read request and returns its per-request generation. Every
 * discovery/status initiation bumps the counter; a response may commit
 * only while its token is still the latest (see isLinkingRequestCurrent).
 */
export const captureLinkingGeneration = (): number => {
	ensureScopeSubscriptions();
	noteLinkingScope();
	requestGeneration += 1;
	return requestGeneration;
};

export const isLinkingRequestCurrent = (generation: number): boolean => {
	ensureScopeSubscriptions();
	return generation === requestGeneration;
};

// Restore-offer set generation: bumped only when the offer SET identity
// changes — a collection commits, offers are invalidated/cleared, or a
// confirmation re-keys the remainder. Candidates carry the generation
// they were collected under; confirmation refuses candidates from a
// superseded set and guards its writes/store update against a newer
// committed set landing mid-flight. Collection INITIATIONS bump only the
// separate collection generation below: a background collection still
// running must not stop an in-flight confirmation (it has not replaced
// the offers yet), while a collection superseded by a newer initiation,
// or by an invalidation, still aborts without committing.
let restoreOfferGeneration = 0;
let restoreCollectionGeneration = 0;
const bumpRestoreOfferGeneration = (): number => {
	restoreOfferGeneration += 1;
	return restoreOfferGeneration;
};
const beginRestoreCollection = (): number => {
	restoreCollectionGeneration += 1;
	return restoreCollectionGeneration;
};
const isRestoreCollectionCurrent = (generation: number): boolean =>
	generation === restoreCollectionGeneration;
const isRestoreOfferGenerationCurrent = (generation: number): boolean =>
	generation === restoreOfferGeneration;
/** Current offer-set generation (read-only; used by confirmation/tests). */
export const currentRestoreOfferGeneration = (): number => restoreOfferGeneration;

/**
 * Marks the current restore-offer set as superseded/cleared. Bumps the
 * offer generation so any late confirmation (including one with a native
 * write already in flight) fails its post-await guard and cannot apply or
 * repopulate state. Call wherever offers are cleared outside a collection.
 */
export const invalidateRestoreOfferSet = (): void => {
	bumpRestoreOfferGeneration();
};

/**
 * Link currently SHOWN for a path (null when absent). The tree conflates
 * durable device links with in-memory-only server-restored links, so this
 * is only a fallback for when the native device read is unavailable —
 * device decisions must read native song_links (see readDeviceLinkMap).
 */
const shownLinkAtPath = (path: string): string | null => {
	const nodes = linkingService.collectLoadedSongNodes(get(workspaceStore).treeStructure ?? []);
	const node = nodes.find((n) => n.path === path);
	return node?.linkedSimFileId ? String(node.linkedSimFileId) : null;
};

/**
 * Authoritative device associations from native song_links, keyed by
 * path (null when the device has no entry). Returns undefined when the
 * native read is unavailable, so callers fall back to the shown tree
 * association instead of treating every device link as absent.
 */
const readDeviceLinkMap = async (
	paths: string[]
): Promise<Map<string, string | null> | undefined> => {
	try {
		const links = await desktopHost.readWorkspaceSongLinks?.(paths);
		if (!links || typeof links !== 'object') return undefined;
		return new Map(paths.map((p) => [p, links[p] ? String(links[p]) : null]));
	} catch {
		return undefined;
	}
};

/**
 * Device association prior for a path, read from native song_links
 * before a confirmation's server write so the conditional native device
 * write can distinguish "still the captured association" from a newer
 * manual link or an explicit unlink that landed while the write flew.
 * A server-restored (in-memory-only) link correctly reads as absent:
 * keying the conditional write on it would report 'changed' against
 * the absent native entry and save nothing on the device.
 */
const deviceLinkPriorAtPath = async (path: string): Promise<string | null> => {
	const links = await readDeviceLinkMap([path]);
	if (links) return links.get(path) ?? null;
	return shownLinkAtPath(path);
};

/**
 * Shared same-song operation guard: one Drive link/unlink operation per
 * path (owner+workspace scoped) at a time across batch confirmation,
 * SongDetails, and single confirmations. Without it, an explicit unlink
 * landing while a batch confirmation's server write is pending removes
 * only the device entry (localOnly) or unlinks on the server first —
 * either way the pending link then lands on the server and rediscovery
 * restores it, undoing the user's unlink. Conflicting operations are
 * refused ('busy' for unlink, false for confirm) so the initiating UI
 * can surface visible state instead of silently diverging.
 */
const linkOperationByPath = new Map<string, symbol>();
const linkOperationKey = (path: string): string => {
	const scope = currentExpectedScope();
	return `${scope.ownerId}${String.fromCharCode(0)}${scope.workspacePath}${String.fromCharCode(0)}${path}`;
};
/** Registers an operation for path; null when one is already in flight. */
export const tryBeginLinkOperation = (path: string): (() => void) | null => {
	const key = linkOperationKey(path);
	if (linkOperationByPath.has(key)) return null;
	const token = Symbol(path);
	linkOperationByPath.set(key, token);
	return () => {
		if (linkOperationByPath.get(key) === token) linkOperationByPath.delete(key);
	};
};

type OwnedSimfileInfo = Awaited<ReturnType<typeof desktopHost.simfileDriveBackup>>;

/**
 * Owner validation for discovery candidates and restore offers: a
 * successful simfileDriveBackup read proves the id is an owned catalog
 * row for the given owner. Successes are cached per owner+simfile (and
 * deduplicated while in flight) so repeated discovery over the loaded
 * tree — every load and folder expansion — does not re-issue one API
 * call per candidate. Failures are never cached (a transient failure
 * must retry next time, and ownership is rechecked fresh before any
 * write in confirmRestoreCandidates). Cached info is display-only
 * (folder id/name); link writes always go through the server contract.
 */
// Owner-validation fanout (discovery candidates + restore offers) is
// bounded GLOBALLY: the per-call-site mapWithConcurrency limits alone
// would still let two concurrent batches exceed the cap, so every
// in-flight simfileDriveBackup read shares one semaphore across all
// active batches. A small internal semaphore keeps this dependency-free.
const OWNERSHIP_VALIDATION_CONCURRENCY = 6;
let ownershipValidationInFlight = 0;
const ownershipValidationWaiters: Array<() => void> = [];
const acquireOwnershipValidationSlot = (): Promise<void> => {
	if (ownershipValidationInFlight < OWNERSHIP_VALIDATION_CONCURRENCY) {
		ownershipValidationInFlight += 1;
		return Promise.resolve();
	}
	return new Promise((resolve) => {
		ownershipValidationWaiters.push(() => {
			ownershipValidationInFlight += 1;
			resolve();
		});
	});
};
const releaseOwnershipValidationSlot = (): void => {
	ownershipValidationInFlight -= 1;
	ownershipValidationWaiters.shift()?.();
};

interface OwnerValidationEntry {
	// Relevance predicates of callers still awaiting this validation.
	// Every registered waiter is by definition still blocked on the
	// shared promise, so its predicate answers "does my request still
	// need this read": a queued validation issues its IPC only while at
	// least one waiter is still relevant — a fully superseded/stale
	// batch never triggers the call.
	waiters: Array<() => boolean>;
	promise: Promise<{ owned: true; info: OwnedSimfileInfo } | { owned: false }>;
	done: boolean;
}
const ownerValidationCache = new Map<string, OwnerValidationEntry>();
const validateSimfileOwned = (
	ownerId: string,
	simfileId: string,
	isRelevant: () => boolean = () => true
): Promise<{ owned: true; info: OwnedSimfileInfo } | { owned: false }> => {
	const key = `${ownerId}${String.fromCharCode(0)}${simfileId}`;
	const existing = ownerValidationCache.get(key);
	if (existing) {
		// Deduplication: a still-pending validation accepts another
		// waiter; a settled (cached-success) entry just hands back the
		// resolved result — no IPC either way.
		if (!existing.done) existing.waiters.push(isRelevant);
		return existing.promise;
	}
	const waiters: Array<() => boolean> = [isRelevant];
	const entry: OwnerValidationEntry = {
		waiters,
		done: false,
		promise: Promise.resolve({ owned: false as const })
	};
	entry.promise = (async () => {
		await acquireOwnershipValidationSlot();
		let result: { owned: true; info: OwnedSimfileInfo } | { owned: false } = {
			owned: false as const
		};
		try {
			// After any semaphore wait, issue the read only while at
			// least one waiter still needs it AND the captured owner
			// is still the current scope: a validation queued under
			// account A must never run under account B, and a request
			// superseded while queued (A→B→A included — the predicates
			// carry scope/request generations) must not issue IPC.
			const anyRelevant = waiters.some((waiter) => {
				try {
					return waiter();
				} catch {
					return false;
				}
			});
			if (!anyRelevant || currentExpectedScope().ownerId !== ownerId) {
				return result;
			}
			const info = await desktopHost.simfileDriveBackup(simfileId);
			result = { owned: true as const, info };
			return result;
		} catch {
			return result;
		} finally {
			// Settle and evict BEFORE releasing the slot: release wakes
			// queued waiters synchronously, and a fresh caller resuming
			// in that microtask gap must not observe a settled failure
			// still cached as pending.
			entry.done = true;
			// Settled entries are served from the resolved promise and never
			// consult waiters again: drop the relevance closures so a cached
			// success does not retain them for the cache's lifetime.
			entry.waiters.length = 0;
			if (ownerValidationCache.get(key) === entry) {
				// Failures are never cached. Neither is a success that resolved
				// after an account switch: the read ran under whatever session
				// was current at call time, so it must not be retained under the
				// captured owner's key.
				if (!result.owned || currentExpectedScope().ownerId !== ownerId) {
					ownerValidationCache.delete(key);
				}
			}
			releaseOwnershipValidationSlot();
		}
	})();
	ownerValidationCache.set(key, entry);
	return entry.promise;
};

/**
 * Uncached ownership validation for the restore-confirmation recheck:
 * a cached discovery/collection result must never stand in for the
 * pre-write ownership proof. The read still shares the global
 * ownership-validation semaphore and re-verifies scope/currency after
 * admission, so a queued confirmation cannot issue IPC under a stale
 * scope or push total in-flight validations past the cap.
 */
const validateSimfileOwnedFresh = async (
	simfileId: string,
	ownerId: string,
	isCurrent: () => boolean
): Promise<boolean> => {
	await acquireOwnershipValidationSlot();
	try {
		if (currentExpectedScope().ownerId !== ownerId || !isCurrent()) return false;
		await desktopHost.simfileDriveBackup(simfileId);
		return true;
	} catch {
		return false;
	} finally {
		releaseOwnershipValidationSlot();
	}
};

/** Drops one owner's cached validation for a simfile (link/unlink mutations). */
const forgetOwnerValidation = (ownerId: string, simfileId: string): void => {
	ownerValidationCache.delete(`${ownerId}${String.fromCharCode(0)}${simfileId}`);
};

const modelsById = (): Map<string, SimfileModel> => {
	const map = new Map<string, SimfileModel>();
	for (const simFile of get(simFileStore).userSimFiles) {
		map.set(String(simFile.id), simFile);
	}
	return map;
};

const DRIVE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const DRIVE_HOSTS = new Set(['drive.google.com', 'www.drive.google.com']);

/**
 * A catalog ownership/missing failure is definitive: no server Drive source
 * exists for this caller to unlink, so only the device association can be
 * removed. Network/auth/server failures are transient and must not be
 * treated as confirmed absence.
 */
export const isDefinitiveCatalogOwnershipError = (error: unknown): boolean => {
	const message = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
	return /^(?:FORBIDDEN|NOT_FOUND)(?::|\b)/.test(message.trimStart());
};

/** True only when the catalog row itself is gone (not merely non-owned). */
export const isCatalogRecordMissingError = (error: unknown): boolean => {
	const message = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
	return /^NOT_FOUND(?::|\b)/.test(message.trimStart());
};

/**
 * Parses a user-supplied Drive folder ID or recognized Drive URL into a
 * bare folder ID (same shapes the API accepts). Pure string handling —
 * nothing is fetched. Returns null for anything else, so manual-link and
 * open actions only ever act on a validated ID.
 */
export const parseDriveFolderIdOrUrl = (input: string): string | null => {
	const trimmed = input.trim();
	if (!trimmed || trimmed.length > 2048 || /\s/.test(trimmed)) return null;
	if (DRIVE_ID_PATTERN.test(trimmed)) return trimmed;
	if (!trimmed.startsWith('https://')) return null;
	let url: URL;
	try {
		url = new URL(trimmed);
	} catch {
		return null;
	}
	if (url.username || url.password || !DRIVE_HOSTS.has(url.hostname)) return null;
	const segments = url.pathname
		.split('/')
		.filter((segment) => segment.length > 0)
		.map((segment) => {
			try {
				return decodeURIComponent(segment);
			} catch {
				return segment;
			}
		});
	for (let i = 0; i < segments.length - 1; i += 1) {
		if (segments[i] === 'folders' || segments[i] === 'd') {
			const candidate = segments[i + 1];
			return DRIVE_ID_PATTERN.test(candidate) ? candidate : null;
		}
	}
	const queryId = url.searchParams.get('id');
	if (queryId && DRIVE_ID_PATTERN.test(queryId)) return queryId;
	return null;
};

const confirmCandidateImpl = async (
	candidate: DriveLinkCandidate,
	folderId: string | null = candidate.folderId,
	options: {
		replace?: boolean;
		isCurrent?: () => boolean;
		expectedDeviceSimfileId?: string | null;
	} = {}
): Promise<boolean> => {
	const simfileId = candidate.linkedSimfileId ?? candidate.candidateSimfileId;
	if (!simfileId || !folderId) return false;
	// A conflicting local association must be resolved explicitly first
	// (resolveConflict), unless this confirmation is for the local id
	// itself (an explicit relink of the device-linked song).
	if (candidate.conflictSimfileId && simfileId !== candidate.conflictSimfileId) return false;
	const isCurrent = options.isCurrent ?? (() => true);
	const generation = captureScopeGeneration();
	const expected = currentExpectedScope();
	// The captured scope is re-verified after EVERY await: a native
	// scope rejection (account/workspace switch while the server call
	// or the device persist was in flight) suppresses all success
	// state below, even when the caller's view guard still passes.
	const scopeStillCurrent = () => {
		const now = currentExpectedScope();
		return now.ownerId === expected.ownerId && now.workspacePath === expected.workspacePath;
	};
	const staleScope = () =>
		!isCurrent() || !scopeStillCurrent() || !isScopeGenerationCurrent(generation);
	// Captured before the server write: the conditional device write
	// below only lands while the entry still equals this association.
	const expectedDeviceId =
		options.expectedDeviceSimfileId !== undefined
			? options.expectedDeviceSimfileId
			: await deviceLinkPriorAtPath(candidate.path);
	// Recheck immediately before the server write, including after the
	// native prior read: a scope/view switch during that read must not
	// turn into a server association under the new context.
	if (staleScope()) return false;
	let linkResult: Awaited<ReturnType<typeof desktopHost.linkBackupFolder>>;
	try {
		linkResult = await desktopHost.linkBackupFolder({
			simfileId,
			folderId,
			replace: options.replace ?? false
		});
	} catch (error) {
		console.warn('Drive backup link failed:', error);
		// A rejection landing after a scope switch is stale-view noise:
		// suppress it instead of surfacing under the new owner/view.
		if (staleScope()) return false;
		throw error instanceof Error ? error : new Error('Failed to link Drive backup folder.');
	}
	if (!linkResult.success) {
		// Server rejection (outside root, folder held by another simfile,
		// …): surface the detail to the individual-action UI instead of
		// silently restoring the unchanged panel. Batch callers catch
		// and count it failed. Stale-scope results stay suppressed.
		if (staleScope()) return false;
		const message = linkResult.error || 'Failed to link Drive backup folder.';
		throw new Error(
			linkResult.existingSimfileId
				? `${message} (simfile ${linkResult.existingSimfileId})`
				: message
		);
	}
	// The server write landed, but the view/owner may have changed while
	// it was pending: skip the native write and all store updates.
	if (!isCurrent() || !scopeStillCurrent() || !isScopeGenerationCurrent(generation)) return false;
	// The server association changed: any cached validation for this
	// simfile (folder id/name) is now stale display data.
	forgetOwnerValidation(expected.ownerId, simfileId);
	// Conditional device write, keyed on the captured association: a
	// newer same-scope device association that landed while the server
	// write was in flight is preserved natively and reported 'changed'
	// instead of being overwritten. (Explicit unlink/conflicting
	// confirmations for this path are refused by the shared operation
	// guard while this write is in flight.)
	let writeStatus: string;
	try {
		writeStatus = await desktopHost.setWorkspaceSongLinkIfValue(
			candidate.path,
			simfileId,
			expectedDeviceId,
			expected.ownerId,
			expected.workspacePath
		);
	} catch (error) {
		// A rejection after a scope switch (native expected-scope guard)
		// is stale-view noise, not a disk failure: suppress it so no
		// error/state surfaces under the new owner or view.
		if (!isCurrent() || !scopeStillCurrent() || !isScopeGenerationCurrent(generation))
			return false;
		// Disk failure is surfaced distinctly from server-linked
		// success: the server link exists (rediscovery restores it),
		// but this confirmation must not present as fully linked —
		// no store application, and callers show the device error.
		console.warn('Failed to persist device song link:', error);
		// The server association landed before the device failure:
		// invalidate any cached SongDetails status for this song.
		workspaceStore.bumpDriveLinkMutationSeq();
		throw new Error(
			'Drive backup link was saved on the server, but could not be saved on this device.'
		);
	}
	if (!isCurrent() || !scopeStillCurrent() || !isScopeGenerationCurrent(generation)) return false;
	if (writeStatus === 'changed') {
		// Newer device association preserved: apply nothing over it. The
		// server association landed, so the candidate is consumed;
		// rediscovery surfaces the divergence as an explicit conflict.
		workspaceStore.bumpDriveLinkMutationSeq();
		workspaceStore.removeDriveCandidate(candidate.path);
		return true;
	}
	workspaceStore.applySongLinkIds({ [candidate.path]: simfileId }, modelsById());
	workspaceStore.bumpDriveLinkMutationSeq();
	workspaceStore.removeDriveCandidate(candidate.path);
	return true;
};

const unlinkDriveFolderImpl = async (
	node: Pick<TreeNode, 'path' | 'linkedSimFileId'>,
	options: { retainLocal?: boolean; localOnly?: boolean; catalogRecordMissing?: boolean } = {}
): Promise<
	| 'removed'
	| 'absent'
	| 'changed'
	| 'server-failed'
	| 'device-failed'
	| 'retained'
	| 'stale'
	| 'missing-record'
> => {
	const simfileId = node.linkedSimFileId ? String(node.linkedSimFileId) : null;
	if (!simfileId) return 'device-failed';
	// Initiating scope, verified natively at removal time: a switch
	// during the server unlink must not delete the new scope's entry.
	const expected = currentExpectedScope();
	const generation = captureScopeGeneration();
	let catalogRecordMissing = options.catalogRecordMissing === true;
	// Re-verified after EVERY await, before any store/tree update. The
	// generation catches an A→B→A switch that restores the same values.
	const scopeStillCurrent = () => {
		const now = currentExpectedScope();
		return (
			now.ownerId === expected.ownerId &&
			now.workspacePath === expected.workspacePath &&
			isScopeGenerationCurrent(generation)
		);
	};
	if (!options.localOnly) {
		try {
			await desktopHost.unlinkBackupFolder(simfileId);
		} catch (error) {
			if (!scopeStillCurrent()) return 'stale';
			if (!isDefinitiveCatalogOwnershipError(error)) {
				console.warn('Drive backup unlink failed; local link retained:', error);
				return 'server-failed';
			}
			// Non-owned or deleted catalog record: there is no owned server
			// source to clear, so continue to device-only removal below.
			catalogRecordMissing ||= isCatalogRecordMissingError(error);
		}
		if (!scopeStillCurrent()) return 'stale';
		// Server association cleared: cached validation display data
		// for this simfile is stale.
		forgetOwnerValidation(expected.ownerId, simfileId);
	}
	if (options.retainLocal) {
		// R2-only retention points at an existing catalog record. When that
		// record is already gone there is nothing to retain, so stop before
		// writing the device id: the user must explicitly opt into removal.
		if (catalogRecordMissing) return 'missing-record';
		// Persist the scoped device id BEFORE reporting retention: a
		// server-restored (in-memory-only) link otherwise vanishes on
		// reload instead of surviving as the retained R2-only link.
		// Conditional: a newer association created while the unlink
		// was pending is preserved ('changed'), never overwritten.
		let retainStatus: string;
		try {
			retainStatus = await desktopHost.setWorkspaceSongLinkIfCurrent(
				node.path,
				simfileId,
				expected.ownerId,
				expected.workspacePath
			);
		} catch (error) {
			if (!scopeStillCurrent()) return 'stale';
			console.warn('Failed to persist retained device song link:', error);
			return 'device-failed';
		}
		if (!scopeStillCurrent()) return 'stale';
		if (retainStatus === 'changed') return 'changed';
		workspaceStore.removeDriveCandidate(node.path);
		return 'retained';
	}
	// 'removed' (matched entry deleted) and 'absent' (no device entry —
	// link was server-restored; reconcile tree to the just-unlinked
	// server state) both clear the matching in-memory link. 'changed'
	// preserves it; a native failure preserves everything.
	let status: string;
	try {
		status = await desktopHost.removeWorkspaceSongLink(
			node.path,
			simfileId,
			expected.ownerId,
			expected.workspacePath
		);
	} catch (error) {
		if (!scopeStillCurrent()) return 'stale';
		console.warn('Failed to remove device song link:', error);
		return 'device-failed';
	}
	if (!scopeStillCurrent()) return 'stale';
	if (status === 'removed' || status === 'absent') {
		workspaceStore.unlinkSimFileFromFolder(node.path, simfileId);
		workspaceStore.removeDriveCandidate(node.path);
		return status;
	}
	workspaceStore.removeDriveCandidate(node.path);
	return 'changed';
};

const resolveConflictImpl = async (
	candidate: DriveLinkCandidate,
	useServerLink: boolean
): Promise<'resolved' | 'changed' | 'failed' | 'busy' | 'stale'> => {
	if (useServerLink && candidate.linkedSimfileId) {
		const expected = currentExpectedScope();
		const generation = captureScopeGeneration();
		const scopeStillCurrent = () => {
			const now = currentExpectedScope();
			return (
				now.ownerId === expected.ownerId &&
				now.workspacePath === expected.workspacePath &&
				isScopeGenerationCurrent(generation)
			);
		};
		// Conditional device write keyed on the conflicted association this
		// resolution replaces: a newer link (manual pick, confirmation,
		// unlink+relink, or a late update persist) landing while this runs
		// is preserved and reported 'changed' instead of overwritten. When
		// the candidate carries no conflict id, key on the live device
		// prior so the write still cannot clobber an unseen association.
		const expectedCurrent =
			candidate.conflictSimfileId ?? (await deviceLinkPriorAtPath(candidate.path));
		if (!scopeStillCurrent()) return 'stale';
		let writeStatus: string;
		try {
			writeStatus = await desktopHost.setWorkspaceSongLinkIfValue(
				candidate.path,
				candidate.linkedSimfileId,
				expectedCurrent,
				expected.ownerId,
				expected.workspacePath
			);
		} catch (error) {
			console.warn('Failed to persist resolved song link:', error);
			if (!scopeStillCurrent()) return 'stale';
			return 'failed';
		}
		if (!scopeStillCurrent()) return 'stale';
		if (writeStatus === 'changed') return 'changed';
		if (writeStatus !== 'set') return 'failed';
		workspaceStore.applySongLinkIds(
			{ [candidate.path]: candidate.linkedSimfileId },
			modelsById()
		);
	}
	workspaceStore.removeDriveCandidate(candidate.path);
	return 'resolved';
};

/**
 * Drive-backup discovery + explicit-link orchestration.
 *
 * Discovery NEVER writes: it only produces candidates. A link is created or
 * restored on the server exclusively through explicit confirmation of a
 * unique folder with an owned candidate id. The old title/fuzzy auto-link
 * paths are gone; v2-cache ids are one-time candidates (owner-validated
 * before use), never authoritative identity.
 */
export const linkingService = {
	/** Current scope generation (bumped on owner/workspace switches). */
	captureGeneration: captureScopeGeneration,
	/** Whether a captured scope generation is still current. */
	isGenerationCurrent: isScopeGenerationCurrent,
	/** Current restore-offer-set generation (see confirmRestoreCandidates). */
	currentRestoreOfferGeneration,
	/** Mark the current restore-offer set as superseded/cleared. */
	invalidateRestoreOfferSet,
	/** Drops every cached owner validation (cache clear / logout paths). */
	invalidateOwnerValidationCache: (): void => {
		ownerValidationCache.clear();
	},

	/**
	 * Device association prior for a path (native song_links, shown-link
	 * fallback): the expected-current value for conditional device writes
	 * outside the confirmation flow (manual catalog link, conflict
	 * resolution without a recorded conflict id).
	 */
	deviceLinkPriorAtPath,

	/** Loaded song folders (nodes with DTX files) anywhere in the tree. */
	collectLoadedSongNodes: (nodes: TreeNode[]): TreeNode[] => {
		const result: TreeNode[] = [];
		const traverse = (nodeList: TreeNode[]) => {
			nodeList.forEach((node) => {
				if (node.containsDtxFiles) result.push(node);
				if (node.children.length > 0) traverse(node.children);
			});
		};
		traverse(nodes);
		return result;
	},

	/**
	 * Pure mapping from native discovery rows (zipped with the song nodes by
	 * index — native guarantees input order) to candidate rows. A local
	 * device link that disagrees with the server-linked id is a conflict,
	 * never silently overwritten.
	 */
	buildCandidates: (
		nodes: TreeNode[],
		results: DriveBackupDiscoveryResult[],
		v2CandidateIdByPath: Map<string, string>,
		// Authoritative native device links by path (discovery supplies
		// these). Without them the shown tree association is used — but
		// that conflates server-restored in-memory links with durable
		// device links, producing false conflicts against a server link
		// that changed elsewhere.
		deviceIdByPath?: Map<string, string | null>
	): DriveLinkCandidate[] => {
		if (nodes.length !== results.length) return [];
		return nodes.map((node, index) => {
			const result = results[index];
			const localId = deviceIdByPath
				? (deviceIdByPath.get(node.path) ?? null)
				: node.linkedSimFileId
					? String(node.linkedSimFileId)
					: null;
			const linkedId = result.linkedSimfileId ? String(result.linkedSimfileId) : null;
			return {
				path: node.path,
				name: node.name,
				status: result.status,
				folderId: result.folderId,
				folderName: result.folderName,
				linkedSimfileId: linkedId,
				candidates: result.candidates.map((c) => ({
					folderId: c.folderId,
					folderName: c.folderName,
					linkedSimfileId: c.linkedSimfileId ? String(c.linkedSimfileId) : null
				})),
				// Discovery precedence: the durable device id (native
				// song_links) wins over the disposable v2 cache id, which
				// may be stale.
				candidateSimfileId:
					result.status === 'UNIQUE' && !linkedId
						? (localId ?? v2CandidateIdByPath.get(node.path) ?? null)
						: null,
				conflictSimfileId: localId && linkedId && localId !== linkedId ? localId : null
			};
		});
	},

	/**
	 * Batch-confirmable rows: an exact unique folder plus an owned candidate
	 * id (server-linked or owner-validated v2), with no local conflict.
	 * Ambiguous, missing, invalid, and conflicting rows always need an
	 * individual explicit choice.
	 */
	isBatchConfirmable: (candidate: DriveLinkCandidate): boolean =>
		candidate.status === 'UNIQUE' &&
		candidate.conflictSimfileId === null &&
		!!candidate.folderId &&
		!!(candidate.linkedSimfileId ?? candidate.candidateSimfileId),

	/**
	 * Runs read-only discovery for the loaded song nodes. Returns null when
	 * the result went stale (owner/root/view changed mid-flight) or discovery
	 * failed (e.g. wrong account / setup required) — callers must discard
	 * null and change nothing. A SUPERSEDED request (newer discovery/status
	 * request or a scope/view change) returns the distinct `'stale'`
	 * outcome: callers must discard it without any fallback, clearing, or
	 * further request that could cancel the newer one.
	 */
	discoverCandidates: async (
		nodes: TreeNode[],
		isCurrent: () => boolean
	): Promise<DriveLinkCandidate[] | null | 'stale'> => {
		if (nodes.length === 0) return [];
		// Per-request token: a newer same-scope discovery supersedes this
		// one. Scope token: an A→B→A switch between checks also discards it.
		const scopeToken = captureScopeGeneration();
		const requestToken = captureLinkingGeneration();
		const stale = () =>
			!isCurrent() ||
			!isScopeGenerationCurrent(scopeToken) ||
			!isLinkingRequestCurrent(requestToken);
		let results: DriveBackupDiscoveryResult[];
		try {
			results = await desktopHost.discoverBackupFolders(nodes.map((n) => n.path));
		} catch (error) {
			// A rejection after this request was superseded is still a STALE
			// outcome, never a failure: returning null here would trigger the
			// caller's restore fallback and cancel the newer request.
			if (stale()) return 'stale';
			console.warn('Drive backup discovery unavailable:', error);
			return null;
		}
		if (stale()) return 'stale';

		// Device provenance from native song_links: shown tree links may
		// be server-restored in-memory only and must not read as device
		// links (false conflicts, wrong conditional-write priors).
		const deviceIdByPath = await readDeviceLinkMap(nodes.map((n) => n.path));
		if (stale()) return 'stale';

		const v2CandidateIdByPath = new Map<string, string>();
		for (const node of nodes) {
			const cached = linkageCacheService.getLinkage(node.path);
			if (cached?.linkedSimFileId) {
				v2CandidateIdByPath.set(node.path, String(cached.linkedSimFileId));
			}
		}
		const candidates = linkingService.buildCandidates(
			nodes,
			results,
			v2CandidateIdByPath,
			deviceIdByPath
		);
		if (candidates.length === 0 && nodes.length > 0) return null;

		// Owner-validate candidates (bounded fanout; successful validations
		// are cached per owner, so re-discovery on later loads/expansions
		// does not re-issue a call per candidate): a successful read
		// (linked or unlinked) proves the id is an owned catalog row;
		// FORBIDDEN / NOT_FOUND drops the candidate.
		const ownerId = currentExpectedScope().ownerId;
		await mapWithConcurrency(
			candidates,
			OWNERSHIP_VALIDATION_CONCURRENCY,
			async (candidate) => {
				if (!candidate.candidateSimfileId) return;
				// Stop scheduling validation work once this request is
				// stale: the result is discarded below either way, so
				// queued candidates must not keep issuing IPC reads. The
				// same predicate rides the shared validation so a read
				// queued behind the semaphore is skipped when no waiter
				// still needs it.
				if (stale()) return;
				const validated = await validateSimfileOwned(
					ownerId,
					candidate.candidateSimfileId,
					() => !stale()
				);
				if (!validated.owned) candidate.candidateSimfileId = null;
			}
		);
		if (stale()) return 'stale';
		return candidates;
	},

	/**
	 * Explicitly links one confirmed candidate through the server.
	 * `options.replace` carries explicit replacement intent for a
	 * user-confirmed relink of a simfile that already has a (stale) source;
	 * the server rejects a different-folder link without it.
	 * `options.isCurrent` (view/owner generation) is rechecked after the
	 * server write and again before the store updates: a switch while the
	 * server request was pending must not produce the native device write
	 * or any store mutation under the new context.
	 * `options.expectedDeviceSimfileId` carries the device association
	 * captured when the confirmation was initiated (batch start); when
	 * omitted it is captured here, before the server write. The device
	 * write is conditional on it still being current at write time.
	 * The shared per-path operation guard refuses a concurrent
	 * confirmation for the same path (false), and scope/current is
	 * rechecked after the prior capture, immediately before the
	 * server write.
	 */
	confirmCandidate: async (
		candidate: DriveLinkCandidate,
		folderId: string | null = candidate.folderId,
		options: {
			replace?: boolean;
			isCurrent?: () => boolean;
			expectedDeviceSimfileId?: string | null;
		} = {}
	): Promise<boolean> => {
		const release = tryBeginLinkOperation(candidate.path);
		if (!release) return false;
		try {
			return await confirmCandidateImpl(candidate, folderId, options);
		} finally {
			release();
		}
	},

	/**
	 * Confirms every batch-confirmable candidate, in order. `isCurrent` is
	 * rechecked before EACH write: when the owner or view changed mid-batch,
	 * the remaining confirmations are aborted (`stopped: true`) instead of
	 * writing associations the user is no longer viewing.
	 */
	confirmCandidates: async (
		candidates: DriveLinkCandidate[],
		isCurrent: () => boolean = () => true
	): Promise<{ linked: string[]; failed: string[]; stopped: boolean }> => {
		const linked: string[] = [];
		const failed: string[] = [];
		let stopped = false;
		const generation = captureScopeGeneration();
		const current = () => isCurrent() && isScopeGenerationCurrent(generation);
		// Device associations captured at batch start, from native
		// song_links (shown tree links may be server-restored only): an
		// explicit unlink landing before a candidate's own server write
		// must not be recreated by that candidate's conditional write.
		const shownPriorByPath = new Map(
			linkingService
				.collectLoadedSongNodes(get(workspaceStore).treeStructure ?? [])
				.map((n) => [n.path, n.linkedSimFileId ? String(n.linkedSimFileId) : null])
		);
		const batchPaths = candidates
			.filter((c) => linkingService.isBatchConfirmable(c))
			.map((c) => c.path);
		const priorByPath =
			batchPaths.length > 0
				? ((await readDeviceLinkMap(batchPaths)) ?? shownPriorByPath)
				: shownPriorByPath;
		for (const candidate of candidates) {
			if (!linkingService.isBatchConfirmable(candidate)) continue;
			if (!current()) {
				stopped = true;
				break;
			}
			// Recheck the candidate immediately before its server write:
			// an explicit unlink (or manual link) landing after batch
			// start removes it from the candidate store, so a stale
			// snapshot must not recreate the association the user just
			// removed. Rediscovery can re-add the same path as a different
			// row (for example, an unlinked unique folder), so path presence
			// alone is not enough: the live row must still be batch-confirmable
			// for the same folder and simfile target. Counts as failed (visible
			// in the batch summary); the remainder of the batch continues.
			// Skipped when the store snapshot carries no candidate list (test
			// doubles).
			const targetSimfileId = candidate.linkedSimfileId ?? candidate.candidateSimfileId;
			const currentCandidates = get(workspaceStore).driveCandidates;
			const currentCandidate = Array.isArray(currentCandidates)
				? currentCandidates.find((c) => c.path === candidate.path)
				: undefined;
			if (
				Array.isArray(currentCandidates) &&
				(!currentCandidate ||
					!linkingService.isBatchConfirmable(currentCandidate) ||
					currentCandidate.folderId !== candidate.folderId ||
					(currentCandidate.linkedSimfileId ?? currentCandidate.candidateSimfileId) !==
						targetSimfileId)
			) {
				failed.push(candidate.path);
				continue;
			}
			// Reject a stale candidate whose target disagrees with the current
			// device association (e.g. a manual catalog link landed after
			// discovery) instead of overwriting that association.
			const devicePrior = priorByPath.get(candidate.path) ?? null;
			if (devicePrior !== null && targetSimfileId !== devicePrior) {
				failed.push(candidate.path);
				continue;
			}
			let ok = false;
			try {
				ok = await linkingService.confirmCandidate(candidate, candidate.folderId, {
					isCurrent: current,
					expectedDeviceSimfileId: priorByPath.get(candidate.path) ?? null
				});
			} catch {
				// Device-persist failure surfaced distinctly: the candidate
				// counts as failed (server link exists; rediscovery restores).
				ok = false;
			}
			(ok ? linked : failed).push(candidate.path);
			// A switch during this candidate's server request aborts the
			// remainder (confirmCandidate already skipped its local writes).
			if (!current()) {
				stopped = true;
				break;
			}
		}
		return { linked, failed, stopped };
	},

	/**
	 * Explicit resolution of a conflicting local association. Uses the shared
	 * per-path operation guard (same coordination as confirm/unlink) so it
	 * cannot overlap another same-path link operation, and the device write is
	 * conditional on the conflicted association still being current.
	 *
	 * Returns 'resolved' (link applied / candidate dropped), 'changed' (a
	 * newer device association was preserved — nothing was applied),
	 * 'failed' (device write failed or returned an unexpected status),
	 * 'busy' (another same-path operation is in flight), or 'stale'
	 * (owner/workspace switched mid-flight; nothing may surface under the
	 * new scope).
	 */
	resolveConflict: async (
		candidate: DriveLinkCandidate,
		useServerLink: boolean
	): Promise<'resolved' | 'changed' | 'failed' | 'busy' | 'stale'> => {
		const release = tryBeginLinkOperation(candidate.path);
		if (!release) return 'busy';
		try {
			return await resolveConflictImpl(candidate, useServerLink);
		} finally {
			release();
		}
	},

	/**
	 * Upgrade restore step, collection phase: previously-linked songs whose
	 * link exists only as a disposable v2-cache id (native song_links is
	 * empty on upgraded installs, and discovery may be gated off). Each id
	 * is validated as owned through simfileDriveBackup — an ownership-only
	 * check that succeeds without a live Drive grant/root readiness — and
	 * only validated ids are offered. Durable device ids already applied
	 * to the node take precedence and are never re-offered. Writes nothing.
	 * Returns null when the scope went stale mid-validation.
	 */
	collectRestoreCandidates: async (
		nodes: TreeNode[],
		isCurrent: () => boolean
	): Promise<DriveRestoreCandidate[] | null> => {
		const scopeToken = captureScopeGeneration();
		// Initiation supersedes only other COLLECTIONS (and is itself
		// discarded by an invalidation). It must not bump the offer-set
		// generation: a still-running background collection would stop
		// every in-flight confirmation even though it has not replaced
		// the offers yet. The offer generation bumps at COMMIT below.
		const collectionToken = beginRestoreCollection();
		const offerGenerationAtStart = restoreOfferGeneration;
		const expected = currentExpectedScope();
		const targets: Array<{ node: TreeNode; simfileId: string }> = [];
		for (const node of nodes) {
			if (node.linkedSimFileId) continue;
			const cached = linkageCacheService.getLinkage(node.path);
			const simfileId = cached?.linkedSimFileId ? String(cached.linkedSimFileId) : null;
			if (!simfileId) continue;
			targets.push({ node, simfileId });
		}
		// A newer collection, an invalidation, or a scope/view switch
		// discards this one without committing a new offer set. The same
		// predicate gates validation scheduling inside the fanout below.
		const collectionStale = () =>
			!isCurrent() ||
			!isScopeGenerationCurrent(scopeToken) ||
			!isRestoreCollectionCurrent(collectionToken) ||
			offerGenerationAtStart !== restoreOfferGeneration;
		// Validate with a bounded fanout; successful owner validations are
		// cached per owner, so re-collection on later loads/expansions does
		// not re-issue a call per candidate. Unowned ids are never offered.
		// Once stale, queued targets stop scheduling validation IPC — the
		// result is discarded below either way.
		const validated = await mapWithConcurrency(
			targets,
			OWNERSHIP_VALIDATION_CONCURRENCY,
			async (target) => ({
				...target,
				result: collectionStale()
					? { owned: false as const }
					: await validateSimfileOwned(
							expected.ownerId,
							target.simfileId,
							() => !collectionStale()
						)
			})
		);
		if (collectionStale()) return null;
		// Commit: the collected set becomes the current offer identity.
		const offerGeneration = bumpRestoreOfferGeneration();
		return validated
			.filter((entry) => entry.result.owned)
			.map((entry) => ({
				path: entry.node.path,
				name: entry.node.name,
				simfileId: entry.simfileId,
				folderId: entry.result.owned ? (entry.result.info?.folderId ?? null) : null,
				folderName: entry.result.owned ? (entry.result.info?.folderName ?? null) : null,
				// Bind the offer to the scope that validated it: it can
				// only ever be confirmed under that same owner+workspace.
				ownerId: expected.ownerId,
				workspacePath: expected.workspacePath,
				offerGeneration
			}));
	},

	/**
	 * Restore confirm phase: revalidates current server ownership of each
	 * offered id (batch), writes validated ids into native song_links
	 * (scoped, expected-scope checked), and applies them to the tree.
	 * Scope is re-verified after every await; a switch stops the batch and
	 * returns WITHOUT touching the store, so a stale offer set can never be
	 * repopulated under another account/workspace.
	 */
	confirmRestoreCandidates: async (
		candidates: DriveRestoreCandidate[],
		isCurrent: () => boolean = () => true
	): Promise<{ linked: string[]; failed: string[]; stopped: boolean }> => {
		const expected = currentExpectedScope();
		const generation = captureScopeGeneration();
		const offerGeneration = restoreOfferGeneration;
		const scopeStillCurrent = () => {
			const now = currentExpectedScope();
			return (
				now.ownerId === expected.ownerId &&
				now.workspacePath === expected.workspacePath &&
				isScopeGenerationCurrent(generation) &&
				isRestoreOfferGenerationCurrent(offerGeneration)
			);
		};
		// The candidates must still be the CURRENT offer set: an older
		// confirmation must never write or overwrite a newer collection.
		if (candidates.some((candidate) => candidate.offerGeneration !== offerGeneration)) {
			return {
				linked: [],
				failed: candidates.map((candidate) => candidate.path),
				stopped: true
			};
		}
		// Batch validation first: an offer must still be owned by the
		// CURRENT server account immediately before any write. Offers that
		// fail (or were bound to another scope) are dropped, never written.
		const validated: DriveRestoreCandidate[] = [];
		const failed: string[] = [];
		let stopped = false;
		for (const candidate of candidates) {
			if (!isCurrent() || !scopeStillCurrent()) {
				stopped = true;
				break;
			}
			if (
				candidate.ownerId !== expected.ownerId ||
				candidate.workspacePath !== expected.workspacePath
			) {
				failed.push(candidate.path);
				continue;
			}
			// Fresh (never cached) ownership proof through the shared
			// semaphore: a queued read re-verifies scope/currency after
			// admission, so confirmation overlapping a saturated
			// discovery/collection fanout neither exceeds the global cap
			// nor issues IPC under a stale scope. Throws are failures.
			if (
				await validateSimfileOwnedFresh(
					candidate.simfileId,
					expected.ownerId,
					() => isCurrent() && scopeStillCurrent()
				)
			) {
				validated.push(candidate);
			} else {
				failed.push(candidate.path);
			}
			if (!isCurrent() || !scopeStillCurrent()) {
				stopped = true;
				break;
			}
		}
		if (stopped) {
			// A switch mid-validation: never rewrite the store (logout
			// already cleared it; the next scope owns its own offers).
			return { linked: [], failed, stopped: true };
		}

		const linked: string[] = [];
		// Offers superseded by a newer manual link ('changed' below): not
		// restored, not failures, and dropped from the remaining set.
		const superseded: string[] = [];
		for (const candidate of validated) {
			if (!isCurrent() || !scopeStillCurrent()) {
				stopped = true;
				break;
			}
			// The native write AND the store commit run under the shared
			// per-path link-operation guard, same as confirm/unlink and
			// the manual cloud link: a competing same-path operation must
			// not interleave between them. Busy counts as failed (visible
			// in the batch result) and keeps the offer for retry — the
			// competing operation's write is never overwritten.
			const release = tryBeginLinkOperation(candidate.path);
			if (!release) {
				failed.push(candidate.path);
				continue;
			}
			try {
				// Write ticket captured at invoke: the native write itself
				// cannot be recalled once in flight, but its STATE update
				// is applied only while this exact scope+offer generation
				// is still current. The write is conditional: a manual
				// link created during validation (different id, same
				// scope) is preserved natively and reported 'changed'
				// instead of being overwritten.
				const writeTicket = { scopeGeneration: generation, offerGeneration };
				let writeStatus: string;
				try {
					writeStatus = await desktopHost.setWorkspaceSongLinkIfCurrent(
						candidate.path,
						candidate.simfileId,
						expected.ownerId,
						expected.workspacePath
					);
				} catch (error) {
					console.warn('Failed to restore device song link:', error);
					failed.push(candidate.path);
					continue;
				}
				if (
					!isCurrent() ||
					!scopeStillCurrent() ||
					!isScopeGenerationCurrent(writeTicket.scopeGeneration) ||
					!isRestoreOfferGenerationCurrent(writeTicket.offerGeneration)
				) {
					stopped = true;
					break;
				}
				if (writeStatus === 'changed') {
					superseded.push(candidate.path);
					continue;
				}
				if (writeStatus !== 'set') {
					// Only an explicit 'set' confirms the write: any other
					// status is an unconfirmed persist, so the offer stays
					// for retry instead of being marked linked.
					failed.push(candidate.path);
					continue;
				}
				workspaceStore.applySongLinkIds(
					{ [candidate.path]: candidate.simfileId },
					modelsById()
				);
				linked.push(candidate.path);
			} finally {
				release();
			}
		}
		if (!isCurrent() || !scopeStillCurrent()) {
			// The final store update is conditional too: a stale batch must
			// not repopulate offers after a logout/account/workspace switch.
			return { linked: [], failed, stopped: true };
		}
		// Keep only still-validated, current-scope offers that were not
		// restored (failed/stopped rows; unowned ids were dropped above).
		// Confirmation itself replaces/clears the set, so advance its
		// identity and re-key the remaining offers: an offer captured
		// before this confirmation must never replay as current.
		const nextOfferGeneration = bumpRestoreOfferGeneration();
		const remaining = validated
			.filter((c) => !linked.includes(c.path) && !superseded.includes(c.path))
			.map((c) => ({ ...c, offerGeneration: nextOfferGeneration }));
		workspaceStore.setDriveRestoreCandidates(remaining);
		return { linked, failed, stopped };
	},

	/**
	 * The single async unlink flow used by SongDetails: clear the server
	 * source first; only on success drop the matching local association
	 * (unless the user explicitly retains the R2-only device link).
	 *
	 * Returns the removal outcome so callers clear their own selection
	 * state ONLY for 'removed'/'absent': 'changed' (a new association was
	 * created mid-request) preserves the local selection; 'retained' means
	 * the user explicitly kept the R2-only device link; 'stale' means the
	 * owner/workspace switched (value- or generation-wise) while an await
	 * was in flight — no store/tree state may change under the new view.
	 * 'server-failed' (server unlink failed; local link untouched) and
	 * 'missing-record' (retention was requested for an already-deleted
	 * catalog record; nothing changed, so the user can opt into removal) and
	 * 'device-failed' (server unlink succeeded; this device's entry could
	 * not be updated/retained) are distinct so callers surface the right
	 * failure and keep the selection either way. 'busy' means a link
	 * confirmation for the same path is in flight (shared operation
	 * guard): nothing was changed on either store, and the caller must
	 * surface that instead of unlinking under the pending write.
	 */
	unlinkDriveFolder: async (
		node: Pick<TreeNode, 'path' | 'linkedSimFileId'>,
		options: { retainLocal?: boolean; localOnly?: boolean; catalogRecordMissing?: boolean } = {}
	): Promise<
		| 'removed'
		| 'absent'
		| 'changed'
		| 'server-failed'
		| 'device-failed'
		| 'retained'
		| 'stale'
		| 'missing-record'
		| 'busy'
	> => {
		const release = tryBeginLinkOperation(node.path);
		if (!release) return 'busy';
		try {
			return await unlinkDriveFolderImpl(node, options);
		} finally {
			release();
		}
	}
};
