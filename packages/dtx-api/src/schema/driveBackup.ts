import { GraphQLError } from 'graphql';
import { AuthScopeFailureType, type AuthFailure } from '@pothos/plugin-scope-auth';
import {
	findSimfileIdsByDriveSourceFolderIds,
	getDriveBackupSettings,
	getOwnedSimfileDriveSource,
	getSimfileOwner,
	setDrivePublishFolderId,
	setSimfileDriveSource,
	upsertDriveBackupSettings,
	type DriveBackupSettingsGuard,
	type DriveBackupSettingsRow
} from '../db/queries';
import { createSimfileWithDtx } from '../services/createSimfile';
import { assertValidPublishDate, DtxFileInput, SimfileRef, submittedDownloadUrl } from './simfile';
import {
	hasDriveFileScope,
	hasDriveReadonlyScope,
	isPublishingAllowed,
	probeDriveGrant,
	runWithDriveToken,
	selectOwnedGoogleAccount,
	type DriveOpResult,
	type GoogleAccountRow
} from '../auth/driveToken';
import {
	checkSourceAncestry,
	folderIsReadable,
	getDriveFolder,
	isDriveFolder,
	listAllDriveChildFolders,
	parseDriveFolderIdOrUrl,
	resolveBackupPaths,
	validateDriveAccess,
	validatePublishFolder,
	type BackupPathResolution,
	type DriveFileSummary,
	type PublishFolderRejection
} from '../services/driveBackup';
import { reconcileDrivePublicationJob } from '../services/drivePublication';
import { builder } from './builder';
import type { Ctx } from '../context';

/**
 * Owner-only HPA-1191 Drive backup operations (Task 1): grant/root status,
 * root selection, read-only folder discovery, and per-simfile backup
 * status, plus the HPA-1046 archive publishing setup (public destination
 * folder and Picker token). The owner always comes from the authenticated
 * session — never from an argument. No operation here writes to Drive, and
 * discovery never writes anywhere. The private source folder id is exposed
 * only through these dedicated operations, never on the general Simfile
 * type.
 */

// --- enums ---

const DRIVE_BACKUP_STATUS_VALUES = [
	'SETUP_REQUIRED',
	'RECONNECT_REQUIRED',
	'UNAVAILABLE',
	'ROOT_REQUIRED',
	'ROOT_INVALID',
	'READY'
] as const;
export const DriveBackupStatusEnum = builder.enumType('DriveBackupStatusValue', {
	values: DRIVE_BACKUP_STATUS_VALUES
});
type DriveBackupStatusValue = (typeof DRIVE_BACKUP_STATUS_VALUES)[number];

const SIMFILE_DRIVE_BACKUP_STATUS_VALUES = [
	'LINKED',
	'STALE',
	'SETUP_REQUIRED',
	'RECONNECT_REQUIRED',
	'UNAVAILABLE'
] as const;
export const SimfileDriveBackupStatusEnum = builder.enumType('SimfileDriveBackupStatus', {
	values: SIMFILE_DRIVE_BACKUP_STATUS_VALUES
});
type SimfileDriveBackupStatus = (typeof SIMFILE_DRIVE_BACKUP_STATUS_VALUES)[number];

export const DriveBackupDiscoveryStatusEnum = builder.enumType('DriveBackupDiscoveryStatus', {
	values: ['UNIQUE', 'AMBIGUOUS', 'MISSING', 'INVALID'] as const
});

const DRIVE_PUBLISH_STATUS_VALUES = [
	'SETUP_REQUIRED',
	'PERMISSION_REQUIRED',
	'RECONNECT_REQUIRED',
	'UNAVAILABLE',
	'FOLDER_REQUIRED',
	'FOLDER_INVALID',
	'READY'
] as const;
export const DrivePublishStatusEnum = builder.enumType('DrivePublishStatus', {
	values: DRIVE_PUBLISH_STATUS_VALUES
});
type DrivePublishStatusValue = (typeof DRIVE_PUBLISH_STATUS_VALUES)[number];

// --- object types ---

type DriveBackupStatusInfo = {
	status: DriveBackupStatusValue;
	hasGoogleAccount: boolean;
	hasDriveReadonlyScope: boolean;
	hasRefreshToken: boolean;
	hasUsableAccessToken: boolean;
	googleAccountRowId: string | null;
	backupRootFolderId: string | null;
	backupRootFolderName: string | null;
	hasDriveFileScope: boolean;
	/** The saved destination of the configured account, valid or not. */
	publishFolderId: string | null;
};

type PublishState = { status: DrivePublishStatusValue; folderName: string | null };

/** Publishing readiness on top of one backup status, checking the folder live. */
const computePublishState = async (
	ctx: Ctx,
	info: DriveBackupStatusInfo
): Promise<PublishState> => {
	const state = (
		status: DrivePublishStatusValue,
		folderName: string | null = null
	): PublishState => ({ status, folderName });
	const { googleAccountRowId, backupRootFolderId, publishFolderId } = info;
	// Nothing to reconnect for publishing until a backup root or destination exists.
	if (!googleAccountRowId || (!backupRootFolderId && !publishFolderId)) {
		return state('SETUP_REQUIRED');
	}
	if (info.status === 'RECONNECT_REQUIRED' || info.status === 'UNAVAILABLE') {
		return state(info.status);
	}
	// Publishing packages the backup, so a saved and valid root comes first.
	if (info.status !== 'READY' || !backupRootFolderId) {
		return state('SETUP_REQUIRED');
	}
	if (!info.hasDriveFileScope) return state('PERMISSION_REQUIRED');
	if (!publishFolderId) return state('FOLDER_REQUIRED');
	const run = await runWithDriveToken(ctx.env, ctx.user!.id, googleAccountRowId, {}, (token) =>
		validatePublishFolder(token, publishFolderId, backupRootFolderId)
	);
	if (run.kind === 'ok') {
		if (!isPublishingAllowed(run.grantSnapshot)) return state('PERMISSION_REQUIRED');
		return state(run.value.rejection ? 'FOLDER_INVALID' : 'READY', run.value.folderName);
	}
	if (run.kind === 'reconnect-required') return state('RECONNECT_REQUIRED');
	return state(run.kind === 'setup-required' ? 'SETUP_REQUIRED' : 'UNAVAILABLE');
};

// The two publish fields share one live check, and it only runs when a
// client selects them.
const publishStates = new WeakMap<DriveBackupStatusInfo, Promise<PublishState>>();
const publishStateOf = (ctx: Ctx, info: DriveBackupStatusInfo): Promise<PublishState> => {
	let pending = publishStates.get(info);
	if (!pending) {
		pending = computePublishState(ctx, info);
		publishStates.set(info, pending);
	}
	return pending;
};

