import { get } from 'svelte/store';
import { workspaceStore, type DriveLinkCandidate, type TreeNode } from '../stores/workspaceStore';
import { simFileStore } from '../stores/simFileStore';
import { linkageCacheService } from './linkageCacheService';
import { desktopHost } from './desktopHost';
import type { DriveBackupDiscoveryResult } from '$lib/lib/generated/native-api-contracts';
import type { SimfileModel } from '@dtx/common';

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
				candidateSimfileId:
					result.status === 'UNIQUE' && !linkedId
						? (v2CandidateIdByPath.get(node.path) ?? null)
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
	 */
	confirmCandidate: async (
		candidate: DriveLinkCandidate,
		folderId: string | null = candidate.folderId,
		options: { replace?: boolean } = {}
	): Promise<boolean> => {
		const simfileId = candidate.linkedSimfileId ?? candidate.candidateSimfileId;
		if (!simfileId || !folderId) return false;
		// A conflicting local association must be resolved explicitly first
		// (resolveConflict), unless this confirmation is for the local id
		// itself (an explicit relink of the device-linked song).
		if (candidate.conflictSimfileId && simfileId !== candidate.conflictSimfileId) return false;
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
		try {
			await desktopHost.setWorkspaceSongLink(candidate.path, simfileId);
		} catch (error) {
			// The server link exists and discovery restores it; a failed
			// device persist must not undo a successful confirmation.
			console.warn('Failed to persist device song link:', error);
		}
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
			const ok = await linkingService.confirmCandidate(candidate);
			(ok ? linked : failed).push(candidate.path);
		}
		return { linked, failed, stopped };
	},

	/** Explicit resolution of a conflicting local association. */
	resolveConflict: async (
		candidate: DriveLinkCandidate,
		useServerLink: boolean
	): Promise<boolean> => {
		if (useServerLink && candidate.linkedSimfileId) {
			try {
				await desktopHost.setWorkspaceSongLink(candidate.path, candidate.linkedSimfileId);
			} catch (error) {
				console.warn('Failed to persist resolved song link:', error);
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
	 * The single async unlink flow shared by WorkspaceTree and SongDetails:
	 * clear the server source first; only on success drop the matching local
	 * association (unless the user explicitly retains the R2-only device
	 * link). On failure everything stays linked.
	 */
	unlinkDriveFolder: async (
		node: Pick<TreeNode, 'path' | 'linkedSimFileId'>,
		options: { retainLocal?: boolean } = {}
	): Promise<boolean> => {
		const simfileId = node.linkedSimFileId ? String(node.linkedSimFileId) : null;
		if (!simfileId) return false;
		try {
			await desktopHost.unlinkBackupFolder(simfileId);
		} catch (error) {
			console.warn('Drive backup unlink failed; local link retained:', error);
			return false;
		}
		if (!options.retainLocal) {
			// Conditional native remove distinguishes three outcomes:
			// 'removed' (matched entry deleted), 'absent' (no device entry —
			// the link was server-restored, so reconcile the tree to the
			// just-unlinked server state), and 'changed' (a new association
			// was created mid-request; it must survive both layers).
			let status = 'changed';
			try {
				status = await desktopHost.removeWorkspaceSongLink(node.path, simfileId);
			} catch (error) {
				console.warn('Failed to remove device song link:', error);
			}
			if (status === 'removed' || status === 'absent') {
				workspaceStore.unlinkSimFileFromFolder(node.path, simfileId);
			}
		}
		workspaceStore.removeDriveCandidate(node.path);
		return true;
	}
};
