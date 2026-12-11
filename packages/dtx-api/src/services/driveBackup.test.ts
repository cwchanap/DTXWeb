import { describe, expect, it, vi } from 'vitest';
import {
	getDriveFolder,
	listAllDriveChildFolders,
	parseDriveFolderIdOrUrl,
	readDriveFileText,
	resolveBackupPaths,
	validateDriveAccess,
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
			"trashed = false and 'root-folder' in parents"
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
			"trashed = false and 'a\\'b\\\\c' in parents"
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

describe('readDriveFileText', () => {
	it('reads small file content with the bearer token', async () => {
		let capturedUrl = '';
		let capturedAuth = '';
		const fetchImpl: DriveFetch = async (input, init) => {
			capturedUrl = input;
			capturedAuth = new Headers(init?.headers).get('authorization') ?? '';
			return new Response('song-chart-bytes');
		};

		await expect(readDriveFileText('token', 'file/space id', fetchImpl)).resolves.toEqual({
			kind: 'ok',
			text: 'song-chart-bytes'
		});
		expect(capturedUrl).toBe(
			'https://www.googleapis.com/drive/v3/files/file%2Fspace%20id?alt=media'
		);
		expect(capturedAuth).toBe('Bearer token');
	});

	it('stops streaming and reports too-large beyond the byte cap without buffering the rest', async () => {
		let pulled = 0;
		let cancelled = false;
		const chunk = new TextEncoder().encode('x'.repeat(1024));
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulled += 1;
				// 128 chunks (128 KiB total) available; the cap is 4 KiB.
				if (pulled > 128) {
					controller.close();
					return;
				}
				controller.enqueue(chunk);
			},
			cancel() {
				cancelled = true;
			}
		});
		const fetchImpl: DriveFetch = async () => new Response(body);

		await expect(readDriveFileText('token', 'big-file', fetchImpl, 4096)).resolves.toEqual({
			kind: 'too-large'
		});
		// The reader aborted at the cap instead of draining the whole body.
		expect(cancelled).toBe(true);
		expect(pulled).toBeLessThan(128);
	});

	it('classifies read failures like listing failures', async () => {
		const failing =
			(status: number): DriveFetch =>
			async () =>
				new Response(JSON.stringify({ error: { code: status } }), { status });
		await expect(readDriveFileText('token', 'f', failing(401))).resolves.toEqual({
			kind: 'unauthorized'
		});
		await expect(readDriveFileText('token', 'f', failing(503))).resolves.toEqual({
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
				parents: ['root-1']
			});
		};
		await expect(getDriveFolder('token', 'folder 1', fetchImpl)).resolves.toEqual({
			kind: 'ok',
			folder: {
				id: 'folder-1',
				name: 'My Folder',
				mimeType: 'application/vnd.google-apps.folder',
				trashed: false,
				parents: ['root-1']
			}
		});
		expect(captured).toContain('/files/folder%201?');
		expect(new URL(captured).searchParams.get('fields')).toContain('parents');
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