const DriveBackupStatusRef = builder
	.objectRef<DriveBackupStatusInfo>('DriveBackupStatus')
	.implement({
		fields: (t) => ({
			status: t.field({ type: DriveBackupStatusEnum, resolve: (info) => info.status }),
			hasGoogleAccount: t.exposeBoolean('hasGoogleAccount'),
			hasDriveReadonlyScope: t.exposeBoolean('hasDriveReadonlyScope'),
			hasRefreshToken: t.exposeBoolean('hasRefreshToken'),
			hasUsableAccessToken: t.exposeBoolean('hasUsableAccessToken'),
			googleAccountRowId: t.id({
				nullable: true,
				resolve: (info) => info.googleAccountRowId
			}),
			backupRootFolderId: t.id({
				nullable: true,
				resolve: (info) => info.backupRootFolderId
			}),
			backupRootFolderName: t.string({
				nullable: true,
				resolve: (info) => info.backupRootFolderName
			}),
			hasDriveFileScope: t.exposeBoolean('hasDriveFileScope'),
			publishFolderId: t.id({ nullable: true, resolve: (info) => info.publishFolderId }),
			publishFolderName: t.string({
				nullable: true,
				resolve: async (info, _args, ctx) => (await publishStateOf(ctx, info)).folderName
			}),
			publishStatus: t.field({
				type: DrivePublishStatusEnum,
				resolve: async (info, _args, ctx) => (await publishStateOf(ctx, info)).status
			})
		})
	});

type SimfileDriveBackupInfo = {
	simfileId: string;
	folderId: string;
	folderName: string | null;
	status: SimfileDriveBackupStatus;
};

const SimfileDriveBackupRef = builder
	.objectRef<SimfileDriveBackupInfo>('SimfileDriveBackup')
	.implement({
		fields: (t) => ({
			simfileId: t.exposeID('simfileId'),
			folderId: t.exposeID('folderId'),
			folderName: t.string({ nullable: true, resolve: (info) => info.folderName }),
			status: t.field({ type: SimfileDriveBackupStatusEnum, resolve: (info) => info.status })
		})
	});

type DriveFolderCandidateInfo = {
	folderId: string;
	folderName: string;
	linkedSimfileId: string | null;
};

const DriveFolderCandidateRef = builder
	.objectRef<DriveFolderCandidateInfo>('DriveFolderCandidate')
	.implement({
		fields: (t) => ({
			folderId: t.exposeID('folderId'),
			folderName: t.exposeString('folderName'),
			linkedSimfileId: t.id({ nullable: true, resolve: (c) => c.linkedSimfileId })
		})
	});

type DriveBackupDiscoveryResultInfo = {
	path: string;
	status: 'UNIQUE' | 'AMBIGUOUS' | 'MISSING' | 'INVALID';
	folderId: string | null;
	folderName: string | null;
	linkedSimfileId: string | null;
	candidates: DriveFolderCandidateInfo[];
};

const DriveBackupDiscoveryResultRef = builder
	.objectRef<DriveBackupDiscoveryResultInfo>('DriveBackupDiscoveryResult')
	.implement({
		fields: (t) => ({
			path: t.exposeString('path'),
			status: t.field({
				type: DriveBackupDiscoveryStatusEnum,
				resolve: (r) => r.status
			}),
			folderId: t.id({ nullable: true, resolve: (r) => r.folderId }),
			folderName: t.string({ nullable: true, resolve: (r) => r.folderName }),
			linkedSimfileId: t.id({ nullable: true, resolve: (r) => r.linkedSimfileId }),
			candidates: t.field({ type: [DriveFolderCandidateRef], resolve: (r) => r.candidates })
		})
	});

/**
 * One discovery chunk response. Carries the server-side account+root
 * snapshot the chunk was computed against, so the desktop client can reject
 * a merged result set when the configuration changed between chunks (or
 * when a response omits the snapshot).
 */
type DriveBackupDiscoveryPageInfo = {
	googleAccountRowId: string;
	backupRootFolderId: string;
	results: DriveBackupDiscoveryResultInfo[];
};

const DriveBackupDiscoveryPageRef = builder
	.objectRef<DriveBackupDiscoveryPageInfo>('DriveBackupDiscoveryPage')
	.implement({
		fields: (t) => ({
			googleAccountRowId: t.id({ resolve: (page) => page.googleAccountRowId }),
			backupRootFolderId: t.id({ resolve: (page) => page.backupRootFolderId }),
			results: t.field({
				type: [DriveBackupDiscoveryResultRef],
				resolve: (page) => page.results
			})
		})
	});

// --- helpers ---

const nonEmpty = (value: string | undefined | null): string | null =>
	typeof value === 'string' && value.length > 0 ? value : null;

const driveOpError = (message: string, code: string): GraphQLError =>
	new GraphQLError(message, { extensions: { code } });

const authFailureHasLookupError = (failure: AuthFailure): boolean => {
	switch (failure.kind) {
		case AuthScopeFailureType.AuthScope:
		case AuthScopeFailureType.AuthScopeFunction:
			return failure.error !== null;
		case AuthScopeFailureType.AnyAuthScopes:
		case AuthScopeFailureType.AllAuthScopes:
			return failure.failures.some(authFailureHasLookupError);
		default:
			return false;
	}
};

// Owner-scope rejection is a verified ownership mismatch only when a session
// exists and the ownership lookup completed. An absent/expired session or a
// lookup failure is not evidence that the simfile belongs to someone else.
const ownershipError = (ctx: Ctx, failure: AuthFailure): GraphQLError => {
	if (!ctx.user) return driveOpError('Authentication required', 'UNAUTHENTICATED');
	if (authFailureHasLookupError(failure)) {
		return driveOpError('Could not verify simfile ownership', 'UNAVAILABLE');
	}
	return driveOpError('Forbidden', 'FORBIDDEN');
};

type RootLiveState =
	{ state: 'valid'; folderName: string | null } | { state: 'invalid'; folderName: string | null };

/** Live-validates a configured root folder (exists, is an untrashed folder, listable). */
const checkConfiguredRoot = async (
	accessToken: string,
	rootFolderId: string
): Promise<DriveOpResult<RootLiveState>> => {
	const result = await getDriveFolder(accessToken, rootFolderId);
	if (result.kind === 'not-found')
		return { kind: 'ok', value: { state: 'invalid', folderName: null } };
	if (result.kind !== 'ok') return { kind: result.kind };
	const { folder } = result;
	if (!isDriveFolder(folder)) {
		return { kind: 'ok', value: { state: 'invalid', folderName: nonEmpty(folder.name) } };
	}
	const readable = await folderIsReadable(accessToken, folder.id);
	if (readable.kind !== 'ok') return { kind: readable.kind };
	return { kind: 'ok', value: { state: 'valid', folderName: nonEmpty(folder.name) } };
};

