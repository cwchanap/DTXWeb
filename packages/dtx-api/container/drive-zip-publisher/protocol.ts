/**
 * Wire contract between the API Worker and the drive-zip-publisher container.
 *
 * The Worker and the container both import this file, so it is pure TypeScript:
 * no Node or Bun modules, no runtime dependencies.
 *
 * HTTP: every route takes a JSON POST body. A failure is a non-2xx status with a
 * `DriveZipErrorBody` (a code and safe relative paths), never a Google response body.
 */

export const DRIVE_ZIP_MAX_FILES = 2000;
export const DRIVE_ZIP_MAX_SOURCE_BYTES = 1024 * 1024 * 1024;
/** Intermediate resumable chunks must be a multiple of this size. */
export const DRIVE_ZIP_CHUNK_UNIT_BYTES = 256 * 1024;
export const DRIVE_ZIP_CHUNK_BYTES = 32 * DRIVE_ZIP_CHUNK_UNIT_BYTES;
export const DRIVE_ZIP_ARCHIVE_MIME_TYPE = 'application/zip';

export const DRIVE_ZIP_ENDPOINTS = {
	package: '/package',
	upload: '/upload',
	cleanup: '/cleanup'
} as const;

export const DRIVE_ZIP_ERROR_STATUS = {
	/** Malformed body, unsafe path, invalid identifier or duplicate path. */
	INVALID_REQUEST: 400,
	/** No packaged archive exists for the attempt. */
	ARCHIVE_NOT_FOUND: 404,
	/** The absolute deadline passed, whether the request was queued or running. */
	DEADLINE_EXCEEDED: 408,
	/** Drive refused a create because the file ID already exists. */
	DRIVE_CONFLICT: 409,
	TOO_MANY_FILES: 422,
	SOURCE_TOO_LARGE: 422,
	/** A source file is missing on Drive. `paths` names it. */
	SOURCE_NOT_FOUND: 422,
	SOURCE_SIZE_MISMATCH: 422,
	SOURCE_MD5_MISMATCH: 422,
	/** The archive on disk differs from the size or MD5 the Worker expects. Nothing was written to Drive. */
	ARCHIVE_MISMATCH: 422,
	/** Drive rejected the access token (401). The Worker can refresh the token and retry. */
	DRIVE_UNAUTHORIZED: 401,
	/** Drive refused the file or scope (403 insufficientFilePermissions or insufficientScopes). Not retryable. */
	DRIVE_ACCESS_DENIED: 403,
	/** The upload target or its destination folder is missing on Drive. */
	DRIVE_NOT_FOUND: 404,
	/** Drive's storage quota is full (403 storageQuotaExceeded). Not retryable until space is freed. */
	DRIVE_STORAGE_QUOTA_EXCEEDED: 507,
	DRIVE_REQUEST_REJECTED: 502,
	/**
	 * Drive was unreachable, answered 429 or 5xx, or refused with any other 403 (a rate limit is
	 * one). Transient: retryable.
	 */
	DRIVE_UNAVAILABLE: 503,
	/** The resumable upload kept failing until its recovery budget ran out. Retryable. */
	UPLOAD_INTERRUPTED: 503,
	INTERNAL_ERROR: 500
} as const;

export type DriveZipErrorCode = keyof typeof DRIVE_ZIP_ERROR_STATUS;

export type DriveZipErrorBody = {
	code: DriveZipErrorCode;
	/** Safe archive-relative paths only, never control characters. */
	paths: string[];
};

export class DriveZipError extends Error {
	readonly code: DriveZipErrorCode;
	readonly paths: string[];

	constructor(code: DriveZipErrorCode, paths: string[] = []) {
		super(code);
		this.name = 'DriveZipError';
		this.code = code;
		this.paths = paths;
	}
}

export type DriveZipFile = {
	driveFileId: string;
	/** Archive path: segments joined with `/`, original names kept. */
	path: string;
	size: number;
	md5: string;
	version: string;
};

/** Every request carries the absolute deadline (epoch milliseconds), which also covers queueing. */
export type DriveZipRequestBase = {
	attemptId: string;
	deadlineAt: number;
	/** Short-lived Google access token. Never logged or returned. */
	accessToken: string;
};

export type DriveZipPackageRequest = DriveZipRequestBase & {
	files: DriveZipFile[];
};

export type DriveZipPackageResponse = {
	archiveMd5: string;
	archiveSize: number;
};

export type DriveZipUploadTarget =
	| {
			operation: 'create';
			/** Drive name of the new archive. */
			archiveName: string;
			destinationFolderId: string;
	  }
	| { operation: 'update' };

export type DriveZipUploadRequest = DriveZipRequestBase &
	DriveZipUploadTarget & {
		/** Pre-generated ID for a create, or the bound archive for an update. */
		fileId: string;
		/** Digest and size returned by /package. Checked against the file on disk before any Drive write. */
		archiveMd5: string;
		archiveSize: number;
	};

