/**
 * Cloud Drive ZIP publication job (HPA-1046). The Workflow runs two durable steps,
 * `prepareAndUpload` and `verifyAndBind`; the API calls `startDriveZipPublication`
 * and `reconcileDrivePublicationJob`. Every Drive read or write goes through
 * `runWithDriveToken`, so a token exists only inside one operation. Every Drive
 * write is preceded by the pre-upload target check. Nothing here logs tokens, file
 * lists or session URIs.
 */
import type { Workflow } from '@cloudflare/workers-types';
import type { Env } from '../env';
import {
	isPublishingAllowed,
	runWithDriveToken,
	selectOwnedGoogleAccount,
	type DriveOpResult,
	type GoogleAccountRow
} from '../auth/driveToken';
import {
	bindDrivePublication,
	failDrivePublication,
	getDriveBackupSettings,
	getDrivePublication,
	getOwnedSimfilePublishState,
	getSimfile,
	isDrivePublicationTargetCurrent,
	markDrivePublicationJobLost,
	startDrivePublication,
	updateDrivePublicationProgress,
	type DrivePublicationRow,
	type OwnedSimfilePublishState
} from '../db/queries';
import { sanitizeFilename } from '../lib/sanitizeFilename';
import {
	DRIVE_ZIP_ARCHIVE_MIME_TYPE,
	DriveZipError,
	type DriveZipErrorCode,
	type DriveZipFile
} from '../../container/drive-zip-publisher/protocol';
import type { DriveZipContainerClient } from '../containers/driveZipPublisher';
import {
	checkSourceAncestry,
	downloadDriveFileBytes,
	generateDriveFileId,
	getDriveArchiveFile,
	isPubliclyReadable,
	listDriveTree,
	validatePublishFolder,
	type DriveArchiveFile,
	type DriveFetch
} from './driveBackup';
import {
	buildSongManifest,
	type CatalogChartRow,
	type SongManifest,
	type SongManifestErrorCode
} from './songManifest';

/**
 * Workflow input. Nothing else is persisted: tokens and session URIs stay inside steps, and file
 * lists do too, except that a failed step returns its failing paths as its result.
 */
export type PublishDriveZipPayload = {
	jobId: string;
	simfileId: number;
	userId: string;
};

/** Time one attempt of the first step may run before its container deadline. */
export const DRIVE_PUBLICATION_ATTEMPT_MS = 25 * 60 * 1000;
/** Token lifetime kept beyond the deadline, so a token cannot lapse during the last container call. */
export const DRIVE_PUBLICATION_TOKEN_MARGIN_MS = 60 * 1000;
/** A row unchanged for this long is checked against its Workflow instance. */
export const DRIVE_PUBLICATION_RECONCILE_AFTER_MS = 2 * 60 * 1000;
/**
 * Longest wait for an attempt's cleanup. The container's cleanup queues behind its running
 * operation, which may belong to another song, so the job stops waiting. The container still
 * removes the attempt's work directory when it gets to it.
 */
export const DRIVE_PUBLICATION_CLEANUP_WAIT_MS = 30 * 1000;

/**
 * Container codes that `containerFailure` or the token layer always remap before a
 * job records them. Each one is listed here so it can be excluded from the stored set.
 */
export type RemappedDriveZipErrorCode =
	| 'SOURCE_NOT_FOUND'
	| 'SOURCE_SIZE_MISMATCH'
	| 'SOURCE_MD5_MISMATCH'
	| 'DRIVE_ACCESS_DENIED'
	| 'DRIVE_NOT_FOUND'
	| 'DRIVE_UNAUTHORIZED';

/**
 * Job failure codes. `JOB_NOT_ACTIVE` is internal: it stops a Workflow without
 * recording anything, because the row belongs to another job or is gone. Container
 * and manifest codes pass through unchanged, except the RemappedDriveZipErrorCode
 * members, which become job codes first.
 */
export type DrivePublicationErrorCode =
	| DriveZipErrorCode
	| SongManifestErrorCode
	| 'SETUP_REQUIRED'
	| 'PERMISSION_REQUIRED'
	| 'RECONNECT_REQUIRED'
	| 'DESTINATION_INVALID'
	| 'SOURCE_CHANGED'
	| 'TARGET_CHANGED'
	| 'JOB_LOST'
	| 'WORKFLOW_UNAVAILABLE'
	| 'CONTAINER_UNAVAILABLE'
	| 'ARCHIVE_NOT_AUTHORIZED'
	| 'ARCHIVE_OUTSIDE_DESTINATION'
	| 'ARCHIVE_NOT_ZIP'
	| 'ARCHIVE_GONE'
	| 'ARCHIVE_NOT_PUBLIC'
	| 'ARCHIVE_CONFLICT'
	| 'JOB_NOT_ACTIVE';

/** Job codes a row can store: every code except the internal one and the remapped container codes. */
export type StoredDrivePublicationErrorCode = Exclude<
	DrivePublicationErrorCode,
	'JOB_NOT_ACTIVE' | RemappedDriveZipErrorCode
>;

/** Codes a new attempt can fix. Every other code is permanent. */
const RETRYABLE_CODES: ReadonlySet<DrivePublicationErrorCode> = new Set<DrivePublicationErrorCode>([
	'DEADLINE_EXCEEDED',
	'CONTAINER_UNAVAILABLE',
	'DRIVE_UNAVAILABLE',
	'DRIVE_UNAUTHORIZED',
	'DRIVE_CONFLICT',
	'UPLOAD_INTERRUPTED',
	'ARCHIVE_NOT_FOUND',
	'ARCHIVE_MISMATCH',
	'INTERNAL_ERROR'
]);

/** A job failure: its code (also the error message, so it survives Workflow replay) and safe paths. */
export class DrivePublicationFailure extends Error {
	readonly code: DrivePublicationErrorCode;
	readonly paths: string[];

