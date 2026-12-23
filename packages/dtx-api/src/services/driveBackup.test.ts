import { describe, expect, it, vi } from 'vitest';
import {
	checkSourceAncestry,
	listDriveTree,
	getDriveFolder,
	isPubliclyReadable,
	listAllDriveChildFolders,
	parseDriveFolderIdOrUrl,
	resolveBackupPaths,
	validateDriveAccess,
	validatePublishFolder,
	type DriveChildLister,
	type DriveFetch
} from './driveBackup';

const file = (id: string) => ({
	id,
	name: `name-${id}`,
	mimeType: 'application/vnd.google-apps.folder',
	trashed: false
});

describe('listAllDriveChildFolders', () => {
	it('follows pagination across nested folders', async () => {
		const seenUrls: string[] = [];
		const fetchImpl: DriveFetch = async (input) => {
			seenUrls.push(input);
			const pageToken = new URL(input).searchParams.get('pageToken');
			if (!pageToken) {
				return Response.json({ files: [file('1'), file('2')], nextPageToken: 'tok-2' });
			}
			if (pageToken === 'tok-2') {
				return Response.json({ files: [file('3')], nextPageToken: 'tok-3' });
			}
			return Response.json({ files: [file('4')] });
		};

		const result = await listAllDriveChildFolders('token', 'root-folder', fetchImpl);

		expect(result).toEqual({
			kind: 'ok',
			files: [file('1'), file('2'), file('3'), file('4')]
		});
		expect(seenUrls).toHaveLength(3);
		expect(new URL(seenUrls[0]).searchParams.get('q')).toBe(
			"trashed = false and mimeType = 'application/vnd.google-apps.folder' and 'root-folder' in parents"
		);
		expect(new URL(seenUrls[1]).searchParams.get('pageToken')).toBe('tok-2');
		expect(new URL(seenUrls[2]).searchParams.get('pageToken')).toBe('tok-3');
	});

	it('returns incomplete (never partial ok) when the page cap is reached with pages pending', async () => {
		const fetchImpl: DriveFetch = async () =>
			Response.json({ files: [file('1')], nextPageToken: 'always-more' });

		await expect(listAllDriveChildFolders('token', 'root', fetchImpl, 2)).resolves.toEqual({
			kind: 'incomplete'
		});
	});

	it('escapes single quotes and backslashes in folder ids', async () => {
		let captured = '';
		const fetchImpl: DriveFetch = async (input) => {
			captured = input;
			return Response.json({ files: [] });
		};

		await listAllDriveChildFolders('token', "a'b\\c", fetchImpl);

		expect(new URL(captured).searchParams.get('q')).toBe(
			"trashed = false and mimeType = 'application/vnd.google-apps.folder' and 'a\\'b\\\\c' in parents"
		);
	});

	it('classifies authorization failures distinctly from transient failures', async () => {
		const unauthorized: DriveFetch = async () =>
			new Response(JSON.stringify({ error: { code: 401 } }), { status: 401 });
		await expect(listAllDriveChildFolders('token', 'f', unauthorized)).resolves.toEqual({
			kind: 'unauthorized'
		});

		const insufficient: DriveFetch = async () =>
			new Response(
				JSON.stringify({
					error: { code: 403, errors: [{ reason: 'insufficientScopes' }] }
				}),
				{ status: 403 }
			);
		await expect(listAllDriveChildFolders('token', 'f', insufficient)).resolves.toEqual({
			kind: 'authorization-rejected'
		});

		const serverError: DriveFetch = async () =>
			new Response(JSON.stringify({ error: { code: 500 } }), { status: 500 });
		await expect(listAllDriveChildFolders('token', 'f', serverError)).resolves.toEqual({
			kind: 'unavailable'
		});

		const networkFailure: DriveFetch = async () => {
			throw new Error('socket reset');
		};
		await expect(listAllDriveChildFolders('token', 'f', networkFailure)).resolves.toEqual({
			kind: 'unavailable'
		});
	});
});

