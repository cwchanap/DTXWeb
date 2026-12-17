import { describe, it, expect } from 'vitest';
import {
	getPrimaryOutcomeKey,
	getLocalSongActionKey,
	withoutMapKey,
	beginLocalSongAction,
	finishLocalSongAction,
	isSelectionCurrent,
	computeDriveFieldMerge,
	getCachedDisplayId,
	planManualFolderLink,
	shouldSkipAutoPopulate,
	type LocalSongAction
} from '$lib/services/songDetailsActions';
import type { DriveLinkCandidate } from '$lib/stores/workspaceStore';

const nulByte = String.fromCharCode(0);

describe('getPrimaryOutcomeKey', () => {
	it('keys by owner, workspace path, and song path, separated by NUL bytes', () => {
		const key = getPrimaryOutcomeKey({ path: '/ws/song', name: 'song' }, '/ws', 'user-1');
		expect(key).toBe(`owner:user-1${nulByte}workspace:/ws${nulByte}song:/ws/song`);
	});

	it('produces different keys for different owners on the same song', () => {
		const song = { path: '/ws/song', name: 'song' };
		expect(getPrimaryOutcomeKey(song, '/ws', 'user-1')).not.toBe(
			getPrimaryOutcomeKey(song, '/ws', 'user-2')
		);
	});

	it('falls back to song name when path is missing', () => {
		const key = getPrimaryOutcomeKey({ path: '', name: 'song' }, '/ws', 'user-1');
		expect(key).toBe(`owner:user-1${nulByte}workspace:/ws${nulByte}song:song`);
	});
});

describe('getLocalSongActionKey', () => {
	it('keys by owner and linked simfile id when the song is linked', () => {
		const key = getLocalSongActionKey(
			{ path: '/ws/song', name: 'song', linkedSimFileId: '42' },
			'/ws',
			'user-1'
		);
		expect(key).toBe(`owner:user-1${nulByte}simfile:42`);
	});

	it('scopes the same simfile id per owner', () => {
		const song = { path: '/ws/song', name: 'song', linkedSimFileId: '42' };
		expect(getLocalSongActionKey(song, '/ws', 'user-1')).not.toBe(
			getLocalSongActionKey(song, '/ws', 'user-2')
		);
	});

	it('falls back to the primary outcome key when unlinked', () => {
		const song = { path: '/ws/song', name: 'song' };
		const key = getLocalSongActionKey(song, '/ws', 'user-1');
		expect(key).toBe(getPrimaryOutcomeKey(song, '/ws', 'user-1'));
	});
});

describe('withoutMapKey', () => {
	it('returns a new map without the given key', () => {
		const source = new Map([
			['a', 1],
			['b', 2]
		]);
		const result = withoutMapKey(source, 'a');
		expect([...result.entries()]).toEqual([['b', 2]]);
		expect(source.has('a')).toBe(true);
	});

	it('is a no-op value-wise when the key is absent', () => {
		const source = new Map([['a', 1]]);
		const result = withoutMapKey(source, 'missing');
		expect([...result.entries()]).toEqual([['a', 1]]);
		expect(result).not.toBe(source);
	});
});

describe('beginLocalSongAction', () => {
	it('locks a fresh key and returns a new map plus the action', () => {
		const actions = new Map<string, LocalSongAction>();
		const result = beginLocalSongAction(actions, 'song-a', 'create');
		expect(result).not.toBeNull();
		expect(result?.action).toEqual({ kind: 'create' });
		expect(result?.actions.get('song-a')).toBe(result?.action);
		expect(actions.size).toBe(0);
	});

	it('refuses a second concurrent action for the same key', () => {
		const actions = new Map<string, LocalSongAction>();
		const first = beginLocalSongAction(actions, 'song-a', 'create');
		const second = beginLocalSongAction(first!.actions, 'song-a', 'update');
		expect(second).toBeNull();
	});

	it('allows a concurrent action for a different key', () => {
		const actions = new Map<string, LocalSongAction>();
		const first = beginLocalSongAction(actions, 'song-a', 'create');
		const second = beginLocalSongAction(first!.actions, 'song-b', 'create');
		expect(second).not.toBeNull();
		expect(second?.actions.get('song-a')).toBe(first?.action);
		expect(second?.actions.get('song-b')).toBe(second?.action);
	});
});