	constructor(code: DrivePublicationErrorCode, paths: readonly string[] = []) {
		super(code);
		this.name = 'DrivePublicationFailure';
		this.code = code;
		this.paths = [...paths];
	}

	get retryable(): boolean {
		return RETRYABLE_CODES.has(this.code);
	}
}

const failure = (code: DrivePublicationErrorCode, paths: readonly string[] = []) =>
	new DrivePublicationFailure(code, paths);

/** Identity of a job: the row it owns and the owner it runs for. */
export type DrivePublicationJobRef = {
	simfileId: number;
	jobId: string;
	userId: string;
};

/** Dependencies of the job steps. Tests replace the Drive fetch, the container and the clock. */
export type DrivePublicationDeps = {
	env: Env;
	fetchImpl: DriveFetch;
	container: DriveZipContainerClient;
	now: () => number;
	newAttemptId: () => string;
	/** How long an attempt's cleanup may be awaited. Defaults to DRIVE_PUBLICATION_CLEANUP_WAIT_MS. */
	cleanupWaitMs?: number;
};

const ACTIVE_STATUSES: ReadonlySet<string> = new Set(['PREPARING', 'UPLOADING']);

const isActive = (row: Pick<DrivePublicationRow, 'status'>): boolean =>
	ACTIVE_STATUSES.has(row.status);

/** Public download link for a Drive file, in the form the desktop app stores. */
export const driveDownloadUrl = (fileId: string): string =>
	`https://drive.google.com/uc?id=${encodeURIComponent(fileId)}`;

const DRIVE_FILE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const DRIVE_DOWNLOAD_HOSTS: ReadonlySet<string> = new Set([
	'drive.google.com',
	'www.drive.google.com',
	'drive.usercontent.google.com'
]);

/**
 * The Drive file ID a public Drive link names (`/file/d/<id>`, `/uc?id=<id>`,
 * `/download?id=<id>`). Pure string handling; null for any other link.
 */
export const driveFileIdFromDownloadUrl = (value: string | null): string | null => {
	if (value === null) return null;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return null;
	}
	if (url.protocol !== 'https:' || url.username || url.password) return null;
	if (!DRIVE_DOWNLOAD_HOSTS.has(url.hostname)) return null;
	const segments = url.pathname.split('/').filter((segment) => segment.length > 0);
	for (let index = 0; index < segments.length - 1; index += 1) {
		if (segments[index] === 'd') {
			const candidate = segments[index + 1];
			return DRIVE_FILE_ID_PATTERN.test(candidate) ? candidate : null;
		}
	}
	const queryId = url.searchParams.get('id');
	return queryId !== null && DRIVE_FILE_ID_PATTERN.test(queryId) ? queryId : null;
};

type ContainerOperation = 'package' | 'create' | 'update';

/**
 * Maps a container failure to a job code. `operation` decides what a missing Drive
 * file means: an archive that is gone for an update, or a destination that is gone
 * for a create.
 */
const containerFailure = (
	error: unknown,
	operation: ContainerOperation
): DrivePublicationFailure => {
	if (!(error instanceof DriveZipError)) return failure('CONTAINER_UNAVAILABLE');
	switch (error.code) {
		case 'SOURCE_NOT_FOUND':
		case 'SOURCE_SIZE_MISMATCH':
		case 'SOURCE_MD5_MISMATCH':
			return failure('SOURCE_CHANGED', error.paths);
		case 'DRIVE_ACCESS_DENIED':
			return failure('PERMISSION_REQUIRED');
		case 'DRIVE_NOT_FOUND':
			if (operation === 'update') return failure('ARCHIVE_GONE');
			if (operation === 'create') return failure('DESTINATION_INVALID');
			return failure('SOURCE_CHANGED', error.paths);
		default:
			return failure(error.code, error.paths);
	}
};

/** Result of one Drive operation under the owner's grant, with the snapshot the token was minted from. */
type DriveRun<T> = { value: T; snapshot: GoogleAccountRow };

/**
 * Runs one Drive operation under the owner's grant. The token is resolved here, and
 * `minTokenLifetimeMs` refreshes an almost-expired token first. The returned snapshot
 * is the credential the token belongs to; later predicates use it, because a refresh
 * changes the stored access token.
 */
const runDrive = async <T>(
	deps: DrivePublicationDeps,
	userId: string,
	accountId: string,
	operation: (accessToken: string) => Promise<DriveOpResult<T>>,
	minTokenLifetimeMs?: number
): Promise<DriveRun<T>> => {
	const run = await runWithDriveToken(
		deps.env,
		userId,
		accountId,
		{ fetchImpl: deps.fetchImpl },
		operation,
		minTokenLifetimeMs === undefined ? {} : { minTokenLifetimeMs }
	);
	if (run.kind === 'ok') return { value: run.value, snapshot: run.grantSnapshot };
	if (run.kind === 'reconnect-required') throw failure('RECONNECT_REQUIRED');
	if (run.kind === 'setup-required') throw failure('SETUP_REQUIRED');
	throw failure('DRIVE_UNAVAILABLE');
};

/** Container work under a token. A 401 becomes `unauthorized`, so the token layer refreshes once. */
const containerOperation =
	<T>(
		operation: ContainerOperation,
		call: (accessToken: string) => Promise<T>
	): ((accessToken: string) => Promise<DriveOpResult<T>>) =>
	async (accessToken) => {
		try {
			return { kind: 'ok', value: await call(accessToken) };
		} catch (error) {
			if (error instanceof DriveZipError && error.code === 'DRIVE_UNAUTHORIZED') {
				return { kind: 'unauthorized' };
			}
			throw containerFailure(error, operation);
		}
	};

