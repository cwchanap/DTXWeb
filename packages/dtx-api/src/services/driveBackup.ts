/**
 * Minimal read-only Google Drive client (Task 0 gate helpers, expanded in
 * Task 1 with folder metadata, Drive URL/ID parsing, and the pure backup
 * path resolver). Tokens are supplied by trusted Worker code only and
 * never logged or returned.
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

export const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';
export const DRIVE_SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';

export type DriveFolderSummary = DriveFileSummary & { parents?: string[] };

export type DriveFolderResult =
	| { kind: 'ok'; folder: DriveFolderSummary }
	| { kind: 'not-found' }
	| { kind: 'authorization-rejected' }
	| { kind: 'unauthorized' }
	| { kind: 'unavailable' };

export const isDriveFolder = (file: Pick<DriveFileSummary, 'mimeType' | 'trashed'>): boolean =>
	file.mimeType === DRIVE_FOLDER_MIME && !file.trashed;

/**
 * Fetch one file's metadata (`getFolder`): id, name, MIME type, trashed
 * flag and parents — enough for root validation and ancestry walks. A 404
 * is its own `not-found` kind (moved/deleted/foreign id) rather than a
 * transient failure; everything else keeps the shared classification.
 */
export const getDriveFolder = async (
	accessToken: string,
	fileId: string,
	fetchImpl: DriveFetch = fetch
): Promise<DriveFolderResult> => {
	let response: Response;
	try {
		const params = new URLSearchParams({ fields: 'id,name,mimeType,trashed,parents' });
		response = await fetchImpl(
			`${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}?${params.toString()}`,
			{ headers: { Authorization: `Bearer ${accessToken}` } }
		);
	} catch {
		return { kind: 'unavailable' };
	}
	if (response.status === 404) return { kind: 'not-found' };
	const classification = await classifyErrorResponse(response);
	if (classification !== 'ok') return { kind: classification };
	const body = (await response.json().catch(() => null)) as DriveFolderSummary | null;
	if (!body || typeof body.id !== 'string' || !body.id) return { kind: 'unavailable' };
	return {
		kind: 'ok',
		folder: {
			id: body.id,
			name: typeof body.name === 'string' ? body.name : '',
			mimeType: typeof body.mimeType === 'string' ? body.mimeType : '',
			trashed: body.trashed === true,
			parents: Array.isArray(body.parents)
				? body.parents.filter((parent): parent is string => typeof parent === 'string')
				: undefined
		}
	};
};

const DRIVE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const DRIVE_HOSTS = new Set(['drive.google.com', 'www.drive.google.com']);

/**
 * Parses a user-supplied folder ID or recognized Google Drive URL into a
 * bare folder ID. Pure string handling — no URL is ever fetched. Accepts
 * bare IDs and https drive.google.com URLs carrying the ID in a
 * `/folders/<id>`, `/d/<id>`, or `?id=<id>` position (folder links, file
 * links, open/uc links); everything else (non-Google hosts, http,
 * credentials, unknown shapes) resolves to null.
 */
export const parseDriveFolderIdOrUrl = (input: string): string | null => {
	const trimmed = input.trim();
	if (!trimmed || trimmed.length > 2048 || /\s/.test(trimmed)) return null;
	if (DRIVE_ID_PATTERN.test(trimmed)) return trimmed;
	if (!trimmed.startsWith('https://')) return null;
	let url: URL;
	try {
		url = new URL(trimmed);
	} catch {
		return null;
	}
	if (url.username || url.password || !DRIVE_HOSTS.has(url.hostname)) return null;
	const segments = url.pathname
		.split('/')
		.filter((segment) => segment.length > 0)
		.map((segment) => {
			try {
				return decodeURIComponent(segment);
			} catch {
				return segment;
			}
		});
	for (let i = 0; i < segments.length - 1; i += 1) {
		if (segments[i] === 'folders' || segments[i] === 'd') {
			const candidate = segments[i + 1];
			return DRIVE_ID_PATTERN.test(candidate) ? candidate : null;
		}
	}
	const queryId = url.searchParams.get('id');
	if (queryId && DRIVE_ID_PATTERN.test(queryId)) return queryId;
	return null;
};