describe('finishLocalSongAction', () => {
	it('removes the key when the action reference matches', () => {
		const actions = new Map<string, LocalSongAction>();
		const begun = beginLocalSongAction(actions, 'song-a', 'update')!;
		const result = finishLocalSongAction(begun.actions, 'song-a', begun.action);
		expect(result.has('song-a')).toBe(false);
	});

	it('is a no-op when a stale finish races a newer action for the same key', () => {
		const actions = new Map<string, LocalSongAction>();
		const staleBegun = beginLocalSongAction(actions, 'song-a', 'update')!;
		const finished = finishLocalSongAction(staleBegun.actions, 'song-a', staleBegun.action);
		const newerBegun = beginLocalSongAction(finished, 'song-a', 'drive')!;

		const staleFinishResult = finishLocalSongAction(
			newerBegun.actions,
			'song-a',
			staleBegun.action
		);

		expect(staleFinishResult).toBe(newerBegun.actions);
		expect(staleFinishResult.get('song-a')).toBe(newerBegun.action);
	});

	it('is a no-op when the key was never present', () => {
		const actions = new Map<string, LocalSongAction>();
		const result = finishLocalSongAction(actions, 'song-a', { kind: 'create' });
		expect(result).toBe(actions);
	});
});

describe('isSelectionCurrent', () => {
	it('is true when generation matches the token and paths match', () => {
		expect(
			isSelectionCurrent({
				generation: 1,
				token: 1,
				currentPath: '/ws/song',
				targetPath: '/ws/song'
			})
		).toBe(true);
	});

	it('is false once the generation has advanced past the token', () => {
		expect(
			isSelectionCurrent({
				generation: 2,
				token: 1,
				currentPath: '/ws/song',
				targetPath: '/ws/song'
			})
		).toBe(false);
	});

	it('is false once the selected path diverges from the target path', () => {
		expect(
			isSelectionCurrent({
				generation: 1,
				token: 1,
				currentPath: '/ws/other-song',
				targetPath: '/ws/song'
			})
		).toBe(false);
	});
});

describe('computeDriveFieldMerge', () => {
	it('returns null when the upload failed', () => {
		expect(computeDriveFieldMerge({ status: 'failed', errorCode: 'NETWORK' })).toBeNull();
	});

	it('returns null when skipped', () => {
		expect(computeDriveFieldMerge({ status: 'skipped' })).toBeNull();
	});

	it('returns null on success with no relevant fields present', () => {
		expect(computeDriveFieldMerge({ status: 'success' })).toBeNull();
	});

	it('returns only the defined fields on success', () => {
		expect(
			computeDriveFieldMerge({
				status: 'success',
				fileId: 'drive-id',
				downloadUrl: 'https://drive.example/file'
			})
		).toEqual({
			googleDriveFileId: 'drive-id',
			downloadUrl: 'https://drive.example/file'
		});
	});

	it('omits an undefined downloadUrl while keeping the fileId', () => {
		expect(computeDriveFieldMerge({ status: 'success', fileId: 'drive-id' })).toEqual({
			googleDriveFileId: 'drive-id'
		});
	});
});

describe('getCachedDisplayId', () => {
	it('returns the cached value for a known path', () => {
		const cache = new Map([['/ws/song', 42]]);
		expect(getCachedDisplayId(cache, '/ws/song')).toBe(42);
	});

	it('returns undefined for an unknown path', () => {
		const cache = new Map<string, number>();
		expect(getCachedDisplayId(cache, '/ws/song')).toBeUndefined();
	});
});

