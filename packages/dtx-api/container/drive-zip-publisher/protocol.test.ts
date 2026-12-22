import { describe, expect, it } from 'bun:test';
import {
	DRIVE_ZIP_MAX_FILES,
	DRIVE_ZIP_MAX_SOURCE_BYTES,
	DriveZipError,
	isSafeArchivePath,
	parseDriveZipCleanupRequest,
	parseDriveZipPackageRequest,
	parseDriveZipUploadRequest
} from './protocol';

const MD5 = 'd41d8cd98f00b204e9800998ecf8427e';
const FILE_ID = 'Drive_file-0123456789';
const FOLDER_ID = 'FolderId_0123456789';
const TOKEN = 'ya29.test-token';

const file = (overrides: Record<string, unknown> = {}) => ({
	driveFileId: FILE_ID,
	path: 'main.dtx',
	size: 10,
	md5: MD5,
	version: 'v1',
	...overrides
});

const packageBody = (overrides: Record<string, unknown> = {}) => ({
	attemptId: 'attempt-0001',
	deadlineAt: Date.now() + 60_000,
	accessToken: TOKEN,
	files: [file()],
	...overrides
});

const errorCodeOf = (action: () => unknown): string => {
	try {
		action();
	} catch (error) {
		if (error instanceof DriveZipError) {
			return error.code;
		}
		throw error;
	}
	throw new Error('expected a DriveZipError');
};

describe('isSafeArchivePath', () => {
	it.each(['main.dtx', 'nested/folder/chart.dtx', '曲/譜面 その2.dtx', 'サウンド/bass.wav'])(
		'accepts the relative archive path %s',
		(path) => {
			expect(isSafeArchivePath(path)).toBe(true);
		}
	);

	it.each([
		'',
		'/absolute.dtx',
		'folder/',
		'folder//chart.dtx',
		'./chart.dtx',
		'folder/../chart.dtx',
		'folder\\chart.dtx',
		'tab\tname.dtx',
		'line\nbreak.dtx',
		'delete\u007f.dtx'
	])('rejects the unsafe archive path %j', (path) => {
		expect(isSafeArchivePath(path)).toBe(false);
	});
});

describe('parseDriveZipPackageRequest', () => {
	it('keeps a valid file list as sent', () => {
		const parsed = parseDriveZipPackageRequest(packageBody());

		expect(parsed.attemptId).toBe('attempt-0001');
		expect(parsed.files).toEqual([file()]);
	});

	it('rejects an upper-case MD5 because the digest must match the manifest format', () => {
		expect(
			errorCodeOf(() =>
				parseDriveZipPackageRequest(
					packageBody({ files: [file({ md5: MD5.toUpperCase() })] })
				)
			)
		).toBe('INVALID_REQUEST');
	});

	it('rejects an empty file list', () => {
		expect(errorCodeOf(() => parseDriveZipPackageRequest(packageBody({ files: [] })))).toBe(
			'INVALID_REQUEST'
		);
	});

	it('rejects an unsafe path without echoing it in the error', () => {
		let caught: DriveZipError | undefined;
		try {
			parseDriveZipPackageRequest(packageBody({ files: [file({ path: '../escape.dtx' })] }));
		} catch (error) {
			caught = error as DriveZipError;
		}

		expect(caught?.code).toBe('INVALID_REQUEST');
		expect(caught?.paths).toEqual([]);
	});

	it('rejects two entries with the same archive path', () => {
		expect(
			errorCodeOf(() =>
				parseDriveZipPackageRequest(packageBody({ files: [file(), file({ size: 4 })] }))
			)
		).toBe('INVALID_REQUEST');
	});

	it('rejects a deadline that is not an integer', () => {
		expect(
			errorCodeOf(() => parseDriveZipPackageRequest(packageBody({ deadlineAt: 1.5 })))
		).toBe('INVALID_REQUEST');
	});

	it('rejects more than 2,000 files', () => {
		const files = Array.from({ length: DRIVE_ZIP_MAX_FILES + 1 }, (_, index) =>
			file({ path: `chart-${index}.dtx`, driveFileId: `${FILE_ID}-${index}` })
		);

		expect(errorCodeOf(() => parseDriveZipPackageRequest(packageBody({ files })))).toBe(
			'TOO_MANY_FILES'
		);
	});

	it('accepts exactly 2,000 files', () => {
		const files = Array.from({ length: DRIVE_ZIP_MAX_FILES }, (_, index) =>
			file({ path: `chart-${index}.dtx`, driveFileId: `${FILE_ID}-${index}`, size: 1 })
		);

		expect(parseDriveZipPackageRequest(packageBody({ files })).files).toHaveLength(
			DRIVE_ZIP_MAX_FILES
		);
	});

	it('rejects source data above 1 GiB from the declared sizes, before any download', () => {
		const half = DRIVE_ZIP_MAX_SOURCE_BYTES / 2 + 1;
		const files = [
			file({ path: 'a.ogg', size: half }),
			file({ path: 'b.ogg', driveFileId: 'Other_file-0123456789', size: half })
		];

		expect(errorCodeOf(() => parseDriveZipPackageRequest(packageBody({ files })))).toBe(
			'SOURCE_TOO_LARGE'
		);
	});

	it('accepts source data of exactly 1 GiB', () => {
		const half = DRIVE_ZIP_MAX_SOURCE_BYTES / 2;
		const files = [
			file({ path: 'a.ogg', size: half }),
			file({ path: 'b.ogg', driveFileId: 'Other_file-0123456789', size: half })
		];

		expect(parseDriveZipPackageRequest(packageBody({ files })).files).toHaveLength(2);
	});

	it('rejects a body that is not an object', () => {
		expect(errorCodeOf(() => parseDriveZipPackageRequest(['not', 'an', 'object']))).toBe(
			'INVALID_REQUEST'
		);
	});
});