const settingsForRow = (
	settings: DriveBackupSettingsRow | null,
	googleAccountRowId: string
): DriveBackupSettingsRow | null =>
	settings && settings.googleAccountRowId === googleAccountRowId ? settings : null;

const throwForRunFailure = (kind: string, context: string): never => {
	switch (kind) {
		case 'setup-required':
			throw driveOpError('Drive backup account is not connected', 'SETUP_REQUIRED');
		case 'reconnect-required':
			throw driveOpError('Drive backup access needs to be reconnected', 'RECONNECT_REQUIRED');
		default:
			throw driveOpError(`Drive backup ${context} is unavailable`, 'UNAVAILABLE');
	}
};

/**
 * Whether the stored grant still has drive.file. Read this after a Drive
 * check, because a refresh during the check can narrow the grant.
 */
const storedFileScope = async (ctx: Ctx, accountRowId: string): Promise<boolean> => {
	const row = await selectOwnedGoogleAccount(ctx.env, ctx.user!.id, accountRowId);
	return hasDriveFileScope(row?.scope);
};

// --- Query.driveBackupStatus ---

const computeDriveBackupStatus = async (
	ctx: Ctx,
	accountIdArg: string | null | undefined
): Promise<DriveBackupStatusInfo> => {
	const userId = ctx.user!.id;
	const settings = await getDriveBackupSettings(ctx.db, userId);
	// An explicit account scopes the probe to that owned row (no silent
	// fallback); without one, the configured account (if any) wins, then
	// the owner's first Google row — the pre-root consent state. If the
	// configured row was deleted (e.g. the user reconnected and got a new
	// row), fall back to the owner's current row so status surfaces its id
	// and the replacement root can be saved; the stale settings row simply
	// no longer matches (`settingsForRow` below), yielding ROOT_REQUIRED
	// for the replacement account instead of an unrecoverable setup state.
	const selectedAccountId = accountIdArg ?? settings?.googleAccountRowId;
	let row = await selectOwnedGoogleAccount(ctx.env, userId, selectedAccountId);
	if (!row && !accountIdArg && settings) {
		row = await selectOwnedGoogleAccount(ctx.env, userId, undefined);
	}
	if (!row) {
		return {
			status: 'SETUP_REQUIRED',
			hasGoogleAccount: false,
			hasDriveReadonlyScope: false,
			hasRefreshToken: false,
			hasUsableAccessToken: false,
			googleAccountRowId: null,
			backupRootFolderId: null,
			backupRootFolderName: null,
			hasDriveFileScope: false,
			publishFolderId: null
		};
	}
	const configured = settingsForRow(settings, row.id);

	if (!configured) {
		// Pre-root (or a differently-selected account): live-validate the
		// grant itself through the reused Task 0 probe path.
		const probe = await probeDriveGrant(ctx.env, userId, row.id);
		const status: DriveBackupStatusValue =
			probe.status === 'ready'
				? 'ROOT_REQUIRED'
				: probe.status === 'setup-required'
					? 'SETUP_REQUIRED'
					: probe.status === 'reconnect-required'
						? 'RECONNECT_REQUIRED'
						: 'UNAVAILABLE';
		return {
			status,
			hasGoogleAccount: probe.hasGoogleAccount,
			hasDriveReadonlyScope: probe.hasDriveReadonlyScope,
			hasRefreshToken: probe.hasRefreshToken,
			hasUsableAccessToken: probe.hasUsableAccessToken,
			googleAccountRowId: row.id,
			backupRootFolderId: null,
			backupRootFolderName: null,
			hasDriveFileScope: await storedFileScope(ctx, row.id),
			publishFolderId: null
		};
	}

	const run = await runWithDriveToken(ctx.env, userId, row.id, {}, (token) =>
		checkConfiguredRoot(token, configured.backupRootFolderId)
	);
	const base = {
		hasGoogleAccount: true,
		hasDriveReadonlyScope: hasDriveReadonlyScope(row.scope),
		hasRefreshToken: Boolean(row.refreshToken),
		googleAccountRowId: row.id,
		hasDriveFileScope: await storedFileScope(ctx, row.id),
		publishFolderId: configured.publishFolderId
	};
	if (run.kind === 'ok') {
		return {
			...base,
			status: run.value.state === 'valid' ? 'READY' : 'ROOT_INVALID',
			hasUsableAccessToken: true,
			backupRootFolderId: configured.backupRootFolderId,
			backupRootFolderName: run.value.folderName
		};
	}
	if (run.kind === 'reconnect-required') {
		return {
			...base,
			hasDriveReadonlyScope: run.hasDriveReadonlyScope,
			hasRefreshToken: run.hasRefreshToken,
			status: 'RECONNECT_REQUIRED',
			hasUsableAccessToken: false,
			backupRootFolderId: configured.backupRootFolderId,
			backupRootFolderName: null
		};
	}
	if (run.kind === 'setup-required') {
		return {
			status: 'SETUP_REQUIRED',
			hasGoogleAccount: false,
			hasDriveReadonlyScope: false,
			hasRefreshToken: false,
			hasUsableAccessToken: false,
			googleAccountRowId: null,
			backupRootFolderId: configured.backupRootFolderId,
			backupRootFolderName: null,
			hasDriveFileScope: false,
			publishFolderId: null
		};
	}
	return {
		...base,
		status: 'UNAVAILABLE',
		hasUsableAccessToken: false,
		backupRootFolderId: configured.backupRootFolderId,
		backupRootFolderName: null
	};
};

builder.queryField('driveBackupStatus', (t) =>
	t.field({
		type: DriveBackupStatusRef,
		args: { accountId: t.arg.id({ required: false }) },
		authScopes: { user: true },
		resolve: async (_root, args, ctx) =>
			computeDriveBackupStatus(ctx, args.accountId ?? undefined)
	})
);

// --- Mutation.setDriveBackupRoot ---

type SetRootLiveState =
	| { valid: true; folderId: string; folderName: string | null }
	| { valid: false; reason: 'not-found' | 'trashed' | 'not-folder' };