/** Token lifetime needed to finish a container call before the deadline, plus a margin. */
const lifetimeToDeadline = (deps: DrivePublicationDeps, deadlineAt: number): number =>
	Math.max(0, deadlineAt - deps.now()) + DRIVE_PUBLICATION_TOKEN_MARGIN_MS;

/** No container call and no Drive write may start at or after the attempt's deadline. */
const assertBeforeDeadline = (deps: DrivePublicationDeps, deadlineAt: number): void => {
	if (deps.now() >= deadlineAt) throw failure('DEADLINE_EXCEEDED');
};

/** The job's row, if it is still the active job for this owner. Anything else means it was replaced or lost. */
const requireActiveRow = async (
	deps: DrivePublicationDeps,
	ref: DrivePublicationJobRef,
	allowed: readonly string[] = ['PREPARING', 'UPLOADING']
): Promise<DrivePublicationRow> => {
	const row = await getDrivePublication(deps.env.DB, ref.simfileId);
	if (
		!row ||
		row.jobId !== ref.jobId ||
		row.userId !== ref.userId ||
		!allowed.includes(row.status)
	) {
		throw failure('JOB_NOT_ACTIVE');
	}
	return row;
};

/** Grant the job publishes with. It must hold drive.file and a refresh token. */
const publishingGrant = async (
	deps: DrivePublicationDeps,
	row: DrivePublicationRow
): Promise<GoogleAccountRow> => {
	const grant = await selectOwnedGoogleAccount(deps.env, row.userId, row.googleAccountRowId);
	if (!grant) throw failure('SETUP_REQUIRED');
	if (!isPublishingAllowed(grant)) throw failure('PERMISSION_REQUIRED');
	return grant;
};

/**
 * Fails with TARGET_CHANGED unless the row, settings and grant snapshot still match. A
 * refresh by another operation rewrites the stored token, so a stale snapshot is re-read
 * once with publishingGrant before the change counts as real. Returns the grant to continue with.
 */
const assertTargetCurrent = async (
	deps: DrivePublicationDeps,
	ref: DrivePublicationJobRef,
	row: DrivePublicationRow,
	grant: GoogleAccountRow
): Promise<GoogleAccountRow> => {
	if (await isDrivePublicationTargetCurrent(deps.env.DB, { ...ref, grant })) return grant;
	const fresh = await publishingGrant(deps, row);
	if (await isDrivePublicationTargetCurrent(deps.env.DB, { ...ref, grant: fresh })) return fresh;
	throw failure('TARGET_CHANGED');
};

const readCatalog = async (
	deps: DrivePublicationDeps,
	simfileId: number
): Promise<{ catalog: CatalogChartRow[]; title: string }> => {
	const simfile = await getSimfile(deps.env.DB, simfileId);
	if (!simfile) throw failure('TARGET_CHANGED');
	return {
		catalog: simfile.dtxFiles.map((chart) => ({
			level: chart.level,
			label: chart.label,
			r2Key: chart.r2Key
		})),
		title: simfile.title
	};
};

/** The manifest of the source, or the failure to report. Drive failures pass through for the token layer. */
type ManifestRead =
	| { kind: 'manifest'; manifest: SongManifest }
	| { kind: 'failed'; code: SongManifestErrorCode; paths: string[] };

const readManifest = async (
	deps: DrivePublicationDeps,
	sourceFolderId: string,
	catalog: readonly CatalogChartRow[],
	accessToken: string
): Promise<DriveOpResult<ManifestRead>> => {
	const tree = await listDriveTree(accessToken, sourceFolderId, deps.fetchImpl);
	// A listing past the page cap holds more files than any manifest accepts.
	if (tree.kind === 'incomplete') {
		return { kind: 'ok', value: { kind: 'failed', code: 'TOO_MANY_FILES', paths: [] } };
	}
	if (tree.kind !== 'ok') return tree;
	const built = await buildSongManifest({
		entries: tree.value,
		catalog,
		readBytes: (entry) => downloadDriveFileBytes(accessToken, entry.id, deps.fetchImpl)
	});
	if (built.kind === 'ok') {
		return { kind: 'ok', value: { kind: 'manifest', manifest: built.manifest } };
	}
	if (built.kind === 'failed') {
		return { kind: 'ok', value: { kind: 'failed', code: built.code, paths: built.paths } };
	}
	return built;
};

/**
 * How a job reaches its archive, read from the row the start wrote.
 * - `bound`: the song's archive, updated in place.
 * - `linked`: a Drive ZIP the owner chose to replace (REPLACE_LINKED); never created.
 * - `reserved`: an ID this song reserved before a create; it may be absent or ours.
 */
export type ExistingRole = 'bound' | 'linked' | 'reserved';

export type ArchiveTarget =
	{ kind: 'new' } | { kind: 'existing'; role: ExistingRole; archiveFileId: string };

export const archiveTargetOf = (
	row: Pick<DrivePublicationRow, 'previousDriveFileId' | 'archiveFileId' | 'previousDownloadUrl'>
): ArchiveTarget => {
	if (row.archiveFileId === null) return { kind: 'new' };
	if (row.previousDriveFileId !== null) {
		// A bound song's new ZIP (CREATE_NEW) is reserved until the bind moves the song onto it.
		const role: ExistingRole =
			row.archiveFileId === row.previousDriveFileId ? 'bound' : 'reserved';
		return { kind: 'existing', role, archiveFileId: row.archiveFileId };
	}
	const role: ExistingRole =
		row.archiveFileId === driveFileIdFromDownloadUrl(row.previousDownloadUrl)
			? 'linked'
			: 'reserved';
	return { kind: 'existing', role, archiveFileId: row.archiveFileId };
};

/**
 * ZIP types an existing archive may carry. Windows uploads are often labelled
 * `application/x-zip-compressed`; the job's own archives use the first.
 */