describe('parseDriveZipUploadRequest', () => {
	const uploadBody = (overrides: Record<string, unknown> = {}) => ({
		attemptId: 'attempt-0001',
		deadlineAt: Date.now() + 60_000,
		accessToken: TOKEN,
		fileId: FILE_ID,
		archiveMd5: MD5,
		archiveSize: 22,
		operation: 'update',
		...overrides
	});

	it('accepts an in-place update that needs no name or folder', () => {
		const parsed = parseDriveZipUploadRequest(uploadBody());

		expect(parsed.operation).toBe('update');
		expect(parsed.fileId).toBe(FILE_ID);
	});

	it('requires the name and destination folder for a create', () => {
		expect(
			errorCodeOf(() => parseDriveZipUploadRequest(uploadBody({ operation: 'create' })))
		).toBe('INVALID_REQUEST');
	});

	it('accepts a create with a name and destination folder', () => {
		const parsed = parseDriveZipUploadRequest(
			uploadBody({
				operation: 'create',
				archiveName: '曲 (Song).zip',
				destinationFolderId: FOLDER_ID
			})
		);

		expect(parsed).toMatchObject({
			operation: 'create',
			archiveName: '曲 (Song).zip',
			destinationFolderId: FOLDER_ID
		});
	});

	it('rejects an operation other than create or update', () => {
		expect(
			errorCodeOf(() => parseDriveZipUploadRequest(uploadBody({ operation: 'delete' })))
		).toBe('INVALID_REQUEST');
	});

	it('rejects a Drive ID with characters outside the Drive alphabet', () => {
		expect(
			errorCodeOf(() => parseDriveZipUploadRequest(uploadBody({ fileId: 'bad/id' })))
		).toBe('INVALID_REQUEST');
	});
});

describe('parseDriveZipCleanupRequest', () => {
	it('accepts an attempt identifier', () => {
		expect(parseDriveZipCleanupRequest({ attemptId: 'attempt-0001' })).toEqual({
			attemptId: 'attempt-0001'
		});
	});

	it('rejects an attempt identifier that could escape the work root', () => {
		expect(errorCodeOf(() => parseDriveZipCleanupRequest({ attemptId: '../etc' }))).toBe(
			'INVALID_REQUEST'
		);
	});
});