describe('validateDriveAccess', () => {
	it('distinguishes a rejected access token (401) from a rejected grant (403)', async () => {
		const fetch401: DriveFetch = async () => new Response('{}', { status: 401 });
		await expect(validateDriveAccess('token', fetch401)).resolves.toBe('unauthorized');

		const fetch403: DriveFetch = async () =>
			new Response(
				JSON.stringify({
					error: { code: 403, errors: [{ reason: 'insufficientFilePermissions' }] }
				}),
				{ status: 403 }
			);
		await expect(validateDriveAccess('token', fetch403)).resolves.toBe(
			'authorization-rejected'
		);

		const fetchOk: DriveFetch = async () => Response.json({ files: [] });
		await expect(validateDriveAccess('token', fetchOk)).resolves.toBe('ok');
		expect(vi).toBeDefined();
	});
});

const folderFile = (id: string, name: string, extra: Partial<ReturnType<typeof file>> = {}) => ({
	id,
	name,
	mimeType: 'application/vnd.google-apps.folder',
	trashed: false,
	...extra
});

describe('getDriveFolder', () => {
	it('returns metadata with parents and requests the folder fields', async () => {
		let captured = '';
		const fetchImpl: DriveFetch = async (input) => {
			captured = input;
			return Response.json({
				id: 'folder-1',
				name: 'My Folder',
				mimeType: 'application/vnd.google-apps.folder',
				trashed: false,
				parents: ['root-1'],
				isAppAuthorized: true,
				capabilities: { canAddChildren: true }
			});
		};
		await expect(getDriveFolder('token', 'folder 1', fetchImpl)).resolves.toEqual({
			kind: 'ok',
			folder: {
				id: 'folder-1',
				name: 'My Folder',
				mimeType: 'application/vnd.google-apps.folder',
				trashed: false,
				parents: ['root-1'],
				isAppAuthorized: true,
				canAddChildren: true
			}
		});
		expect(captured).toContain('/files/folder%201?');
		expect(new URL(captured).searchParams.get('fields')).toBe(
			'id,name,mimeType,trashed,parents,isAppAuthorized,capabilities(canAddChildren)'
		);
	});

	it('classifies 404 as not-found and keeps auth vs transient distinct', async () => {
		const notFound: DriveFetch = async () => new Response('{}', { status: 404 });
		await expect(getDriveFolder('token', 'gone', notFound)).resolves.toEqual({
			kind: 'not-found'
		});
		const unauthorized: DriveFetch = async () => new Response('{}', { status: 401 });
		await expect(getDriveFolder('token', 'f', unauthorized)).resolves.toEqual({
			kind: 'unauthorized'
		});
		const insufficient: DriveFetch = async () =>
			new Response(
				JSON.stringify({ error: { errors: [{ reason: 'insufficientScopes' }] } }),
				{
					status: 403
				}
			);
		await expect(getDriveFolder('token', 'f', insufficient)).resolves.toEqual({
			kind: 'authorization-rejected'
		});
		const serverError: DriveFetch = async () => new Response('{}', { status: 503 });
		await expect(getDriveFolder('token', 'f', serverError)).resolves.toEqual({
			kind: 'unavailable'
		});
	});
});