const ARCHIVE_MIME_TYPES: ReadonlySet<string> = new Set([
	DRIVE_ZIP_ARCHIVE_MIME_TYPE,
	'application/x-zip-compressed'
]);

/**
 * Why an existing archive cannot be written, or null. For a reserved ID the job made
 * the file itself, so any mismatch means it is not ours and is reported as a conflict.
 */
const archiveProblem = (
	file: DriveArchiveFile,
	destinationFolderId: string,
	role: ExistingRole
): DrivePublicationErrorCode | null => {
	const reserved = role === 'reserved';
	if (file.trashed) return reserved ? 'ARCHIVE_CONFLICT' : 'ARCHIVE_GONE';
	if (!file.parents.includes(destinationFolderId)) {
		return reserved ? 'ARCHIVE_CONFLICT' : 'ARCHIVE_OUTSIDE_DESTINATION';
	}
	if (!file.isAppAuthorized) return reserved ? 'ARCHIVE_CONFLICT' : 'ARCHIVE_NOT_AUTHORIZED';
	if (!ARCHIVE_MIME_TYPES.has(file.mimeType)) {
		return reserved ? 'ARCHIVE_CONFLICT' : 'ARCHIVE_NOT_ZIP';
	}
	return null;
};

type ArchivePlan =
	| { kind: 'skip'; observedMd5: string }
	| {
			kind: 'write';
			operation: 'create' | 'update';
			/** The archive's MD5 before this write, kept as evidence. Null when there is none. */
			observedMd5: string | null;
	  };

/**
 * Decides whether an existing archive already holds this source. It skips only when
 * the fingerprint matches and the archive's digest is the pending digest of the last
 * saved attempt. Any other content is overwritten, never trusted.
 */
const planExistingArchive = (input: {
	row: DrivePublicationRow;
	manifest: SongManifest;
	file: DriveArchiveFile | null;
	role: ExistingRole;
}): ArchivePlan => {
	const { row, manifest, file, role } = input;
	if (file === null) {
		if (role === 'reserved') return { kind: 'write', operation: 'create', observedMd5: null };
		throw failure('ARCHIVE_GONE');
	}
	const problem = archiveProblem(file, row.destinationFolderId, role);
	if (problem) throw failure(problem);
	const digest = file.md5;
	// A reserved ID is ours only when its bytes match a digest this song recorded.
	if (role === 'reserved') {
		const ours = digest !== null && (digest === row.pendingMd5 || digest === row.archiveMd5);
		if (!ours) throw failure('ARCHIVE_CONFLICT');
	}
	const fingerprintMatches = row.sourceFingerprint === manifest.fingerprint;
	if (fingerprintMatches && digest !== null && digest === row.pendingMd5) {
		return { kind: 'skip', observedMd5: digest };
	}
	return { kind: 'write', operation: 'update', observedMd5: digest };
};

type PrepareRead = {
	sourceValid: boolean;
	destinationValid: boolean;
	manifest: ManifestRead;
	archive: DriveArchiveFile | null;
};

/** Everything the prepare pass reads from Drive, in one token scope. */
const prepareRead = async (
	deps: DrivePublicationDeps,
	row: DrivePublicationRow,
	catalog: readonly CatalogChartRow[],
	target: ArchiveTarget,
	accessToken: string
): Promise<DriveOpResult<PrepareRead>> => {
	const ancestry = await checkSourceAncestry(
		accessToken,
		row.sourceFolderId,
		row.backupRootFolderId,
		deps.fetchImpl
	);
	if (ancestry.kind !== 'ok') return ancestry;
	const destination = await validatePublishFolder(
		accessToken,
		row.destinationFolderId,
		row.backupRootFolderId,
		deps.fetchImpl
	);
	if (destination.kind !== 'ok') return destination;
	const manifest = await readManifest(deps, row.sourceFolderId, catalog, accessToken);
	if (manifest.kind !== 'ok') return manifest;
	let archive: DriveArchiveFile | null = null;
	if (target.kind === 'existing') {
		const found = await getDriveArchiveFile(accessToken, target.archiveFileId, deps.fetchImpl);
		if (found.kind !== 'ok') return found;
		archive = found.value;
	}
	return {
		kind: 'ok',
		value: {
			sourceValid: ancestry.value.valid,
			destinationValid: destination.value.rejection === null,
			manifest: manifest.value,
			archive
		}
	};
};

/** Longest name the container accepts for an archive, in UTF-16 units. */
const ARCHIVE_NAME_LIMIT = 255;

/**
 * Drive name of a song's archive: its title, sanitized and cut so that the name plus
 * `.zip` fits the container limit. A title with no printable text is named after the song.
 * The emptiness check runs before sanitizing, because sanitizing an empty name substitutes a
 * time-based name that would hide the fallback.
 */
const archiveNameFor = (title: string, simfileId: number): string => {
	const printable = title.replace(/\p{Cc}/gu, '').trim();
	const base = printable === '' ? `simfile-${simfileId}` : sanitizeFilename(printable);
	const room = ARCHIVE_NAME_LIMIT - '.zip'.length;
	let name = '';
	// Whole code points only, so a cut never leaves half of a surrogate pair.
	for (const character of base) {
		if (name.length + character.length > room) break;
		name += character;
	}
	return `${name}.zip`;
};

/**
 * Removes an attempt's files from the container, waiting at most the cleanup limit. A
 * failure is logged with the error name only.
 */
const cleanupAttempt = async (deps: DrivePublicationDeps, attemptId: string): Promise<void> => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const stopWaiting = new Promise<void>((resolve) => {
		timer = setTimeout(() => {
			console.error('Drive ZIP publisher cleanup is still running; the job stopped waiting');
			resolve();
		}, deps.cleanupWaitMs ?? DRIVE_PUBLICATION_CLEANUP_WAIT_MS);
	});
	try {
		await Promise.race([deps.container.cleanup({ attemptId }), stopWaiting]);
	} catch (error) {
		console.error(
			'Drive ZIP publisher cleanup failed',
			error instanceof Error ? error.name : ''
		);
	} finally {
		clearTimeout(timer);
	}
};

