// Publication vocabulary for the song publication panel. Status and error names
// follow DrivePublicationStatus and DrivePublicationErrorCode in
// packages/dtx-api/dist/schema.graphql. Refusal codes are the GraphQL extension
// codes publishSimfile returns instead of a job.

export const POLL_INTERVAL_MS = 3000;

const ACTIVE_STATUSES: ReadonlySet<string> = new Set(['PREPARING', 'UPLOADING']);

export const isActivePublicationStatus = (status: string | null): boolean =>
	status !== null && ACTIVE_STATUSES.has(status);

// Failures the owner fixes on the account page. ARCHIVE_NOT_AUTHORIZED also needs
// the song id, so the page can authorize that exact ZIP.
export const SETUP_PUBLICATION_CODES: ReadonlySet<string> = new Set([
	'SETUP_REQUIRED',
	'PERMISSION_REQUIRED',
	'RECONNECT_REQUIRED',
	'DESTINATION_INVALID',
	'DRIVE_UNAUTHORIZED',
	'DRIVE_ACCESS_DENIED',
	'ARCHIVE_NOT_AUTHORIZED',
	'ARCHIVE_OUTSIDE_DESTINATION'
]);

// Older names for a condition that now arrives under another code.
const MESSAGE_ALIASES: Readonly<Record<string, string>> = {
	DRIVE_UNAUTHORIZED: 'RECONNECT_REQUIRED',
	DRIVE_ACCESS_DENIED: 'PERMISSION_REQUIRED'
};

// Every DrivePublicationErrorCode (34 values), then the refusal codes and UNKNOWN.
export const PUBLICATION_MESSAGE_CODES = [
	'ARCHIVE_CONFLICT',
	'ARCHIVE_GONE',
	'ARCHIVE_MISMATCH',
	'ARCHIVE_NOT_AUTHORIZED',
	'ARCHIVE_NOT_FOUND',
	'ARCHIVE_NOT_PUBLIC',
	'ARCHIVE_NOT_ZIP',
	'ARCHIVE_OUTSIDE_DESTINATION',
	'CATALOG_MISMATCH',
	'CHART_ENCODING_UNSUPPORTED',
	'CHART_TEXT_TOO_LARGE',
	'CONTAINER_UNAVAILABLE',
	'DEADLINE_EXCEEDED',
	'DESTINATION_INVALID',
	'DRIVE_CONFLICT',
	'DRIVE_REQUEST_REJECTED',
	'DRIVE_STORAGE_QUOTA_EXCEEDED',
	'DRIVE_UNAVAILABLE',
	'DUPLICATE_PATH',
	'INTERNAL_ERROR',
	'INVALID_REFERENCE',
	'INVALID_REQUEST',
	'JOB_LOST',
	'NO_CHART_FILES',
	'PERMISSION_REQUIRED',
	'RECONNECT_REQUIRED',
	'SETUP_REQUIRED',
	'SOURCE_CHANGED',
	'SOURCE_TOO_LARGE',
	'TARGET_CHANGED',
	'TOO_MANY_FILES',
	'UNSAFE_PATH',
	'UPLOAD_INTERRUPTED',
	'WORKFLOW_UNAVAILABLE',
	'NOT_FOUND',
	'CONFLICT',
	'BAD_USER_INPUT',
	'FORBIDDEN',
	'UNKNOWN'
] as const;

const MESSAGE_CODE_SET: ReadonlySet<string> = new Set(PUBLICATION_MESSAGE_CODES);

/** Locale key of the message for a publication error or refusal code. */
export const publicationErrorKey = (code: string | null): string => {
	const named = code === null ? 'UNKNOWN' : (MESSAGE_ALIASES[code] ?? code);
	const name = MESSAGE_CODE_SET.has(named) ? named : 'UNKNOWN';
	return `googleDrive.publication.error.${name}`;
};

/**
 * True for the archive failures. A new one clears the ZIP choice made in the panel, so the
 * owner chooses again.
 */
export const isArchiveFailure = (code: string | null): boolean =>
	code !== null && code.startsWith('ARCHIVE_');
