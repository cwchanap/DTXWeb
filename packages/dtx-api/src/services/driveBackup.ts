/**
 * Minimal read-only Google Drive client (Task 0 gate helpers, expanded in
 * Task 1 with folder metadata, Drive URL/ID parsing, and the pure backup
 * path resolver), and the source ancestry and publish destination checks.
 * Tokens are supplied by trusted Worker code only and never logged or
 * returned.
 */
import type { DriveOpResult } from '../auth/driveToken';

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
		q: `trashed = false and mimeType = 'application/vnd.google-apps.folder'${folderId ? ` and '${escapeQueryLiteral(folderId)}' in parents` : ''}`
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

export const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';
export const DRIVE_SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';

export type DriveFolderSummary = DriveFileSummary & {
	parents?: string[];
	/** True when this app created the file or the user picked it (drive.file). */
	isAppAuthorized: boolean;
	canAddChildren: boolean;
};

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
 * flag, parents, app authorization and `canAddChildren` — enough for root
 * validation, ancestry walks and destination checks. A 404 is its own
 * `not-found` kind (moved/deleted/foreign id) rather than a transient
 * failure; everything else keeps the shared classification.
 */
export const getDriveFolder = async (
	accessToken: string,
	fileId: string,
	fetchImpl: DriveFetch = fetch
): Promise<DriveFolderResult> => {
	let response: Response;
	try {
		const params = new URLSearchParams({
			fields: 'id,name,mimeType,trashed,parents,isAppAuthorized,capabilities(canAddChildren)'
		});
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
	const body = (await response.json().catch(() => null)) as
		(DriveFolderSummary & { capabilities?: { canAddChildren?: boolean } }) | null;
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
				: undefined,
			isAppAuthorized: body.isAppAuthorized === true,
			canAddChildren: body.capabilities?.canAddChildren === true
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

/** Proves a folder is list-readable; an incomplete first page still proves readability. */
export const folderIsReadable = async (
	accessToken: string,
	folderId: string,
	fetchImpl: DriveFetch = fetch
) => {
	const listed = await listAllDriveChildFolders(accessToken, folderId, fetchImpl, 1);
	if (listed.kind === 'ok' || listed.kind === 'incomplete') return { kind: 'ok' as const };
	return { kind: listed.kind };
};

/** Bound on parent walks: legit nesting is shallow, and each step is one Drive request. */
const MAX_ANCESTORS = 100;

/**
 * Live ancestry check for a persisted source folder: the folder itself and
 * every ancestor up to (and including) the configured root must be
 * readable, untrashed folders. A folder that moved out of the root, was
 * trashed, or no longer resolves is invalid (STALE), never linked.
 */
export const checkSourceAncestry = async (
	accessToken: string,
	sourceFolderId: string,
	rootFolderId: string,
	fetchImpl: DriveFetch = fetch
): Promise<DriveOpResult<{ valid: boolean; folderName: string | null }>> => {
	const first = await getDriveFolder(accessToken, sourceFolderId, fetchImpl);
	if (first.kind === 'not-found')
		return { kind: 'ok', value: { valid: false, folderName: null } };
	if (first.kind !== 'ok') return { kind: first.kind };
	const folderName = first.folder.name || null;
	if (!isDriveFolder(first.folder)) {
		return { kind: 'ok', value: { valid: false, folderName } };
	}
	// The backup root itself is never a song folder: linking it would
	// claim every song under the root as one simfile's source.
	if (first.folder.id === rootFolderId) {
		return { kind: 'ok', value: { valid: false, folderName } };
	}
	const atRoot = async (): Promise<
		DriveOpResult<{ valid: boolean; folderName: string | null }>
	> => {
		const root = await getDriveFolder(accessToken, rootFolderId, fetchImpl);
		if (root.kind === 'not-found') return { kind: 'ok', value: { valid: false, folderName } };
		if (root.kind !== 'ok') return { kind: root.kind };
		return { kind: 'ok', value: { valid: isDriveFolder(root.folder), folderName } };
	};
	const visited = new Set<string>([first.folder.id]);
	let current: DriveFolderSummary = first.folder;
	for (let depth = 0; depth < MAX_ANCESTORS; depth += 1) {
		const parents = current.parents ?? [];
		if (parents.length === 0) return { kind: 'ok', value: { valid: false, folderName } };
		const parentId = parents[0];
		if (parentId === rootFolderId) return atRoot();
		if (visited.has(parentId)) return { kind: 'ok', value: { valid: false, folderName } };
		visited.add(parentId);
		const parent = await getDriveFolder(accessToken, parentId, fetchImpl);
		if (parent.kind === 'not-found') return { kind: 'ok', value: { valid: false, folderName } };
		if (parent.kind !== 'ok') return { kind: parent.kind };
		if (!isDriveFolder(parent.folder)) {
			return { kind: 'ok', value: { valid: false, folderName } };
		}
		current = parent.folder;
	}
	return { kind: 'ok', value: { valid: false, folderName } };
};

type DrivePermission = { type?: string; role?: string; view?: string };

const PUBLIC_ROLES = new Set(['reader', 'commenter', 'writer']);

/**
 * A plain "anyone with the link" grant, as the native
 * `Permission::is_public` rule: `view` is only set on publish-to-web and
 * folder-metadata permissions, which do not open the file.
 */
const isPublicPermission = (permission: DrivePermission): boolean =>
	permission.type === 'anyone' && !permission.view && PUBLIC_ROLES.has(permission.role ?? '');

/** Whether anyone with the link can read the file; follows permission pagination. */
export const isPubliclyReadable = async (
	accessToken: string,
	fileId: string,
	fetchImpl: DriveFetch = fetch,
	maxPages = 100
): Promise<DriveOpResult<boolean>> => {
	let pageToken: string | undefined;
	for (let page = 0; page < maxPages; page += 1) {
		const params = new URLSearchParams({
			pageSize: '100',
			fields: 'nextPageToken,permissions(type,role,view)'
		});
		if (pageToken) params.set('pageToken', pageToken);
		let response: Response;
		try {
			response = await fetchImpl(
				`${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}/permissions?${params.toString()}`,
				{ headers: { Authorization: `Bearer ${accessToken}` } }
			);
		} catch {
			return { kind: 'unavailable' };
		}
		const classification = await classifyErrorResponse(response);
		if (classification !== 'ok') return { kind: classification };
		const body = (await response.json().catch(() => null)) as {
			permissions?: DrivePermission[];
			nextPageToken?: string;
		} | null;
		if (!body) return { kind: 'unavailable' };
		if ((body.permissions ?? []).some(isPublicPermission)) return { kind: 'ok', value: true };
		pageToken = body.nextPageToken;
		if (!pageToken) return { kind: 'ok', value: false };
	}
	return { kind: 'incomplete' };
};

/** Whether `ancestorId` is anywhere above `folder` in its parent chain. */
const hasAncestor = async (
	accessToken: string,
	folder: DriveFolderSummary,
	ancestorId: string,
	fetchImpl: DriveFetch
): Promise<DriveOpResult<boolean>> => {
	const visited = new Set<string>([folder.id]);
	let parentId = folder.parents?.[0];
	for (let depth = 0; depth < MAX_ANCESTORS; depth += 1) {
		if (!parentId) return { kind: 'ok', value: false };
		if (parentId === ancestorId) return { kind: 'ok', value: true };
		// A parent cycle never ends the chain: report it incomplete, without refetching.
		if (visited.has(parentId)) return { kind: 'incomplete' };
		visited.add(parentId);
		const parent = await getDriveFolder(accessToken, parentId, fetchImpl);
		// Drive answers 404 for a folder the account may not open, so the chain
		// above a known parent ID is unknown: not the top of the tree.
		if (parent.kind === 'not-found') return { kind: 'incomplete' };
		if (parent.kind !== 'ok') return { kind: parent.kind };
		parentId = parent.folder.parents?.[0];
	}
	return { kind: 'incomplete' };
};

export type PublishFolderRejection =
	| 'not-found'
	| 'not-folder'
	| 'trashed'
	| 'overlaps-backup'
	| 'not-authorized'
	| 'not-writable'
	| 'not-public';

export type PublishFolderCheck = {
	folderId: string;
	folderName: string | null;
	/** Null when published ZIPs may be written to this folder. */
	rejection: PublishFolderRejection | null;
};

/**
 * Live check of a publish destination: an untrashed folder the app is
 * authorized for and may add to, readable by anyone with the link, and not
 * the backup root, an ancestor of it or a descendant of it (a public folder
 * around or inside the backup would expose private files). Nothing is
 * written and permissions are never changed.
 */
export const validatePublishFolder = async (
	accessToken: string,
	folderId: string,
	backupRootFolderId: string,
	fetchImpl: DriveFetch = fetch
): Promise<DriveOpResult<PublishFolderCheck>> => {
	const found = await getDriveFolder(accessToken, folderId, fetchImpl);
	if (found.kind === 'not-found') {
		return { kind: 'ok', value: { folderId, folderName: null, rejection: 'not-found' } };
	}
	if (found.kind !== 'ok') return { kind: found.kind };
	const { folder } = found;
	const result = (
		rejection: PublishFolderRejection | null
	): DriveOpResult<PublishFolderCheck> => ({
		kind: 'ok',
		value: { folderId: folder.id, folderName: folder.name || null, rejection }
	});
	if (folder.mimeType !== DRIVE_FOLDER_MIME) return result('not-folder');
	if (folder.trashed) return result('trashed');

	if (folder.id === backupRootFolderId) return result('overlaps-backup');
	const inside = await hasAncestor(accessToken, folder, backupRootFolderId, fetchImpl);
	if (inside.kind !== 'ok') return { kind: inside.kind };
	if (inside.value) return result('overlaps-backup');
	const root = await getDriveFolder(accessToken, backupRootFolderId, fetchImpl);
	// A missing root cannot be inside anything; its own status reports it.
	if (root.kind === 'ok') {
		const around = await hasAncestor(accessToken, root.folder, folder.id, fetchImpl);
		if (around.kind !== 'ok') return { kind: around.kind };
		if (around.value) return result('overlaps-backup');
	} else if (root.kind !== 'not-found') {
		return { kind: root.kind };
	}

	if (!folder.isAppAuthorized) return result('not-authorized');
	if (!folder.canAddChildren) return result('not-writable');
	const isPublic = await isPubliclyReadable(accessToken, folder.id, fetchImpl);
	if (isPublic.kind !== 'ok') return { kind: isPublic.kind };
	return result(isPublic.value ? null : 'not-public');
};

/**
 * One Drive file or folder from {@link listDriveTree}. Names are kept exactly
 * as Drive returned them; `path` holds one segment per level, so a name that
 * contains `/` stays a single segment for the manifest to reject.
 */
export type DriveTreeEntry = {
	id: string;
	name: string;
	mimeType: string;
	/** ID of the folder this entry was listed from. */
	parentId: string;
	/** Segments from the listed root to this entry, inclusive. */
	path: string[];
	/** Byte size of a binary file; Drive reports it as a string. */
	size: number | null;
	md5: string | null;
	version: string | null;
	modifiedTime: string | null;
};

type DriveChildRecord = {
	id?: unknown;
	name?: unknown;
	mimeType?: unknown;
	size?: unknown;
	md5Checksum?: unknown;
	version?: unknown;
	modifiedTime?: unknown;
};

const CHILD_FIELDS = 'nextPageToken,files(id,name,mimeType,size,md5Checksum,version,modifiedTime)';

const listChildrenPage = (
	accessToken: string,
	folderId: string,
	pageToken: string | undefined,
	fetchImpl: DriveFetch
): Promise<Response> => {
	const params = new URLSearchParams({
		pageSize: '1000',
		fields: CHILD_FIELDS,
		q: `'${escapeQueryLiteral(folderId)}' in parents and trashed = false`
	});
	if (pageToken) params.set('pageToken', pageToken);
	return fetchImpl(`${DRIVE_FILES_URL}?${params.toString()}`, {
		headers: { Authorization: `Bearer ${accessToken}` }
	});
};

/**
 * Every direct, untrashed child of one folder. Each list request takes one page from
 * `budget`, which is shared by the whole traversal. Running out with pages still pending is
 * `incomplete`, never a partial list.
 */
const listChildren = async (
	accessToken: string,
	folderId: string,
	fetchImpl: DriveFetch,
	budget: { pagesLeft: number }
): Promise<DriveOpResult<DriveChildRecord[]>> => {
	const records: DriveChildRecord[] = [];
	let pageToken: string | undefined;
	while (budget.pagesLeft > 0) {
		budget.pagesLeft -= 1;
		let response: Response;
		try {
			response = await listChildrenPage(accessToken, folderId, pageToken, fetchImpl);
		} catch {
			return { kind: 'unavailable' };
		}
		const classification = await classifyErrorResponse(response);
		if (classification !== 'ok') return { kind: classification };
		const body = (await response.json().catch(() => null)) as {
			files?: unknown;
			nextPageToken?: unknown;
		} | null;
		if (!body || (body.files !== undefined && !Array.isArray(body.files))) {
			return { kind: 'unavailable' };
		}
		records.push(...((body.files ?? []) as DriveChildRecord[]));
		pageToken = typeof body.nextPageToken === 'string' ? body.nextPageToken : undefined;
		if (!pageToken) return { kind: 'ok', value: records };
	}
	return { kind: 'incomplete' };
};

const toTreeEntry = (
	record: DriveChildRecord,
	parentId: string,
	parentPath: string[]
): DriveTreeEntry | null => {
	if (typeof record.id !== 'string' || !record.id) return null;
	if (typeof record.name !== 'string' || typeof record.mimeType !== 'string') return null;
	const size =
		typeof record.size === 'string' && /^\d+$/.test(record.size) ? Number(record.size) : null;
	return {
		id: record.id,
		name: record.name,
		mimeType: record.mimeType,
		parentId,
		path: [...parentPath, record.name],
		size,
		md5: typeof record.md5Checksum === 'string' ? record.md5Checksum : null,
		version: typeof record.version === 'string' ? record.version : null,
		modifiedTime: typeof record.modifiedTime === 'string' ? record.modifiedTime : null
	};
};

/**
 * Recursive, fully paginated listing of a folder's contents for the publish
 * manifest. Every direct child is returned; sub-folders are descended into,
 * and shortcuts are returned as entries but never followed. Trashed items are
 * never requested. `maxPages` is the total number of Drive list requests for the
 * whole traversal, so a wide tree cannot make unbounded requests. Any page
 * failure, or a budget spent with pages still pending, fails the whole listing:
 * a partial tree must never be published.
 */
export const listDriveTree = async (
	accessToken: string,
	rootFolderId: string,
	fetchImpl: DriveFetch = fetch,
	maxPages = 100
): Promise<DriveOpResult<DriveTreeEntry[]>> => {
	const entries: DriveTreeEntry[] = [];
	const visited = new Set<string>([rootFolderId]);
	const pending: { folderId: string; path: string[] }[] = [{ folderId: rootFolderId, path: [] }];
	const budget = { pagesLeft: maxPages };
	for (let next = pending.shift(); next; next = pending.shift()) {
		const children = await listChildren(accessToken, next.folderId, fetchImpl, budget);
		if (children.kind !== 'ok') return children;
		for (const record of children.value) {
			const entry = toTreeEntry(record, next.folderId, next.path);
			if (!entry) return { kind: 'unavailable' };
			entries.push(entry);
			if (entry.mimeType === DRIVE_FOLDER_MIME && !visited.has(entry.id)) {
				visited.add(entry.id);
				pending.push({ folderId: entry.id, path: entry.path });
			}
		}
	}
	return { kind: 'ok', value: entries };
};

/** Archive metadata the publication job reads before and after a write. */
export type DriveArchiveFile = {
	id: string;
	name: string;
	mimeType: string;
	trashed: boolean;
	parents: string[];
	/** Drive's MD5 of the stored bytes, or null for a folder or Google-native file. */
	md5: string | null;
	size: number | null;
	/** True when this app created the file or the user picked it (drive.file). */
	isAppAuthorized: boolean;
};

/**
 * One file's metadata for the publication job. A 404 is `null`, meaning the
 * file does not exist for this account, which is different from a transient
 * failure: a reserved ID that is absent still needs to be created.
 */
export const getDriveArchiveFile = async (
	accessToken: string,
	fileId: string,
	fetchImpl: DriveFetch = fetch
): Promise<DriveOpResult<DriveArchiveFile | null>> => {
	const params = new URLSearchParams({
		fields: 'id,name,mimeType,trashed,parents,md5Checksum,size,isAppAuthorized'
	});
	let response: Response;
	try {
		response = await fetchImpl(
			`${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}?${params.toString()}`,
			{ headers: { Authorization: `Bearer ${accessToken}` } }
		);
	} catch {
		return { kind: 'unavailable' };
	}
	if (response.status === 404) return { kind: 'ok', value: null };
	const classification = await classifyErrorResponse(response);
	if (classification !== 'ok') return { kind: classification };
	const body = (await response.json().catch(() => null)) as {
		id?: unknown;
		name?: unknown;
		mimeType?: unknown;
		trashed?: unknown;
		parents?: unknown;
		md5Checksum?: unknown;
		size?: unknown;
		isAppAuthorized?: unknown;
	} | null;
	if (!body || typeof body.id !== 'string' || body.id !== fileId) {
		return { kind: 'unavailable' };
	}
	return {
		kind: 'ok',
		value: {
			id: body.id,
			name: typeof body.name === 'string' ? body.name : '',
			mimeType: typeof body.mimeType === 'string' ? body.mimeType : '',
			trashed: body.trashed === true,
			parents: Array.isArray(body.parents)
				? body.parents.filter((parent): parent is string => typeof parent === 'string')
				: [],
			md5: typeof body.md5Checksum === 'string' ? body.md5Checksum : null,
			size:
				typeof body.size === 'string' && /^\d+$/.test(body.size) ? Number(body.size) : null,
			isAppAuthorized: body.isAppAuthorized === true
		}
	};
};

const GENERATED_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Reserves one file ID from Drive before the first create, so the ID can be saved
 * on the publication row before any bytes are sent. Only generates an ID; it
 * creates nothing.
 */
export const generateDriveFileId = async (
	accessToken: string,
	fetchImpl: DriveFetch = fetch
): Promise<DriveOpResult<string>> => {
	const params = new URLSearchParams({ count: '1', space: 'drive' });
	let response: Response;
	try {
		response = await fetchImpl(`${DRIVE_FILES_URL}/generateIds?${params.toString()}`, {
			headers: { Authorization: `Bearer ${accessToken}` }
		});
	} catch {
		return { kind: 'unavailable' };
	}
	const classification = await classifyErrorResponse(response);
	if (classification !== 'ok') return { kind: classification };
	const body = (await response.json().catch(() => null)) as { ids?: unknown } | null;
	const id = Array.isArray(body?.ids) ? body.ids[0] : undefined;
	if (typeof id !== 'string' || !GENERATED_ID_PATTERN.test(id)) {
		return { kind: 'unavailable' };
	}
	return { kind: 'ok', value: id };
};

/** The bytes of one Drive file, for the chart reads of the song manifest. */
export const downloadDriveFileBytes = async (
	accessToken: string,
	fileId: string,
	fetchImpl: DriveFetch = fetch
): Promise<DriveOpResult<ArrayBuffer>> => {
	const params = new URLSearchParams({ alt: 'media' });
	let response: Response;
	try {
		response = await fetchImpl(
			`${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}?${params.toString()}`,
			{ headers: { Authorization: `Bearer ${accessToken}` } }
		);
	} catch {
		return { kind: 'unavailable' };
	}
	const classification = await classifyErrorResponse(response);
	if (classification !== 'ok') return { kind: classification };
	try {
		return { kind: 'ok', value: await response.arrayBuffer() };
	} catch {
		return { kind: 'unavailable' };
	}
};