/**
 * First Workflow step, under one absolute deadline: prepare, reserve or plan the
 * archive, package, recheck the source, pre-upload check, save the attempt, upload.
 * Returns once the archive holds this source and the bind may run. An attempt that
 * reached the container removes its files in `finally`, within the cleanup limit.
 */
export const prepareAndUpload = async (
	deps: DrivePublicationDeps,
	ref: DrivePublicationJobRef
): Promise<{ status: 'uploaded' }> => {
	const attemptId = deps.newAttemptId();
	const deadlineAt = deps.now() + DRIVE_PUBLICATION_ATTEMPT_MS;
	// Set only when the container's package call starts. An attempt that never reached the
	// container has no files there, so it needs no cleanup.
	let packageCalled = false;
	try {
		const row = await requireActiveRow(deps, ref);
		let grant = await publishingGrant(deps, row);
		const { catalog, title } = await readCatalog(deps, ref.simfileId);
		const target = archiveTargetOf(row);

		// Prepare: ancestry, destination, manifest and the archive's metadata, in one Drive pass.
		const prepared = await runDrive(deps, row.userId, grant.id, (accessToken) =>
			prepareRead(deps, row, catalog, target, accessToken)
		);
		grant = prepared.snapshot;
		// A refresh in that pass may have narrowed the grant: stop before any container work.
		if (!isPublishingAllowed(grant)) throw failure('PERMISSION_REQUIRED');
		grant = await assertTargetCurrent(deps, ref, row, grant);
		const read = prepared.value;
		if (!read.sourceValid) throw failure('SOURCE_CHANGED');
		if (!read.destinationValid) throw failure('DESTINATION_INVALID');
		if (read.manifest.kind === 'failed') throw failure(read.manifest.code, read.manifest.paths);
		const manifest = read.manifest.manifest;

		// Plan: reserve an ID before the first create, or decide skip/write for an existing archive.
		let archiveFileId: string;
		let plan: ArchivePlan;
		if (target.kind === 'new') {
			const reserved = await runDrive(deps, row.userId, grant.id, (accessToken) =>
				generateDriveFileId(accessToken, deps.fetchImpl)
			);
			grant = reserved.snapshot;
			archiveFileId = reserved.value;
			const saved = await updateDrivePublicationProgress(
				deps.env.DB,
				ref.simfileId,
				ref.jobId,
				{ archiveFileId }
			);
			if (!saved) throw failure('JOB_NOT_ACTIVE');
			plan = { kind: 'write', operation: 'create', observedMd5: null };
		} else {
			archiveFileId = target.archiveFileId;
			plan = planExistingArchive({
				row,
				manifest,
				file: read.archive,
				role: target.role
			});
		}

		if (plan.kind === 'skip') {
			// The archive already holds this source: keep its digest as evidence, then bind.
			const saved = await updateDrivePublicationProgress(
				deps.env.DB,
				ref.simfileId,
				ref.jobId,
				{
					status: 'UPLOADING',
					verifiedMd5: plan.observedMd5
				}
			);
			if (!saved) throw failure('JOB_NOT_ACTIVE');
			return { status: 'uploaded' };
		}
		// Narrowed here and copied to a constant, so the closures below see a write only.
		const operation = plan.operation;
		const observedMd5 = plan.observedMd5;

		// Package: the container streams every source file into one ZIP on its disk.
		const files: DriveZipFile[] = manifest.files.map((file) => ({
			driveFileId: file.driveFileId,
			path: file.path,
			size: file.size,
			md5: file.md5,
			version: file.version
		}));
		assertBeforeDeadline(deps, deadlineAt);
		const packaged = await runDrive(
			deps,
			row.userId,
			grant.id,
			containerOperation('package', (accessToken) => {
				packageCalled = true;
				return deps.container.package({ attemptId, deadlineAt, accessToken, files });
			}),
			lifetimeToDeadline(deps, deadlineAt)
		);
		grant = packaged.snapshot;

		// Recheck: the source must still be the one just packaged.
		assertBeforeDeadline(deps, deadlineAt);
		const recheck = await runDrive(deps, row.userId, grant.id, (accessToken) =>
			readManifest(deps, row.sourceFolderId, catalog, accessToken)
		);
		grant = recheck.snapshot;
		if (recheck.value.kind === 'failed') {
			throw failure(recheck.value.code, recheck.value.paths);
		}
		if (recheck.value.manifest.fingerprint !== manifest.fingerprint) {
			throw failure('SOURCE_CHANGED');
		}

		// Pre-upload check: nothing may have moved since the approved target was read.
		assertBeforeDeadline(deps, deadlineAt);
		const preUpload = await runDrive(deps, row.userId, grant.id, async (accessToken) => {
			const ancestry = await checkSourceAncestry(
				accessToken,
				row.sourceFolderId,
				row.backupRootFolderId,
				deps.fetchImpl
			);
			if (ancestry.kind !== 'ok') return ancestry;
			const destination = await validatePublishFolder(
				accessToken,
				row.destinationFolderId,
				row.backupRootFolderId,
				deps.fetchImpl
			);
			if (destination.kind !== 'ok') return destination;
			if (operation === 'update') {
				const found = await getDriveArchiveFile(accessToken, archiveFileId, deps.fetchImpl);
				if (found.kind !== 'ok') return found;
				return {
					kind: 'ok' as const,
					value: {
						valid: ancestry.value.valid,
						destinationValid: destination.value.rejection === null,
						archive: found.value
					}
				};
			}
			return {
				kind: 'ok' as const,
				value: {
					valid: ancestry.value.valid,
					destinationValid: destination.value.rejection === null,
					archive: null
				}
			};
		});
		grant = await assertTargetCurrent(deps, ref, row, preUpload.snapshot);
		// Right before the upload: a refresh after packaging may have dropped drive.file.
		if (!isPublishingAllowed(grant)) throw failure('PERMISSION_REQUIRED');
		if (!preUpload.value.valid) throw failure('SOURCE_CHANGED');
		if (!preUpload.value.destinationValid) throw failure('DESTINATION_INVALID');
		if (operation === 'update' && target.kind === 'existing') {
			const archive = preUpload.value.archive;
			// A missing reserved ID is a conflict, so it is not reused.
			if (archive === null) {
				throw failure(target.role === 'reserved' ? 'ARCHIVE_CONFLICT' : 'ARCHIVE_GONE');
			}
			const problem = archiveProblem(archive, row.destinationFolderId, target.role);
			if (problem) throw failure(problem);
			// A reserved ID is ours only while its bytes are the ones the plan approved.
			if (target.role === 'reserved' && archive.md5 !== observedMd5) {
				throw failure('ARCHIVE_CONFLICT');
			}
		}

		// Save the attempt before any write: fingerprint, the pending digest and the digest the archive held.
		const saved = await updateDrivePublicationProgress(deps.env.DB, ref.simfileId, ref.jobId, {
			status: 'UPLOADING',
			sourceFingerprint: manifest.fingerprint,
			pendingMd5: packaged.value.archiveMd5,
			...(observedMd5 !== null ? { verifiedMd5: observedMd5 } : {})
		});
		if (!saved) throw failure('JOB_NOT_ACTIVE');

		// Upload: each call starts a new Drive session. Nothing is resumed across calls.
		assertBeforeDeadline(deps, deadlineAt);
		const common = {
			attemptId,
			deadlineAt,
			fileId: archiveFileId,
			archiveMd5: packaged.value.archiveMd5,
			archiveSize: packaged.value.archiveSize
		};
		const archiveName = archiveNameFor(title, ref.simfileId);
		const uploaded = await runDrive(
			deps,
			row.userId,
			grant.id,
			containerOperation(operation, (accessToken) =>
				deps.container.upload(
					operation === 'create'
						? {
								...common,
								accessToken,
								operation: 'create',
								archiveName,
								destinationFolderId: row.destinationFolderId
							}
						: { ...common, accessToken, operation: 'update' }
				)
			),
			lifetimeToDeadline(deps, deadlineAt)
		);
		if (uploaded.value.fileId !== archiveFileId) throw failure('INTERNAL_ERROR');
		if (uploaded.value.archiveMd5 !== packaged.value.archiveMd5) {
			throw failure('ARCHIVE_MISMATCH');
		}
		const confirmed = await updateDrivePublicationProgress(
			deps.env.DB,
			ref.simfileId,
			ref.jobId,
			{
				verifiedMd5: uploaded.value.archiveMd5
			}
		);
		if (!confirmed) throw failure('JOB_NOT_ACTIVE');
		return { status: 'uploaded' };
	} finally {
		if (packageCalled) await cleanupAttempt(deps, attemptId);
	}
};

