import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type FakeDrive, seedFakeDriveFile, startFakeDrive } from './fakeDrive';
import { DRIVE_ZIP_CHUNK_UNIT_BYTES, DriveZipError, type DriveZipErrorCode } from './protocol';
import { defaultRecoveryDelayMs, uploadArchive, verifyArchive } from './uploadArchive';

const TOKEN = 'test-token';
const FOLDER_ID = 'folder-0123456789';
const GOOGLE_MARKER = 'GOOGLE-RESPONSE-BODY-MUST-NOT-LEAK';
/** Tests run every recovery at once; the backoff schedule has its own test. */
const noDelay = (): number => 0;
/** Three chunks at the smallest legal chunk size: 256 KiB, 256 KiB and 88 KiB. */
const ARCHIVE_BYTES = Uint8Array.from(
	{ length: 600 * 1024 },
	(_, index) => (index * 31 + 7) & 0xff
);
const ARCHIVE_MD5 = createHash('md5').update(ARCHIVE_BYTES).digest('hex');

let drive: FakeDrive;
let workDirectory: string;
let archivePath: string;

beforeAll(() => {
	drive = startFakeDrive({ token: TOKEN });
});

afterAll(() => {
	drive.stop();
});

beforeEach(async () => {
	drive.files.clear();
	drive.faults.length = 0;
	drive.sessionsStarted = 0;
	drive.statusQueries = 0;
	drive.requests.length = 0;
	drive.delays.chunkMs = 0;
	drive.startFaults.length = 0;
	workDirectory = await mkdtemp(join(tmpdir(), 'drive-zip-upload-'));
	archivePath = join(workDirectory, 'archive.zip');
	await writeFile(archivePath, ARCHIVE_BYTES);
});

const createTarget = (fileId: string) => ({
	operation: 'create' as const,
	fileId,
	archiveName: 'Song 曲.zip',
	destinationFolderId: FOLDER_ID
});

const upload = (
	target: ReturnType<typeof createTarget> | { operation: 'update'; fileId: string },
	overrides: {
		accessToken?: string;
		maxUploadRecoveries?: number;
		recoveryDelayMs?: (recovery: number) => number;
	} = {}
) =>
	uploadArchive({
		archivePath,
		driveOrigin: drive.origin,
		accessToken: overrides.accessToken ?? TOKEN,
		target,
		size: ARCHIVE_BYTES.byteLength,
		signal: new AbortController().signal,
		chunkBytes: DRIVE_ZIP_CHUNK_UNIT_BYTES,
		maxUploadRecoveries: overrides.maxUploadRecoveries,
		recoveryDelayMs: overrides.recoveryDelayMs ?? noDelay
	});

const errorCodeOf = async (promise: Promise<unknown>): Promise<DriveZipErrorCode> => {
	try {
		await promise;
	} catch (error) {
		if (error instanceof DriveZipError) {
			return error.code;
		}
		throw error;
	}
	throw new Error('expected a DriveZipError');
};

