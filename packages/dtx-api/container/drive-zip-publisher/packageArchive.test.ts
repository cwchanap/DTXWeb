import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import JSZip from 'jszip';
import { packageArchive } from './packageArchive';
import { type FakeDrive, seedFakeDriveFile, startFakeDrive } from './fakeDrive';
import { DriveZipError, type DriveZipErrorCode, type DriveZipFile } from './protocol';

const TOKEN = 'test-token';
const GOOGLE_MARKER = 'GOOGLE-RESPONSE-BODY-MUST-NOT-LEAK';

const md5Of = (bytes: Uint8Array): string => createHash('md5').update(bytes).digest('hex');

const encoder = new TextEncoder();

let drive: FakeDrive;
let workDirectory: string;

beforeAll(() => {
	drive = startFakeDrive({ token: TOKEN });
});

afterAll(() => {
	drive.stop();
});

beforeEach(async () => {
	drive.files.clear();
	drive.downloadStatus.clear();
	drive.truncateDownloads.clear();
	workDirectory = await mkdtemp(join(tmpdir(), 'drive-zip-package-'));
});

const seed = (id: string, text: string): DriveZipFile => {
	const bytes = encoder.encode(text);
	seedFakeDriveFile(drive, { id, bytes });
	return {
		driveFileId: id,
		path: id,
		size: bytes.byteLength,
		md5: md5Of(bytes),
		version: 'v1'
	};
};