type VerifyRead = {
	sourceValid: boolean;
	file: DriveArchiveFile | null;
	isPublic: boolean;
};

/**
 * Second Workflow step: verify the archive, then commit. A repeat after a lost
 * response finds the job already PUBLISHED and writes nothing. A refused bind is
 * checked once more with a fresh read, because a harmless token refresh can change
 * the snapshot; a second refusal is TARGET_CHANGED.
 */
export const verifyAndBind = async (
	deps: DrivePublicationDeps,
	ref: DrivePublicationJobRef
): Promise<{ status: 'published' }> => {
	const existing = await getDrivePublication(deps.env.DB, ref.simfileId);
	if (existing && existing.jobId === ref.jobId && existing.status === 'PUBLISHED') {
		return { status: 'published' };
	}
	const row = await requireActiveRow(deps, ref, ['UPLOADING']);
	const target = archiveTargetOf(row);
	if (target.kind === 'new' || row.archiveMd5 === null) throw failure('ARCHIVE_CONFLICT');
	const archiveFileId = target.archiveFileId;
	const expectedMd5 = row.archiveMd5;
	let grant = await publishingGrant(deps, row);

	for (let attempt = 1; attempt <= 2; attempt += 1) {
		const checked = await runDrive(deps, row.userId, grant.id, async (accessToken) => {
			const ancestry = await checkSourceAncestry(
				accessToken,
				row.sourceFolderId,
				row.backupRootFolderId,
				deps.fetchImpl
			);
			if (ancestry.kind !== 'ok') return ancestry;
			const found = await getDriveArchiveFile(accessToken, archiveFileId, deps.fetchImpl);
			if (found.kind !== 'ok') return found;
			let isPublic = false;
			if (found.value !== null) {
				const publicRead = await isPubliclyReadable(
					accessToken,
					archiveFileId,
					deps.fetchImpl
				);
				if (publicRead.kind !== 'ok') return publicRead;
				isPublic = publicRead.value;
			}
			const verified: VerifyRead = {
				sourceValid: ancestry.value.valid,
				file: found.value,
				isPublic
			};
			return { kind: 'ok', value: verified };
		});
		grant = checked.snapshot;
		// A refresh during this read may have narrowed the grant: bind nothing with it.
		if (!isPublishingAllowed(grant)) throw failure('PERMISSION_REQUIRED');
		const current = await isDrivePublicationTargetCurrent(deps.env.DB, {
			simfileId: ref.simfileId,
			jobId: ref.jobId,
			userId: ref.userId,
			grant
		});
		if (!current) {
			if (attempt === 2) throw failure('TARGET_CHANGED');
			continue;
		}
		const verified = checked.value;
		if (!verified.sourceValid) throw failure('SOURCE_CHANGED');
		const file = verified.file;
		// A missing reserved ID is a conflict, so it is not reused.
		if (file === null) {
			throw failure(target.role === 'reserved' ? 'ARCHIVE_CONFLICT' : 'ARCHIVE_GONE');
		}
		const problem = archiveProblem(file, row.destinationFolderId, target.role);
		if (problem) throw failure(problem);
		if (file.md5 !== expectedMd5) throw failure('ARCHIVE_CONFLICT');
		if (!verified.isPublic) throw failure('ARCHIVE_NOT_PUBLIC');

		const outcome = await bindDrivePublication(deps.env.DB, {
			simfileId: ref.simfileId,
			jobId: ref.jobId,
			userId: ref.userId,
			grant,
			archiveFileId,
			downloadUrl: driveDownloadUrl(archiveFileId)
		});
		if (outcome !== 'refused') return { status: 'published' };
	}
	throw failure('TARGET_CHANGED');
};