/** Fetches direct children of one folder through the injected lister. */
export type DriveChildLister = (folderId: string) => Promise<DriveFileSummary[]>;

export type BackupPathResolution =
	| { path: string; status: 'unique'; folderId: string; folderName: string }
	| { path: string; status: 'ambiguous'; candidates: { folderId: string; folderName: string }[] }
	| { path: string; status: 'missing' }
	| { path: string; status: 'invalid' };

/**
 * Splits a relative backup path into segments, rejecting unsafe shapes:
 * empty paths/segments (leading/trailing/double slashes), `.`/`..`
 * segments, and NUL bytes. Backslashes are ordinary name characters (the
 * desktop sends POSIX separators), never traversal.
 */
const parseBackupPath = (path: string): string[] | null => {
	if (
		typeof path !== 'string' ||
		path.length === 0 ||
		path.length > 2048 ||
		path.includes('\0')
	) {
		return null;
	}
	const segments = path.split('/');
	if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
		return null;
	}
	return segments;
};

/**
 * Pure backup-path resolver: walks `paths` (relative to `rootId`) through
 * the injected child-folder lister and reports, per path, a unique folder,
 * ambiguous NFC-equal siblings, a missing segment, or an invalid path.
 * Segment equality is exact after Unicode NFC normalization on both sides
 * (Japanese/macOS NFD names match composed input) — no case folding, no
 * fuzzy/title matching, no silent name rewriting: original folder names
 * and IDs are preserved in results. Shortcuts and non-folder/trashed
 * children never match and are never descended into. Child listings are
 * cached per folder for the duration of the call (request-local prefix
 * dedup): shared prefixes are listed once. Lister failures propagate to
 * the caller for classification; nothing is ever written.
 */
export const resolveBackupPaths = async (
	listChildFolders: DriveChildLister,
	rootId: string,
	paths: string[]
): Promise<BackupPathResolution[]> => {
	const listingCache = new Map<string, Promise<DriveFileSummary[]>>();
	const listOnce = (folderId: string): Promise<DriveFileSummary[]> => {
		const cached = listingCache.get(folderId);
		if (cached) return cached;
		const pending = listChildFolders(folderId).then((files) => files.filter(isDriveFolder));
		listingCache.set(folderId, pending);
		return pending;
	};

	const results: BackupPathResolution[] = [];
	for (const path of paths) {
		const segments = parseBackupPath(path);
		if (!segments) {
			results.push({ path, status: 'invalid' });
			continue;
		}
		let currentId = rootId;
		let currentName = '';
		let resolution: BackupPathResolution | null = null;
		for (let index = 0; index < segments.length; index += 1) {
			const segment = segments[index];
			const wanted = segment.normalize('NFC');
			const matches = (await listOnce(currentId)).filter(
				(child) => child.name.normalize('NFC') === wanted
			);
			if (matches.length === 0) {
				resolution = { path, status: 'missing' };
				break;
			}
			if (matches.length > 1) {
				// Only final-segment matches are candidates for the song
				// folder itself. Ambiguity at an intermediate segment
				// leaves the path ambiguous with NO candidates — exposing
				// ancestor folders here could let a consumer link an
				// ancestor as if it were the song folder.
				const isFinalSegment = index === segments.length - 1;
				resolution = {
					path,
					status: 'ambiguous',
					candidates: isFinalSegment
						? matches.map((match) => ({
								folderId: match.id,
								folderName: match.name
							}))
						: []
				};
				break;
			}
			currentId = matches[0].id;
			currentName = matches[0].name;
		}
		results.push(
			resolution ?? { path, status: 'unique', folderId: currentId, folderName: currentName }
		);
	}
	return results;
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