const packageFiles = (files: DriveZipFile[], overrides: { maxSourceBytes?: number } = {}) =>
	packageArchive({
		archivePath: join(workDirectory, 'archive.zip'),
		files,
		driveOrigin: drive.origin,
		accessToken: TOKEN,
		signal: new AbortController().signal,
		...overrides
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

describe('packageArchive', () => {
	it('writes a ZIP that JSZip reads back with nested, Japanese and original-byte entries', async () => {
		const chart = seed('chart-id', '#TITLE 曲名\n#BPM 120\n');
		const sound = seed('sound-id', 'RIFF-not-really-a-wave-but-binary-safe');
		const nested = {
			...seed('nested-id', 'drum chart in a subfolder'),
			path: '譜面/フォルダ/ドラム 1.dtx'
		};
		const soundEntry = { ...sound, path: 'サウンド/bass.wav' };
		const chartEntry = { ...chart, path: 'main.dtx' };

		const archive = await packageFiles([chartEntry, soundEntry, nested]);
		const archiveBytes = await readFile(join(workDirectory, 'archive.zip'));

		expect(archive).toEqual({ md5: md5Of(archiveBytes), size: archiveBytes.byteLength });

		const zip = await JSZip.loadAsync(archiveBytes);
		expect(Object.keys(zip.files).sort()).toEqual(
			['main.dtx', 'サウンド/bass.wav', '譜面/フォルダ/ドラム 1.dtx'].sort()
		);
		expect(await zip.file('main.dtx')?.async('string')).toBe('#TITLE 曲名\n#BPM 120\n');
		expect(await zip.file('サウンド/bass.wav')?.async('uint8array')).toEqual(
			encoder.encode('RIFF-not-really-a-wave-but-binary-safe')
		);
		expect(await zip.file('譜面/フォルダ/ドラム 1.dtx')?.async('string')).toBe(
			'drum chart in a subfolder'
		);
	});

	it('reports an MD5 mismatch with the failing path and no Google body', async () => {
		const good = seed('good-id', 'fine');
		const bad = { ...seed('bad-id', 'changed on Drive'), md5: md5Of(encoder.encode('other')) };

		const error = await packageFiles([good, { ...bad, path: 'bad.dtx' }]).catch(
			(caught: DriveZipError) => caught
		);

		expect(error).toBeInstanceOf(DriveZipError);
		expect((error as DriveZipError).code).toBe('SOURCE_MD5_MISMATCH');
		expect((error as DriveZipError).paths).toEqual(['bad.dtx']);
		expect(JSON.stringify(error)).not.toContain(GOOGLE_MARKER);
	});

	it('reports a size mismatch when the bytes differ from the declared size', async () => {
		const file = seed('short-id', 'twelve bytes');
		const declaredLarger = { ...file, path: 'short.dtx', size: file.size + 4 };

		expect(await errorCodeOf(packageFiles([declaredLarger]))).toBe('SOURCE_SIZE_MISMATCH');
	});

	it('stops with SOURCE_TOO_LARGE when streamed bytes pass the budget', async () => {
		const first = { ...seed('budget-a', 'aaaaaaaa'), path: 'a.dtx' };
		const second = { ...seed('budget-b', 'bbbbbbbb'), path: 'b.dtx' };

		expect(await errorCodeOf(packageFiles([first, second], { maxSourceBytes: 12 }))).toBe(
			'SOURCE_TOO_LARGE'
		);
	});

	it('reports a missing source file with its path', async () => {
		const missing: DriveZipFile = {
			driveFileId: 'absent-id',
			path: 'gone.dtx',
			size: 3,
			md5: md5Of(encoder.encode('abc')),
			version: 'v1'
		};

		const error = (await packageFiles([missing]).catch(
			(caught: DriveZipError) => caught
		)) as DriveZipError;

		expect(error.code).toBe('SOURCE_NOT_FOUND');
		expect(error.paths).toEqual(['gone.dtx']);
		expect(JSON.stringify(error)).not.toContain(GOOGLE_MARKER);
	});

	it('maps a Drive 503 on a source to DRIVE_UNAVAILABLE with the path', async () => {
		const file = seed('flaky-id', 'retry me');
		drive.downloadStatus.set('flaky-id', { status: 503 });

		const error = (await packageFiles([{ ...file, path: 'flaky.dtx' }]).catch(
			(caught: DriveZipError) => caught
		)) as DriveZipError;
		drive.downloadStatus.delete('flaky-id');

		expect(error.code).toBe('DRIVE_UNAVAILABLE');
		expect(error.paths).toEqual(['flaky.dtx']);
	});

	it('maps a connection dropped in the middle of a download to DRIVE_UNAVAILABLE with the path', async () => {
		const bytes = new Uint8Array(1024 * 1024).fill(0x41);
		seedFakeDriveFile(drive, { id: 'dropped-id', bytes });
		drive.truncateDownloads.set('dropped-id', 300 * 1024);
		const file: DriveZipFile = {
			driveFileId: 'dropped-id',
			path: '譜面/drop.ogg',
			size: bytes.byteLength,
			md5: md5Of(bytes),
			version: 'v1'
		};

		const error = (await packageFiles([file]).catch(
			(caught: DriveZipError) => caught
		)) as DriveZipError;

		expect(error).toBeInstanceOf(DriveZipError);
		expect(error.code).toBe('DRIVE_UNAVAILABLE');
		expect(error.paths).toEqual(['譜面/drop.ogg']);
	});

	it('keeps a failure while writing the archive as INTERNAL_ERROR, not a Drive error', async () => {
		const file = seed('disk-id', 'disk');

		const error = await packageArchive({
			archivePath: join(workDirectory, 'missing-dir', 'archive.zip'),
			files: [{ ...file, path: 'disk.dtx' }],
			driveOrigin: drive.origin,
			accessToken: TOKEN,
			signal: new AbortController().signal
		}).catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(DriveZipError);
	});

	it('maps a rejected token to DRIVE_UNAUTHORIZED without leaving the token in the error', async () => {
		const file = seed('secret-id', 'protected');

		const error = (await packageArchive({
			archivePath: join(workDirectory, 'archive.zip'),
			files: [{ ...file, path: 'protected.dtx' }],
			driveOrigin: drive.origin,
			accessToken: 'revoked-token',
			signal: new AbortController().signal
		}).catch((caught: DriveZipError) => caught)) as DriveZipError;

		expect(error.code).toBe('DRIVE_UNAUTHORIZED');
		expect(JSON.stringify(error)).not.toContain('revoked-token');
	});

	it('rejects with the abort reason when its signal aborts during the download', async () => {
		const file = seed('slow-id', 'slow download');
		drive.delays.downloadMs = 2000;
		const controller = new AbortController();
		const running = packageArchive({
			archivePath: join(workDirectory, 'archive.zip'),
			files: [{ ...file, path: 'slow.dtx' }],
			driveOrigin: drive.origin,
			accessToken: TOKEN,
			signal: controller.signal
		});

		setTimeout(() => controller.abort(new Error('deadline')), 50);
		const error = await running.catch((caught: unknown) => caught);
		drive.delays.downloadMs = 0;

		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(DriveZipError);
	});
});
