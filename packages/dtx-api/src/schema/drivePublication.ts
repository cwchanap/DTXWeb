import { GraphQLError } from 'graphql';
import { builder } from './builder';
import { filterDownloadUrl } from './simfile';
import { isPublishingAllowed, selectOwnedGoogleAccount } from '../auth/driveToken';
import {
	DRIVE_PUBLICATION_ERROR_PATH_LIMIT,
	decodeDrivePublicationErrorPaths,
	getDriveBackupSettings,
	getDrivePublication,
	getOwnedSimfilePublishState,
	type DrivePublicationRow,
	type OwnedSimfilePublishState
} from '../db/queries';
import { DRIVE_PUBLICATION_STATUSES } from '../db/schema';
import {
	reconcileDrivePublicationJob,
	startDriveZipPublication,
	type StartDriveZipPublicationResult,
	type StoredDrivePublicationErrorCode
} from '../services/drivePublication';
import type { Ctx } from '../context';

/**
 * Owner-only Drive ZIP publication (HPA-1046). The owner always comes from the
 * authenticated request, never from an argument. The status is the song's
 * latest publication row: no token, session URI or Drive response is exposed.
 */

// --- enums ---

export const DrivePublicationStatusEnum = builder.enumType('DrivePublicationStatus', {
	values: DRIVE_PUBLICATION_STATUSES
});
type DrivePublicationStatusValue = (typeof DRIVE_PUBLICATION_STATUSES)[number];

/**
 * Every failure code a publication row can store. The record is checked against
 * the service's type, so a new code fails to compile until it is listed here.
 * JOB_NOT_ACTIVE is internal to the Workflow and is never stored. The six container
 * codes the job remaps first (SOURCE_NOT_FOUND, SOURCE_SIZE_MISMATCH, SOURCE_MD5_MISMATCH,
 * DRIVE_ACCESS_DENIED, DRIVE_NOT_FOUND, DRIVE_UNAUTHORIZED) are never stored either.
 */
const STORED_ERROR_CODES = {
	INVALID_REQUEST: true,
	ARCHIVE_NOT_FOUND: true,
	DEADLINE_EXCEEDED: true,
	DRIVE_CONFLICT: true,
	TOO_MANY_FILES: true,
	SOURCE_TOO_LARGE: true,
	ARCHIVE_MISMATCH: true,
	DRIVE_STORAGE_QUOTA_EXCEEDED: true,
	DRIVE_REQUEST_REJECTED: true,
	DRIVE_UNAVAILABLE: true,
	UPLOAD_INTERRUPTED: true,
	INTERNAL_ERROR: true,
	UNSAFE_PATH: true,
	DUPLICATE_PATH: true,
	CHART_TEXT_TOO_LARGE: true,
	CHART_ENCODING_UNSUPPORTED: true,
	INVALID_REFERENCE: true,
	NO_CHART_FILES: true,
	CATALOG_MISMATCH: true,
	SETUP_REQUIRED: true,
	PERMISSION_REQUIRED: true,
	RECONNECT_REQUIRED: true,
	DESTINATION_INVALID: true,
	SOURCE_CHANGED: true,
	TARGET_CHANGED: true,
	JOB_LOST: true,
	WORKFLOW_UNAVAILABLE: true,
	CONTAINER_UNAVAILABLE: true,
	ARCHIVE_NOT_AUTHORIZED: true,
	ARCHIVE_OUTSIDE_DESTINATION: true,
	ARCHIVE_NOT_ZIP: true,
	ARCHIVE_GONE: true,
	ARCHIVE_NOT_PUBLIC: true,
	ARCHIVE_CONFLICT: true
} satisfies Record<StoredDrivePublicationErrorCode, true>;
type StoredErrorCode = keyof typeof STORED_ERROR_CODES;
const STORED_ERROR_CODE_VALUES = Object.keys(STORED_ERROR_CODES) as StoredErrorCode[];

export const DrivePublicationErrorCodeEnum = builder.enumType('DrivePublicationErrorCode', {
	values: STORED_ERROR_CODE_VALUES
});

export const DrivePublishArchiveEnum = builder.enumType('DrivePublishArchive', {
	values: ['CREATE_NEW', 'REPLACE_LINKED'] as const
});

