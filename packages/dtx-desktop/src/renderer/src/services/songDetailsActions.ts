import type { SongSaveOutcome } from '$lib/services/googleDriveService';
import type { DriveFolderCandidateVm, DriveLinkCandidate } from '$lib/stores/workspaceStore';

export type LocalSongAction = {
	kind: 'create' | 'update' | 'drive' | 'link' | 'backup';
};

type SongIdentity = {
	path?: string | null;
	name?: string | null;
	linkedSimFileId?: string | null;
};

// Outcome/action keys are bound to the authenticated owner: a delayed
// outcome written by account A must never surface under account B on the
// same workspace path or simfile id (catalog ids are per-account).
export const getPrimaryOutcomeKey = (
	song: SongIdentity,
	workspacePath: string,
	ownerId: string
): string =>
	`owner:${ownerId}${String.fromCharCode(0)}workspace:${workspacePath}${String.fromCharCode(0)}song:${song.path || song.name}`;

export const getLocalSongActionKey = (
	song: SongIdentity,
	workspacePath: string,
	ownerId: string
): string => {
	if (song.linkedSimFileId) {
		return `owner:${ownerId}${String.fromCharCode(0)}simfile:${song.linkedSimFileId}`;
	}
	return getPrimaryOutcomeKey(song, workspacePath, ownerId);
};

export const withoutMapKey = <T>(source: Map<string, T>, key: string): Map<string, T> => {
	const next = new Map(source);
	next.delete(key);
	return next;
};

export const beginLocalSongAction = (
	actions: Map<string, LocalSongAction>,
	key: string,
	kind: LocalSongAction['kind']
): { actions: Map<string, LocalSongAction>; action: LocalSongAction } | null => {
	if (actions.has(key)) return null;
	const action: LocalSongAction = { kind };
	const nextActions = new Map(actions).set(key, action);
	return { actions: nextActions, action };
};

export const finishLocalSongAction = (
	actions: Map<string, LocalSongAction>,
	key: string,
	action: LocalSongAction
): Map<string, LocalSongAction> => {
	if (actions.get(key) !== action) return actions;
	const nextActions = new Map(actions);
	nextActions.delete(key);
	return nextActions;
};

export const isSelectionCurrent = (params: {
	generation: number;
	token: number;
	currentPath: string;
	targetPath: string;
}): boolean => params.generation === params.token && params.currentPath === params.targetPath;

export const computeDriveFieldMerge = (
	outcome: SongSaveOutcome['driveUpload']
): { googleDriveFileId?: string; downloadUrl?: string } | null => {
	if (outcome.status !== 'success') return null;

	const fields = {
		...(outcome.fileId === undefined ? {} : { googleDriveFileId: outcome.fileId }),
		...(outcome.downloadUrl === undefined ? {} : { downloadUrl: outcome.downloadUrl })
	};
	if (Object.keys(fields).length === 0) return null;

	return fields;
};

export const getCachedDisplayId = (cache: Map<string, number>, path: string): number | undefined =>
	cache.get(path);

export const shouldSkipAutoPopulate = (inFlightPaths: Set<string>, path: string): boolean =>
	inFlightPaths.has(path);

export type ManualFolderLinkPlan =
	// Linked song: explicit relink/replace of the CURRENT record.
	| { kind: 'relink' }
	// Pasted folder matches the UNIQUE candidate that already has an owned
	// server/v2 record: link that record, never create a duplicate draft.
	| { kind: 'linkUnique' }
	// Pasted folder matches an ambiguous option that already has a record.
	| { kind: 'linkAmbiguous'; option: DriveFolderCandidateVm }
	// No discovered owned record applies: create a new catalog draft.
	| { kind: 'createDraft' };

/**
 * Decides what a manual "link by folder ID/URL" action does. An already
 * linked song always relinks its current record; an unlinked song links a
 * discovered existing owned record when the pasted folder matches one
 * (UNIQUE candidate id, or an ambiguous option's record), and only
 * creates a draft when no such record exists — so the UI can label the
 * draft-creation branch honestly instead of calling it a plain "link".
 */
export const planManualFolderLink = (params: {
	linkedSimFileId: string | null | undefined;
	candidate: DriveLinkCandidate | null | undefined;
	manualFolderId: string | null;
}): ManualFolderLinkPlan => {
	if (params.linkedSimFileId) return { kind: 'relink' };
	const { candidate, manualFolderId } = params;
	if (candidate && manualFolderId) {
		if (candidate.status === 'UNIQUE' && candidate.folderId === manualFolderId) {
			if (candidate.linkedSimfileId ?? candidate.candidateSimfileId) {
				return { kind: 'linkUnique' };
			}
		} else if (candidate.status === 'AMBIGUOUS') {
			const option = candidate.candidates.find((c) => c.folderId === manualFolderId);
			if (option?.linkedSimfileId) {
				return { kind: 'linkAmbiguous', option };
			}
		}
	}
	return { kind: 'createDraft' };
};