builder.mutationField('setDriveBackupRoot', (t) =>
	t.field({
		type: DriveBackupStatusRef,
		args: {
			accountId: t.arg.id({ required: true }),
			folderIdOrUrl: t.arg.string({ required: true })
		},
		authScopes: { user: true },
		resolve: async (_root, args, ctx) => {
			const userId = ctx.user!.id;
			const folderId = parseDriveFolderIdOrUrl(args.folderIdOrUrl);
			if (!folderId) {
				throw driveOpError(
					'Folder must be a Google Drive folder ID or Drive folder URL',
					'BAD_USER_INPUT'
				);
			}
			const rowAtStart = await selectOwnedGoogleAccount(
				ctx.env,
				userId,
				String(args.accountId)
			);
			if (!rowAtStart) {
				// Wrong-owner/unknown account: setup-required, no fallback, no write.
				return {
					status: 'SETUP_REQUIRED' as DriveBackupStatusValue,
					hasGoogleAccount: false,
					hasDriveReadonlyScope: false,
					hasRefreshToken: false,
					hasUsableAccessToken: false,
					googleAccountRowId: null,
					backupRootFolderId: null,
					backupRootFolderName: null,
					hasDriveFileScope: false,
					publishFolderId: null
				} satisfies DriveBackupStatusInfo;
			}
			// Exact settings snapshot at request start: the atomic write only
			// replaces THIS row (while independently verifying the selected
			// account's live credentials), so switching to another owned live
			// account is allowed and a concurrent settings change conflicts.
			const settingsAtStart = await getDriveBackupSettings(ctx.db, userId);
			const run = await runWithDriveToken(
				ctx.env,
				userId,
				rowAtStart.id,
				{},
				async (token): Promise<DriveOpResult<SetRootLiveState>> => {
					const result = await getDriveFolder(token, folderId);
					if (result.kind === 'not-found') {
						return { kind: 'ok', value: { valid: false, reason: 'not-found' } };
					}
					if (result.kind !== 'ok') return { kind: result.kind };
					const { folder } = result;
					if (folder.trashed)
						return { kind: 'ok', value: { valid: false, reason: 'trashed' } };
					if (!isDriveFolder(folder)) {
						return { kind: 'ok', value: { valid: false, reason: 'not-folder' } };
					}
					const readable = await folderIsReadable(token, folder.id);
					if (readable.kind !== 'ok') return { kind: readable.kind };
					return {
						kind: 'ok',
						value: {
							valid: true,
							folderId: folder.id,
							folderName: nonEmpty(folder.name)
						}
					};
				}
			);
			// A failed save writes nothing, so the root and destination still
			// saved for this account at request start stay in effect.
			const failure = async (
				status: DriveBackupStatusValue
			): Promise<DriveBackupStatusInfo> => ({
				status,
				hasGoogleAccount: true,
				hasDriveReadonlyScope:
					run.kind === 'reconnect-required'
						? run.hasDriveReadonlyScope
						: hasDriveReadonlyScope(rowAtStart.scope),
				hasRefreshToken: Boolean(rowAtStart.refreshToken),
				hasUsableAccessToken: false,
				googleAccountRowId: rowAtStart.id,
				backupRootFolderId:
					settingsForRow(settingsAtStart, rowAtStart.id)?.backupRootFolderId ?? null,
				backupRootFolderName: null,
				hasDriveFileScope: await storedFileScope(ctx, rowAtStart.id),
				publishFolderId:
					settingsForRow(settingsAtStart, rowAtStart.id)?.publishFolderId ?? null
			});
			if (run.kind === 'reconnect-required') return failure('RECONNECT_REQUIRED');
			if (run.kind === 'setup-required') return failure('SETUP_REQUIRED');
			if (run.kind !== 'ok') return failure('UNAVAILABLE');
			if (!run.value.valid) {
				const message =
					run.value.reason === 'not-found'
						? 'Drive folder was not found for the selected account'
						: run.value.reason === 'trashed'
							? 'Drive folder is trashed; choose a folder that is not in trash'
							: 'Drive selection is not a folder';
				throw driveOpError(message, 'BAD_USER_INPUT');
			}

			// The settings write itself carries the credential predicate:
			// the row may only be saved while the account row still carries
			// exactly the snapshot the minted token was bound to. A reset or
			// reconnect between the live read and this write matches zero
			// rows and surfaces as CONFLICT with nothing persisted.
			let saved;
			try {
				saved = await upsertDriveBackupSettings(ctx.db, {
					userId,
					googleAccountRowId: run.grantSnapshot.id,
					backupRootFolderId: run.value.folderId,
					credentialSnapshot: run.grantSnapshot,
					expectedSettings: settingsAtStart
						? {
								googleAccountRowId: settingsAtStart.googleAccountRowId,
								backupRootFolderId: settingsAtStart.backupRootFolderId
							}
						: null
				});
			} catch (error) {
				if (
					isGuardFailure(error, 'Drive backup grant changed') ||
					isGuardFailure(error, 'Drive backup settings changed') ||
					isGuardFailure(error, 'Drive backup configuration changed')
				) {
					throw driveOpError(
						'Drive backup grant or settings changed during root save; retry',
						'CONFLICT'
					);
				}
				throw error;
			}
			return {
				status: 'READY' as DriveBackupStatusValue,
				hasGoogleAccount: true,
				hasDriveReadonlyScope: true,
				hasRefreshToken: true,
				hasUsableAccessToken: true,
				googleAccountRowId: saved.googleAccountRowId,
				backupRootFolderId: saved.backupRootFolderId,
				backupRootFolderName: run.value.folderName,
				hasDriveFileScope: hasDriveFileScope(run.grantSnapshot.scope),
				publishFolderId: saved.publishFolderId
			} satisfies DriveBackupStatusInfo;
		}
	})
);

// --- Mutation.setDrivePublishFolder / createDrivePickerToken (HPA-1046) ---

/** Throws unless the grant may publish (see `isPublishingAllowed`). */
const requirePublishingGrant = (grant: GoogleAccountRow): void => {
	if (!isPublishingAllowed(grant)) {
		throw driveOpError('Google Drive publishing permission is needed', 'RECONNECT_REQUIRED');
	}
};

/** The caller's Google row when it may publish; no fallback to another row. */
const requirePublishingAccount = async (ctx: Ctx, accountId: string): Promise<GoogleAccountRow> => {
	const row = await selectOwnedGoogleAccount(ctx.env, ctx.user!.id, accountId);
	if (!row) throw driveOpError('Drive backup account is not connected', 'SETUP_REQUIRED');
	requirePublishingGrant(row);
	return row;
};

