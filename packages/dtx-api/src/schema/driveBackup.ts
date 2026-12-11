import { GraphQLError } from 'graphql';
import {
	findSimfileIdsByDriveSourceFolderIds,
	getDriveBackupSettings,
	getOwnedSimfileDriveSource,
	getSimfileOwner,
	upsertDriveBackupSettings,
	type DriveBackupSettingsRow
} from '../db/queries';
import {
	hasDriveReadonlyScope,
	probeDriveGrant,
	runWithDriveToken,
	selectOwnedGoogleAccount,
	type DriveOpResult
} from '../auth/driveToken';
import {
	getDriveFolder,
	isDriveFolder,
	listAllDriveChildFolders,
	parseDriveFolderIdOrUrl,
	resolveBackupPaths,
	type BackupPathResolution,
	type DriveFileSummary,
	type DriveFolderSummary
} from '../services/driveBackup';
import { builder } from './builder';
import type { Ctx } from '../context';

/**
 * Owner-only HPA-1191 Drive backup operations (Task 1): grant/root status,
 * root selection, read-only folder discovery, and per-simfile backup
 * status. The owner always comes from the authenticated session — never
 * from an argument. No operation here writes to Drive, and discovery
 * never writes anywhere. The private source folder id is exposed only
 * through these dedicated operations, never on the general Simfile type.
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

// --- helpers ---

const nonEmpty = (value: string | undefined | null): string | null =>
	typeof value === 'string' && value.length > 0 ? value : null;

const driveOpError = (message: string, code: string): GraphQLError =>
	new GraphQLError(message, { extensions: { code } });

/** Proves a folder is list-readable; an incomplete first page still proves readability. */
const folderIsReadable = async (accessToken: string, folderId: string) => {
	const listed = await listAllDriveChildFolders(accessToken, folderId, fetch, 1);
	if (listed.kind === 'ok' || listed.kind === 'incomplete') return { kind: 'ok' as const };
	return { kind: listed.kind };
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
			backupRootFolderName: null
		};
	}
	const base = {
		hasGoogleAccount: true,
		hasDriveReadonlyScope: hasDriveReadonlyScope(row.scope),
		hasRefreshToken: Boolean(row.refreshToken),
		googleAccountRowId: row.id
	};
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
			backupRootFolderName: null
		};
	}

	const run = await runWithDriveToken(ctx.env, userId, row.id, {}, (token) =>
		checkConfiguredRoot(token, configured.backupRootFolderId)
	);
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
			backupRootFolderName: null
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
					backupRootFolderName: null
				} satisfies DriveBackupStatusInfo;
			}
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
			const failure = (status: DriveBackupStatusValue): DriveBackupStatusInfo => ({
				status,
				hasGoogleAccount: true,
				hasDriveReadonlyScope: hasDriveReadonlyScope(rowAtStart.scope),
				hasRefreshToken: Boolean(rowAtStart.refreshToken),
				hasUsableAccessToken: false,
				googleAccountRowId: rowAtStart.id,
				backupRootFolderId: null,
				backupRootFolderName: null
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

			// Recheck the selected account is still the owner's row before
			// the single atomic settings write.
			const freshRow = await selectOwnedGoogleAccount(
				ctx.env,
				userId,
				String(args.accountId)
			);
			if (!freshRow || freshRow.id !== rowAtStart.id) {
				return failure('SETUP_REQUIRED');
			}
			const saved = await upsertDriveBackupSettings(ctx.db, {
				userId,
				googleAccountRowId: freshRow.id,
				backupRootFolderId: run.value.folderId
			});
			return {
				status: 'READY' as DriveBackupStatusValue,
				hasGoogleAccount: true,
				hasDriveReadonlyScope: true,
				hasRefreshToken: true,
				hasUsableAccessToken: true,
				googleAccountRowId: saved.googleAccountRowId,
				backupRootFolderId: saved.backupRootFolderId,
				backupRootFolderName: run.value.folderName
			} satisfies DriveBackupStatusInfo;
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

const DISCOVERY_MAX_PATHS = 1000;

builder.queryField('discoverBackupFolders', (t) =>
	t.field({
		type: [DriveBackupDiscoveryResultRef],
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

			return resolutions.map((resolution): DriveBackupDiscoveryResultInfo => {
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
			});
		}
	})
);

// --- Query.simfileDriveBackup ---

/**
 * Live ancestry check for a persisted source folder: the folder itself and
 * every ancestor up to (and including) the configured root must be
 * readable, untrashed folders. A folder that moved out of the root, was
 * trashed, or no longer resolves is invalid (STALE), never linked.
 */
const checkSourceAncestry = async (
	accessToken: string,
	sourceFolderId: string,
	rootFolderId: string
): Promise<DriveOpResult<{ valid: boolean; folderName: string | null }>> => {
	const first = await getDriveFolder(accessToken, sourceFolderId);
	if (first.kind === 'not-found')
		return { kind: 'ok', value: { valid: false, folderName: null } };
	if (first.kind !== 'ok') return { kind: first.kind };
	const folderName = nonEmpty(first.folder.name);
	if (!isDriveFolder(first.folder)) {
		return { kind: 'ok', value: { valid: false, folderName } };
	}
	if (first.folder.id === rootFolderId) {
		return { kind: 'ok', value: { valid: true, folderName } };
	}
	const atRoot = async (): Promise<
		DriveOpResult<{ valid: boolean; folderName: string | null }>
	> => {
		const root = await getDriveFolder(accessToken, rootFolderId);
		if (root.kind === 'not-found') return { kind: 'ok', value: { valid: false, folderName } };
		if (root.kind !== 'ok') return { kind: root.kind };
		return { kind: 'ok', value: { valid: isDriveFolder(root.folder), folderName } };
	};
	const visited = new Set<string>([first.folder.id]);
	let current: DriveFolderSummary = first.folder;
	for (;;) {
		const parents = current.parents ?? [];
		if (parents.length === 0) return { kind: 'ok', value: { valid: false, folderName } };
		const parentId = parents[0];
		if (parentId === rootFolderId) return atRoot();
		if (visited.has(parentId)) return { kind: 'ok', value: { valid: false, folderName } };
		visited.add(parentId);
		const parent = await getDriveFolder(accessToken, parentId);
		if (parent.kind === 'not-found') return { kind: 'ok', value: { valid: false, folderName } };
		if (parent.kind !== 'ok') return { kind: parent.kind };
		if (!isDriveFolder(parent.folder)) {
			return { kind: 'ok', value: { valid: false, folderName } };
		}
		current = parent.folder;
	}
};

builder.queryField('simfileDriveBackup', (t) =>
	t.field({
		type: SimfileDriveBackupRef,
		nullable: true,
		args: { simfileId: t.arg.id({ required: true }) },
		authScopes: (_root, args) => ({ owner: { simfileId: String(args.simfileId) } }),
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
