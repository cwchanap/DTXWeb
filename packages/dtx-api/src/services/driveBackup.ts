/**
 * Minimal read-only Google Drive client for the Task 0 gate slice (Task 1
 * expands this into status/root validation and folder discovery). Tokens
 * are supplied by trusted Worker code only and never logged or returned.
 */
export type DriveValidation = 'ok' | 'authorization-rejected' | 'unavailable';

export type DriveFetch = (input: string, init?: RequestInit) => Promise<Response>;

const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files';

/** Narrow child listing: one page of direct children of `folderId` (or root). */
export const listDriveChildFolders = async (
	accessToken: string,
	folderId?: string,
	fetchImpl: DriveFetch = fetch
): Promise<Response> => {
	const params = new URLSearchParams({
		pageSize: '1',
		fields: 'files(id,name,mimeType,trashed)',
		q: `trashed = false${folderId ? ` and '${folderId}' in parents` : ''}`
	});
	return fetchImpl(`${DRIVE_FILES_URL}?${params.toString()}`, {
		headers: { Authorization: `Bearer ${accessToken}` }
	});
};

const AUTHORIZATION_REASONS = new Set(['insufficientFilePermissions', 'insufficientScopes']);

/**
 * Proves a resolved access token against a live read-only Drive request.
 * 401, and 403s caused by insufficient file/scope permission, mean the
 * grant itself must be reconnected; rate limits, quota, unconfigured API,
 * server errors, and network failures are transient `unavailable`.
 */
export const validateDriveAccess = async (
	accessToken: string,
	fetchImpl: DriveFetch = fetch
): Promise<DriveValidation> => {
	let response: Response;
	try {
		response = await listDriveChildFolders(accessToken, undefined, fetchImpl);
	} catch {
		return 'unavailable';
	}
	if (response.ok) return 'ok';
	if (response.status === 401) return 'authorization-rejected';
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