const PUBLISH_FOLDER_REJECTIONS: Record<PublishFolderRejection, string> = {
	'not-found': 'Drive folder was not found for the selected account',
	'not-folder': 'Drive selection is not a folder',
	trashed: 'Drive folder is trashed; choose a folder that is not in trash',
	'overlaps-backup':
		'The publish folder cannot be the backup folder, inside it or a folder containing it',
	'not-authorized': 'Choose the folder with Google Picker so files can be added to it',
	'not-writable': 'Files cannot be added to this folder',
	'not-public': 'The publish folder must be shared with anyone with the link'
};

builder.mutationField('setDrivePublishFolder', (t) =>
	t.field({
		type: DriveBackupStatusRef,
		args: {
			accountId: t.arg.id({ required: true }),
			folderId: t.arg.string({ required: true })
		},
		authScopes: { user: true },
		resolve: async (_root, args, ctx) => {
			const userId = ctx.user!.id;
			const folderId = parseDriveFolderIdOrUrl(args.folderId);
			if (!folderId) {
				throw driveOpError(
					'Folder must be a Google Drive folder ID or Drive folder URL',
					'BAD_USER_INPUT'
				);
			}
			const row = await requirePublishingAccount(ctx, String(args.accountId));
			const settings = await getDriveBackupSettings(ctx.db, userId);
			if (!settings) {
				throw driveOpError('Drive backup root is not configured', 'SETUP_REQUIRED');
			}
			if (settings.googleAccountRowId !== row.id) {
				throw driveOpError(
					'Publishing uses the Google account configured for Drive backup',
					'BAD_USER_INPUT'
				);
			}
			const run = await runWithDriveToken(ctx.env, userId, row.id, {}, (token) =>
				validatePublishFolder(token, folderId, settings.backupRootFolderId)
			);
			if (run.kind !== 'ok') return throwForRunFailure(run.kind, 'folder check');
			const { value: check, grantSnapshot } = run;
			requirePublishingGrant(grantSnapshot);
			if (check.rejection) {
				throw driveOpError(PUBLISH_FOLDER_REJECTIONS[check.rejection], 'BAD_USER_INPUT');
			}
			// The write carries the account, root and grant the folder was
			// checked against, so a change meanwhile saves nothing.
			try {
				await setDrivePublishFolderId(ctx.db, check.folderId, {
					userId,
					googleAccountRowId: settings.googleAccountRowId,
					backupRootFolderId: settings.backupRootFolderId,
					credentialSnapshot: grantSnapshot
				});
			} catch (error) {
				if (isGuardFailure(error, 'Drive backup configuration changed')) {
					throw driveOpError(
						'Drive backup configuration or grant changed during folder save; retry',
						'CONFLICT'
					);
				}
				throw error;
			}
			return computeDriveBackupStatus(ctx, row.id);
		}
	})
);

/**
 * Short-lived access token for one Google Picker session on the account
 * page. Cookie sessions only, so desktop and other Bearer clients never get
 * one; the refresh token is never returned.
 */
builder.mutationField('createDrivePickerToken', (t) =>
	t.string({
		args: { accountId: t.arg.id({ required: true }) },
		authScopes: { user: true },
		resolve: async (_root, args, ctx) => {
			if (ctx.request.headers.has('authorization')) {
				throw driveOpError('Folder selection needs a browser session', 'FORBIDDEN');
			}
			const row = await requirePublishingAccount(ctx, String(args.accountId));
			// The live read proves the grant, so a revoked one asks for
			// reconnect instead of failing inside Picker.
			const run = await runWithDriveToken(
				ctx.env,
				ctx.user!.id,
				row.id,
				{},
				async (token): Promise<DriveOpResult<string>> => {
					const validation = await validateDriveAccess(token);
					return validation === 'ok'
						? { kind: 'ok' as const, value: token }
						: { kind: validation };
				}
			);
			if (run.kind !== 'ok') return throwForRunFailure(run.kind, 'folder selection');
			requirePublishingGrant(run.grantSnapshot);
			return run.value;
		}
	})
);

// --- Query.discoverBackupFolders ---

class DriveListFailure extends Error {
	constructor(
		readonly kind: 'unauthorized' | 'authorization-rejected' | 'unavailable' | 'incomplete'
	) {
		super(`Drive child listing failed: ${kind}`);
	}
}

// Bounded well below 1,000: one invocation walks a Drive folder listing
// per distinct path prefix, so a large batch could otherwise exceed the
// Workers subrequest limit and never finish. Clients chunk larger
// libraries into sequential requests of at most this many paths.
const DISCOVERY_MAX_PATHS = 100;