describe('parseDriveFolderIdOrUrl', () => {
	it('accepts bare ids and recognized Drive folder/file/open URLs', () => {
		expect(parseDriveFolderIdOrUrl('1AbC_def-123')).toBe('1AbC_def-123');
		expect(parseDriveFolderIdOrUrl('  1AbC_def-123  ')).toBe('1AbC_def-123');
		expect(
			parseDriveFolderIdOrUrl('https://drive.google.com/drive/folders/1AbC?usp=sharing')
		).toBe('1AbC');
		expect(parseDriveFolderIdOrUrl('https://drive.google.com/drive/u/0/folders/1AbC')).toBe(
			'1AbC'
		);
		expect(
			parseDriveFolderIdOrUrl('https://drive.google.com/file/d/1AbC/view?usp=sharing')
		).toBe('1AbC');
		expect(parseDriveFolderIdOrUrl('https://drive.google.com/open?id=1AbC')).toBe('1AbC');
		expect(parseDriveFolderIdOrUrl('https://www.drive.google.com/drive/folders/1AbC')).toBe(
			'1AbC'
		);
	});

	it('rejects arbitrary hosts, http, credentialed and malformed inputs', () => {
		expect(parseDriveFolderIdOrUrl('')).toBeNull();
		expect(parseDriveFolderIdOrUrl('   ')).toBeNull();
		expect(parseDriveFolderIdOrUrl('has spaces/here')).toBeNull();
		expect(parseDriveFolderIdOrUrl('https://evil.example/drive/folders/1AbC')).toBeNull();
		expect(parseDriveFolderIdOrUrl('http://drive.google.com/drive/folders/1AbC')).toBeNull();
		expect(
			parseDriveFolderIdOrUrl('https://user:pass@drive.google.com/drive/folders/1AbC')
		).toBeNull();
		expect(parseDriveFolderIdOrUrl('https://drive.google.com/drive/my-drive')).toBeNull();
		expect(parseDriveFolderIdOrUrl('https://drive.google.com/drive/folders/')).toBeNull();
		expect(parseDriveFolderIdOrUrl('folder/with/slashes')).toBeNull();
	});
});