// --- object types ---

type SimfilePublicationInfo = {
	status: DrivePublicationStatusValue | null;
	errorCode: StoredErrorCode | null;
	errorPaths: string[];
	errorPathCount: number;
	publishedAt: string | null;
	/** Setup is complete and no job holds the song. Reads no Drive state. */
	canPublish: boolean;
	/** The archive the owner must authorize. Set only when the job stopped with ARCHIVE_NOT_AUTHORIZED. */
	archiveFileId: string | null;
	/** A bound archive is updated in place. */
	isRepublish: boolean;
};

const SimfilePublicationRef = builder
	.objectRef<SimfilePublicationInfo>('SimfilePublication')
	.implement({
		fields: (t) => ({
			status: t.field({
				type: DrivePublicationStatusEnum,
				nullable: true,
				resolve: (publication) => publication.status
			}),
			errorCode: t.field({
				type: DrivePublicationErrorCodeEnum,
				nullable: true,
				resolve: (publication) => publication.errorCode
			}),
			errorPaths: t.stringList({ resolve: (publication) => publication.errorPaths }),
			errorPathCount: t.exposeInt('errorPathCount'),
			publishedAt: t.string({
				nullable: true,
				resolve: (publication) => publication.publishedAt
			}),
			archiveFileId: t.string({
				nullable: true,
				resolve: (publication) => publication.archiveFileId
			}),
			canPublish: t.exposeBoolean('canPublish'),
			isRepublish: t.exposeBoolean('isRepublish')
		})
	});

// --- helpers ---

const simfileIdOf = (id: string): number => {
	const numeric = Number(id);
	if (!Number.isSafeInteger(numeric) || numeric <= 0) {
		throw new GraphQLError('Invalid simfile id', { extensions: { code: 'BAD_USER_INPUT' } });
	}
	return numeric;
};

const storedErrorCodeOf = (code: string | null): StoredErrorCode | null => {
	if (code === null) return null;
	// A code this build does not know is shown as an internal error, not hidden.
	return (STORED_ERROR_CODE_VALUES as string[]).includes(code)
		? (code as StoredErrorCode)
		: 'INTERNAL_ERROR';
};

const ACTIVE_STATUSES: ReadonlySet<string> = new Set(['PREPARING', 'UPLOADING']);

/** The setup a start checks, plus no active job. Reads D1 only. */
const canStartPublication = async (
	ctx: Ctx,
	userId: string,
	state: OwnedSimfilePublishState,
	row: DrivePublicationRow | null
): Promise<boolean> => {
	if (row && ACTIVE_STATUSES.has(row.status)) return false;
	if (state.googleDriveSourceFolderId === null) return false;
	const settings = await getDriveBackupSettings(ctx.db, userId);
	if (!settings || settings.publishFolderId === null) return false;
	const grant = await selectOwnedGoogleAccount(ctx.env, userId, settings.googleAccountRowId);
	return grant !== null && isPublishingAllowed(grant);
};

/** The song's publication, or null when the song does not exist for this owner. */
const publicationOf = async (
	ctx: Ctx,
	userId: string,
	simfileId: number
): Promise<SimfilePublicationInfo | null> => {
	const state = await getOwnedSimfilePublishState(ctx.db, simfileId, userId);
	if (!state) return null;
	const row = await getDrivePublication(ctx.db, simfileId);
	const errors = decodeDrivePublicationErrorPaths(row?.errorPaths ?? null);
	const errorCode = storedErrorCodeOf(row?.errorCode ?? null);
	return {
		status: row?.status ?? null,
		errorCode,
		errorPaths: errors.paths.slice(0, DRIVE_PUBLICATION_ERROR_PATH_LIMIT),
		errorPathCount: errors.count,
		publishedAt: row?.publishedAt ?? null,
		// Only the owner's failed job names the archive, and only while the song still has the link
		// and archive that job targeted, so the account page never authorizes a stale one.
		archiveFileId:
			errorCode === 'ARCHIVE_NOT_AUTHORIZED' &&
			row?.previousDownloadUrl === state.downloadUrl &&
			row?.previousDriveFileId === state.googleDriveFileId
				? (row?.archiveFileId ?? null)
				: null,
		canPublish: await canStartPublication(ctx, userId, state, row),
		isRepublish: state.googleDriveFileId !== null
	};
};