/** Records a failure for the job, only while the same job still holds the row. */
export const recordDrivePublicationFailure = (
	env: Pick<Env, 'DB'>,
	ref: DrivePublicationJobRef,
	error: { code: DrivePublicationErrorCode; paths?: readonly string[] }
): Promise<boolean> =>
	failDrivePublication(env.DB, ref.simfileId, ref.jobId, {
		errorCode: error.code,
		errorPaths: error.paths
	});

// ---------------------------------------------------------------------------
// Start and reconciliation (called by the GraphQL layer)
// ---------------------------------------------------------------------------

export type StartDriveZipPublicationInput = {
	userId: string;
	simfileId: number;
	/** The download URL the owner was shown, exactly as stored; null when the song has none. */
	expectedDownloadUrl: string | null;
	/**
	 * Required for a manual link with no bound archive. For a bound archive, CREATE_NEW asks
	 * for a new ZIP (the download link changes) only when the last failure was ARCHIVE_GONE;
	 * otherwise it is ignored and the bound archive is updated in place, keeping its link.
	 */
	archive: 'CREATE_NEW' | 'REPLACE_LINKED' | null;
};

export type StartDriveZipPublicationResult =
	| { kind: 'started'; jobId: string; republish: boolean }
	/** Another publication for this song is running. */
	| { kind: 'conflict' }
	| { kind: 'not-found' }
	/** The stored download URL is not the one the owner was shown. */
	| { kind: 'target-changed' }
	/** Source, account, or publish destination is not set up. */
	| { kind: 'setup-required' }
	/** The grant lacks drive.file or a refresh token. */
	| { kind: 'permission-required' }
	| { kind: 'archive-choice-required' }
	| { kind: 'archive-link-invalid' }
	/** The Workflow could not be created. The row is FAILED. */
	| { kind: 'failed'; errorCode: 'WORKFLOW_UNAVAILABLE' };

type StartArchiveDecision =
	| { kind: 'ok'; archiveFileId: string | null; previousDriveFileId: string | null }
	| { kind: 'archive-choice-required' }
	| { kind: 'archive-link-invalid' };

/**
 * The archive a new job works on. A bound archive is updated in place and keeps its link.
 * CREATE_NEW reserves a new ZIP and binds it later, but only when the last failure was
 * ARCHIVE_GONE (the bound ZIP is gone). Otherwise it is ignored, so a stale or repeated
 * choice never changes a bound song's link. A linked file is replaced only when the owner
 * chose REPLACE_LINKED, so a reserved ID that names it is never reused. A reserved ID from an
 * earlier job is reused while it is not the bound file, the destination is unchanged, the song
 * is still bound to the archive that job started from, and the last failure was not
 * ARCHIVE_CONFLICT: that ID is not ours to write, so the next explicit start reserves a new one.
 * Anything else reserves a new ID later, so no other file is ever created over.
 */
export const decideStartArchive = (input: {
	state: OwnedSimfilePublishState;
	existing: DrivePublicationRow | null;
	destinationFolderId: string;
	expectedDownloadUrl: string | null;
	archive: StartDriveZipPublicationInput['archive'];
}): StartArchiveDecision => {
	const bound = input.state.googleDriveFileId;
	const existing = input.existing;
	const reusable =
		existing !== null && existing.destinationFolderId === input.destinationFolderId
			? archiveTargetOf(existing)
			: null;
	const carried =
		reusable?.kind === 'existing' &&
		reusable.role === 'reserved' &&
		reusable.archiveFileId !== bound &&
		existing?.previousDriveFileId === bound &&
		existing?.errorCode !== 'ARCHIVE_CONFLICT'
			? reusable.archiveFileId
			: null;
	if (bound !== null) {
		const replace = input.archive === 'CREATE_NEW' && existing?.errorCode === 'ARCHIVE_GONE';
		const archiveFileId = replace ? carried : (carried ?? bound);
		return { kind: 'ok', archiveFileId, previousDriveFileId: bound };
	}
	// Only a manual Drive ZIP link needs the owner's choice. Any other URL stays in place
	// until the new archive is ready, so it is never asked about.
	if (driveFileIdFromDownloadUrl(input.expectedDownloadUrl) !== null && input.archive === null) {
		return { kind: 'archive-choice-required' };
	}
	if (input.archive === 'REPLACE_LINKED') {
		const linked = driveFileIdFromDownloadUrl(input.expectedDownloadUrl);
		if (linked === null) return { kind: 'archive-link-invalid' };
		return { kind: 'ok', archiveFileId: linked, previousDriveFileId: null };
	}
	// Only REPLACE_LINKED may write the owner's linked ZIP, so a carried ID that names it is dropped.
	if (carried !== null && carried === driveFileIdFromDownloadUrl(input.expectedDownloadUrl)) {
		return { kind: 'ok', archiveFileId: null, previousDriveFileId: null };
	}
	return { kind: 'ok', archiveFileId: carried, previousDriveFileId: null };
};