describe('shouldSkipAutoPopulate', () => {
	it('is true when the path is already in flight', () => {
		const inFlight = new Set(['/ws/song']);
		expect(shouldSkipAutoPopulate(inFlight, '/ws/song')).toBe(true);
	});

	it('is false when the path is neither cached nor in flight', () => {
		const inFlight = new Set<string>();
		expect(shouldSkipAutoPopulate(inFlight, '/ws/song')).toBe(false);
	});
});

describe('planManualFolderLink', () => {
	const candidate = (overrides: Partial<DriveLinkCandidate>): DriveLinkCandidate => ({
		path: '/ws/song',
		name: 'song',
		status: 'UNIQUE',
		folderId: 'folder-1',
		folderName: 'Folder',
		linkedSimfileId: null,
		candidates: [],
		candidateSimfileId: null,
		conflictSimfileId: null,
		...overrides
	});

	it('relinks the current record whenever the song is already linked', () => {
		expect(
			planManualFolderLink({
				linkedSimFileId: 'current-1',
				candidate: candidate({ linkedSimfileId: 'other-9' }),
				manualFolderId: 'folder-1'
			})
		).toEqual({ kind: 'relink' });
	});

	it('links the existing UNIQUE candidate record instead of drafting', () => {
		expect(
			planManualFolderLink({
				linkedSimFileId: null,
				candidate: candidate({ candidateSimfileId: 'v2-7' }),
				manualFolderId: 'folder-1'
			})
		).toEqual({ kind: 'linkUnique' });
	});

	it('prefers the server-linked id over the v2 candidate for UNIQUE', () => {
		const plan = planManualFolderLink({
			linkedSimFileId: null,
			candidate: candidate({ linkedSimfileId: 'srv-3', candidateSimfileId: 'v2-7' }),
			manualFolderId: 'folder-1'
		});
		expect(plan.kind).toBe('linkUnique');
	});

	it('creates a draft when the UNIQUE folder has no owned record', () => {
		expect(
			planManualFolderLink({
				linkedSimFileId: null,
				candidate: candidate({}),
				manualFolderId: 'folder-1'
			})
		).toEqual({ kind: 'createDraft' });
	});

	it('creates a draft when the pasted folder is not the discovered one', () => {
		expect(
			planManualFolderLink({
				linkedSimFileId: null,
				candidate: candidate({ linkedSimfileId: 'srv-3' }),
				manualFolderId: 'folder-other'
			})
		).toEqual({ kind: 'createDraft' });
	});

	it('links the matching ambiguous option record', () => {
		const option = { folderId: 'folder-2', folderName: 'Two', linkedSimfileId: 'opt-5' };
		const plan = planManualFolderLink({
			linkedSimFileId: null,
			candidate: candidate({
				status: 'AMBIGUOUS',
				folderId: null,
				candidates: [
					{ folderId: 'folder-1', folderName: 'One', linkedSimfileId: null },
					option
				]
			}),
			manualFolderId: 'folder-2'
		});
		expect(plan).toEqual({ kind: 'linkAmbiguous', option });
	});

	it('creates a draft for an ambiguous option without a record', () => {
		expect(
			planManualFolderLink({
				linkedSimFileId: null,
				candidate: candidate({
					status: 'AMBIGUOUS',
					folderId: null,
					candidates: [{ folderId: 'folder-1', folderName: 'One', linkedSimfileId: null }]
				}),
				manualFolderId: 'folder-1'
			})
		).toEqual({ kind: 'createDraft' });
	});

	it('creates a draft when there is no discovered candidate at all', () => {
		expect(
			planManualFolderLink({
				linkedSimFileId: null,
				candidate: undefined,
				manualFolderId: 'folder-9'
			})
		).toEqual({ kind: 'createDraft' });
	});
});
