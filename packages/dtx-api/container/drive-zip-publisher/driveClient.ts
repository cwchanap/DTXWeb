import {
	DRIVE_ZIP_ARCHIVE_MIME_TYPE,
	DriveZipError,
	type DriveZipErrorCode,
	type DriveZipFile,
	type DriveZipUploadTarget
} from './protocol';

export const DEFAULT_DRIVE_ORIGIN = 'https://www.googleapis.com';

export const authorization = (accessToken: string): Record<string, string> => ({
	Authorization: `Bearer ${accessToken}`
});

/**
 * Sends one request to Drive. Redirects are never followed. Resolves to null when the
 * network fails before any status arrives, and rethrows the reason when the signal aborts.
 */
export const sendRequest = async (
	url: string,
	init: RequestInit,
	signal: AbortSignal
): Promise<Response | null> => {
	try {
		return await fetch(url, { ...init, redirect: 'manual', signal });
	} catch {
		signal.throwIfAborted();
		return null;
	}
};

/** Drops a response body unread. Google's error bodies are never kept or logged. */
export const discardBody = (response: Response): void => {
	response.body?.cancel().catch(() => undefined);
};

/**
 * Only these 403 reasons mean the caller lacks access. services/driveBackup.ts has the first
 * two; appNotAuthorizedToFile is added so an archive the app may not write is an access
 * denial too. Every other 403 (a rate limit, for example) is transient.
 */
const AUTHORIZATION_REASONS = new Set([
	'insufficientFilePermissions',
	'insufficientScopes',
	'appNotAuthorizedToFile'
]);
const STORAGE_QUOTA_REASON = 'storageQuotaExceeded';

/**
 * Reads the first error reason of a Drive error body. The body is parsed in memory and
 * dropped: it is never returned, logged or kept.
 */
const forbiddenReason = async (response: Response): Promise<string | undefined> => {
	const body: unknown = await response.json().catch(() => undefined);
	const reason = (body as { error?: { errors?: { reason?: unknown }[] } } | undefined)?.error
		?.errors?.[0]?.reason;
	return typeof reason === 'string' ? reason : undefined;
};

const forbiddenCodeFor = (reason: string | undefined): DriveZipErrorCode => {
	if (reason !== undefined && AUTHORIZATION_REASONS.has(reason)) {
		return 'DRIVE_ACCESS_DENIED';
	}
	if (reason === STORAGE_QUOTA_REASON) {
		return 'DRIVE_STORAGE_QUOTA_EXCEEDED';
	}
	return 'DRIVE_UNAVAILABLE';
};

/**
 * Maps a non-success Drive response to a code. The Google body is read only for a 403, to
 * find its reason, and is never returned or logged.
 */
export const failureFor = async (
	response: Response,
	paths: string[],
	notFoundCode: 'SOURCE_NOT_FOUND' | 'DRIVE_NOT_FOUND'
): Promise<DriveZipError> => {
	const { status } = response;
	if (status === 403) {
		return new DriveZipError(forbiddenCodeFor(await forbiddenReason(response)), paths);
	}
	discardBody(response);

	let code: DriveZipErrorCode = 'DRIVE_REQUEST_REJECTED';
	if (status === 401) {
		code = 'DRIVE_UNAUTHORIZED';
	} else if (status === 404) {
		code = notFoundCode;
	} else if (status === 409) {
		code = 'DRIVE_CONFLICT';
	} else if (status === 429 || status >= 500) {
		code = 'DRIVE_UNAVAILABLE';
	}
	return new DriveZipError(code, paths);
};

/** Opens the media stream of one source file. A missing body reads as empty. */
export const openSourceFile = async ({
	driveOrigin,
	accessToken,
	file,
	signal
}: {
	driveOrigin: string;
	accessToken: string;
	file: DriveZipFile;
	signal: AbortSignal;
}): Promise<ReadableStream<Uint8Array>> => {
	const url = `${driveOrigin}/drive/v3/files/${encodeURIComponent(file.driveFileId)}?alt=media`;
	const response = await sendRequest(url, { headers: authorization(accessToken) }, signal);
	if (!response) {
		throw new DriveZipError('DRIVE_UNAVAILABLE', [file.path]);
	}
	if (!response.ok) {
		throw await failureFor(response, [file.path], 'SOURCE_NOT_FOUND');
	}
	return (
		response.body ??
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.close();
			}
		})
	);
};

/**
 * Starts a resumable session and returns its URI. The URI is a credential for the
 * upload, so it stays in memory and never reaches a log or an error.
 */
export const startResumableSession = async ({
	driveOrigin,
	accessToken,
	target,
	fileId,
	size,
	signal
}: {
	driveOrigin: string;
	accessToken: string;
	target: DriveZipUploadTarget;
	fileId: string;
	size: number;
	signal: AbortSignal;
}): Promise<string> => {
	const isCreate = target.operation === 'create';
	const url = isCreate
		? `${driveOrigin}/upload/drive/v3/files?uploadType=resumable`
		: `${driveOrigin}/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=resumable`;
	const metadata = isCreate
		? {
				id: fileId,
				name: target.archiveName,
				mimeType: DRIVE_ZIP_ARCHIVE_MIME_TYPE,
				parents: [target.destinationFolderId]
			}
		: {};

	const response = await sendRequest(
		url,
		{
			method: isCreate ? 'POST' : 'PATCH',
			headers: {
				...authorization(accessToken),
				'Content-Type': 'application/json; charset=UTF-8',
				'X-Upload-Content-Type': DRIVE_ZIP_ARCHIVE_MIME_TYPE,
				'X-Upload-Content-Length': String(size)
			},
			body: JSON.stringify(metadata)
		},
		signal
	);
	if (!response) {
		throw new DriveZipError('DRIVE_UNAVAILABLE');
	}
	const location = response.headers.get('location');
	if (!response.ok) {
		throw await failureFor(response, [], 'DRIVE_NOT_FOUND');
	}
	discardBody(response);
	if (!location) {
		throw new DriveZipError('DRIVE_REQUEST_REJECTED');
	}
	return location;
};
