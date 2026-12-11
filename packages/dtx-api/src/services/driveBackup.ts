/**
 * Minimal read-only Google Drive client for the Task 0 gate slice (Task 1
 * expands this into status/root validation and folder discovery). Tokens
 * are supplied by trusted Worker code only and never logged or returned.
 */
export type DriveValidation = 'ok' | 'authorization-rejected' | 'unauthorized' | 'unavailable';

export type DriveFetch = (input: string, init?: RequestInit) => Promise<Response>;

export type DriveFileSummary = {
	id: string;
	name: string;
	mimeType: string;
	trashed: boolean;
};

export type DriveListResult =
	| { kind: 'ok'; files: DriveFileSummary[] }
	| { kind: 'incomplete' }
	| { kind: 'authorization-rejected' }
	| { kind: 'unauthorized' }
	| { kind: 'unavailable' };

export type DriveReadResult =
	| { kind: 'ok'; text: string }
	| { kind: 'too-large' }
	| { kind: 'authorization-rejected' }
	| { kind: 'unauthorized' }
	| { kind: 'unavailable' };

/** Hard cap on bytes buffered from a Drive file read (bounded stream read). */
export const MAX_DRIVE_READ_BYTES = 64 * 1024;

const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files';
const AUTHORIZATION_REASONS = new Set(['insufficientFilePermissions', 'insufficientScopes']);

/** Escape a value for a single-quoted Drive query string literal. */
const escapeQueryLiteral = (value: string): string =>
	value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

const classifyErrorResponse = async (response: Response): Promise<DriveValidation> => {
	if (response.ok) return 'ok';
	if (response.status === 401) return 'unauthorized';
	if (response.status === 403) {
		const reason = await response
			.clone()
			.json()
			.then(
				(body: unknown) =>
					(body as { error?: { errors?: { reason?: string }[] } })?.error?.errors?.[0]
						?.reason
			)
			.catch(() => undefined);
		return reason && AUTHORIZATION_REASONS.has(reason)
			? 'authorization-rejected'
			: 'unavailable';
	}
	return 'unavailable';
};

type DriveFilePage = { files?: DriveFileSummary[]; nextPageToken?: string };

/** One page of direct children of `folderId` (or root when omitted). */
export const listDriveChildFoldersPage = async (
	accessToken: string,
	folderId: string | undefined,
	pageToken: string | undefined,
	pageSize: number,
	fetchImpl: DriveFetch = fetch
): Promise<Response> => {
	const params = new URLSearchParams({
		pageSize: String(pageSize),
		fields: 'nextPageToken,files(id,name,mimeType,trashed)',
		q: `trashed = false${folderId ? ` and '${escapeQueryLiteral(folderId)}' in parents` : ''}`
	});
	if (pageToken) params.set('pageToken', pageToken);
	return fetchImpl(`${DRIVE_FILES_URL}?${params.toString()}`, {
		headers: { Authorization: `Bearer ${accessToken}` }
	});
};

/**
 * Representative nested listing for the gate smoke test: follows
 * pagination until the folder's children are exhausted (bounded by
 * `maxPages` as a safety valve). Auth failures vs transient failures
 * keep the same classification as validation.
 */
export const listAllDriveChildFolders = async (
	accessToken: string,
	folderId?: string,
	fetchImpl: DriveFetch = fetch,
	maxPages = 100
): Promise<DriveListResult> => {
	const files: DriveFileSummary[] = [];
	let pageToken: string | undefined;
	for (let page = 0; page < maxPages; page += 1) {
		let response: Response;
		try {
			response = await listDriveChildFoldersPage(
				accessToken,
				folderId,
				pageToken,
				1000,
				fetchImpl
			);
		} catch {
			return { kind: 'unavailable' };
		}
		const classification = await classifyErrorResponse(response);
		if (classification !== 'ok') return { kind: classification };
		const body = (await response.json().catch(() => null)) as DriveFilePage | null;
		if (!body) return { kind: 'unavailable' };
		files.push(...(body.files ?? []));
		pageToken = body.nextPageToken;
		if (!pageToken) return { kind: 'ok', files };
	}
	// Page cap reached with more pages pending: never report partial
	// contents as a complete listing.
	return { kind: 'incomplete' };
};

/**
 * Small file-content read (`alt=media`) for the gate smoke test. Reads the
 * response as a bounded stream: buffering stops (and the body is cancelled)
 * as soon as `maxBytes` is exceeded, so a large Drive file cannot exhaust
 * Worker memory. Beyond the cap the result is an explicit `too-large`.
 */
export const readDriveFileText = async (
	accessToken: string,
	fileId: string,
	fetchImpl: DriveFetch = fetch,
	maxBytes: number = MAX_DRIVE_READ_BYTES
): Promise<DriveReadResult> => {
	let response: Response;
	try {
		response = await fetchImpl(`${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}?alt=media`, {
			headers: { Authorization: `Bearer ${accessToken}` }
		});
	} catch {
		return { kind: 'unavailable' };
	}
	const classification = await classifyErrorResponse(response);
	if (classification !== 'ok') return { kind: classification };
	if (!response.body) return { kind: 'unavailable' };
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => {});
				return { kind: 'too-large' };
			}
			chunks.push(value);
		}
	} catch {
		return { kind: 'unavailable' };
	} finally {
		reader.releaseLock();
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { kind: 'ok', text: new TextDecoder().decode(bytes) };
};

/**
 * Proves a resolved access token against a live read-only Drive request.
 * 401 (`unauthorized`) means the access token itself was rejected — the
 * refresh token may still be valid, so callers should retry once with a
 * refreshed token before asking for reconnection. 403s caused by
 * insufficient file/scope permission mean the grant itself must be
 * reconnected; rate limits, quota, unconfigured API, server errors, and
 * network failures are transient `unavailable`.
 */
export const validateDriveAccess = async (
	accessToken: string,
	fetchImpl: DriveFetch = fetch
): Promise<DriveValidation> => {
	let response: Response;
	try {
		response = await listDriveChildFoldersPage(accessToken, undefined, undefined, 1, fetchImpl);
	} catch {
		return 'unavailable';
	}
	return classifyErrorResponse(response);
};