describe('uploadArchive', () => {
	it('creates the archive under the pre-generated ID in the destination folder, in chunks', async () => {
		await upload(createTarget('created-id-0001'));

		const stored = drive.files.get('created-id-0001');
		expect(stored?.name).toBe('Song 曲.zip');
		expect(stored?.parents).toEqual([FOLDER_ID]);
		expect(stored?.bytes).toEqual(ARCHIVE_BYTES);
		expect(drive.sessionsStarted).toBe(1);
		expect(drive.requests.filter((request) => request.method === 'PUT')).toHaveLength(3);
	});

	it('replaces the content of the bound archive in place', async () => {
		drive.files.set('bound-id-00001', {
			id: 'bound-id-00001',
			name: 'old.zip',
			parents: [FOLDER_ID],
			bytes: new TextEncoder().encode('old archive')
		});

		await upload({ operation: 'update', fileId: 'bound-id-00001' });

		const stored = drive.files.get('bound-id-00001');
		expect(stored?.name).toBe('old.zip');
		expect(stored?.bytes).toEqual(ARCHIVE_BYTES);
	});

	it('fails with DRIVE_NOT_FOUND when an update targets a file that is not on Drive', async () => {
		expect(await errorCodeOf(upload({ operation: 'update', fileId: 'missing-id-0001' }))).toBe(
			'DRIVE_NOT_FOUND'
		);
	});

	it('fails with DRIVE_CONFLICT when a create reuses an existing file ID', async () => {
		seedFakeDriveFile(drive, { id: 'taken-id-000001', bytes: new Uint8Array([1]) });

		expect(await errorCodeOf(upload(createTarget('taken-id-000001')))).toBe('DRIVE_CONFLICT');
	});

	it('queries the session status after an interrupted chunk and continues from the stored offset', async () => {
		drive.faults.push('ok', 'store-then-unavailable');

		await upload(createTarget('resumed-id-0001'));

		expect(drive.statusQueries).toBeGreaterThanOrEqual(1);
		expect(drive.files.get('resumed-id-0001')?.bytes).toEqual(ARCHIVE_BYTES);
	});

	it('resends a chunk that the server did not keep after a 503', async () => {
		drive.faults.push('unavailable');

		await upload(createTarget('resent-id-00001'));

		expect(drive.statusQueries).toBeGreaterThanOrEqual(1);
		expect(drive.files.get('resent-id-00001')?.bytes).toEqual(ARCHIVE_BYTES);
	});

	it('restarts from the beginning when the resumable session has expired', async () => {
		drive.faults.push('ok', 'expire-session');

		await upload(createTarget('restarted-id-001'));

		expect(drive.sessionsStarted).toBe(2);
		expect(drive.files.get('restarted-id-001')?.bytes).toEqual(ARCHIVE_BYTES);
	});

	it('gives up with UPLOAD_INTERRUPTED once the recovery budget is spent', async () => {
		drive.faults.push('unavailable', 'unavailable', 'unavailable');

		expect(
			await errorCodeOf(upload(createTarget('budget-id-00001'), { maxUploadRecoveries: 2 }))
		).toBe('UPLOAD_INTERRUPTED');
	});

	it('waits longer before each recovery, and a status query that keeps nothing is not a second failure', async () => {
		const recoveries: number[] = [];
		drive.faults.push('unavailable', 'unavailable');

		await upload(createTarget('backoff-id-0001'), {
			recoveryDelayMs: (recovery) => {
				recoveries.push(recovery);
				return 0;
			}
		});

		expect(recoveries).toEqual([1, 2]);
		expect(drive.files.get('backoff-id-0001')?.bytes).toEqual(ARCHIVE_BYTES);
	});

	it('spends the budget on a chunk that Drive answers with 308 without advancing the offset', async () => {
		drive.faults.push('ok', 'no-progress', 'no-progress', 'no-progress');

		expect(
			await errorCodeOf(upload(createTarget('stalled-308-id-1'), { maxUploadRecoveries: 2 }))
		).toBe('UPLOAD_INTERRUPTED');
		expect(drive.requests.filter((request) => request.method === 'PUT')).toHaveLength(4);
	});

	it('resets the recovery budget once the offset advances, so a long upload survives many blips', async () => {
		drive.faults.push('store-then-unavailable', 'store-then-unavailable');

		await upload(createTarget('reset-budget-0001'), { maxUploadRecoveries: 1 });

		expect(drive.files.get('reset-budget-0001')?.bytes).toEqual(ARCHIVE_BYTES);
		expect(drive.statusQueries).toBeGreaterThanOrEqual(2);
	});

	it('gives up with UPLOAD_INTERRUPTED when every restart re-sends a chunk Drive keeps and then loses the next one', async () => {
		for (let cycle = 0; cycle < 20; cycle += 1) {
			drive.faults.push('ok', 'expire-session');
		}

		expect(
			await errorCodeOf(upload(createTarget('restart-loop-0001'), { maxUploadRecoveries: 2 }))
		).toBe('UPLOAD_INTERRUPTED');
		// The first session, then one restart per recovery that fits the budget. The third restart is refused.
		expect(drive.sessionsStarted).toBe(3);
	});

	it('resets the recovery budget when a restart gets past the furthest offset reached before', async () => {
		drive.faults.push('ok', 'expire-session', 'ok', 'ok', 'expire-session', 'ok', 'ok');

		await upload(createTarget('restart-progress-01'), { maxUploadRecoveries: 1 });

		expect(drive.files.get('restart-progress-01')?.bytes).toEqual(ARCHIVE_BYTES);
		expect(drive.sessionsStarted).toBe(3);
	});

	it('resumes the same session after a chunk is refused with a rate limit', async () => {
		drive.faults.push('rate-limited');

		await upload(createTarget('rate-limited-0001'));

		expect(drive.sessionsStarted).toBe(1);
		expect(drive.statusQueries).toBeGreaterThanOrEqual(1);
		expect(drive.files.get('rate-limited-0001')?.bytes).toEqual(ARCHIVE_BYTES);
	});

	it('ends the upload at once when a chunk is refused for a full Drive, without re-sending the archive', async () => {
		drive.faults.push('quota-exceeded');

		expect(await errorCodeOf(upload(createTarget('full-drive-id-001')))).toBe(
			'DRIVE_STORAGE_QUOTA_EXCEEDED'
		);
		expect(drive.sessionsStarted).toBe(1);
		expect(drive.requests.filter((request) => request.method === 'PUT')).toHaveLength(1);
	});

	it('ends the upload at once when a chunk is refused with 401, without re-sending the archive', async () => {
		drive.faults.push('unauthorized');

		expect(await errorCodeOf(upload(createTarget('unauthorized-chunk1')))).toBe(
			'DRIVE_UNAUTHORIZED'
		);
		expect(drive.sessionsStarted).toBe(1);
		expect(drive.requests.filter((request) => request.method === 'PUT')).toHaveLength(1);
	});

	it('reports a real denial from the new session with its own code', async () => {
		drive.faults.push('expire-session');
		drive.startFaults.push('ok', { status: 403, reason: 'insufficientFilePermissions' });

		expect(await errorCodeOf(upload(createTarget('denied-session-01')))).toBe(
			'DRIVE_ACCESS_DENIED'
		);
	});

	it('reports a full Drive from the new session as DRIVE_STORAGE_QUOTA_EXCEEDED', async () => {
		drive.faults.push('expire-session');
		drive.startFaults.push('ok', { status: 403, reason: 'storageQuotaExceeded' });

		expect(await errorCodeOf(upload(createTarget('full-drive-id-001')))).toBe(
			'DRIVE_STORAGE_QUOTA_EXCEEDED'
		);
	});

	it('finishes with one session when the final chunk was stored but its response was lost', async () => {
		drive.faults.push('ok', 'ok', 'store-then-unavailable');

		await upload(createTarget('lost-final-id-01'));

		expect(drive.sessionsStarted).toBe(1);
		expect(drive.statusQueries).toBe(1);
		expect(drive.files.get('lost-final-id-01')?.bytes).toEqual(ARCHIVE_BYTES);
	});

	it('stops a recovery wait at once when its signal aborts', async () => {
		drive.faults.push('unavailable');
		const controller = new AbortController();
		const running = uploadArchive({
			archivePath,
			driveOrigin: drive.origin,
			accessToken: TOKEN,
			target: createTarget('aborted-wait-0001'),
			size: ARCHIVE_BYTES.byteLength,
			signal: controller.signal,
			chunkBytes: DRIVE_ZIP_CHUNK_UNIT_BYTES
		});

		const abortedAt = Date.now();
		setTimeout(() => controller.abort(new Error('deadline')), 100);
		const error = await running.catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(DriveZipError);
		expect(Date.now() - abortedAt).toBeLessThan(900);
	});

	it('maps a rejected token to DRIVE_UNAUTHORIZED without echoing the session or the token', async () => {
		const error = (await upload(createTarget('denied-id-00001'), {
			accessToken: 'revoked-token'
		}).catch((caught: DriveZipError) => caught)) as DriveZipError;

		expect(error.code).toBe('DRIVE_UNAUTHORIZED');
		expect(JSON.stringify(error)).not.toContain('revoked-token');
		expect(JSON.stringify(error)).not.toContain('/upload/session/');
		expect(JSON.stringify(error)).not.toContain(GOOGLE_MARKER);
	});

	it('stops at once when its signal aborts during a chunk', async () => {
		drive.delays.chunkMs = 2000;
		const controller = new AbortController();
		const running = uploadArchive({
			archivePath,
			driveOrigin: drive.origin,
			accessToken: TOKEN,
			target: createTarget('aborted-id-00001'),
			size: ARCHIVE_BYTES.byteLength,
			signal: controller.signal,
			chunkBytes: DRIVE_ZIP_CHUNK_UNIT_BYTES
		});

		setTimeout(() => controller.abort(new Error('deadline')), 50);
		const error = await running.catch((caught: unknown) => caught);
		drive.delays.chunkMs = 0;

		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(DriveZipError);
	});

	it('refuses chunks that are not a multiple of 256 KiB', async () => {
		await expect(
			uploadArchive({
				archivePath,
				driveOrigin: drive.origin,
				accessToken: TOKEN,
				target: createTarget('bad-chunk-id-001'),
				size: ARCHIVE_BYTES.byteLength,
				signal: new AbortController().signal,
				chunkBytes: 1000
			})
		).rejects.toThrow('multiple of 256 KiB');
		expect(drive.sessionsStarted).toBe(0);
	});
});

describe('recovery backoff', () => {
	it('doubles from one second, giving 1, 2, 4, 8 and 16 seconds across the default budget', () => {
		expect([1, 2, 3, 4, 5].map(defaultRecoveryDelayMs)).toEqual([
			1000, 2000, 4000, 8000, 16000
		]);
	});
});

describe('verifyArchive', () => {
	it('accepts the archive when its size and MD5 match the packaged values', async () => {
		await verifyArchive(archivePath, { md5: ARCHIVE_MD5, size: ARCHIVE_BYTES.byteLength });
	});

	it('refuses an archive whose MD5 differs, before any Drive write', async () => {
		expect(
			await errorCodeOf(
				verifyArchive(archivePath, {
					md5: createHash('md5').update('other').digest('hex'),
					size: ARCHIVE_BYTES.byteLength
				})
			)
		).toBe('ARCHIVE_MISMATCH');
	});

	it('reports a missing archive as ARCHIVE_NOT_FOUND', async () => {
		expect(
			await errorCodeOf(
				verifyArchive(join(workDirectory, 'absent.zip'), { md5: ARCHIVE_MD5, size: 1 })
			)
		).toBe('ARCHIVE_NOT_FOUND');
	});
});