describe('resolveBackupPaths', () => {
	const tree: Record<string, ReturnType<typeof folderFile>[]> = {
		root: [
			folderFile('artist-1', 'Artist One'),
			folderFile('artist-2', 'Shared Prefix'),
			file('a-file')
		],
		'artist-1': [folderFile('song-1', 'Song One'), folderFile('song-2', 'Song Two')],
		'artist-2': [folderFile('song-3', 'Song Three')],
		'song-1': []
	};
	const lister: DriveChildLister = async (folderId) => tree[folderId] ?? [];

	it('resolves nested unique paths, preserving original names and ids', async () => {
		await expect(
			resolveBackupPaths(lister, 'root', ['Artist One/Song One', 'Shared Prefix/Song Three'])
		).resolves.toEqual([
			{
				path: 'Artist One/Song One',
				status: 'unique',
				folderId: 'song-1',
				folderName: 'Song One'
			},
			{
				path: 'Shared Prefix/Song Three',
				status: 'unique',
				folderId: 'song-3',
				folderName: 'Song Three'
			}
		]);
	});

	it('matches NFD folder names against NFC input segments (and vice versa)', async () => {
		const nfdTree: Record<string, ReturnType<typeof folderFile>[]> = {
			root: [folderFile('jp-1', 'がくせい'.normalize('NFD'))],
			'jp-1': [folderFile('jp-2', '課題'.normalize('NFC'))]
		};
		const nfdLister: DriveChildLister = async (folderId) => nfdTree[folderId] ?? [];
		const results = await resolveBackupPaths(nfdLister, 'root', [
			`${'がくせい'.normalize('NFC')}/${'課題'.normalize('NFD')}`
		]);
		expect(results).toEqual([
			{
				path: `${'がくせい'.normalize('NFC')}/${'課題'.normalize('NFD')}`,
				status: 'unique',
				folderId: 'jp-2',
				folderName: '課題'.normalize('NFC')
			}
		]);
	});

	it('reports NFC-equal duplicate siblings as ambiguous, never a match', async () => {
		const dupTree: Record<string, ReturnType<typeof folderFile>[]> = {
			root: [
				folderFile('dup-nfc', 'Café'.normalize('NFC')),
				folderFile('dup-nfd', 'Café'.normalize('NFD'))
			]
		};
		const results = await resolveBackupPaths(
			async (folderId) => dupTree[folderId] ?? [],
			'root',
			['Café'.normalize('NFC')]
		);
		expect(results).toEqual([
			{
				path: 'Café'.normalize('NFC'),
				status: 'ambiguous',
				candidates: [
					{ folderId: 'dup-nfc', folderName: 'Café'.normalize('NFC') },
					{ folderId: 'dup-nfd', folderName: 'Café'.normalize('NFD') }
				]
			}
		]);
	});

	it('duplicate intermediate segment is ambiguous with NO final-song candidates', async () => {
		const dupTree: Record<string, ReturnType<typeof folderFile>[]> = {
			root: [
				folderFile('artist-a', 'Café'.normalize('NFC')),
				folderFile('artist-b', 'Café'.normalize('NFD'))
			],
			'artist-a': [folderFile('song-a', 'Song')],
			'artist-b': [folderFile('song-b', 'Song')]
		};
		const results = await resolveBackupPaths(
			async (folderId) => dupTree[folderId] ?? [],
			'root',
			['Café'.normalize('NFC') + '/Song']
		);
		// The path stays ambiguous, but neither intermediate Artist folder
		// may be presented as a candidate song folder.
		expect(results).toEqual([
			{ path: 'Café'.normalize('NFC') + '/Song', status: 'ambiguous', candidates: [] }
		]);
	});

	it('reports missing segments and never matches files, shortcuts, or trashed folders', async () => {
		const blockedTree: Record<string, ReturnType<typeof folderFile>[]> = {
			root: [
				folderFile('trashed-1', 'Trashed', { trashed: true }),
				folderFile('shortcut-1', 'Shortcut', {
					mimeType: 'application/vnd.google-apps.shortcut'
				}),
				file('plain-file')
			]
		};
		const results = await resolveBackupPaths(
			async (folderId) => blockedTree[folderId] ?? [],
			'root',
			['Trashed', 'Shortcut', 'name-a-file', 'Artist One/Not There', 'Nowhere']
		);
		expect(results.map((r) => r.status)).toEqual([
			'missing',
			'missing',
			'missing',
			'missing',
			'missing'
		]);
	});

	it('rejects unsafe paths as invalid without listing', async () => {
		const counting = vi.fn(lister);
		const results = await resolveBackupPaths(counting, 'root', [
			'',
			'/absolute',
			'Artist One/',
			'Artist One//Song One',
			'../escape',
			'Artist One/../Song One',
			'./here',
			'Artist One/./Song One'
		]);
		expect(results.map((r) => r.status)).toEqual(Array(8).fill('invalid'));
		expect(counting).not.toHaveBeenCalled();
	});

	it('dedupes shared prefix listings within one call', async () => {
		const counting = vi.fn(lister);
		await resolveBackupPaths(counting, 'root', [
			'Artist One/Song One',
			'Artist One/Song Two',
			'Artist One/Song One'
		]);
		const listedIds = counting.mock.calls.map((call) => call[0]);
		expect(listedIds.filter((id) => id === 'root')).toHaveLength(1);
		expect(listedIds.filter((id) => id === 'artist-1')).toHaveLength(1);
	});

	it('is case-sensitive: differently-cased segments do not match', async () => {
		const results = await resolveBackupPaths(lister, 'root', ['artist one/Song One']);
		expect(results).toEqual([{ path: 'artist one/Song One', status: 'missing' }]);
	});

	it('propagates lister failures instead of reporting partial results', async () => {
		const failing: DriveChildLister = async () => {
			throw new Error('transport down');
		};
		await expect(resolveBackupPaths(failing, 'root', ['Artist One/Song One'])).rejects.toThrow(
			'transport down'
		);
	});
});

// --- Publish destination and source checks (HPA-1046) ---

type Entry = {
	id: string;
	name: string;
	mimeType: string;
	trashed: boolean;
	parents?: string[];
	isAppAuthorized?: boolean;
	capabilities?: { canAddChildren?: boolean };
};

const folderEntry = (id: string, parents: string[], extra: Partial<Entry> = {}): Entry => ({
	id,
	name: `name-${id}`,
	mimeType: 'application/vnd.google-apps.folder',
	trashed: false,
	parents,
	isAppAuthorized: true,
	capabilities: { canAddChildren: true },
	...extra
});

