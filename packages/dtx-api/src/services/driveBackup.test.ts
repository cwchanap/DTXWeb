import { describe, expect, it, vi } from 'vitest';
import {
	listAllDriveChildFolders,
	readDriveFileText,
	validateDriveAccess,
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