/** Refusals that create no job. Each one is a GraphQL error with a stable code. */
type Refusal = Exclude<StartDriveZipPublicationResult['kind'], 'started' | 'failed'>;

const REFUSALS: Record<Refusal, { code: string; message: string }> = {
	'not-found': { code: 'NOT_FOUND', message: 'Simfile not found' },
	conflict: { code: 'CONFLICT', message: 'A Drive publication is already running for this song' },
	'target-changed': {
		code: 'TARGET_CHANGED',
		message: 'The download link changed since it was shown; reload and try again'
	},
	'setup-required': {
		code: 'SETUP_REQUIRED',
		message: 'Publishing needs the Drive backup linked and a public publish folder chosen'
	},
	'permission-required': {
		code: 'PERMISSION_REQUIRED',
		message: 'Google Drive publishing permission is needed'
	},
	'archive-choice-required': {
		code: 'ARCHIVE_CHOICE_REQUIRED',
		message: 'Choose whether to replace the linked ZIP or create a new one'
	},
	'archive-link-invalid': {
		code: 'BAD_USER_INPUT',
		message: 'Replacing a linked archive needs a Google Drive ZIP link'
	}
};

const refused = (kind: Refusal): GraphQLError => {
	const { code, message } = REFUSALS[kind];
	return new GraphQLError(message, { extensions: { code } });
};

// --- Mutation.publishSimfile ---

builder.mutationField('publishSimfile', (t) =>
	t.field({
		type: SimfilePublicationRef,
		args: {
			id: t.arg.id({ required: true }),
			// Required but nullable: the owner must send the link that was shown, or null.
			// GraphQL cannot require a nullable argument, so the resolver refuses an omitted one.
			expectedDownloadUrl: t.arg.string({ required: false }),
			archive: t.arg({ type: DrivePublishArchiveEnum, required: false })
		},
		authScopes: (_root, args) => ({ owner: { simfileId: String(args.id) } }),
		resolve: async (_root, args, ctx) => {
			const simfileId = simfileIdOf(args.id);
			if (args.expectedDownloadUrl === undefined) {
				throw new GraphQLError(
					'expectedDownloadUrl is required; send null when the song has no download link',
					{ extensions: { code: 'BAD_USER_INPUT' } }
				);
			}
			const userId = ctx.user!.id;
			const state = await getOwnedSimfilePublishState(ctx.db, simfileId, userId);
			if (!state) throw refused('not-found');
			// The owner approves the link the app shows, which is the stored value through the
			// same filter the reads use. The job receives the raw stored value, so a stored R2
			// URL that is hidden from the owner still matches its own check.
			const shown = filterDownloadUrl(state.downloadUrl, ctx.env.PUBLIC_SIMFILE_BUCKET_URL);
			if (args.expectedDownloadUrl !== shown) throw refused('target-changed');

			const result = await startDriveZipPublication(ctx.env, {
				userId,
				simfileId,
				expectedDownloadUrl: state.downloadUrl,
				archive: args.archive ?? null
			});
			// A Workflow that could not be created is recorded as FAILED, so it is returned as a status.
			if (result.kind !== 'started' && result.kind !== 'failed') throw refused(result.kind);
			const publication = await publicationOf(ctx, userId, simfileId);
			if (!publication) throw refused('not-found');
			return publication;
		}
	})
);

// --- Query.simfilePublication ---

builder.queryField('simfilePublication', (t) =>
	t.field({
		type: SimfilePublicationRef,
		nullable: true,
		args: { id: t.arg.id({ required: true }) },
		authScopes: (_root, args) => ({ owner: { simfileId: String(args.id) } }),
		resolve: async (_root, args, ctx) => {
			const simfileId = simfileIdOf(args.id);
			// A job whose Workflow was lost is released before the answer, so polling never shows it as running.
			await reconcileDrivePublicationJob(ctx.env, simfileId);
			return publicationOf(ctx, ctx.user!.id, simfileId);
		}
	})
);