const ANYONE_READER = { type: 'anyone', role: 'reader' };

/** In-memory Drive: files by id, plus paginated permissions (one per page). */
const driveWith = (entries: Entry[], permissions: Record<string, object[]> = {}): DriveFetch => {
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	return async (input) => {
		const url = new URL(input);
		const [, , , id, child] = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
		const entry = byId.get(id);
		if (!entry) return new Response('{}', { status: 404 });
		if (child !== 'permissions') return Response.json(entry);
		const all = permissions[id] ?? [];
		const page = Number(url.searchParams.get('pageToken') ?? '0');
		return Response.json({
			permissions: all.slice(page, page + 1),
			...(page + 1 < all.length ? { nextPageToken: String(page + 1) } : {})
		});
	};
};

describe('isPubliclyReadable', () => {
	const check = (permissions: object[], maxPages?: number) =>
		isPubliclyReadable(
			'token',
			'f',
			driveWith([folderEntry('f', [])], { f: permissions }),
			maxPages
		);

	it('follows pagination until it finds a plain anyone grant', async () => {
		await expect(check([{ type: 'user', role: 'owner' }, ANYONE_READER])).resolves.toEqual({
			kind: 'ok',
			value: true
		});
	});

	it.each(['reader', 'commenter', 'writer'])('accepts anyone as %s', async (role) => {
		await expect(check([{ type: 'anyone', role }])).resolves.toEqual({
			kind: 'ok',
			value: true
		});
	});

	it.each([
		['no permissions', []],
		['a user grant', [{ type: 'user', role: 'reader' }]],
		['a domain grant', [{ type: 'domain', role: 'reader' }]],
		['a publish-to-web grant', [{ type: 'anyone', role: 'publishedReader' }]],
		['a metadata view grant', [{ type: 'anyone', role: 'reader', view: 'metadata' }]],
		['a published view grant', [{ type: 'anyone', role: 'reader', view: 'published' }]]
	])('is private with %s', async (_label, permissions) => {
		await expect(check(permissions)).resolves.toEqual({ kind: 'ok', value: false });
	});

	it('reports an exhausted page cap as incomplete, never as private', async () => {
		await expect(check([{ type: 'user', role: 'reader' }, ANYONE_READER], 1)).resolves.toEqual({
			kind: 'incomplete'
		});
	});

	it('keeps auth and transient failures distinct', async () => {
		const unauthorized: DriveFetch = async () => new Response('{}', { status: 401 });
		await expect(isPubliclyReadable('token', 'f', unauthorized)).resolves.toEqual({
			kind: 'unauthorized'
		});
		const serverError: DriveFetch = async () => new Response('{}', { status: 503 });
		await expect(isPubliclyReadable('token', 'f', serverError)).resolves.toEqual({
			kind: 'unavailable'
		});
	});
});