builder.queryField('discoverBackupFolders', (t) =>
	t.field({
		type: DriveBackupDiscoveryPageRef,
		args: { paths: t.arg.stringList({ required: true }) },
		authScopes: { user: true },
		resolve: async (_root, args, ctx) => {
			const userId = ctx.user!.id;
			const paths = args.paths ?? [];
			if (paths.length > DISCOVERY_MAX_PATHS) {
				throw driveOpError(
					`Too many paths for one discovery request (max ${DISCOVERY_MAX_PATHS})`,
					'BAD_USER_INPUT'
				);
			}
			const settings = await getDriveBackupSettings(ctx.db, userId);
			if (!settings) {
				throw driveOpError('Drive backup root is not configured', 'SETUP_REQUIRED');
			}
			type DiscoveryOutcome =
				| { outcome: 'resolutions'; resolutions: BackupPathResolution[] }
				| { outcome: 'root-invalid' };
			const run = await runWithDriveToken(
				ctx.env,
				userId,
				settings.googleAccountRowId,
				{},
				async (token): Promise<DriveOpResult<DiscoveryOutcome>> => {
					// Validate the configured root live first (same check as
					// status/root selection) — a trashed/missing/non-folder
					// root must reject the configuration, never silently
					// resolve paths against a stored id.
					const rootCheck = await checkConfiguredRoot(token, settings.backupRootFolderId);
					if (rootCheck.kind !== 'ok') return { kind: rootCheck.kind };
					if (rootCheck.value.state === 'invalid') {
						return { kind: 'ok', value: { outcome: 'root-invalid' } };
					}
					try {
						const resolutions = await resolveBackupPaths(
							async (folderId): Promise<DriveFileSummary[]> => {
								const listed = await listAllDriveChildFolders(
									token,
									folderId,
									fetch
								);
								if (listed.kind === 'ok') return listed.files;
								throw new DriveListFailure(listed.kind);
							},
							settings.backupRootFolderId,
							paths
						);
						return { kind: 'ok', value: { outcome: 'resolutions', resolutions } };
					} catch (error) {
						if (error instanceof DriveListFailure) {
							return {
								kind: error.kind === 'incomplete' ? 'unavailable' : error.kind
							};
						}
						return { kind: 'unavailable' };
					}
				}
			);
			const outcome: DiscoveryOutcome =
				run.kind === 'ok' ? run.value : throwForRunFailure(run.kind, 'discovery');

			// Recheck live current settings before using ANY outcome —
			// including the ROOT_INVALID error below: a root/account change
			// landed while validation of the old root was in flight must
			// surface as CONFLICT (retry against the new configuration),
			// never as a stale instruction to choose a new root.
			const current = await getDriveBackupSettings(ctx.db, userId);
			if (
				!current ||
				current.googleAccountRowId !== settings.googleAccountRowId ||
				current.backupRootFolderId !== settings.backupRootFolderId
			) {
				throw driveOpError(
					'Drive backup configuration changed during discovery; retry',
					'CONFLICT'
				);
			}
			if (outcome.outcome === 'root-invalid') {
				throw driveOpError(
					'Configured Drive backup root is no longer available; choose a new backup root',
					'ROOT_INVALID'
				);
			}
			const resolutions = outcome.resolutions;

			const folderIds: string[] = [];
			for (const resolution of resolutions) {
				if (resolution.status === 'unique') folderIds.push(resolution.folderId);
				if (resolution.status === 'ambiguous') {
					for (const candidate of resolution.candidates)
						folderIds.push(candidate.folderId);
				}
			}
			const linkedByFolder = await findSimfileIdsByDriveSourceFolderIds(
				ctx.db,
				userId,
				folderIds
			);
			const linkedId = (folderId: string): string | null => {
				const id = linkedByFolder.get(folderId);
				return id === undefined ? null : String(id);
			};

			return {
				googleAccountRowId: settings.googleAccountRowId,
				backupRootFolderId: settings.backupRootFolderId,
				results: resolutions.map((resolution): DriveBackupDiscoveryResultInfo => {
					switch (resolution.status) {
						case 'unique':
							return {
								path: resolution.path,
								status: 'UNIQUE',
								folderId: resolution.folderId,
								folderName: resolution.folderName,
								linkedSimfileId: linkedId(resolution.folderId),
								candidates: []
							};
						case 'ambiguous':
							return {
								path: resolution.path,
								status: 'AMBIGUOUS',
								folderId: null,
								folderName: null,
								linkedSimfileId: null,
								candidates: resolution.candidates.map((candidate) => ({
									folderId: candidate.folderId,
									folderName: candidate.folderName,
									linkedSimfileId: linkedId(candidate.folderId)
								}))
							};
						case 'invalid':
							return {
								path: resolution.path,
								status: 'INVALID',
								folderId: null,
								folderName: null,
								linkedSimfileId: null,
								candidates: []
							};
						default:
							return {
								path: resolution.path,
								status: 'MISSING',
								folderId: null,
								folderName: null,
								linkedSimfileId: null,
								candidates: []
							};
					}
				})
			};
		}
	})
);

// --- Query.simfileDriveBackup ---

builder.queryField('simfileDriveBackup', (t) =>
	t.field({
		type: SimfileDriveBackupRef,
		nullable: true,
		args: { simfileId: t.arg.id({ required: true }) },
		authScopes: (_root, args) => ({ owner: { simfileId: String(args.simfileId) } }),
		unauthorizedError: (_root, _args, ctx, _info, result) =>
			ownershipError(ctx, result.failure),
		resolve: async (_root, args, ctx) => {
			const numeric = Number(args.simfileId);
			if (!Number.isSafeInteger(numeric) || numeric <= 0) {
				throw driveOpError('Invalid simfile id', 'BAD_USER_INPUT');
			}
			const userId = ctx.user!.id;
			const owned = await getOwnedSimfileDriveSource(ctx.db, numeric, userId);
			if (!owned) {
				// Distinguish missing from non-owner without leaking the folder.
				const ownerEntry = await getSimfileOwner(ctx.db, numeric);
				if (!ownerEntry) throw driveOpError('Simfile not found', 'NOT_FOUND');
				throw driveOpError('Forbidden', 'FORBIDDEN');
			}
			const folderId = owned.googleDriveSourceFolderId;
			if (!folderId) return null;

			const info = (
				status: SimfileDriveBackupStatus,
				folderName: string | null
			): SimfileDriveBackupInfo => ({
				simfileId: String(numeric),
				folderId,
				folderName,
				status
			});

			const settings = await getDriveBackupSettings(ctx.db, userId);
			if (!settings) return info('SETUP_REQUIRED', null);
			const row = await selectOwnedGoogleAccount(
				ctx.env,
				userId,
				settings.googleAccountRowId
			);
			if (!row) return info('SETUP_REQUIRED', null);

			const run = await runWithDriveToken(ctx.env, userId, row.id, {}, (token) =>
				checkSourceAncestry(token, folderId, settings.backupRootFolderId)
			);
			// Recheck live current settings before reporting readiness: a
			// root/account change landed while the ancestry walk ran must
			// not surface LINKED (or any status) for the old configuration.
			const currentSettings = await getDriveBackupSettings(ctx.db, userId);
			if (
				!currentSettings ||
				currentSettings.googleAccountRowId !== settings.googleAccountRowId ||
				currentSettings.backupRootFolderId !== settings.backupRootFolderId
			) {
				throw driveOpError(
					'Drive backup configuration changed during the status check; retry',
					'CONFLICT'
				);
			}
			if (run.kind === 'ok') {
				return info(run.value.valid ? 'LINKED' : 'STALE', run.value.folderName);
			}
			if (run.kind === 'reconnect-required') return info('RECONNECT_REQUIRED', null);
			if (run.kind === 'setup-required') return info('SETUP_REQUIRED', null);
			return info('UNAVAILABLE', null);
		}
	})
);

// --- Mutation.linkBackupFolder / unlinkBackupFolder / createLinkedDraft ---
//
// Explicit-confirmation writes only. Link/relink never overwrites silently:
// relinking an already-linked simfile to a different folder requires
// `replace: true`, and a folder already held by another owned simfile is a
// structured CONFLICT (existingSimfileId only ever names an owned row).
// Unlink clears the source column only. The draft forces unpublished with
// null download/preview/archive URLs and attaches the source in the initial
// insert — no R2 or inventory writes anywhere on these paths.

type SourceConflictExtensions = { code: 'CONFLICT'; existingSimfileId?: string };

/** Structured CONFLICT for the partial-unique (user, source) collision. */
const sourceConflictError = (message: string, existingSimfileId?: string): GraphQLError => {
	const extensions: SourceConflictExtensions = { code: 'CONFLICT' };
	if (existingSimfileId) extensions.existingSimfileId = existingSimfileId;
	return new GraphQLError(message, { extensions });
};

