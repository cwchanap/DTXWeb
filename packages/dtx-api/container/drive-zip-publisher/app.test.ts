import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import JSZip from 'jszip';
import { createDriveZipPublisher, type DriveZipPublisher } from './app';
import { type FakeDrive, seedFakeDriveFile, startFakeDrive } from './fakeDrive';
import {
	DRIVE_ZIP_CHUNK_UNIT_BYTES,
	DRIVE_ZIP_MAX_FILES,
	type DriveZipErrorBody,
	type DriveZipFile,
	type DriveZipPackageResponse,
	type DriveZipUploadResponse
} from './protocol';

const TOKEN = 'test-token';
const FOLDER_ID = 'folder-0123456789';
const GOOGLE_MARKER = 'GOOGLE-RESPONSE-BODY-MUST-NOT-LEAK';
const encoder = new TextEncoder();

let drive: FakeDrive;
let publisher: DriveZipPublisher;
let workRoot: string;

beforeAll(() => {
	drive = startFakeDrive({ token: TOKEN });
});

afterAll(() => {
	drive.stop();
});

beforeEach(async () => {
	drive.files.clear();
	drive.faults.length = 0;
	drive.requests.length = 0;
	drive.delays.chunkMs = 0;
	drive.delays.downloadMs = 0;
	drive.sessionsStarted = 0;
	workRoot = await mkdtemp(join(tmpdir(), 'drive-zip-app-'));
	publisher = createDriveZipPublisher({
		workRoot,
		driveOrigin: drive.origin,
		chunkBytes: DRIVE_ZIP_CHUNK_UNIT_BYTES
	});
});

const md5Of = (bytes: Uint8Array): string => createHash('md5').update(bytes).digest('hex');

const seedSource = (id: string, text: string): DriveZipFile => {
	const bytes = encoder.encode(text);
	seedFakeDriveFile(drive, { id, bytes });
	return {
		driveFileId: id,
		path: `${id}.dtx`,
		size: bytes.byteLength,
		md5: md5Of(bytes),
		version: 'v1'
	};
};

const deadline = (inMilliseconds = 60_000): number => Date.now() + inMilliseconds;