describe('validatePublishFolder', () => {
	// my-drive > parent > backup > artist, and my-drive > share > deeper
	const tree = [
		folderEntry('my-drive', []),
		folderEntry('parent', ['my-drive']),
		folderEntry('backup', ['parent']),
		folderEntry('artist', ['backup']),
		folderEntry('share', ['my-drive']),
		folderEntry('private', ['my-drive']),
		folderEntry('binned', ['my-drive'], { trashed: true }),
		folderEntry('unpicked', ['my-drive'], { isAppAuthorized: false }),
		folderEntry('read-only', ['my-drive'], { capabilities: { canAddChildren: false } }),
		folderEntry('a-zip', ['my-drive'], { mimeType: 'application/zip' })
	];
	const publicIds = ['my-drive', 'parent', 'backup', 'artist', 'share', 'binned', 'unpicked'];
	const drive = driveWith(tree, {
		...Object.fromEntries(
			[...publicIds, 'read-only', 'a-zip'].map((id) => [id, [ANYONE_READER]])
		),
		private: [{ type: 'user', role: 'owner' }]
	});
	const rejectionFor = async (folderId: string) => {
		const result = await validatePublishFolder('token', folderId, 'backup', drive);
		return result.kind === 'ok' ? result.value.rejection : result.kind;
	};

	it('accepts a public, writable, app-authorized folder outside the backup', async () => {
		await expect(validatePublishFolder('token', 'share', 'backup', drive)).resolves.toEqual({
			kind: 'ok',
			value: { folderId: 'share', folderName: 'name-share', rejection: null }
		});
	});

	it.each([
		['backup', 'overlaps-backup'],
		['parent', 'overlaps-backup'],
		['my-drive', 'overlaps-backup'],
		['artist', 'overlaps-backup'],
		['private', 'not-public'],
		['binned', 'trashed'],
		['unpicked', 'not-authorized'],
		['read-only', 'not-writable'],
		['a-zip', 'not-folder'],
		['missing', 'not-found']
	])('rejects %s as %s', async (folderId, rejection) => {
		await expect(rejectionFor(folderId)).resolves.toBe(rejection);
	});

	it('passes a Drive failure through instead of judging the folder', async () => {
		const serverError: DriveFetch = async () => new Response('{}', { status: 503 });
		await expect(
			validatePublishFolder('token', 'share', 'backup', serverError)
		).resolves.toEqual({ kind: 'unavailable' });
	});

	it('reports a parent cycle as incomplete, fetching each folder once', async () => {
		const cyclic = driveWith(
			[
				folderEntry('share', ['loop-a']),
				folderEntry('loop-a', ['loop-b']),
				folderEntry('loop-b', ['loop-a'])
			],
			{ share: [ANYONE_READER] }
		);
		const requested: string[] = [];
		const recording: DriveFetch = async (input, init) => {
			requested.push(new URL(input).pathname.split('/').pop() ?? '');
			return cyclic(input, init);
		};
		const result = await validatePublishFolder('token', 'share', 'backup', recording);
		expect(result).toEqual({ kind: 'incomplete' });
		expect(requested).toEqual(['share', 'loop-a', 'loop-b']);
	});

	it('reports a known parent that Drive answers 404 for as incomplete, above the chosen folder', async () => {
		// Drive answers 404 for folders the account may not open, so the chain
		// above a known parent ID is unknown, not the top of the tree.
		const hidden = driveWith([folderEntry('share', ['hidden-parent'])], {
			share: [ANYONE_READER]
		});
		await expect(validatePublishFolder('token', 'share', 'backup', hidden)).resolves.toEqual({
			kind: 'incomplete'
		});
	});

	it('reports a known parent that Drive answers 404 for as incomplete, above the backup root', async () => {
		const hidden = driveWith(
			[folderEntry('backup', ['hidden-parent']), folderEntry('share', [])],
			{ share: [ANYONE_READER] }
		);
		await expect(validatePublishFolder('token', 'share', 'backup', hidden)).resolves.toEqual({
			kind: 'incomplete'
		});
	});
});

describe('checkSourceAncestry', () => {
	const drive = driveWith([
		folderEntry('root', []),
		folderEntry('artist', ['root']),
		folderEntry('song', ['artist']),
		folderEntry('outside', [])
	]);

	it('is valid only for a folder strictly inside the root', async () => {
		await expect(checkSourceAncestry('token', 'song', 'root', drive)).resolves.toEqual({
			kind: 'ok',
			value: { valid: true, folderName: 'name-song' }
		});
		for (const sourceId of ['root', 'outside']) {
			await expect(
				checkSourceAncestry('token', sourceId, 'root', drive)
			).resolves.toMatchObject({ value: { valid: false } });
		}
	});
});