/** True when an error (including wrapped causes) is the backup-source unique violation. */
const isDriveSourceUniqueViolation = (error: unknown): boolean => {
	const seen = new Set<unknown>();
	let current: unknown = error;
	while (current instanceof Error && !seen.has(current)) {
		seen.add(current);
		if (
			current.message.includes('idx_simfiles_user_drive_source') ||
			/UNIQUE constraint failed:.*google_drive_source_folder_id/i.test(current.message)
		) {
			return true;
		}
		current = current.cause;
	}
	return false;
};

const requireOwnedSimfileSource = async (
	ctx: Ctx,
	numeric: number,
	userId: string
): Promise<{ simfileId: number; googleDriveSourceFolderId: string | null }> => {
	const owned = await getOwnedSimfileDriveSource(ctx.db, numeric, userId);
	if (owned) return owned;
	// Distinguish missing from non-owner without leaking anything.
	const ownerEntry = await getSimfileOwner(ctx.db, numeric);
	if (!ownerEntry) throw driveOpError('Simfile not found', 'NOT_FOUND');
	throw driveOpError('Forbidden', 'FORBIDDEN');
};

/**
 * Validates a candidate source folder against the CURRENT settings: the
 * folder and every ancestor up to the configured root must be readable,
 * untrashed folders under the selected account. Settings are rechecked
 * after the live walk so a mid-flight root/account change surfaces as
 * CONFLICT instead of being acted on.
 */
const isGuardFailure = (error: unknown, fragment: string): boolean =>
	error instanceof Error && error.message.includes(fragment);

const validateLinkedSourceFolder = async (
	ctx: Ctx,
	userId: string,
	sourceFolderId: string
): Promise<{
	folderName: string | null;
	settingsGuard: DriveBackupSettingsGuard;
	grantSnapshot: GoogleAccountRow;
}> => {
	const settings = await getDriveBackupSettings(ctx.db, userId);
	if (!settings) {
		throw driveOpError('Drive backup root is not configured', 'SETUP_REQUIRED');
	}
	const row = await selectOwnedGoogleAccount(ctx.env, userId, settings.googleAccountRowId);
	if (!row) {
		throw driveOpError('Drive backup account is not connected', 'SETUP_REQUIRED');
	}
	const run = await runWithDriveToken(ctx.env, userId, row.id, {}, (token) =>
		checkSourceAncestry(token, sourceFolderId, settings.backupRootFolderId)
	);
	const current = await getDriveBackupSettings(ctx.db, userId);
	if (
		!current ||
		current.googleAccountRowId !== settings.googleAccountRowId ||
		current.backupRootFolderId !== settings.backupRootFolderId
	) {
		throw driveOpError(
			'Drive backup configuration changed during validation; retry',
			'CONFLICT'
		);
	}
	const validated = run.kind === 'ok' ? run.value : throwForRunFailure(run.kind, 'validation');
	const grantSnapshot =
		run.kind === 'ok' ? run.grantSnapshot : throwForRunFailure(run.kind, 'validation');
	if (!validated.valid) {
		throw driveOpError(
			'Backup folder is not available under the current Drive backup root',
			'BAD_USER_INPUT'
		);
	}
	return {
		folderName: validated.folderName,
		grantSnapshot,
		// Snapshot the write must still match (fix round 1): the conditional
		// update/insert re-checks this exact account+root at write time.
		settingsGuard: {
			userId,
			googleAccountRowId: settings.googleAccountRowId,
			backupRootFolderId: settings.backupRootFolderId,
			// The WHOLE predicate (settings identity + live credential
			// snapshot) is re-checked inside the conditional write.
			credentialSnapshot: grantSnapshot
		}
	};
};

const linkedInfo = (
	numeric: number,
	folderId: string,
	folderName: string | null
): SimfileDriveBackupInfo => ({
	simfileId: String(numeric),
	folderId,
	folderName,
	status: 'LINKED'
});

builder.mutationField('linkBackupFolder', (t) =>
	t.field({
		type: SimfileDriveBackupRef,
		args: {
			simfileId: t.arg.id({ required: true }),
			folderId: t.arg.string({ required: true }),
			replace: t.arg.boolean({ required: true })
		},
		authScopes: (_root, args) => ({ owner: { simfileId: String(args.simfileId) } }),
		resolve: async (_root, args, ctx) => {
			const numeric = Number(args.simfileId);
			if (!Number.isSafeInteger(numeric) || numeric <= 0) {
				throw driveOpError('Invalid simfile id', 'BAD_USER_INPUT');
			}
			const folderId = parseDriveFolderIdOrUrl(args.folderId);
			if (!folderId) {
				throw driveOpError(
					'Folder must be a Google Drive folder ID or Drive folder URL',
					'BAD_USER_INPUT'
				);
			}
			const userId = ctx.user!.id;
			const owned = await requireOwnedSimfileSource(ctx, numeric, userId);
			// A publication whose Workflow was lost releases the song before this write is refused.
			await reconcileDrivePublicationJob(ctx.env, numeric);
			const currentSource = owned.googleDriveSourceFolderId;

			if (currentSource !== folderId) {
				// Another owned simfile already holding this folder blocks the
				// link regardless of `replace` — replace only governs THIS
				// simfile's existing link, never stealing another record's.
				const holders = await findSimfileIdsByDriveSourceFolderIds(ctx.db, userId, [
					folderId
				]);
				const holderId = holders.get(folderId);
				if (holderId !== undefined) {
					throw sourceConflictError(
						'Backup folder is already linked to another simfile',
						String(holderId)
					);
				}
				if (currentSource && !args.replace) {
					throw sourceConflictError(
						'Simfile is already linked to a different backup folder; pass replace to relink'
					);
				}
			}

			// Idempotent same-folder link still proves current-root readiness.
			const { folderName, settingsGuard } = await validateLinkedSourceFolder(
				ctx,
				userId,
				folderId
			);

			// Conditional write (fix round 1): only lands while the source
			// still equals the value read above AND the validated settings
			// snapshot is still current — a concurrent link/unlink or
			// settings change between validation and write surfaces as
			// CONFLICT instead of silently overwriting. Same-folder
			// confirmations run it too: writing the current value back is
			// idempotent when nothing moved, and a source change during
			// validation must not return a stale LINKED.
			try {
				await setSimfileDriveSource(ctx.db, numeric, userId, folderId, {
					expectedSourceFolderId: currentSource,
					settings: settingsGuard
				});
			} catch (error) {
				if (
					isGuardFailure(error, 'Drive backup configuration changed') ||
					isGuardFailure(error, 'Drive backup grant changed')
				) {
					throw driveOpError(
						'Drive backup configuration or grant changed during link; retry',
						'CONFLICT'
					);
				}
				if (isGuardFailure(error, 'Drive backup source changed')) {
					throw sourceConflictError(
						'Simfile backup link changed during link; reload and retry'
					);
				}
				if (isGuardFailure(error, 'Simfile publication is active')) {
					throw driveOpError(
						'A Drive publication is running for this song; wait for it to finish',
						'CONFLICT'
					);
				}
				if (isDriveSourceUniqueViolation(error)) {
					// Lost a concurrent link race: name the owned holder if any.
					const holders = await findSimfileIdsByDriveSourceFolderIds(ctx.db, userId, [
						folderId
					]);
					const holderId = holders.get(folderId);
					throw sourceConflictError(
						'Backup folder is already linked to another simfile',
						holderId === undefined ? undefined : String(holderId)
					);
				}
				throw error;
			}
			return linkedInfo(numeric, folderId, folderName);
		}
	})
);