/**
 * Starts a publication: checks the setup and the approved target, reconciles a stuck
 * job, decides the archive, writes the job row with one conditional upsert, then
 * creates the Workflow instance. If the instance cannot be created the row is FAILED.
 */
export const startDriveZipPublication = async (
	env: Env,
	input: StartDriveZipPublicationInput,
	now: () => number = Date.now
): Promise<StartDriveZipPublicationResult> => {
	const db = env.DB;
	// A stale archive guard is retried once with a fresh read. It is not a conflict.
	for (let attempt = 1; attempt <= 2; attempt += 1) {
		const state = await getOwnedSimfilePublishState(db, input.simfileId, input.userId);
		if (!state) return { kind: 'not-found' };
		if (state.googleDriveSourceFolderId === null) return { kind: 'setup-required' };
		const settings = await getDriveBackupSettings(db, input.userId);
		if (!settings || settings.publishFolderId === null) return { kind: 'setup-required' };
		const grant = await selectOwnedGoogleAccount(
			env,
			input.userId,
			settings.googleAccountRowId
		);
		if (!grant) return { kind: 'setup-required' };
		if (!isPublishingAllowed(grant)) return { kind: 'permission-required' };
		if (state.downloadUrl !== input.expectedDownloadUrl) return { kind: 'target-changed' };

		const reconciled = await reconcileDrivePublicationJob(env, input.simfileId, now);
		if (reconciled === 'running') return { kind: 'conflict' };
		const existing = await getDrivePublication(db, input.simfileId);
		if (existing && isActive(existing)) return { kind: 'conflict' };

		const decision = decideStartArchive({
			state,
			existing,
			destinationFolderId: settings.publishFolderId,
			expectedDownloadUrl: input.expectedDownloadUrl,
			archive: input.archive
		});
		if (decision.kind === 'archive-choice-required') return { kind: decision.kind };
		if (decision.kind === 'archive-link-invalid') return { kind: decision.kind };

		const jobId = crypto.randomUUID();
		const started = await startDrivePublication(db, {
			simfileId: input.simfileId,
			userId: input.userId,
			jobId,
			googleAccountRowId: grant.id,
			backupRootFolderId: settings.backupRootFolderId,
			sourceFolderId: state.googleDriveSourceFolderId,
			destinationFolderId: settings.publishFolderId,
			previousDriveFileId: decision.previousDriveFileId,
			expectedDownloadUrl: input.expectedDownloadUrl,
			archiveFileId: decision.archiveFileId,
			expectedArchive: existing
				? {
						archiveFileId: existing.archiveFileId,
						destinationFolderId: existing.destinationFolderId
					}
				: null
		});
		if (started.kind === 'active') return { kind: 'conflict' };
		if (started.kind === 'not-found') return { kind: 'not-found' };
		if (started.kind === 'target-changed') return { kind: 'target-changed' };
		if (started.kind === 'stale') continue;

		try {
			if (!env.PUBLISH_DRIVE_ZIP_WORKFLOW) throw new Error('workflow binding missing');
			await env.PUBLISH_DRIVE_ZIP_WORKFLOW.create({
				id: jobId,
				params: { jobId, simfileId: input.simfileId, userId: input.userId }
			});
		} catch {
			await failDrivePublication(db, input.simfileId, jobId, {
				errorCode: 'WORKFLOW_UNAVAILABLE'
			});
			return { kind: 'failed', errorCode: 'WORKFLOW_UNAVAILABLE' };
		}
		return {
			kind: 'started',
			jobId,
			republish: decision.previousDriveFileId !== null
		};
	}
	return { kind: 'conflict' };
};

type WorkflowStatusReader = Pick<Workflow<PublishDriveZipPayload>, 'get'> | undefined;

/** The Workflow instance's status: a known state, `missing` when it does not exist, or `unknown` when it cannot be read. */
const workflowStatusOf = async (workflow: WorkflowStatusReader, jobId: string): Promise<string> => {
	if (!workflow) return 'unknown';
	try {
		const instance = await workflow.get(jobId);
		return (await instance.status()).status;
	} catch (error) {
		return error instanceof Error && /not.?found/i.test(error.message) ? 'missing' : 'unknown';
	}
};

const LOST_WORKFLOW_STATUSES: ReadonlySet<string> = new Set([
	'errored',
	'terminated',
	'complete',
	'missing'
]);

/**
 * Lost-job check. An active row unchanged for two minutes is compared with its
 * Workflow instance. An errored, terminated, complete or missing instance marks the
 * row FAILED with JOB_LOST, but only while the same job still holds it. Returns
 * `running` while the job may still progress, `lost` after marking it, and `idle`
 * when there is no active job.
 */
export const reconcileDrivePublicationJob = async (
	env: Pick<Env, 'DB' | 'PUBLISH_DRIVE_ZIP_WORKFLOW'>,
	simfileId: number,
	now: () => number = Date.now
): Promise<'idle' | 'running' | 'lost'> => {
	const row = await getDrivePublication(env.DB, simfileId);
	if (!row || !isActive(row)) return 'idle';
	if (now() - Date.parse(row.updatedAt) < DRIVE_PUBLICATION_RECONCILE_AFTER_MS) return 'running';
	const status = await workflowStatusOf(env.PUBLISH_DRIVE_ZIP_WORKFLOW, row.jobId);
	if (!LOST_WORKFLOW_STATUSES.has(status)) return 'running';
	const marked = await markDrivePublicationJobLost(env.DB, simfileId, row.jobId);
	return marked ? 'lost' : 'idle';
};