describe('listDriveTree', () => {
	const FOLDER = 'application/vnd.google-apps.folder';
	const SHORTCUT = 'application/vnd.google-apps.shortcut';
	const binary = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
		id,
		name,
		mimeType: 'audio/wav',
		size: '1024',
		md5Checksum: `md5-${id}`,
		version: '7',
		modifiedTime: '2026-12-01T00:00:00.000Z',
		...extra
	});

	/** Serves children per folder id, paginating when a page token is given. */
	const serveTree = (
		children: Record<string, { files: object[]; nextPageToken?: string }[]>,
		seen: string[] = []
	): DriveFetch => {
		return async (input) => {
			const url = new URL(input);
			const q = url.searchParams.get('q') ?? '';
			const folderId = /'([^']+)' in parents/.exec(q)?.[1] ?? '';
			seen.push(folderId);
			const pages = children[folderId] ?? [{ files: [] }];
			const pageIndex = url.searchParams.get('pageToken')
				? Number(url.searchParams.get('pageToken'))
				: 0;
			return Response.json(pages[pageIndex] ?? { files: [] });
		};
	};

	it('lists nested folders and files with parent, size, MD5, version and modified time', async () => {
		const fetchImpl = serveTree({
			root: [
				{
					files: [
						{ id: 'sub', name: 'Song', mimeType: FOLDER },
						binary('kick', 'kick.wav')
					]
				}
			],
			sub: [{ files: [binary('bass', 'bass.ogg', { size: '2048' })] }]
		});

		const result = await listDriveTree('token', 'root', fetchImpl);

		expect(result).toEqual({
			kind: 'ok',
			value: [
				{
					id: 'sub',
					name: 'Song',
					mimeType: FOLDER,
					parentId: 'root',
					path: ['Song'],
					size: null,
					md5: null,
					version: null,
					modifiedTime: null
				},
				{
					id: 'kick',
					name: 'kick.wav',
					mimeType: 'audio/wav',
					parentId: 'root',
					path: ['kick.wav'],
					size: 1024,
					md5: 'md5-kick',
					version: '7',
					modifiedTime: '2026-12-01T00:00:00.000Z'
				},
				{
					id: 'bass',
					name: 'bass.ogg',
					mimeType: 'audio/wav',
					parentId: 'sub',
					path: ['Song', 'bass.ogg'],
					size: 2048,
					md5: 'md5-bass',
					version: '7',
					modifiedTime: '2026-12-01T00:00:00.000Z'
				}
			]
		});
	});

	it('follows page tokens inside one folder', async () => {
		const fetchImpl = serveTree({
			root: [
				{ files: [binary('a', 'a.wav')], nextPageToken: '1' },
				{ files: [binary('b', 'b.wav')] }
			]
		});

		const result = await listDriveTree('token', 'root', fetchImpl);

		expect(result).toMatchObject({ kind: 'ok', value: [{ id: 'a' }, { id: 'b' }] });
	});

	it('returns a shortcut as an entry but never lists its target', async () => {
		const seen: string[] = [];
		const fetchImpl = serveTree(
			{
				root: [
					{
						files: [
							{ id: 'link', name: 'Linked', mimeType: SHORTCUT },
							{ id: 'shared', name: 'shared-folder', mimeType: FOLDER }
						]
					}
				],
				shared: [{ files: [binary('hidden', 'hidden.wav')] }]
			},
			seen
		);

		const result = await listDriveTree('token', 'root', fetchImpl);

		expect(result).toMatchObject({
			kind: 'ok',
			value: [
				{ id: 'link', mimeType: SHORTCUT, path: ['Linked'] },
				{ id: 'shared', mimeType: FOLDER },
				{ id: 'hidden', path: ['shared-folder', 'hidden.wav'] }
			]
		});
		expect(seen).toEqual(['root', 'shared']);
	});

	it('keeps Drive names as single segments, including names with separators', async () => {
		const fetchImpl = serveTree({
			root: [{ files: [{ id: 'f', name: 'a/b.wav', mimeType: FOLDER }] }],
			f: [{ files: [binary('x', 'c\\d.wav')] }]
		});

		const result = await listDriveTree('token', 'root', fetchImpl);

		expect(result).toMatchObject({
			kind: 'ok',
			value: [{ path: ['a/b.wav'] }, { id: 'x', path: ['a/b.wav', 'c\\d.wav'] }]
		});
	});

	it('queries only untrashed direct children of each folder', async () => {
		const queries: string[] = [];
		const fetchImpl: DriveFetch = async (input) => {
			queries.push(new URL(input).searchParams.get('q') ?? '');
			return Response.json({ files: [] });
		};

		await listDriveTree('token', "root'id", fetchImpl);

		expect(queries).toEqual(["'root\\'id' in parents and trashed = false"]);
	});

	it('reports an incomplete listing when a folder exceeds the page cap', async () => {
		const fetchImpl = serveTree({
			root: [
				{ files: [binary('a', 'a.wav')], nextPageToken: '1' },
				{ files: [binary('b', 'b.wav')], nextPageToken: '2' }
			]
		});

		await expect(listDriveTree('token', 'root', fetchImpl, 2)).resolves.toEqual({
			kind: 'incomplete'
		});
	});

	it('reports an incomplete listing when a nested folder exceeds the page cap', async () => {
		const fetchImpl = serveTree({
			root: [{ files: [{ id: 'sub', name: 'Song', mimeType: FOLDER }] }],
			sub: [
				{ files: [binary('a', 'a.wav')], nextPageToken: '1' },
				{ files: [binary('b', 'b.wav')], nextPageToken: '2' }
			]
		});

		await expect(listDriveTree('token', 'root', fetchImpl, 2)).resolves.toEqual({
			kind: 'incomplete'
		});
	});

	it('counts pages across the whole tree, so many one-page folders cannot exceed the budget', async () => {
		const wideTree = {
			root: [
				{
					files: [
						{ id: 'a', name: 'A', mimeType: FOLDER },
						{ id: 'b', name: 'B', mimeType: FOLDER },
						{ id: 'c', name: 'C', mimeType: FOLDER }
					]
				}
			],
			a: [{ files: [] }],
			b: [{ files: [] }],
			c: [{ files: [] }]
		};
		const requested: string[] = [];

		await expect(
			listDriveTree('token', 'root', serveTree(wideTree, requested), 2)
		).resolves.toEqual({ kind: 'incomplete' });
		expect(requested).toEqual(['root', 'a']);
		const exact = await listDriveTree('token', 'root', serveTree(wideTree), 4);
		expect(exact).toMatchObject({ kind: 'ok' });
	});

	it.each([
		[
			'a rejected access token',
			async () => new Response(null, { status: 401 }),
			{ kind: 'unauthorized' }
		],
		[
			'a rejected grant',
			async () =>
				Response.json(
					{ error: { errors: [{ reason: 'insufficientFilePermissions' }] } },
					{ status: 403 }
				),
			{ kind: 'authorization-rejected' }
		],
		[
			'a server error',
			async () => new Response(null, { status: 500 }),
			{ kind: 'unavailable' }
		],
		[
			'a network failure',
			async () => {
				throw new TypeError('fetch failed');
			},
			{ kind: 'unavailable' }
		]
	])('fails the whole listing on %s in a nested folder', async (_, failure, expected) => {
		let calls = 0;
		const fetchImpl: DriveFetch = async (input) => {
			calls += 1;
			if (new URL(input).searchParams.get('q')?.includes("'root' in parents")) {
				return Response.json({ files: [{ id: 'sub', name: 'Song', mimeType: FOLDER }] });
			}
			return failure();
		};

		await expect(listDriveTree('token', 'root', fetchImpl)).resolves.toEqual(expected);
		expect(calls).toBe(2);
	});

	it('treats a malformed page as unavailable rather than an empty folder', async () => {
		const fetchImpl: DriveFetch = async () => new Response('not json', { status: 200 });

		await expect(listDriveTree('token', 'root', fetchImpl)).resolves.toEqual({
			kind: 'unavailable'
		});
	});
});