builder.mutationField('unlinkBackupFolder', (t) =>
	t.field({
		type: SimfileDriveBackupRef,
		nullable: true,
		args: { simfileId: t.arg.id({ required: true }) },
		authScopes: (_root, args) => ({ owner: { simfileId: String(args.simfileId) } }),
		unauthorizedError: (_root, _args, ctx, _info, result) =>
			ownershipError(ctx, result.failure),
		resolve: async (_root, args, ctx) => {
			const numeric = Number(args.simfileId);
			if (!Number.isSafeInteger(numeric) || numeric <= 0) {
				throw driveOpError('Invalid simfile id', 'BAD_USER_INPUT');
			}
			const userId = ctx.user!.id;
			// Ownership is the only gate: unlink must stay possible even when
			// the folder moved, was trashed, or the root/account changed.
			// Clearing the source is idempotent and touches nothing else;
			// success reads back as null (no backup linked), like the query.
			const owned = await requireOwnedSimfileSource(ctx, numeric, userId);
			// A publication whose Workflow was lost releases the song before this write is refused.
			await reconcileDrivePublicationJob(ctx.env, numeric);
			try {
				// Conditional on the source value just read: a concurrent link
				// landing between read and write is a CONFLICT, not cleared.
				await setSimfileDriveSource(ctx.db, numeric, userId, null, {
					expectedSourceFolderId: owned.googleDriveSourceFolderId
				});
			} catch (error) {
				if (isGuardFailure(error, 'Drive backup source changed')) {
					throw sourceConflictError(
						'Simfile backup link changed during unlink; reload and retry'
					);
				}
				if (isGuardFailure(error, 'Simfile publication is active')) {
					throw driveOpError(
						'A Drive publication is running for this song; wait for it to finish',
						'CONFLICT'
					);
				}
				throw error;
			}
			return null;
		}
	})
);

builder.mutationField('createLinkedDraft', (t) =>
	t.field({
		type: SimfileRef,
		args: {
			title: t.arg.string({ required: false }),
			artist: t.arg.string({ required: false }),
			bpm: t.arg.float({ required: true }),
			folderId: t.arg.string({ required: true }),
			displayId: t.arg.int({ required: false }),
			dtxFiles: t.arg({ type: [DtxFileInput], required: false }),
			publishDate: t.arg.string({ required: false }),
			downloadUrl: t.arg.string({ required: false }),
			videoPreviewUrl: t.arg.string({ required: false })
		},
		authScopes: { user: true },
		resolve: async (_root, args, ctx) => {
			const folderId = parseDriveFolderIdOrUrl(args.folderId);
			if (!folderId) {
				throw driveOpError(
					'Folder must be a Google Drive folder ID or Drive folder URL',
					'BAD_USER_INPUT'
				);
			}
			if (!Number.isFinite(args.bpm)) {
				throw driveOpError('Invalid bpm', 'BAD_USER_INPUT');
			}
			// The same checks updateSimfile applies, before any Drive read.
			if (args.publishDate != null) assertValidPublishDate(args.publishDate);
			const downloadUrl = submittedDownloadUrl(
				args.downloadUrl,
				ctx.env.PUBLIC_SIMFILE_BUCKET_URL
			);
			const userId = ctx.user!.id;
			const { settingsGuard } = await validateLinkedSourceFolder(ctx, userId, folderId);
			let created: Awaited<ReturnType<typeof createSimfileWithDtx>>;
			try {
				created = await createSimfileWithDtx(ctx.db, {
					userId,
					title: args.title ?? '',
					artist: args.artist ?? '',
					bpm: args.bpm,
					// Never published. Preview uploads are not part of creation.
					isPublished: false,
					displayId: args.displayId ?? null,
					downloadUrl,
					previewUrl: null,
					videoPreviewUrl: args.videoPreviewUrl ?? null,
					publishDate: args.publishDate ?? undefined,
					// Fix round 1: the initial insert only lands while the
					// validated settings snapshot is still current.
					driveBackupSettingsGuard: settingsGuard,
					googleDriveSourceFolderId: folderId,
					dtxFiles: (args.dtxFiles ?? []).map((f) => ({
						label: f.label,
						level: f.level,
						fileName: f.fileName
					}))
				});
			} catch (error) {
				if (
					isGuardFailure(error, 'Drive backup configuration changed') ||
					isGuardFailure(error, 'Drive backup grant changed')
				) {
					throw driveOpError(
						'Drive backup configuration or grant changed during draft creation; retry',
						'CONFLICT'
					);
				}
				if (isDriveSourceUniqueViolation(error)) {
					// A rolled-back draft (or a pre-existing holder) is never
					// reported as success; the caller reloads/discovers and
					// retries. Chart-count heuristics are never used.
					const holders = await findSimfileIdsByDriveSourceFolderIds(ctx.db, userId, [
						folderId
					]);
					const holderId = holders.get(folderId);
					throw sourceConflictError(
						'Backup folder is already linked to another simfile',
						holderId === undefined ? undefined : String(holderId)
					);
				}
				throw error;
			}

			ctx.inventoryLoader.clear(created.simfile.id);
			ctx.inventoryExistenceLoader.clear(created.simfile.id);
			ctx.chartLoader.clear(created.simfile.id);
			// Never carry the private backup source into the general projection.
			const { googleDriveSourceFolderId: omittedSource, ...general } = created.simfile;
			void omittedSource;
			return { ...general, dtxFiles: created.dtxFiles };
		}
	})
);
