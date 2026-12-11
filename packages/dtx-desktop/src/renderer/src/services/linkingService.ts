import { get } from 'svelte/store';
import { workspaceStore, type DriveLinkCandidate, type TreeNode } from '../stores/workspaceStore';
import { authStore } from '../stores/authStore';
import { simFileStore } from '../stores/simFileStore';
import { linkageCacheService } from './linkageCacheService';
import { desktopHost } from './desktopHost';
import type { DriveBackupDiscoveryResult } from '$lib/lib/generated/native-api-contracts';
import type { SimfileModel } from '@dtx/common';

// Scope captured before any await, passed to the native write as the
// comparison-only expected scope (native re-derives identity and refuses
// on mismatch if the account/workspace switched mid-flight).
const currentExpectedScope = (): { ownerId: string; workspacePath: string } => ({
	ownerId: String(get(authStore).user?.id ?? ''),
	workspacePath: get(workspaceStore).path || ''
});

const modelsById = (): Map<string, SimfileModel> => {
	const map = new Map<string, SimfileModel>();
	for (const simFile of get(simFileStore).userSimFiles) {
		map.set(String(simFile.id), simFile);
	}
	return map;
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
		v2CandidateIdByPath: Map<string, string>
	): DriveLinkCandidate[] => {
		if (nodes.length !== results.length) return [];
		return nodes.map((node, index) => {
			const result = results[index];
			const localId = node.linkedSimFileId ? String(node.linkedSimFileId) : null;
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
				// song_links, already applied to the node) wins over the
				// disposable v2 cache id, which may be stale.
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
	 * null and change nothing.
	 */
	discoverCandidates: async (
		nodes: TreeNode[],
		isCurrent: () => boolean
	): Promise<DriveLinkCandidate[] | null> => {
		if (nodes.length === 0) return [];
		let results: DriveBackupDiscoveryResult[];
		try {
			results = await desktopHost.discoverBackupFolders(nodes.map((n) => n.path));
		} catch (error) {
			console.warn('Drive backup discovery unavailable:', error);
			return null;
		}
		if (!isCurrent()) return null;

		const v2CandidateIdByPath = new Map<string, string>();
		for (const node of nodes) {
			const cached = linkageCacheService.getLinkage(node.path);
			if (cached?.linkedSimFileId) {
				v2CandidateIdByPath.set(node.path, String(cached.linkedSimFileId));
			}
		}
		const candidates = linkingService.buildCandidates(nodes, results, v2CandidateIdByPath);
		if (candidates.length === 0 && nodes.length > 0) return null;

		// Owner-validate v2 candidates once: a successful read (linked or
		// unlinked) proves the id is an owned catalog row; FORBIDDEN /
		// NOT_FOUND drops the candidate.
		for (const candidate of candidates) {
			if (!candidate.candidateSimfileId) continue;
			try {
				await desktopHost.simfileDriveBackup(candidate.candidateSimfileId);
			} catch {
				candidate.candidateSimfileId = null;
			}
			if (!isCurrent()) return null;
		}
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
	 */
	confirmCandidate: async (
		candidate: DriveLinkCandidate,
		folderId: string | null = candidate.folderId,
		options: { replace?: boolean; isCurrent?: () => boolean } = {}
	): Promise<boolean> => {
		const simfileId = candidate.linkedSimfileId ?? candidate.candidateSimfileId;
		if (!simfileId || !folderId) return false;
		// A conflicting local association must be resolved explicitly first
		// (resolveConflict), unless this confirmation is for the local id
		// itself (an explicit relink of the device-linked song).
		if (candidate.conflictSimfileId && simfileId !== candidate.conflictSimfileId) return false;
		const isCurrent = options.isCurrent ?? (() => true);
		const expected = currentExpectedScope();
		// The captured scope is re-verified after EVERY await: a native
		// scope rejection (account/workspace switch while the server call
		// or the device persist was in flight) suppresses all success
		// state below, even when the caller's view guard still passes.
		const scopeStillCurrent = () => {
			const now = currentExpectedScope();
			return now.ownerId === expected.ownerId && now.workspacePath === expected.workspacePath;
		};
		try {
			const result = await desktopHost.linkBackupFolder({
				simfileId,
				folderId,
				replace: options.replace ?? false
			});
			if (!result.success) return false;
		} catch (error) {
			console.warn('Drive backup link failed:', error);
			return false;
		}
		// The server write landed, but the view/owner may have changed while
		// it was pending: skip the native write and all store updates.
		if (!isCurrent() || !scopeStillCurrent()) return false;
		try {
			await desktopHost.setWorkspaceSongLink(
				candidate.path,
				simfileId,
				expected.ownerId,
				expected.workspacePath
			);
		} catch (error) {
			// Disk failure is surfaced distinctly from server-linked
			// success: the server link exists (rediscovery restores it),
			// but this confirmation must not present as fully linked —
			// no store application, and callers show the device error.
			console.warn('Failed to persist device song link:', error);
			throw new Error(
				'Drive backup link was saved on the server, but could not be saved on this device.'
			);
		}
		if (!isCurrent() || !scopeStillCurrent()) return false;
		workspaceStore.applySongLinkIds({ [candidate.path]: simfileId }, modelsById());
		workspaceStore.removeDriveCandidate(candidate.path);
		return true;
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
		for (const candidate of candidates) {
			if (!linkingService.isBatchConfirmable(candidate)) continue;
			if (!isCurrent()) {
				stopped = true;
				break;
			}
			let ok = false;
			try {
				ok = await linkingService.confirmCandidate(candidate, candidate.folderId, {
					isCurrent
				});
			} catch {
				// Device-persist failure surfaced distinctly: the candidate
				// counts as failed (server link exists; rediscovery restores).
				ok = false;
			}
			(ok ? linked : failed).push(candidate.path);
			// A switch during this candidate's server request aborts the
			// remainder (confirmCandidate already skipped its local writes).
			if (!isCurrent()) {
				stopped = true;
				break;
			}
		}
		return { linked, failed, stopped };
	},

	/** Explicit resolution of a conflicting local association. */
	resolveConflict: async (
		candidate: DriveLinkCandidate,
		useServerLink: boolean
	): Promise<boolean> => {
		if (useServerLink && candidate.linkedSimfileId) {
			const expected = currentExpectedScope();
			try {
				await desktopHost.setWorkspaceSongLink(
					candidate.path,
					candidate.linkedSimfileId,
					expected.ownerId,
					expected.workspacePath
				);
			} catch (error) {
				console.warn('Failed to persist resolved song link:', error);
				return false;
			}
			const now = currentExpectedScope();
			if (now.ownerId !== expected.ownerId || now.workspacePath !== expected.workspacePath) {
				return false;
			}
			workspaceStore.applySongLinkIds(
				{ [candidate.path]: candidate.linkedSimfileId },
				modelsById()
			);
		}
		workspaceStore.removeDriveCandidate(candidate.path);
		return true;
	},

	/**
	 * The single async unlink flow used by SongDetails: clear the server
	 * source first; only on success drop the matching local association
	 * (unless the user explicitly retains the R2-only device link).
	 *
	 * Returns the removal outcome so callers clear their own selection
	 * state ONLY for 'removed'/'absent': 'changed' (a new association was
	 * created mid-request) and 'failed' (server call or native removal
	 * failed) preserve the local selection; 'retained' means the user
	 * explicitly kept the R2-only device link.
	 */
	unlinkDriveFolder: async (
		node: Pick<TreeNode, 'path' | 'linkedSimFileId'>,
		options: { retainLocal?: boolean; localOnly?: boolean } = {}
	): Promise<'removed' | 'absent' | 'changed' | 'failed' | 'retained'> => {
		const simfileId = node.linkedSimFileId ? String(node.linkedSimFileId) : null;
		if (!simfileId) return 'failed';
		// Initiating scope, verified natively at removal time: a switch
		// during the server unlink must not delete the new scope's entry.
		const expected = currentExpectedScope();
		if (!options.localOnly) {
			try {
				await desktopHost.unlinkBackupFolder(simfileId);
			} catch (error) {
				console.warn('Drive backup unlink failed; local link retained:', error);
				return 'failed';
			}
		}
		if (options.retainLocal) {
			// Persist the scoped device id BEFORE reporting retention: a
			// server-restored (in-memory-only) link otherwise vanishes on
			// reload instead of surviving as the retained R2-only link.
			try {
				await desktopHost.setWorkspaceSongLink(
					node.path,
					simfileId,
					expected.ownerId,
					expected.workspacePath
				);
			} catch (error) {
				console.warn('Failed to persist retained device song link:', error);
				return 'failed';
			}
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
			console.warn('Failed to remove device song link:', error);
			return 'failed';
		}
		if (status === 'removed' || status === 'absent') {
			workspaceStore.unlinkSimFileFromFolder(node.path, simfileId);
			workspaceStore.removeDriveCandidate(node.path);
			return status;
		}
		workspaceStore.removeDriveCandidate(node.path);
		return 'changed';
	}
};