const post = (path: string, body: unknown): Promise<Response> =>
	publisher.handle(
		new Request(`http://container${path}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: typeof body === 'string' ? body : JSON.stringify(body)
		})
	);

const packageBody = (attemptId: string, files: DriveZipFile[], accessToken = TOKEN) => ({
	attemptId,
	deadlineAt: deadline(),
	accessToken,
	files
});

const errorBody = async (response: Response): Promise<DriveZipErrorBody> =>
	(await response.json()) as DriveZipErrorBody;

describe('drive zip publisher HTTP contract', () => {
	it('packages a nested, Japanese-named archive and creates it on Drive with the reported digest', async () => {
		const chart = { ...seedSource('chart-id-000001', '#TITLE 曲\n'), path: '譜面/main 曲.dtx' };
		const sound = { ...seedSource('sound-id-00001', 'wave bytes'), path: 'サウンド/bass.wav' };

		const packaged = await post('/package', packageBody('attempt-create-1', [chart, sound]));
		expect(packaged.status).toBe(200);
		const digest = (await packaged.json()) as DriveZipPackageResponse;

		const created = await post('/upload', {
			attemptId: 'attempt-create-1',
			deadlineAt: deadline(),
			accessToken: TOKEN,
			fileId: 'archive-id-000001',
			archiveMd5: digest.archiveMd5,
			archiveSize: digest.archiveSize,
			operation: 'create',
			archiveName: '曲 (Song).zip',
			destinationFolderId: FOLDER_ID
		});
		expect(created.status).toBe(200);
		expect(await created.json()).toEqual({
			fileId: 'archive-id-000001',
			archiveMd5: digest.archiveMd5,
			archiveSize: digest.archiveSize
		} satisfies DriveZipUploadResponse);

		const stored = drive.files.get('archive-id-000001');
		expect(stored?.name).toBe('曲 (Song).zip');
		expect(stored?.parents).toEqual([FOLDER_ID]);
		expect(md5Of(stored?.bytes ?? new Uint8Array())).toBe(digest.archiveMd5);

		const zip = await JSZip.loadAsync(stored?.bytes ?? new Uint8Array());
		expect(Object.keys(zip.files).sort()).toEqual(['サウンド/bass.wav', '譜面/main 曲.dtx']);
		expect(await zip.file('譜面/main 曲.dtx')?.async('string')).toBe('#TITLE 曲\n');
	});

	it('replaces a bound archive in place with the packaged bytes', async () => {
		const file = seedSource('song-file-00001', 'song');
		const packaged = (await (
			await post('/package', packageBody('attempt-update-1', [file]))
		).json()) as DriveZipPackageResponse;
		drive.files.set('bound-archive-01', {
			id: 'bound-archive-01',
			name: 'previous.zip',
			parents: [FOLDER_ID],
			bytes: encoder.encode('previous archive')
		});

		const updated = await post('/upload', {
			attemptId: 'attempt-update-1',
			deadlineAt: deadline(),
			accessToken: TOKEN,
			fileId: 'bound-archive-01',
			archiveMd5: packaged.archiveMd5,
			archiveSize: packaged.archiveSize,
			operation: 'update'
		});

		expect(updated.status).toBe(200);
		expect(md5Of(drive.files.get('bound-archive-01')?.bytes ?? new Uint8Array())).toBe(
			packaged.archiveMd5
		);
	});

	it('refuses an upload whose archive differs from the packaged digest, before any Drive write', async () => {
		const file = seedSource('digest-file-0001', 'digest');
		const packaged = (await (
			await post('/package', packageBody('attempt-digest-1', [file]))
		).json()) as DriveZipPackageResponse;

		const response = await post('/upload', {
			attemptId: 'attempt-digest-1',
			deadlineAt: deadline(),
			accessToken: TOKEN,
			fileId: 'never-created-01',
			archiveMd5: 'f'.repeat(32),
			archiveSize: packaged.archiveSize,
			operation: 'create',
			archiveName: 'x.zip',
			destinationFolderId: FOLDER_ID
		});

		expect(response.status).toBe(422);
		expect((await errorBody(response)).code).toBe('ARCHIVE_MISMATCH');
		expect(drive.sessionsStarted).toBe(0);
	});

	it('answers 404 ARCHIVE_NOT_FOUND for an attempt that was never packaged', async () => {
		const response = await post('/upload', {
			attemptId: 'attempt-unknown-1',
			deadlineAt: deadline(),
			accessToken: TOKEN,
			fileId: 'unknown-archive-1',
			archiveMd5: 'a'.repeat(32),
			archiveSize: 22,
			operation: 'update'
		});

		expect(response.status).toBe(404);
		expect((await errorBody(response)).code).toBe('ARCHIVE_NOT_FOUND');
	});

	it('removes an attempt on cleanup, and a later upload for it finds no archive', async () => {
		const file = seedSource('cleanup-file-001', 'cleanup');
		await post('/package', packageBody('attempt-cleanup-1', [file]));
		const archive = join(workRoot, 'attempt-cleanup-1', 'archive.zip');
		expect((await stat(archive)).isFile()).toBe(true);

		const cleaned = await post('/cleanup', { attemptId: 'attempt-cleanup-1' });
		expect(cleaned.status).toBe(204);
		await expect(stat(archive)).rejects.toThrow();

		const later = await post('/upload', {
			attemptId: 'attempt-cleanup-1',
			deadlineAt: deadline(),
			accessToken: TOKEN,
			fileId: 'later-archive-001',
			archiveMd5: 'a'.repeat(32),
			archiveSize: 22,
			operation: 'update'
		});
		expect((await errorBody(later)).code).toBe('ARCHIVE_NOT_FOUND');
	});

	it('removes leftovers from an earlier run when the work root is prepared at startup', async () => {
		const leftover = join(workRoot, 'attempt-left-over-1');
		await mkdir(leftover, { recursive: true });
		await writeFile(join(leftover, 'archive.zip'), 'stale');

		await publisher.prepareWorkRoot();

		await expect(stat(leftover)).rejects.toThrow();
		expect((await stat(workRoot)).isDirectory()).toBe(true);
	});

	it('refuses a request whose deadline has already passed, without any Drive call', async () => {
		const file = seedSource('expired-file-0001', 'expired');

		const response = await post('/package', {
			...packageBody('attempt-expired-1', [file]),
			deadlineAt: Date.now() - 1
		});

		expect(response.status).toBe(408);
		expect((await errorBody(response)).code).toBe('DEADLINE_EXCEEDED');
		expect(drive.requests).toHaveLength(0);
	});

	it('fails a request queued behind a running operation when its deadline passes, and never sends it to Drive', async () => {
		const slow = seedSource('slow-source-0001', 'slow');
		const queued = seedSource('queued-source-01', 'queued');
		drive.delays.downloadMs = 800;

		const running = post('/package', packageBody('attempt-running-1', [slow]));
		await Bun.sleep(50);
		const started = Date.now();
		const response = await post('/package', {
			...packageBody('attempt-queued-001', [queued]),
			deadlineAt: Date.now() + 150
		});
		const waitedMs = Date.now() - started;
		drive.delays.downloadMs = 0;

		expect(response.status).toBe(408);
		expect((await errorBody(response)).code).toBe('DEADLINE_EXCEEDED');
		expect(waitedMs).toBeLessThan(700);
		expect((await running).status).toBe(200);
		expect(
			drive.requests.some((request) => request.pathname.includes('queued-source-01'))
		).toBe(false);
	});

	it('stops an upload whose deadline passes mid-transfer, and the answer carries no Google body or session URI', async () => {
		const file = seedSource('upload-file-0001', 'x'.repeat(2048));
		const packaged = (await (
			await post('/package', packageBody('attempt-stalled-1', [file]))
		).json()) as DriveZipPackageResponse;
		drive.delays.chunkMs = 1500;

		const started = Date.now();
		const response = await post('/upload', {
			attemptId: 'attempt-stalled-1',
			deadlineAt: Date.now() + 300,
			accessToken: TOKEN,
			fileId: 'stalled-archive-1',
			archiveMd5: packaged.archiveMd5,
			archiveSize: packaged.archiveSize,
			operation: 'create',
			archiveName: 'stalled.zip',
			destinationFolderId: FOLDER_ID
		});
		const text = await response.text();
		drive.delays.chunkMs = 0;

		expect(response.status).toBe(408);
		expect(JSON.parse(text).code).toBe('DEADLINE_EXCEEDED');
		expect(Date.now() - started).toBeLessThan(1200);
		expect(text).not.toContain('/upload/session/');
		expect(text).not.toContain(GOOGLE_MARKER);
	});

	it('never echoes the access token, even when Drive rejects it', async () => {
		const file = seedSource('token-file-00001', 'token');

		const response = await post(
			'/package',
			packageBody('attempt-token-001', [file], 'revoked-token-value')
		);
		const text = await response.text();

		expect(response.status).toBe(401);
		expect(JSON.parse(text).code).toBe('DRIVE_UNAUTHORIZED');
		expect(text).not.toContain('revoked-token-value');
		expect(text).not.toContain(GOOGLE_MARKER);
	});

	it('stops a package when its caller disconnects, so a cleanup queued behind it does not wait for the deadline', async () => {
		const file = seedSource('disconnect-file-1', 'x'.repeat(4096));
		drive.delays.downloadMs = 5000;
		const caller = new AbortController();
		const packaging = publisher.handle(
			new Request('http://container/package', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(packageBody('attempt-gone-0001', [file], TOKEN)),
				signal: caller.signal
			})
		);
		await Bun.sleep(100);

		caller.abort();
		const cleanupStarted = Date.now();
		const cleaned = await post('/cleanup', { attemptId: 'attempt-gone-0001' });
		const waitedMs = Date.now() - cleanupStarted;
		const abandoned = await packaging;
		drive.delays.downloadMs = 0;

		expect(abandoned.status).toBe(499);
		expect(cleaned.status).toBe(204);
		expect(waitedMs).toBeLessThan(1000);
	});

	it('rejects a malformed JSON body before any Drive call', async () => {
		const response = await post('/package', '{"attemptId": ');

		expect(response.status).toBe(400);
		expect((await errorBody(response)).code).toBe('INVALID_REQUEST');
		expect(drive.requests).toHaveLength(0);
	});

	it('rejects more than 2,000 files with TOO_MANY_FILES before any Drive call', async () => {
		const files = Array.from({ length: DRIVE_ZIP_MAX_FILES + 1 }, (_, index) => ({
			driveFileId: `chart-file-${index}`,
			path: `chart-${index}.dtx`,
			size: 1,
			md5: 'b'.repeat(32),
			version: 'v1'
		}));

		const response = await post('/package', packageBody('attempt-many-001', files));

		expect(response.status).toBe(422);
		expect((await errorBody(response)).code).toBe('TOO_MANY_FILES');
		expect(drive.requests).toHaveLength(0);
	});

	it('rejects source data above 1 GiB from the declared sizes before any download', async () => {
		const half = 512 * 1024 * 1024 + 1;
		const files = [
			{
				driveFileId: 'big-file-000001',
				path: 'a.ogg',
				size: half,
				md5: 'c'.repeat(32),
				version: 'v1'
			},
			{
				driveFileId: 'big-file-000002',
				path: 'b.ogg',
				size: half,
				md5: 'c'.repeat(32),
				version: 'v1'
			}
		];

		const response = await post('/package', packageBody('attempt-big-00001', files));

		expect(response.status).toBe(422);
		expect((await errorBody(response)).code).toBe('SOURCE_TOO_LARGE');
		expect(drive.requests).toHaveLength(0);
	});

	it('names the failing path when a source does not match its manifest MD5', async () => {
		const good = seedSource('good-source-0001', 'good');
		const bad = {
			...seedSource('bad-source-00001', 'bad'),
			path: 'damaged 曲.dtx',
			md5: 'd'.repeat(32)
		};

		const response = await post('/package', packageBody('attempt-md5-0001', [good, bad]));
		const body = await errorBody(response);

		expect(response.status).toBe(422);
		expect(body).toEqual({ code: 'SOURCE_MD5_MISMATCH', paths: ['damaged 曲.dtx'] });
	});

	it('answers 405 to GET on a route, which the smoke check uses as its readiness probe', async () => {
		const response = await publisher.handle(new Request('http://container/package'));

		expect(response.status).toBe(405);
		expect(response.headers.get('allow')).toBe('POST');
	});

	it('answers 404 to an unknown route', async () => {
		expect((await post('/unknown', {})).status).toBe(404);
	});
});