export type DriveZipUploadResponse = {
	fileId: string;
	archiveMd5: string;
	archiveSize: number;
};

/** Responds 204. Not bounded by a deadline, so a cleanup in a finally block always runs. */
export type DriveZipCleanupRequest = {
	attemptId: string;
};

const MAX_PATH_LENGTH = 1024;
const MAX_NAME_LENGTH = 255;
const MAX_VERSION_LENGTH = 512;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const ATTEMPT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MD5_PATTERN = /^[0-9a-f]{32}$/;
const TOKEN_PATTERN = /^[\x21-\x7e]{1,4096}$/;

const hasControlCharacter = (text: string): boolean => {
	for (let index = 0; index < text.length; index += 1) {
		const code = text.charCodeAt(index);
		if (code < 0x20 || code === 0x7f) {
			return true;
		}
	}
	return false;
};

/**
 * Relative archive path with `/` separators: no leading or trailing slash, no empty,
 * `.` or `..` segment, no backslash and no control character.
 */
export const isSafeArchivePath = (path: string): boolean => {
	if (path.length === 0 || path.length > MAX_PATH_LENGTH) {
		return false;
	}
	if (path.includes('\\') || hasControlCharacter(path)) {
		return false;
	}
	if (path.startsWith('/') || path.endsWith('/')) {
		return false;
	}
	return path
		.split('/')
		.every((segment) => segment !== '' && segment !== '.' && segment !== '..');
};

const invalidRequest = (): never => {
	throw new DriveZipError('INVALID_REQUEST');
};

const toRecord = (value: unknown): Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: invalidRequest();

const matching = (value: unknown, pattern: RegExp): string =>
	typeof value === 'string' && pattern.test(value) ? value : invalidRequest();

const safeInteger = (value: unknown, minimum: number): number =>
	typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum
		? value
		: invalidRequest();

const plainText = (value: unknown, maxLength: number): string =>
	typeof value === 'string' &&
	value.length > 0 &&
	value.length <= maxLength &&
	!hasControlCharacter(value)
		? value
		: invalidRequest();

const parseRequestBase = (record: Record<string, unknown>): DriveZipRequestBase => ({
	attemptId: matching(record.attemptId, ATTEMPT_ID_PATTERN),
	deadlineAt: safeInteger(record.deadlineAt, 1),
	accessToken: matching(record.accessToken, TOKEN_PATTERN)
});

const parseFile = (value: unknown): DriveZipFile => {
	const record = toRecord(value);
	if (typeof record.path !== 'string' || !isSafeArchivePath(record.path)) {
		invalidRequest();
	}
	return {
		driveFileId: matching(record.driveFileId, ID_PATTERN),
		path: record.path as string,
		size: safeInteger(record.size, 0),
		md5: matching(record.md5, MD5_PATTERN),
		version: plainText(record.version, MAX_VERSION_LENGTH)
	};
};

export const parseDriveZipPackageRequest = (value: unknown): DriveZipPackageRequest => {
	const record = toRecord(value);
	if (!Array.isArray(record.files) || record.files.length === 0) {
		invalidRequest();
	}
	const entries = record.files as unknown[];
	if (entries.length > DRIVE_ZIP_MAX_FILES) {
		throw new DriveZipError('TOO_MANY_FILES');
	}

	const files: DriveZipFile[] = [];
	const paths = new Set<string>();
	let sourceBytes = 0;
	for (const entry of entries) {
		const file = parseFile(entry);
		if (paths.has(file.path)) {
			invalidRequest();
		}
		paths.add(file.path);
		sourceBytes += file.size;
		if (sourceBytes > DRIVE_ZIP_MAX_SOURCE_BYTES) {
			throw new DriveZipError('SOURCE_TOO_LARGE');
		}
		files.push(file);
	}

	return { ...parseRequestBase(record), files };
};

export const parseDriveZipUploadRequest = (value: unknown): DriveZipUploadRequest => {
	const record = toRecord(value);
	const base = {
		...parseRequestBase(record),
		fileId: matching(record.fileId, ID_PATTERN),
		archiveMd5: matching(record.archiveMd5, MD5_PATTERN),
		archiveSize: safeInteger(record.archiveSize, 1)
	};

	if (record.operation === 'update') {
		return { ...base, operation: 'update' };
	}
	if (record.operation === 'create') {
		return {
			...base,
			operation: 'create',
			archiveName: plainText(record.archiveName, MAX_NAME_LENGTH),
			destinationFolderId: matching(record.destinationFolderId, ID_PATTERN)
		};
	}
	return invalidRequest();
};

export const parseDriveZipCleanupRequest = (value: unknown): DriveZipCleanupRequest => {
	const record = toRecord(value);
	return { attemptId: matching(record.attemptId, ATTEMPT_ID_PATTERN) };
};
