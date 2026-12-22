import type { D1Database } from '@cloudflare/workers-types';
import { drizzle, type DrizzleD1Database } from 'drizzle-orm/d1';
import type { SQLiteColumn, SQLiteUpdateSetSource } from 'drizzle-orm/sqlite-core';
import {
	type SQL,
	and,
	asc,
	countDistinct,
	count as countRows,
	desc,
	eq,
	inArray,
	isNull,
	max,
	not,
	or,
	sql
} from 'drizzle-orm';
import { escapeLikePattern } from '../lib/escapeLikePattern';
import { account as authAccount } from '../auth/schema';
import type { GoogleAccountRow } from '../auth/driveToken';
import {
	chartScores,
	driveBackupSettings,
	drivePublications,
	dtxFiles,
	scores,
	simfileObjects,
	simfiles,
	userProfiles
} from './schema';

const drizzleSchema = {
	simfiles,
	dtxFiles,
	userProfiles,
	chartScores,
	scores,
	simfileObjects,
	driveBackupSettings,
	drivePublications
};

export const createDrizzleDb = (db: D1Database): DrizzleD1Database<typeof drizzleSchema> =>
	drizzle(db, { schema: drizzleSchema });

// Row shapes come from the Drizzle schema instead of hand-maintained copies.
export type SimfileRow = typeof simfiles.$inferSelect;
export type DtxFileRow = typeof dtxFiles.$inferSelect;
export type UserProfileRow = typeof userProfiles.$inferSelect;
export type ChartScoreRow = typeof chartScores.$inferSelect;
export type ScoreRow = typeof scores.$inferSelect;
export type SimfileObjectRow = typeof simfileObjects.$inferSelect;
export type DriveBackupSettingsRow = typeof driveBackupSettings.$inferSelect;

type DtxFileSummary = Pick<DtxFileRow, 'id' | 'level' | 'label' | 'r2Key'>;

/** Simfile with its chart rows. Published projections intentionally omit the
 * owner-only columns (userId/googleDriveFileId). The private backup source
 * folder id (googleDriveSourceFolderId) is omitted entirely here — it is
 * exposed only through the dedicated owner-only Drive backup operations. */
export type SimfileWithDtxFiles = Omit<
	SimfileRow,
	'userId' | 'googleDriveFileId' | 'googleDriveSourceFolderId'
> & {
	userId?: string;
	googleDriveFileId?: string | null;
	dtxFiles: DtxFileSummary[];
};

/** Strips the private backup source from a full simfile row before it
 * crosses into a general catalog projection. */
const withoutDriveSource = (row: SimfileRow): Omit<SimfileRow, 'googleDriveSourceFolderId'> => {
	const { googleDriveSourceFolderId: omitted, ...rest } = row;
	void omitted;
	return rest;
};

/** Snapshot of the owner's Drive backup settings a link/draft validated
 * against. Guarded writes only proceed while this exact account+root pair
 * is still the current settings row (fix round 1: closing the
 * validation→write window where settings could change underneath). */
export type DriveBackupSettingsGuard = {
	userId: string;
	googleAccountRowId: string;
	backupRootFolderId: string;
	/**
	 * Full credential state the live token was bound to. When present, the
	 * guarded write re-checks it in the SAME statement (EXISTS on the auth
	 * account row), so a reset/reconnect that lands between live validation
	 * and the write fails the write instead of persisting under a
	 * superseded grant.
	 */
	credentialSnapshot?: GoogleAccountRow;
};

/** `column IS value`, or `column IS NULL` for a null snapshot field. */
const eqOrNullColumn = (column: SQLiteColumn, value: unknown): SQL =>
	value === null || value === undefined ? isNull(column) : eq(column, value as never);

/** Account-row predicate matching the exact credential snapshot. */
const credentialSnapshotCondition = (snapshot: GoogleAccountRow): SQL => {
	const condition = and(
		eq(authAccount.id, snapshot.id),
		eq(authAccount.userId, snapshot.userId),
		eqOrNullColumn(authAccount.scope, snapshot.scope),
		eqOrNullColumn(authAccount.accessToken, snapshot.accessToken),
		eqOrNullColumn(authAccount.refreshToken, snapshot.refreshToken),
		eqOrNullColumn(authAccount.idToken, snapshot.idToken),
		eqOrNullColumn(authAccount.accessTokenExpiresAt, snapshot.accessTokenExpiresAt),
		eqOrNullColumn(authAccount.refreshTokenExpiresAt, snapshot.refreshTokenExpiresAt),
		eqOrNullColumn(authAccount.updatedAt, snapshot.updatedAt)
	);
	return condition ?? sql`0 = 1`;
};

/** EXISTS predicate for embedding the credential snapshot in writes. */
const credentialSnapshotExists = (snapshot: GoogleAccountRow): SQL =>
	sql`EXISTS (SELECT 1 FROM ${authAccount} WHERE ${credentialSnapshotCondition(snapshot)})`;

/** Statuses that hold a song's publication lock (HPA-1046). */
const ACTIVE_PUBLICATION_STATUSES = ['PREPARING', 'UPLOADING'] as const;

/** EXISTS predicate: the song has a publication job that still holds the lock. */
const activePublicationExists = (simfileId: number): SQL =>
	sql`EXISTS (SELECT 1 FROM ${drivePublications} WHERE ${drivePublications.simfileId} = ${simfileId} AND ${inArray(drivePublications.status, ACTIVE_PUBLICATION_STATUSES)})`;

/** Narrow create payload. The Google Drive ownership columns are never set here: the
 * archive ID and public link are written only by the publication bind
 * (bindDrivePublication), and the backup source only by the dedicated draft/link
 * operations via the optional field below. The general createSimfile mutation
 * never sets either one. */
export type SimfileInsert = Omit<
	typeof simfiles.$inferInsert,
	| 'id'
	| 'googleDriveFileId'
	| 'googleDriveSourceFolderId'
	| 'isPublished'
	| 'createdAt'
	| 'updatedAt'
	| 'r2PreviewKey'
> & {
	isPublished?: boolean;
	googleDriveSourceFolderId?: string | null;
	/** When set (dedicated draft path only), the insert is guarded by this
	 * settings snapshot via INSERT ... SELECT ... WHERE settings match. */
	driveBackupSettingsGuard?: DriveBackupSettingsGuard;
};

export type SimfileUpdate = Partial<
	Omit<
		typeof simfiles.$inferInsert,
		| 'id'
		| 'userId'
		| 'googleDriveFileId'
		| 'googleDriveSourceFolderId'
		| 'isPublished'
		| 'createdAt'
		| 'updatedAt'
		| 'r2PreviewKey'
	>
> & { isPublished?: boolean };

export type DtxFileInsert = Pick<
	typeof dtxFiles.$inferInsert,
	'label' | 'level' | 'simfileId' | 'r2Key'
>;

export type UserProfileInsert = Pick<typeof userProfiles.$inferInsert, 'userId' | 'username'>;

export type ScoreInsert = Omit<
	typeof scores.$inferInsert,
	'id' | 'chartScoreId' | 'isBest' | 'cleared' | 'createdAt'
> & { isBest: boolean; cleared?: boolean | null };

// ---------------------------------------------------------------------------
// Simfiles
// ---------------------------------------------------------------------------

export const getSimfile = async (
	db: D1Database,
	id: number
): Promise<SimfileWithDtxFiles | null> => {
	const orm = createDrizzleDb(db);
	const [row] = await orm.select().from(simfiles).where(eq(simfiles.id, id)).limit(1);
	if (!row) return null;

	// Ascending row id keeps chart order deterministic. Same-label SET.def
	// pairing sorts by level in the one-time legacy backfill rather than relying on this
	// insertion order matching slot order.
	const dtx = await orm
		.select({
			id: dtxFiles.id,
			level: dtxFiles.level,
			label: dtxFiles.label,
			r2Key: dtxFiles.r2Key
		})
		.from(dtxFiles)
		.where(eq(dtxFiles.simfileId, id))
		.orderBy(asc(dtxFiles.id));

	return { ...withoutDriveSource(row), dtxFiles: dtx };
};

export const getSimfileOwner = async (
	db: D1Database,
	id: number
): Promise<{ userId: string; isPublished: 0 | 1 } | null> => {
	const orm = createDrizzleDb(db);
	const [owner] = await orm
		.select({
			userId: simfiles.userId,
			isPublished: simfiles.isPublished
		})
		.from(simfiles)
		.where(eq(simfiles.id, id))
		.limit(1);

	return owner ?? null;
};

/**
 * Resolves visibility for many chart IDs in a single D1 query (chunked at 100
 * IDs per D1 parameter limit) so uploadScores does not issue one round-trip
 * per chart. Returns a map keyed by chart id; IDs not found in the DB are
 * absent from the map.
 */
export const getChartVisibilityBatch = async (
	db: D1Database,
	chartIds: number[]
): Promise<Map<number, { userId: string; isPublished: 0 | 1 }>> => {
	const result = new Map<number, { userId: string; isPublished: 0 | 1 }>();
	const uniqueIds = [...new Set(chartIds)];
	if (uniqueIds.length === 0) return result;
	const orm = createDrizzleDb(db);
	const CHUNK_SIZE = 100;
	for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
		const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
		const rows = await orm
			.select({
				chartId: dtxFiles.id,
				userId: simfiles.userId,
				isPublished: simfiles.isPublished
			})
			.from(dtxFiles)
			.innerJoin(simfiles, eq(simfiles.id, dtxFiles.simfileId))
			.where(inArray(dtxFiles.id, chunk));
		for (const row of rows) {
			result.set(row.chartId, { userId: row.userId, isPublished: row.isPublished });
		}
	}
	return result;
};

export interface ListSimfilesOptions {
	userId?: string;
	publishedOnly?: boolean;
	search?: string;
	page?: number;
	pageSize?: number;
}

export const listSimfiles = async (
	db: D1Database,
	opts: ListSimfilesOptions
): Promise<{ data: SimfileWithDtxFiles[]; count: number }> => {
	const orm = createDrizzleDb(db);
	const conditions: SQL[] = [];

	if (opts.userId) {
		conditions.push(eq(simfiles.userId, opts.userId));
	}
	if (opts.publishedOnly) {
		conditions.push(eq(simfiles.isPublished, 1));
	}
	if (opts.search) {
		const pattern = `%${escapeLikePattern(opts.search)}%`;
		conditions.push(
			sql`(${simfiles.title} LIKE ${pattern} ESCAPE '\\' OR ${simfiles.artist} LIKE ${pattern} ESCAPE '\\')`
		);
	}

	const pageRaw = opts.page ?? 1;
	const pageSizeRaw = opts.pageSize ?? 20;
	const page = Number.isFinite(pageRaw) ? Math.max(1, Math.trunc(pageRaw)) : 1;
	const pageSize = Number.isFinite(pageSizeRaw)
		? Math.min(100, Math.max(1, Math.trunc(pageSizeRaw)))
		: 20;
	const offset = (page - 1) * pageSize;
	const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

	const [countRow] = await orm.select({ cnt: countRows() }).from(simfiles).where(whereClause);
	if (countRow === undefined) {
		return { data: [], count: 0 };
	}
	const count = Number(countRow.cnt);

	// Published list results intentionally omit the owner-only columns.
	const baseFields = {
		id: simfiles.id,
		title: simfiles.title,
		artist: simfiles.artist,
		bpm: simfiles.bpm,
		isPublished: simfiles.isPublished,
		displayId: simfiles.displayId,
		downloadUrl: simfiles.downloadUrl,
		previewUrl: simfiles.previewUrl,
		r2PreviewKey: simfiles.r2PreviewKey,
		videoPreviewUrl: simfiles.videoPreviewUrl,
		publishDate: simfiles.publishDate,
		createdAt: simfiles.createdAt,
		updatedAt: simfiles.updatedAt
	};
	const selectFields = opts.publishedOnly
		? baseFields
		: {
				...baseFields,
				userId: simfiles.userId,
				googleDriveFileId: simfiles.googleDriveFileId
			};
	const rows = await orm
		.select(selectFields)
		.from(simfiles)
		.where(whereClause)
		.orderBy(desc(simfiles.publishDate))
		.limit(pageSize)
		.offset(offset);

	if (rows.length === 0) {
		return { data: [], count };
	}

	const ids = rows.map((r) => r.id);
	// Read-order guarantee within each simfile: chart rows arrive in ascending
	// id order, matching getSimfile.
	const dtxRows = await orm
		.select({
			simfileId: dtxFiles.simfileId,
			id: dtxFiles.id,
			level: dtxFiles.level,
			label: dtxFiles.label,
			r2Key: dtxFiles.r2Key
		})
		.from(dtxFiles)
		.where(inArray(dtxFiles.simfileId, ids))
		.orderBy(asc(dtxFiles.id));

	const dtxMap = new Map<number, DtxFileSummary[]>();
	for (const d of dtxRows) {
		const arr = dtxMap.get(d.simfileId) ?? [];
		arr.push({ id: d.id, level: d.level, label: d.label, r2Key: d.r2Key });
		dtxMap.set(d.simfileId, arr);
	}

	const data = rows.map((r) => ({ ...r, dtxFiles: dtxMap.get(r.id) ?? [] }));
	return { data, count };
};

export interface SearchSimfilesOptions {
	query: string;
	userId?: string;
	excludeIds?: number[];
	limit?: number;
}

export interface SearchSimfileResult {
	id: number;
	title: string;
	artist: string;
	bpm: number;
	isPublished: 0 | 1;
}

export const searchSimfiles = async (
	db: D1Database,
	opts: SearchSimfilesOptions
): Promise<SearchSimfileResult[]> => {
	if (!opts.query?.trim()) return [];
	const orm = createDrizzleDb(db);
	const pattern = `%${escapeLikePattern(opts.query)}%`;
	const conditions: SQL[] = [
		sql`(${simfiles.title} LIKE ${pattern} ESCAPE '\\' OR ${simfiles.artist} LIKE ${pattern} ESCAPE '\\')`
	];

	if (opts.userId) {
		conditions.push(or(eq(simfiles.isPublished, 1), eq(simfiles.userId, opts.userId))!);
	} else {
		conditions.push(eq(simfiles.isPublished, 1));
	}

	const excludeIds = opts.excludeIds ?? [];
	const excludeSet = new Set(excludeIds);

	const limitRaw = opts.limit ?? 8;
	const limit = Number.isFinite(limitRaw) ? Math.min(50, Math.max(1, Math.trunc(limitRaw))) : 8;

	// Over-fetch SQL by the number of excluded IDs so that valid unlinked
	// rows sitting just past the requested page are not hidden behind
	// excluded rows that filled the SQL result set. Without this, a query
	// matching 60 rows where the first 50 are already linked would return
	// 50 excluded rows, the JS filter would drop all of them, and the
	// caller would see a false "no results" even though row 51 is valid.
	// The caller still gets at most `limit` usable rows after filtering;
	// the cap keeps the result set bounded for this personal app (full
	// pagination is unnecessary). Filtering excluded IDs in JavaScript
	// also avoids the Cloudflare D1 bound-parameter limit (100/statement)
	// that previously capped SQL NOT IN at 90 IDs.
	const SQL_LIMIT_CAP = 200;
	const sqlLimit = Math.min(SQL_LIMIT_CAP, limit + excludeIds.length);

	const rows = await orm
		.select({
			id: simfiles.id,
			title: simfiles.title,
			artist: simfiles.artist,
			bpm: simfiles.bpm,
			isPublished: simfiles.isPublished
		})
		.from(simfiles)
		.where(and(...conditions))
		.limit(sqlLimit);

	if (excludeIds.length > 0) {
		return rows.filter((r) => !excludeSet.has(r.id)).slice(0, limit);
	}
	return rows.slice(0, limit);
};

export const getNextDisplayId = async (db: D1Database, userId: string): Promise<number> => {
	const orm = createDrizzleDb(db);
	const [row] = await orm
		.select({ maxDisplayId: max(simfiles.displayId) })
		.from(simfiles)
		.where(eq(simfiles.userId, userId));
	const current = Number(row?.maxDisplayId ?? 0);
	if (!Number.isFinite(current) || !Number.isSafeInteger(current)) {
		throw new Error('Invalid max display_id');
	}
	const next = current + 1;
	if (!Number.isFinite(next) || !Number.isSafeInteger(next)) {
		throw new Error('Invalid next display_id');
	}
	return next;
};

export const createSimfile = async (db: D1Database, data: SimfileInsert): Promise<SimfileRow> => {
	const orm = createDrizzleDb(db);
	const now = new Date().toISOString();
	const displayId = data.displayId ?? null;
	// CASE + scalar subquery allocate the per-user display id atomically with
	// the insert, so concurrent creates cannot read the same MAX().
	const displayIdExpr = sql`CASE
		WHEN ${displayId} IS NULL OR ${displayId} = 0
			THEN COALESCE((SELECT MAX(${simfiles.displayId}) FROM ${simfiles} WHERE ${simfiles.userId} = ${data.userId}), 0) + 1
		ELSE ${displayId}
	END`;

	// Guarded insert (dedicated draft path): INSERT ... SELECT reads the
	// settings row at execution time, so the row is created only while the
	// validated account+root snapshot is still current. Zero rows back means
	// the configuration changed after validation — callers map this to a
	// structured CONFLICT and nothing was written.
	const guard = data.driveBackupSettingsGuard;
	if (guard) {
		const [guarded] = await orm
			.insert(simfiles)
			.select((qb) =>
				qb
					.select({
						id: sql`NULL`.as('id'),
						title: sql`${data.title ?? ''}`.as('title'),
						artist: sql`${data.artist ?? ''}`.as('artist'),
						bpm: sql`${data.bpm}`.as('bpm'),
						userId: driveBackupSettings.userId,
						isPublished: sql`${data.isPublished ? 1 : 0}`.as('is_published'),
						displayId: displayIdExpr.as('display_id'),
						downloadUrl: sql`${data.downloadUrl ?? null}`.as('download_url'),
						googleDriveFileId: sql`NULL`.as('google_drive_file_id'),
						googleDriveSourceFolderId:
							sql`${data.googleDriveSourceFolderId ?? null}`.as(
								'google_drive_source_folder_id'
							),
						previewUrl: sql`${data.previewUrl ?? null}`.as('preview_url'),
						r2PreviewKey: sql`NULL`.as('r2_preview_key'),
						videoPreviewUrl: sql`${data.videoPreviewUrl ?? null}`.as(
							'video_preview_url'
						),
						publishDate: sql`${data.publishDate ?? now}`.as('publish_date'),
						createdAt: sql`${now}`.as('created_at'),
						updatedAt: sql`${now}`.as('updated_at')
					})
					.from(driveBackupSettings)
					.where(
						and(
							eq(driveBackupSettings.userId, guard.userId),
							eq(driveBackupSettings.googleAccountRowId, guard.googleAccountRowId),
							eq(driveBackupSettings.backupRootFolderId, guard.backupRootFolderId),
							guard.credentialSnapshot
								? credentialSnapshotExists(guard.credentialSnapshot)
								: undefined
						)
					)
			)
			.returning();
		if (!guarded) throw new Error('Drive backup configuration changed');
		return guarded;
	}

	const [result] = await orm
		.insert(simfiles)
		.values({
			title: data.title ?? '',
			artist: data.artist ?? '',
			bpm: data.bpm,
			userId: data.userId,
			isPublished: data.isPublished ? 1 : 0,
			displayId: displayIdExpr,
			downloadUrl: data.downloadUrl ?? null,
			googleDriveSourceFolderId: data.googleDriveSourceFolderId ?? null,
			previewUrl: data.previewUrl ?? null,
			videoPreviewUrl: data.videoPreviewUrl ?? null,
			publishDate: data.publishDate ?? now,
			createdAt: now,
			updatedAt: now
		})
		.returning();

	if (!result) throw new Error('Failed to create simfile');
	return result;
};

export const updateSimfile = async (
	db: D1Database,
	id: number,
	data: SimfileUpdate
): Promise<SimfileRow> => {
	const orm = createDrizzleDb(db);
	const updates: SQLiteUpdateSetSource<typeof simfiles> = {};

	if (data.title !== undefined) updates.title = data.title;
	if (data.artist !== undefined) updates.artist = data.artist;
	if (data.bpm !== undefined) updates.bpm = data.bpm;
	if (data.isPublished !== undefined) updates.isPublished = data.isPublished ? 1 : 0;
	if (data.displayId !== undefined) updates.displayId = data.displayId;
	// Drive URL invariant: when google_drive_file_id is non-NULL the
	// download_url is owned by updateSimfileDriveFile (which atomically
	// updates both fields with optimistic-concurrency guards). A generic
	// updateSimfile call must not overwrite it — otherwise a cross-device
	// race where Device A reads the row before Device B binds a Drive file
	// would let Device A's stale cached URL clobber Device B's binding URL
	// without touching the file ID. The resolver drops downloadUrl when
	// its read sees a binding, but that check and this UPDATE are separate
	// operations; the CASE expression makes the SQL statement itself
	// preserve the current download_url whenever a binding exists,
	// closing the TOCTOU window. Other metadata fields still update.
	if (data.downloadUrl !== undefined) {
		updates.downloadUrl = sql`CASE WHEN ${simfiles.googleDriveFileId} IS NULL THEN ${data.downloadUrl} ELSE ${simfiles.downloadUrl} END`;
	}
	if (data.previewUrl !== undefined) updates.previewUrl = data.previewUrl;
	if (data.videoPreviewUrl !== undefined) updates.videoPreviewUrl = data.videoPreviewUrl;
	if (data.publishDate !== undefined) updates.publishDate = data.publishDate;

	if (Object.keys(updates).length === 0) throw new Error('No fields to update');

	// Always update updated_at
	updates.updatedAt = new Date().toISOString();

	const update = orm.update(simfiles).set(updates).where(eq(simfiles.id, id)).returning();
	// An explicit hide also clears make_visible in the same batch, so a publication
	// that is still running cannot reveal the song when it commits (HPA-1046).
	const [result] =
		data.isPublished === false
			? (
					await orm.batch([
						update,
						orm
							.update(drivePublications)
							.set({ makeVisible: 0 })
							.where(eq(drivePublications.simfileId, id))
					] as const)
				)[0]
			: await update;

	if (!result) throw new Error('Simfile not found');
	return result;
};

export const updateSimfileDriveFile = async (
	db: D1Database,
	id: number,
	ownerUserId: string,
	data: {
		googleDriveFileId: string;
		downloadUrl: string;
		expectedPreviousDriveFileId?: string;
		expectNoExistingDriveFile?: boolean;
	}
): Promise<SimfileRow> => {
	const orm = createDrizzleDb(db);
	const hasGuard =
		data.expectNoExistingDriveFile === true || data.expectedPreviousDriveFileId != null;
	const conditions: SQL[] = [eq(simfiles.id, id), eq(simfiles.userId, ownerUserId)];
	if (data.expectNoExistingDriveFile === true) {
		conditions.push(isNull(simfiles.googleDriveFileId));
	} else if (data.expectedPreviousDriveFileId != null) {
		conditions.push(eq(simfiles.googleDriveFileId, data.expectedPreviousDriveFileId));
	}
	const [result] = await orm
		.update(simfiles)
		.set({
			googleDriveFileId: data.googleDriveFileId,
			downloadUrl: data.downloadUrl,
			updatedAt: new Date().toISOString()
		})
		.where(and(...conditions))
		.returning();

	if (result) return result;

	// UPDATE matched no rows. When an optimistic-concurrency guard was
	// applied, the row may still exist (and be owned by this user) but with
	// a different google_drive_file_id than expected — a concurrent
	// replacement won the race. Re-read to distinguish this from a genuine
	// deletion so callers can re-fetch ownership and retry instead of
	// treating the simfile as deleted.
	if (hasGuard) {
		const [existing] = await orm
			.select({ id: simfiles.id })
			.from(simfiles)
			.where(and(eq(simfiles.id, id), eq(simfiles.userId, ownerUserId)))
			.limit(1);
		if (existing) {
			throw new Error('Drive binding mismatch');
		}
	}
	throw new Error('Simfile not found');
};

/**
 * Deletes a simfile and its D1 children in one batch. The active-publication
 * guard is on EVERY DELETE, so a publication that starts after the caller's
 * check refuses the whole batch and nothing changes (HPA-1046). Throws
 * `Simfile publication is active` when refused, `Simfile not found` when the
 * row is gone. Callers delete R2 objects only after this returns.
 */
export const deleteSimfile = async (db: D1Database, id: number): Promise<void> => {
	// Explicitly delete children first since D1 doesn't guarantee FK cascade PRAGMA applies.
	// Order matters: scores -> chart_scores (both keyed off dtx_files via subqueries) must
	// run before dtx_files is deleted, since they resolve simfile -> chart via dtx_files.id.
	const orm = createDrizzleDb(db);
	const noActivePublication = not(activePublicationExists(id));
	const results = await orm.batch([
		orm.delete(scores).where(
			and(
				inArray(
					scores.chartScoreId,
					orm
						.select({ id: chartScores.id })
						.from(chartScores)
						.where(
							inArray(
								chartScores.chartId,
								orm
									.select({ id: dtxFiles.id })
									.from(dtxFiles)
									.where(eq(dtxFiles.simfileId, id))
							)
						)
				),
				noActivePublication
			)
		),
		orm
			.delete(chartScores)
			.where(
				and(
					inArray(
						chartScores.chartId,
						orm
							.select({ id: dtxFiles.id })
							.from(dtxFiles)
							.where(eq(dtxFiles.simfileId, id))
					),
					noActivePublication
				)
			),
		orm.delete(dtxFiles).where(and(eq(dtxFiles.simfileId, id), noActivePublication)),
		orm
			.delete(simfileObjects)
			.where(and(eq(simfileObjects.simfileId, id), noActivePublication)),
		orm
			.delete(drivePublications)
			.where(
				and(
					eq(drivePublications.simfileId, id),
					not(inArray(drivePublications.status, ACTIVE_PUBLICATION_STATUSES))
				)
			),
		orm.delete(simfiles).where(and(eq(simfiles.id, id), noActivePublication))
	] as const);
	const simfileResult = results[results.length - 1];
	if (simfileResult.meta.changes === 1) return;
	// Zero rows: either the simfile is gone, or the guard refused the whole batch.
	const [remaining] = await orm
		.select({ id: simfiles.id })
		.from(simfiles)
		.where(eq(simfiles.id, id))
		.limit(1);
	if (!remaining) throw new Error('Simfile not found');
	throw new Error('Simfile publication is active');
};

// ---------------------------------------------------------------------------
// Drive backup settings and source linkage (HPA-1191)
// ---------------------------------------------------------------------------

export const getDriveBackupSettings = async (
	db: D1Database,
	userId: string
): Promise<DriveBackupSettingsRow | null> => {
	const [row] = await createDrizzleDb(db)
		.select()
		.from(driveBackupSettings)
		.where(eq(driveBackupSettings.userId, userId))
		.limit(1);
	return row ?? null;
};

/** True when an error (including wrapped causes) is a UNIQUE violation. */
const isUniqueViolation = (error: unknown): boolean => {
	const seen = new Set<unknown>();
	let current: unknown = error;
	while (current instanceof Error && !seen.has(current)) {
		seen.add(current);
		if (/UNIQUE/i.test(current.message)) return true;
		current = current.cause;
	}
	return false;
};

/**
 * SET clause for a settings change. The publish destination survives only
 * when account and root are unchanged (SQLite evaluates the CASE against
 * the pre-update row), so a stale destination is never used with a new
 * source.
 */
const settingsChange = (data: { googleAccountRowId: string; backupRootFolderId: string }) => ({
	googleAccountRowId: data.googleAccountRowId,
	backupRootFolderId: data.backupRootFolderId,
	publishFolderId: sql`CASE WHEN ${driveBackupSettings.googleAccountRowId} = ${data.googleAccountRowId} AND ${driveBackupSettings.backupRootFolderId} = ${data.backupRootFolderId} THEN ${driveBackupSettings.publishFolderId} END`
});

/**
 * Atomic settings write: the account row id and backup root always land
 * together. When `credentialSnapshot` is supplied (production root-save),
 * BOTH the update and the first insert carry the full credential predicate
 * in the same statement: the settings row may still reference this exact
 * account row only while that row still carries the snapshot the live token
 * was bound to. A reset/reconnect between validation and write therefore
 * matches zero rows and throws instead of persisting under a superseded
 * grant.
 */
export const upsertDriveBackupSettings = async (
	db: D1Database,
	data: {
		userId: string;
		googleAccountRowId: string;
		backupRootFolderId: string;
		credentialSnapshot?: GoogleAccountRow;
		/**
		 * Exact settings snapshot read at request start (`null` = expected
		 * absent). The write replaces THAT snapshot only, so an explicit
		 * switch to another OWNED live account is allowed while a
		 * concurrent settings change still surfaces as a conflict.
		 * `undefined` keeps the legacy no-snapshot behavior (seeding).
		 */
		expectedSettings?: {
			googleAccountRowId: string;
			backupRootFolderId: string;
		} | null;
	}
): Promise<DriveBackupSettingsRow> => {
	const orm = createDrizzleDb(db);
	const credentials = data.credentialSnapshot;

	if (credentials) {
		if (data.expectedSettings === undefined) {
			// Legacy/seeding call: update only while the row still points at
			// this credential's account, else insert when absent.
			const existing = await getDriveBackupSettings(db, data.userId);
			if (existing) {
				const [updated] = await orm
					.update(driveBackupSettings)
					.set(settingsChange(data))
					.where(
						and(
							eq(driveBackupSettings.userId, data.userId),
							eq(driveBackupSettings.googleAccountRowId, credentials.id),
							credentialSnapshotExists(credentials)
						)
					)
					.returning();
				if (!updated) throw new Error('Drive backup grant changed');
				return updated;
			}
		} else if (data.expectedSettings !== null) {
			// Replaces the exact settings snapshot captured at request start
			// (any owned live account is allowed), while the target account's
			// credentials must independently still match the live snapshot.
			const expected = data.expectedSettings;
			const [updated] = await orm
				.update(driveBackupSettings)
				.set(settingsChange(data))
				.where(
					and(
						eq(driveBackupSettings.userId, data.userId),
						eq(driveBackupSettings.googleAccountRowId, expected.googleAccountRowId),
						eq(driveBackupSettings.backupRootFolderId, expected.backupRootFolderId),
						credentialSnapshotExists(credentials)
					)
				)
				.returning();
			if (!updated) throw new Error('Drive backup settings changed');
			return updated;
		}
		// Expected-absent (or legacy absent): the insert itself carries the
		// credential predicate. A row appearing concurrently is a conflict.
		try {
			const [inserted] = await orm
				.insert(driveBackupSettings)
				.select((qb) =>
					qb
						.select({
							userId: sql`${data.userId}`.as('user_id'),
							googleAccountRowId: sql`${data.googleAccountRowId}`.as(
								'google_account_row_id'
							),
							backupRootFolderId: sql`${data.backupRootFolderId}`.as(
								'backup_root_folder_id'
							),
							// A first save never has a publish destination.
							publishFolderId: sql`NULL`.as('publish_folder_id')
						})
						.from(authAccount)
						.where(credentialSnapshotCondition(credentials))
				)
				.returning();
			if (!inserted) throw new Error('Drive backup grant changed');
			return inserted;
		} catch (error) {
			// Drizzle wraps the D1 error: the UNIQUE message lives on
			// error.cause, not on the wrapper's message.
			if (isUniqueViolation(error)) {
				throw new Error('Drive backup settings changed');
			}
			throw error;
		}
	}

	const [result] = await orm
		.insert(driveBackupSettings)
		.values({
			userId: data.userId,
			googleAccountRowId: data.googleAccountRowId,
			backupRootFolderId: data.backupRootFolderId
		})
		.onConflictDoUpdate({
			target: driveBackupSettings.userId,
			set: settingsChange(data)
		})
		.returning();
	if (!result) throw new Error('Failed to save Drive backup settings');
	return result;
};

/**
 * Saves the publish destination only while the settings still hold the
 * account and root the folder was checked against, under the same grant.
 */
export const setDrivePublishFolderId = async (
	db: D1Database,
	publishFolderId: string,
	guard: DriveBackupSettingsGuard
): Promise<void> => {
	const [updated] = await createDrizzleDb(db)
		.update(driveBackupSettings)
		.set({ publishFolderId })
		.where(
			and(
				eq(driveBackupSettings.userId, guard.userId),
				eq(driveBackupSettings.googleAccountRowId, guard.googleAccountRowId),
				eq(driveBackupSettings.backupRootFolderId, guard.backupRootFolderId),
				guard.credentialSnapshot
					? credentialSnapshotExists(guard.credentialSnapshot)
					: undefined
			)
		)
		.returning();
	if (!updated) throw new Error('Drive backup configuration changed');
};

/**
 * Owned-simfile backup source lookup for the dedicated owner operation.
 * Returns null when the simfile does not exist or is not owned (callers
 * distinguish via getSimfileOwner); the source id itself is null when the
 * simfile is unlinked.
 */
export const getOwnedSimfileDriveSource = async (
	db: D1Database,
	simfileId: number,
	userId: string
): Promise<{ simfileId: number; googleDriveSourceFolderId: string | null } | null> => {
	const [row] = await createDrizzleDb(db)
		.select({
			simfileId: simfiles.id,
			googleDriveSourceFolderId: simfiles.googleDriveSourceFolderId
		})
		.from(simfiles)
		.where(and(eq(simfiles.id, simfileId), eq(simfiles.userId, userId)))
		.limit(1);
	return row ?? null;
};

/**
 * Batched owner lookup from backup source folder ids to simfile ids, for
 * discovery results. Chunked at 99 ids per statement (userId bind leaves
 * 99 of D1's 100 bound parameters).
 */
export const findSimfileIdsByDriveSourceFolderIds = async (
	db: D1Database,
	userId: string,
	folderIds: string[]
): Promise<Map<string, number>> => {
	const result = new Map<string, number>();
	const uniqueIds = [...new Set(folderIds)].filter((id) => id.length > 0);
	if (uniqueIds.length === 0) return result;
	const orm = createDrizzleDb(db);
	const CHUNK_SIZE = 99;
	for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
		const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
		const rows = await orm
			.select({
				id: simfiles.id,
				googleDriveSourceFolderId: simfiles.googleDriveSourceFolderId
			})
			.from(simfiles)
			.where(
				and(eq(simfiles.userId, userId), inArray(simfiles.googleDriveSourceFolderId, chunk))
			);
		for (const row of rows) {
			if (row.googleDriveSourceFolderId) result.set(row.googleDriveSourceFolderId, row.id);
		}
	}
	return result;
};

/**
 * Sets (or clears, with null) the private backup source folder for an owned
 * simfile. Only the source column and updated_at change — archive id/URL,
 * charts, scores and R2 inventory rows are untouched. The partial unique
 * index on (user_id, source) rejects a folder already linked to another of
 * the owner's simfiles; callers map that violation to a structured CONFLICT.
 *
 * The update is conditional (fix round 1): it only lands while the source
 * still equals `expectedSourceFolderId` — the value the caller read before
 * validating — and, when a settings guard is supplied, while that exact
 * account+root snapshot is still the current settings row. Two concurrent
 * links therefore cannot both succeed: the loser matches zero rows and this
 * throws `Drive backup source changed` / `Drive backup configuration
 * changed` (callers map both to structured CONFLICT) instead of silently
 * overwriting the winner.
 */
export const setSimfileDriveSource = async (
	db: D1Database,
	simfileId: number,
	userId: string,
	sourceFolderId: string | null,
	guard: { expectedSourceFolderId: string | null; settings?: DriveBackupSettingsGuard }
): Promise<SimfileRow> => {
	const changesSource = sourceFolderId !== guard.expectedSourceFolderId;
	const conditions: SQL[] = [
		eq(simfiles.id, simfileId),
		eq(simfiles.userId, userId),
		// IS (not =) so a null expected source matches only an unlinked row.
		sql`${simfiles.googleDriveSourceFolderId} IS ${guard.expectedSourceFolderId}`
	];
	// A running publication pins the source: relink and unlink are refused in
	// the same write (HPA-1046). Confirming the current source stays allowed.
	if (changesSource) conditions.push(sql`NOT ${activePublicationExists(simfileId)}`);
	if (guard.settings) {
		const settings = guard.settings;
		conditions.push(
			sql`EXISTS (SELECT 1 FROM ${driveBackupSettings} WHERE ${driveBackupSettings.userId} = ${settings.userId} AND ${driveBackupSettings.googleAccountRowId} = ${settings.googleAccountRowId} AND ${driveBackupSettings.backupRootFolderId} = ${settings.backupRootFolderId})`
		);
		if (settings.credentialSnapshot) {
			conditions.push(credentialSnapshotExists(settings.credentialSnapshot));
		}
	}
	const [result] = await createDrizzleDb(db)
		.update(simfiles)
		.set({
			googleDriveSourceFolderId: sourceFolderId,
			updatedAt: new Date().toISOString()
		})
		.where(and(...conditions))
		.returning();
	if (result) return result;

	// Zero rows updated: either the row is gone/not owned, the source moved
	// under us, or the settings snapshot is stale. Re-read to classify so
	// callers can return the right CONFLICT instead of a false NOT_FOUND
	// (mirrors updateSimfileDriveFile's guard handling).
	const owned = await getOwnedSimfileDriveSource(db, simfileId, userId);
	if (!owned) throw new Error('Simfile not found');
	if (owned.googleDriveSourceFolderId !== guard.expectedSourceFolderId) {
		throw new Error('Drive backup source changed');
	}
	if (changesSource && (await hasActiveDrivePublication(db, simfileId))) {
		throw new Error('Simfile publication is active');
	}
	if (guard.settings) {
		const current = await getDriveBackupSettings(db, userId);
		if (
			!current ||
			current.googleAccountRowId !== guard.settings.googleAccountRowId ||
			current.backupRootFolderId !== guard.settings.backupRootFolderId
		) {
			throw new Error('Drive backup configuration changed');
		}
		// Settings still match but the write was rejected: the only
		// remaining guard is the credential snapshot.
		if (guard.settings.credentialSnapshot) {
			throw new Error('Drive backup grant changed');
		}
	}
	throw new Error('Drive backup source changed');
};

// ---------------------------------------------------------------------------
// Drive ZIP publications (HPA-1046)
// ---------------------------------------------------------------------------

export type DrivePublicationRow = typeof drivePublications.$inferSelect;

/** Bounds for the owner-visible failure paths. */
export const DRIVE_PUBLICATION_ERROR_PATH_LIMIT = 20;
export const DRIVE_PUBLICATION_ERROR_PATH_LENGTH = 200;

export type DrivePublicationErrorPaths = { count: number; paths: string[] };

const sanitizeErrorPath = (path: string): string =>
	Array.from(path.replace(/\p{Cc}/gu, ''))
		.slice(0, DRIVE_PUBLICATION_ERROR_PATH_LENGTH)
		.join('');

/**
 * Bounded JSON for `error_paths`: the total count, then at most 20 paths of
 * 200 characters without control characters. Null when there are none.
 */
export const encodeDrivePublicationErrorPaths = (paths: readonly string[]): string | null => {
	if (paths.length === 0) return null;
	const value: DrivePublicationErrorPaths = {
		count: paths.length,
		paths: paths.slice(0, DRIVE_PUBLICATION_ERROR_PATH_LIMIT).map(sanitizeErrorPath)
	};
	return JSON.stringify(value);
};

export const decodeDrivePublicationErrorPaths = (raw: string | null): DrivePublicationErrorPaths =>
	raw ? (JSON.parse(raw) as DrivePublicationErrorPaths) : { count: 0, paths: [] };

export const getDrivePublication = async (
	db: D1Database,
	simfileId: number
): Promise<DrivePublicationRow | null> => {
	const [row] = await createDrizzleDb(db)
		.select()
		.from(drivePublications)
		.where(eq(drivePublications.simfileId, simfileId))
		.limit(1);
	return row ?? null;
};

/** True while the song's publication job holds its lock. */
export const hasActiveDrivePublication = async (
	db: D1Database,
	simfileId: number
): Promise<boolean> => {
	const [row] = await createDrizzleDb(db)
		.select({ simfileId: drivePublications.simfileId })
		.from(drivePublications)
		.where(
			and(
				eq(drivePublications.simfileId, simfileId),
				inArray(drivePublications.status, ACTIVE_PUBLICATION_STATUSES)
			)
		)
		.limit(1);
	return row !== undefined;
};

export type DrivePublicationStartInput = {
	simfileId: number;
	userId: string;
	jobId: string;
	googleAccountRowId: string;
	backupRootFolderId: string;
	sourceFolderId: string;
	destinationFolderId: string;
	/** Bound archive the owner approved (updated in place), or null when the job makes a new one. */
	previousDriveFileId: string | null;
	/**
	 * The raw `simfiles.download_url` the owner was shown, exactly as stored (not
	 * normalized or parsed), or null. Compared null-safely with the song's column.
	 */
	expectedDownloadUrl: string | null;
	/**
	 * Archive the job works on, decided by the caller: the bound archive, a linked file it will
	 * replace, a reserved unbound ID it may reuse, or null when the job reserves a new ID.
	 */
	archiveFileId: string | null;
	/**
	 * Archive and destination the caller read from the existing row before deciding
	 * `archiveFileId`. The conditional upsert writes only while the row still holds them. Null
	 * means no row was read, so an existing row (a concurrent start) is never overwritten.
	 */
	expectedArchive: { archiveFileId: string | null; destinationFolderId: string } | null;
};

export type DrivePublicationStart =
	| { kind: 'started'; publication: DrivePublicationRow }
	| { kind: 'active' }
	| { kind: 'not-found' }
	| { kind: 'target-changed' }
	/** The row's archive or destination moved after the caller read it: read again. */
	| { kind: 'stale' };

/**
 * Starts a job in one conditional upsert. It writes only when the song has no
 * row, or its row is PUBLISHED or FAILED and still holds the archive and
 * destination the caller read (`expectedArchive`). The song must still have the
 * approved archive ID, public link and backup source. `archive_file_id` is the
 * value the caller decided, never a carry-over here, so a linked file that a
 * failed job recorded cannot be reused by accident. `make_visible` is true when
 * the song has no bound archive (`previousDriveFileId` null) and no earlier
 * published_at. A new job keeps the previous published_at.
 */
export const startDrivePublication = async (
	db: D1Database,
	input: DrivePublicationStartInput
): Promise<DrivePublicationStart> => {
	const orm = createDrizzleDb(db);
	const now = new Date().toISOString();
	// A song with no bound archive is shown on its first commit. A legacy native upload sets
	// google_drive_file_id, so it counts as bound and stays hidden.
	const makeVisible = input.previousDriveFileId === null ? 1 : 0;
	const [started] = await orm
		.insert(drivePublications)
		.select((qb) =>
			qb
				.select({
					simfileId: sql`${simfiles.id}`.as('simfile_id'),
					jobId: sql`${input.jobId}`.as('job_id'),
					userId: sql`${input.userId}`.as('user_id'),
					status: sql`'PREPARING'`.as('status'),
					googleAccountRowId: sql`${input.googleAccountRowId}`.as(
						'google_account_row_id'
					),
					backupRootFolderId: sql`${input.backupRootFolderId}`.as(
						'backup_root_folder_id'
					),
					sourceFolderId: sql`${input.sourceFolderId}`.as('source_folder_id'),
					destinationFolderId: sql`${input.destinationFolderId}`.as(
						'destination_folder_id'
					),
					previousDriveFileId: sql`${input.previousDriveFileId}`.as(
						'previous_drive_file_id'
					),
					previousDownloadUrl: sql`${input.expectedDownloadUrl}`.as(
						'previous_download_url'
					),
					archiveFileId: sql`${input.archiveFileId}`.as('archive_file_id'),
					sourceFingerprint: sql`NULL`.as('source_fingerprint'),
					pendingMd5: sql`NULL`.as('pending_md5'),
					archiveMd5: sql`NULL`.as('archive_md5'),
					makeVisible: sql`${makeVisible}`.as('make_visible'),
					publishedAt: sql`NULL`.as('published_at'),
					errorCode: sql`NULL`.as('error_code'),
					errorPaths: sql`NULL`.as('error_paths'),
					createdAt: sql`${now}`.as('created_at'),
					updatedAt: sql`${now}`.as('updated_at')
				})
				.from(simfiles)
				.where(
					and(
						eq(simfiles.id, input.simfileId),
						eq(simfiles.userId, input.userId),
						eqOrNullColumn(simfiles.googleDriveFileId, input.previousDriveFileId),
						eqOrNullColumn(simfiles.downloadUrl, input.expectedDownloadUrl),
						eq(simfiles.googleDriveSourceFolderId, input.sourceFolderId)
					)
				)
		)
		.onConflictDoUpdate({
			target: drivePublications.simfileId,
			set: {
				jobId: input.jobId,
				userId: input.userId,
				status: 'PREPARING',
				googleAccountRowId: input.googleAccountRowId,
				backupRootFolderId: input.backupRootFolderId,
				sourceFolderId: input.sourceFolderId,
				destinationFolderId: input.destinationFolderId,
				previousDriveFileId: input.previousDriveFileId,
				previousDownloadUrl: input.expectedDownloadUrl,
				archiveFileId: input.archiveFileId,
				// Reads the row this start replaces: nothing published yet.
				makeVisible: sql`CASE WHEN ${drivePublications.publishedAt} IS NULL THEN ${makeVisible} ELSE 0 END`,
				// published_at is kept: it records the last committed publication.
				errorCode: null,
				errorPaths: null,
				updatedAt: now
			},
			setWhere: and(
				inArray(drivePublications.status, ['PUBLISHED', 'FAILED']),
				input.expectedArchive
					? and(
							eqOrNullColumn(
								drivePublications.archiveFileId,
								input.expectedArchive.archiveFileId
							),
							eq(
								drivePublications.destinationFolderId,
								input.expectedArchive.destinationFolderId
							)
						)
					: sql`0 = 1`
			)
		})
		.returning();
	if (started) return { kind: 'started', publication: started };

	// Nothing written: classify with a re-read (best effort, for the error code).
	const current = await getDrivePublication(db, input.simfileId);
	if (current && (ACTIVE_PUBLICATION_STATUSES as readonly string[]).includes(current.status)) {
		return { kind: 'active' };
	}
	const owned = await getOwnedSimfileDriveSource(db, input.simfileId, input.userId);
	if (!owned) return { kind: 'not-found' };
	const expected = input.expectedArchive;
	if (
		current &&
		(!expected ||
			current.archiveFileId !== expected.archiveFileId ||
			current.destinationFolderId !== expected.destinationFolderId)
	) {
		return { kind: 'stale' };
	}
	return { kind: 'target-changed' };
};

/** The owner's song fields a publication decision reads. Null when not owned. */
export type OwnedSimfilePublishState = {
	simfileId: number;
	googleDriveFileId: string | null;
	downloadUrl: string | null;
	googleDriveSourceFolderId: string | null;
	isPublished: number;
};

export const getOwnedSimfilePublishState = async (
	db: D1Database,
	simfileId: number,
	userId: string
): Promise<OwnedSimfilePublishState | null> => {
	const [row] = await createDrizzleDb(db)
		.select({
			simfileId: simfiles.id,
			googleDriveFileId: simfiles.googleDriveFileId,
			downloadUrl: simfiles.downloadUrl,
			googleDriveSourceFolderId: simfiles.googleDriveSourceFolderId,
			isPublished: simfiles.isPublished
		})
		.from(simfiles)
		.where(and(eq(simfiles.id, simfileId), eq(simfiles.userId, userId)))
		.limit(1);
	return row ?? null;
};

export type DrivePublicationProgress = {
	status?: 'PREPARING' | 'UPLOADING';
	archiveFileId?: string;
	sourceFingerprint?: string;
	/** Digest of the upload attempt starting now. Replaces pending_md5. */
	pendingMd5?: string;
	/**
	 * Digest the archive was verified to hold. It is copied into archive_md5 only
	 * when it equals pending_md5 or archive_md5. The copy and the replacement of
	 * pending_md5 happen in one statement, so the old value is never lost.
	 */
	verifiedMd5?: string;
};

/**
 * Writes progress for the active job only. False means the job no longer holds
 * the row (lost, failed or replaced), so the caller must stop.
 */
export const updateDrivePublicationProgress = async (
	db: D1Database,
	simfileId: number,
	jobId: string,
	progress: DrivePublicationProgress
): Promise<boolean> => {
	const set: SQLiteUpdateSetSource<typeof drivePublications> = {
		updatedAt: new Date().toISOString()
	};
	if (progress.status !== undefined) set.status = progress.status;
	if (progress.archiveFileId !== undefined) set.archiveFileId = progress.archiveFileId;
	if (progress.sourceFingerprint !== undefined) {
		set.sourceFingerprint = progress.sourceFingerprint;
	}
	if (progress.verifiedMd5 !== undefined) {
		const verified = progress.verifiedMd5;
		set.archiveMd5 = sql`CASE WHEN ${verified} = ${drivePublications.pendingMd5} OR ${verified} = ${drivePublications.archiveMd5} THEN ${verified} ELSE ${drivePublications.archiveMd5} END`;
	}
	if (progress.pendingMd5 !== undefined) set.pendingMd5 = progress.pendingMd5;
	const updated = await createDrizzleDb(db)
		.update(drivePublications)
		.set(set)
		.where(
			and(
				eq(drivePublications.simfileId, simfileId),
				eq(drivePublications.jobId, jobId),
				inArray(drivePublications.status, ACTIVE_PUBLICATION_STATUSES)
			)
		)
		.returning({ simfileId: drivePublications.simfileId });
	return updated.length === 1;
};

/**
 * Records a failure for the active job only: FAILED, the error code and bounded
 * paths. False means the job is no longer active, so nothing changed.
 */
export const failDrivePublication = async (
	db: D1Database,
	simfileId: number,
	jobId: string,
	failure: { errorCode: string; errorPaths?: readonly string[] }
): Promise<boolean> => {
	const updated = await createDrizzleDb(db)
		.update(drivePublications)
		.set({
			status: 'FAILED',
			errorCode: failure.errorCode,
			errorPaths: encodeDrivePublicationErrorPaths(failure.errorPaths ?? []),
			updatedAt: new Date().toISOString()
		})
		.where(
			and(
				eq(drivePublications.simfileId, simfileId),
				eq(drivePublications.jobId, jobId),
				inArray(drivePublications.status, ACTIVE_PUBLICATION_STATUSES)
			)
		)
		.returning({ simfileId: drivePublications.simfileId });
	return updated.length === 1;
};

/**
 * Marks an active job whose Workflow instance was lost. Only the same job_id is
 * affected, so a result that has just committed is never overwritten.
 */
export const markDrivePublicationJobLost = (
	db: D1Database,
	simfileId: number,
	jobId: string
): Promise<boolean> => failDrivePublication(db, simfileId, jobId, { errorCode: 'JOB_LOST' });

/** The job identity and the grant it was minted from. */
export type DrivePublicationJob = {
	simfileId: number;
	jobId: string;
	userId: string;
	grant: GoogleAccountRow;
};

/**
 * Predicate shared by the pre-upload check and the final bind: the same active
 * job for this owner, the source the song is still linked to, the approved
 * archive ID and public link (null-safe), the settings row's account, root and
 * publish destination, and the exact grant the token was minted from.
 */
const drivePublicationTargetCondition = (job: DrivePublicationJob): SQL =>
	and(
		eq(drivePublications.simfileId, job.simfileId),
		eq(drivePublications.jobId, job.jobId),
		eq(drivePublications.userId, job.userId),
		inArray(drivePublications.status, ACTIVE_PUBLICATION_STATUSES),
		eq(drivePublications.googleAccountRowId, job.grant.id),
		sql`EXISTS (SELECT 1 FROM ${simfiles} WHERE ${simfiles.id} = ${drivePublications.simfileId} AND ${simfiles.userId} = ${drivePublications.userId} AND ${simfiles.googleDriveSourceFolderId} IS ${drivePublications.sourceFolderId} AND ${simfiles.googleDriveFileId} IS ${drivePublications.previousDriveFileId} AND ${simfiles.downloadUrl} IS ${drivePublications.previousDownloadUrl})`,
		sql`EXISTS (SELECT 1 FROM ${driveBackupSettings} WHERE ${driveBackupSettings.userId} = ${drivePublications.userId} AND ${driveBackupSettings.googleAccountRowId} = ${drivePublications.googleAccountRowId} AND ${driveBackupSettings.backupRootFolderId} = ${drivePublications.backupRootFolderId} AND ${driveBackupSettings.publishFolderId} IS ${drivePublications.destinationFolderId})`,
		credentialSnapshotExists(job.grant)
	) ?? sql`0 = 1`;

/**
 * True while the job's snapshot still matches the song, settings and grant.
 * Used before any upload and, with the archive ID, by the final bind.
 */
export const isDrivePublicationTargetCurrent = async (
	db: D1Database,
	job: DrivePublicationJob
): Promise<boolean> => {
	const [row] = await createDrizzleDb(db)
		.select({ simfileId: drivePublications.simfileId })
		.from(drivePublications)
		.where(drivePublicationTargetCondition(job))
		.limit(1);
	return row !== undefined;
};

export type DrivePublicationBindResult = 'bound' | 'already-bound' | 'refused';

/**
 * Commits a publication in one D1 batch. The first statement marks the row
 * PUBLISHED, only if every target condition holds and the archive ID matches.
 * The second updates the song, and only when the first one just matched: it
 * requires the published_at this call wrote. Visibility comes from make_visible;
 * a hidden song stays hidden. A repeated bind of a job that is already PUBLISHED
 * returns `already-bound` and writes nothing. The timestamp is taken here, not
 * from the caller, so a repeat can never match a different attempt.
 */
export const bindDrivePublication = async (
	db: D1Database,
	input: DrivePublicationJob & {
		archiveFileId: string;
		downloadUrl: string;
	}
): Promise<DrivePublicationBindResult> => {
	const orm = createDrizzleDb(db);
	const now = new Date().toISOString();
	const publishedAt = now;
	const [published, song] = await orm.batch([
		orm
			.update(drivePublications)
			.set({ status: 'PUBLISHED', publishedAt, updatedAt: now })
			.where(
				and(
					drivePublicationTargetCondition(input),
					eq(drivePublications.archiveFileId, input.archiveFileId)
				)
			)
			.returning({ simfileId: drivePublications.simfileId }),
		orm
			.update(simfiles)
			.set({
				googleDriveFileId: input.archiveFileId,
				downloadUrl: input.downloadUrl,
				updatedAt: now,
				isPublished: sql`CASE WHEN EXISTS (SELECT 1 FROM ${drivePublications} WHERE ${drivePublications.simfileId} = ${simfiles.id} AND ${drivePublications.makeVisible} = 1) THEN 1 ELSE ${simfiles.isPublished} END`
			})
			.where(
				and(
					eq(simfiles.id, input.simfileId),
					eq(simfiles.userId, input.userId),
					sql`EXISTS (SELECT 1 FROM ${drivePublications} WHERE ${drivePublications.simfileId} = ${input.simfileId} AND ${drivePublications.jobId} = ${input.jobId} AND ${drivePublications.status} = 'PUBLISHED' AND ${drivePublications.publishedAt} = ${publishedAt})`
				)
			)
			.returning({ id: simfiles.id })
	] as const);
	if (published.length === 1) {
		// The row guard above makes the song guard match in the same batch.
		if (song.length !== 1) throw new Error('Drive publication bind did not update the song');
		return 'bound';
	}
	const current = await getDrivePublication(db, input.simfileId);
	if (current?.jobId === input.jobId && current.status === 'PUBLISHED') return 'already-bound';
	return 'refused';
};

// ---------------------------------------------------------------------------
// DTX Files
// ---------------------------------------------------------------------------

export const createDtxFiles = async (
	db: D1Database,
	files: DtxFileInsert[]
): Promise<DtxFileRow[]> => {
	if (files.length === 0) return [];

	// Use batched inserts to reduce latency and round-trips to D1
	const orm = createDrizzleDb(db);
	const statements = files.map((f) =>
		orm
			.insert(dtxFiles)
			.values({
				label: f.label ?? '',
				level: f.level ?? 0,
				simfileId: f.simfileId,
				r2Key: f.r2Key ?? null
			})
			.returning()
	);
	const batchResults = await orm.batch(
		statements as [(typeof statements)[number], ...(typeof statements)[number][]]
	);
	const results: DtxFileRow[] = [];
	for (let i = 0; i < batchResults.length; i++) {
		const row = batchResults[i]?.[0];
		if (!row) {
			throw new Error(`Failed to insert dtx_file for simfile_id=${files[i]?.simfileId}`);
		}
		results.push(row);
	}
	return results;
};

// ---------------------------------------------------------------------------
// Simfile R2 object inventory
// ---------------------------------------------------------------------------

export type SimfileObjectInsert = Pick<
	typeof simfileObjects.$inferInsert,
	'key' | 'simfileId' | 'size' | 'uploaded'
>;

export type SimfileObjectUpsertResult =
	| { status: 'written'; object: SimfileObjectRow }
	/** The parent still exists but a newer upload already owns the key. */
	| { status: 'stale' }
	/** The parent simfile is gone, so the completion was superseded. */
	| { status: 'missing-parent' };

/** Mirrors r2Files.isPreviewMp3Key: basename is preview.mp3 case-insensitively. */
const previewMp3Predicate = (): SQL => sql`(
	lower(substr(${simfileObjects.key}, -11)) = 'preview.mp3'
	AND (length(${simfileObjects.key}) = 11 OR substr(${simfileObjects.key}, -12, 1) = '/')
)`;

/** Top-level `${simfileId}/preview.mp3` (any case) sorts before nested previews. */
const previewTopLevelRank = (simfileId: number): SQL =>
	// Bind the id as text: D1 serializes a numeric parameter as REAL, so a
	// numeric bind would concatenate as '42.0/...' and never match.
	sql`CASE WHEN lower(${simfileObjects.key}) = lower(${String(simfileId)} || '/preview.mp3') THEN 0 ELSE 1 END`;

/**
 * Statement form of the guarded inventory write. Use it in a caller batch
 * (for example with buildPreviewKeyUpdate); rows in the batch result are empty
 * for a stale completion or a missing parent.
 */
export const buildSimfileObjectUpsert = (
	orm: DrizzleD1Database<typeof drizzleSchema>,
	data: SimfileObjectInsert
) =>
	orm
		.insert(simfileObjects)
		.select((qb) =>
			qb
				.select({
					key: sql`${data.key}`.as('key'),
					simfileId: simfiles.id,
					size: sql`${data.size}`.as('size'),
					uploaded: sql`${data.uploaded}`.as('uploaded')
				})
				.from(simfiles)
				.where(eq(simfiles.id, data.simfileId))
		)
		.onConflictDoUpdate({
			target: simfileObjects.key,
			set: {
				size: sql`excluded.size`,
				uploaded: sql`excluded.uploaded`
			},
			setWhere: sql`excluded.uploaded >= ${simfileObjects.uploaded}`
		})
		.returning();

/**
 * Resolves a batch upsert's zero-row ambiguity by re-reading the parent: a
 * live parent means a newer stored timestamp won (stale completion), while an
 * absent parent means the song was deleted (superseded).
 */
export const classifySimfileObjectUpsert = async (
	db: D1Database,
	simfileId: number,
	written: SimfileObjectRow | undefined
): Promise<SimfileObjectUpsertResult> => {
	if (written) return { status: 'written', object: written };
	const [parent] = await createDrizzleDb(db)
		.select({ id: simfiles.id })
		.from(simfiles)
		.where(eq(simfiles.id, simfileId))
		.limit(1);
	return parent ? { status: 'stale' } : { status: 'missing-parent' };
};

/**
 * Records a successful R2 put. The INSERT ... SELECT reads the parent simfile
 * at execution time, so a deleted parent writes no inventory row even though
 * the FK is the only other protection.
 */
export const upsertSimfileObject = async (
	db: D1Database,
	data: SimfileObjectInsert
): Promise<SimfileObjectUpsertResult> => {
	const orm = createDrizzleDb(db);
	const [written] = await buildSimfileObjectUpsert(orm, data);
	return classifySimfileObjectUpsert(db, data.simfileId, written);
};

/**
 * Inventory rows for many simfiles, grouped by simfile ID in input order.
 * Rowid preserves the R2 order captured by the backfill and upload completion
 * order afterward; production R2 prefix ties are not BINARY key order.
 * D1 allows 100 bound parameters per statement, so IDs are chunked.
 */
export const listSimfileObjects = async (
	db: D1Database,
	simfileIds: number[]
): Promise<Map<number, SimfileObjectRow[]>> => {
	const result = new Map<number, SimfileObjectRow[]>();
	const uniqueIds = [...new Set(simfileIds)];
	for (const id of uniqueIds) result.set(id, []);
	if (uniqueIds.length === 0) return result;

	const orm = createDrizzleDb(db);
	const CHUNK_SIZE = 100;
	for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
		const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
		const rows = await orm
			.select()
			.from(simfileObjects)
			.where(inArray(simfileObjects.simfileId, chunk))
			.orderBy(asc(simfileObjects.simfileId), asc(sql`rowid`));
		for (const row of rows) result.get(row.simfileId)?.push(row);
	}
	return result;
};

/** Matches either preview basename (preview.jpg/preview.mp3), case-insensitively. */
const previewAssetPredicate = (): SQL => sql`(
	lower(substr(${simfileObjects.key}, -11)) IN ('preview.jpg', 'preview.mp3')
	AND (length(${simfileObjects.key}) = 11 OR substr(${simfileObjects.key}, -12, 1) = '/')
)`;

/**
 * Batched content-existence probe keyed by simfile ID. EXISTS stops at the
 * first non-preview object instead of hydrating every inventory row for list
 * pages that select only hasUploadedFiles.
 */
export const listSimfileContentExistence = async (
	db: D1Database,
	simfileIds: number[]
): Promise<Map<number, boolean>> => {
	const result = new Map<number, boolean>();
	const uniqueIds = [...new Set(simfileIds)];
	for (const id of uniqueIds) result.set(id, false);
	if (uniqueIds.length === 0) return result;

	const orm = createDrizzleDb(db);
	const CHUNK_SIZE = 100;
	for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
		const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
		const values = sql.join(
			chunk.map((id) => sql`(${id})`),
			sql`, `
		);
		const rows = await orm.all<{ simfileId: number; hasContent: number }>(sql`
			WITH input(simfile_id) AS (VALUES ${values})
			SELECT input.simfile_id AS "simfileId", EXISTS (
				SELECT 1 FROM ${simfileObjects}
				WHERE ${simfileObjects.simfileId} = input.simfile_id
					AND NOT ${previewAssetPredicate()}
			) AS "hasContent"
			FROM input
		`);
		for (const row of rows) result.set(row.simfileId, row.hasContent === 1);
	}
	return result;
};

/**
 * D1 statement that recomputes simfiles.r2_preview_key from inventory. Put it
 * in the same batch as an inventory write so selection sees that write; an
 * empty candidate set stores NULL and leaves the explicit preview_url override
 * untouched at read time.
 */
export const buildPreviewKeyUpdate = (
	orm: DrizzleD1Database<typeof drizzleSchema>,
	simfileId: number
) =>
	orm
		.update(simfiles)
		.set({
			r2PreviewKey: sql`(
				SELECT ${simfileObjects.key}
				FROM ${simfileObjects}
				WHERE ${simfileObjects.simfileId} = ${simfileId}
					AND ${previewMp3Predicate()}
				ORDER BY ${previewTopLevelRank(simfileId)}, ${simfileObjects.key}
				LIMIT 1
			)`
		})
		.where(eq(simfiles.id, simfileId));

export interface ChartObjectRow {
	chartId: number;
	simfileId: number;
	label: string;
	level: number;
	/** Declared exact key; present even when no inventory row exists. */
	r2Key: string | null;
	/** Inventory metadata; null unless an exact (simfileId, key) row exists. */
	size: number | null;
	uploaded: string | null;
}

/**
 * Charts for many simfiles with a LEFT JOIN on exact inventory identity.
 * The declared r2_key is returned independently of inventory existence;
 * size/uploaded stay null until the exact key has been uploaded.
 */
export const listChartsWithObjects = async (
	db: D1Database,
	simfileIds: number[]
): Promise<ChartObjectRow[]> => {
	const uniqueIds = [...new Set(simfileIds)];
	if (uniqueIds.length === 0) return [];

	const orm = createDrizzleDb(db);
	const rows: ChartObjectRow[] = [];
	const CHUNK_SIZE = 100;
	for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
		const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
		const chunkRows = await orm
			.select({
				chartId: dtxFiles.id,
				simfileId: dtxFiles.simfileId,
				label: dtxFiles.label,
				level: dtxFiles.level,
				r2Key: dtxFiles.r2Key,
				size: simfileObjects.size,
				uploaded: simfileObjects.uploaded
			})
			.from(dtxFiles)
			.leftJoin(
				simfileObjects,
				and(
					eq(simfileObjects.simfileId, dtxFiles.simfileId),
					eq(simfileObjects.key, dtxFiles.r2Key)
				)
			)
			.where(inArray(dtxFiles.simfileId, chunk))
			.orderBy(asc(dtxFiles.id));
		rows.push(...chunkRows);
	}
	return rows.sort((a, b) => a.chartId - b.chartId);
};

// ---------------------------------------------------------------------------
// User Profiles
// ---------------------------------------------------------------------------

export const getUserProfile = async (
	db: D1Database,
	userId: string
): Promise<UserProfileRow | null> => {
	const orm = createDrizzleDb(db);
	const [row] = await orm
		.select()
		.from(userProfiles)
		.where(eq(userProfiles.userId, userId))
		.limit(1);
	return row ?? null;
};

export const upsertUserProfile = async (
	db: D1Database,
	data: UserProfileInsert
): Promise<UserProfileRow> => {
	const orm = createDrizzleDb(db);
	const [result] = await orm
		.insert(userProfiles)
		.values({ userId: data.userId, username: data.username })
		.onConflictDoUpdate({
			target: userProfiles.userId,
			set: { username: sql`excluded.username` }
		})
		.returning();

	if (!result) throw new Error('Failed to upsert user profile');
	return result;
};

// ---------------------------------------------------------------------------
// Chart Scores
// ---------------------------------------------------------------------------

/**
 * Atomic chart-score replacement: upserts the chart_scores aggregate row and
 * replaces all its scores in a single D1 batch (one transaction), so no partial
 * replacement can commit if any statement fails. The delete and inserts resolve
 * the chart_score row via an execution-time join on (user_id, chart_id) since
 * D1's batch API cannot pipe one statement's RETURNING output into the next.
 *
 * Returns the upserted chart_scores row (from the first statement's RETURNING).
 */
export const upsertChartScoreAndReplaceScores = async (
	db: D1Database,
	params: {
		chartId: number;
		userId: string;
		playCount: number;
		clearCount: number;
		fullCombo: boolean;
		maxCombo: number;
		bestAchievementRate: number | null;
		bestRankLabel: string | null;
		lastPlayedAt: string | null;
		scores: ScoreInsert[];
	}
): Promise<ChartScoreRow> => {
	const orm = createDrizzleDb(db);
	const now = new Date().toISOString();
	const {
		chartId,
		userId,
		playCount,
		clearCount,
		fullCombo,
		maxCombo,
		bestAchievementRate,
		bestRankLabel,
		lastPlayedAt,
		scores: scoreRows
	} = params;

	// The aggregate upsert reads FROM dtx_files JOIN simfiles so the chart
	// must still exist AND remain visible to the caller (published OR owned)
	// at execution time. A chart deleted or unpublished between the visibility
	// check in score.ts and this batch yields zero rows, so RETURNING is empty
	// and the function throws (reported as "write failed").
	const upsert = orm
		.insert(chartScores)
		.select((qb) =>
			qb
				.select({
					id: sql`NULL`.as('id'),
					chartId: dtxFiles.id,
					userId: sql`${userId}`.as('user_id'),
					playCount: sql`${playCount}`.as('play_count'),
					clearCount: sql`${clearCount}`.as('clear_count'),
					fullCombo: sql`${fullCombo ? 1 : 0}`.as('full_combo'),
					maxCombo: sql`${maxCombo}`.as('max_combo'),
					bestAchievementRate: sql`${bestAchievementRate}`.as('best_achievement_rate'),
					bestRankLabel: sql`${bestRankLabel}`.as('best_rank_label'),
					lastPlayedAt: sql`${lastPlayedAt}`.as('last_played_at'),
					createdAt: sql`${now}`.as('created_at'),
					updatedAt: sql`${now}`.as('updated_at')
				})
				.from(dtxFiles)
				.innerJoin(simfiles, eq(simfiles.id, dtxFiles.simfileId))
				.where(
					and(
						eq(dtxFiles.id, chartId),
						or(eq(simfiles.isPublished, 1), eq(simfiles.userId, userId))
					)
				)
		)
		.onConflictDoUpdate({
			target: [chartScores.userId, chartScores.chartId],
			set: {
				playCount: sql`excluded.play_count`,
				clearCount: sql`excluded.clear_count`,
				fullCombo: sql`excluded.full_combo`,
				maxCombo: sql`excluded.max_combo`,
				bestAchievementRate: sql`excluded.best_achievement_rate`,
				bestRankLabel: sql`excluded.best_rank_label`,
				lastPlayedAt: sql`excluded.last_played_at`,
				updatedAt: sql`excluded.updated_at`
			}
		})
		.returning();

	// The delete and score inserts resolve the aggregate row at execution
	// time through the same visibility-gated join. If the chart is no longer
	// visible, they are true no-ops rather than partial writes that replace
	// scores while leaving a stale aggregate.
	const visibleChartScore = () =>
		orm
			.select({ id: chartScores.id })
			.from(chartScores)
			.innerJoin(dtxFiles, eq(dtxFiles.id, chartScores.chartId))
			.innerJoin(simfiles, eq(simfiles.id, dtxFiles.simfileId))
			.where(
				and(
					eq(chartScores.userId, userId),
					eq(chartScores.chartId, chartId),
					or(eq(simfiles.isPublished, 1), eq(simfiles.userId, userId))
				)
			);

	const deleteScores = orm
		.delete(scores)
		.where(inArray(scores.chartScoreId, visibleChartScore()));

	const scoreInserts = scoreRows.map((s) =>
		orm.insert(scores).select((qb) =>
			qb
				.select({
					id: sql`NULL`.as('id'),
					chartScoreId: chartScores.id,
					isBest: sql`${s.isBest ? 1 : 0}`.as('is_best'),
					score: sql`${s.score ?? null}`.as('score'),
					achievementRate: sql`${s.achievementRate ?? null}`.as('achievement_rate'),
					rankLabel: sql`${s.rankLabel ?? null}`.as('rank_label'),
					cleared: sql`${s.cleared == null ? null : s.cleared ? 1 : 0}`.as('cleared'),
					perfect: sql`${s.perfect ?? null}`.as('perfect'),
					great: sql`${s.great ?? null}`.as('great'),
					good: sql`${s.good ?? null}`.as('good'),
					poor: sql`${s.poor ?? null}`.as('poor'),
					miss: sql`${s.miss ?? null}`.as('miss'),
					performedAt: sql`${s.performedAt ?? null}`.as('performed_at'),
					displayOrder: sql`${s.displayOrder ?? null}`.as('display_order'),
					createdAt: sql`(strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))`.as('created_at')
				})
				.from(chartScores)
				.innerJoin(dtxFiles, eq(dtxFiles.id, chartScores.chartId))
				.innerJoin(simfiles, eq(simfiles.id, dtxFiles.simfileId))
				.where(
					and(
						eq(chartScores.userId, userId),
						eq(chartScores.chartId, chartId),
						or(eq(simfiles.isPublished, 1), eq(simfiles.userId, userId))
					)
				)
		)
	);

	const batch = [upsert, deleteScores, ...scoreInserts] as const;
	const batchResults = await orm.batch(batch);
	const chartScore = batchResults[0][0];
	if (!chartScore) throw new Error('Failed to upsert chart_score');
	return chartScore;
};

export const listUserScoredSimfiles = async (
	db: D1Database,
	options: { userId: string; page?: number; pageSize?: number }
): Promise<{ data: SimfileWithDtxFiles[]; count: number }> => {
	const orm = createDrizzleDb(db);
	const pageRaw = options.page ?? 1;
	const pageSizeRaw = options.pageSize ?? 20;
	const page = Number.isFinite(pageRaw) ? Math.max(1, Math.trunc(pageRaw)) : 1;
	const pageSize = Number.isFinite(pageSizeRaw)
		? Math.min(100, Math.max(1, Math.trunc(pageSizeRaw)))
		: 20;
	const offset = (page - 1) * pageSize;

	// Count distinct scored simfiles without fetching all IDs into memory.
	// Apply the visibility filter: a simfile is visible if it is published or
	// owned by the caller. This prevents an unpublish from leaking a simfile's
	// title/artist to someone who previously scored it.
	const [countRow] = await orm
		.select({ cnt: countDistinct(dtxFiles.simfileId) })
		.from(chartScores)
		.innerJoin(dtxFiles, eq(dtxFiles.id, chartScores.chartId))
		.innerJoin(simfiles, eq(simfiles.id, dtxFiles.simfileId))
		.where(
			and(
				eq(chartScores.userId, options.userId),
				or(eq(simfiles.isPublished, 1), eq(simfiles.userId, options.userId))
			)
		);
	const count = countRow?.cnt ?? 0;
	if (count === 0) return { data: [], count: 0 };

	// Page at the SQL level: only fetch the IDs for the requested page.
	const idRows = await orm
		.select({ simfileId: dtxFiles.simfileId })
		.from(chartScores)
		.innerJoin(dtxFiles, eq(dtxFiles.id, chartScores.chartId))
		.innerJoin(simfiles, eq(simfiles.id, dtxFiles.simfileId))
		.where(
			and(
				eq(chartScores.userId, options.userId),
				or(eq(simfiles.isPublished, 1), eq(simfiles.userId, options.userId))
			)
		)
		.groupBy(dtxFiles.simfileId)
		.orderBy(desc(max(chartScores.updatedAt)), desc(dtxFiles.simfileId))
		.limit(pageSize)
		.offset(offset);

	const pageIds = idRows.map((r) => r.simfileId);
	if (pageIds.length === 0) return { data: [], count };

	// The simfile fetch does NOT re-apply the visibility filter: the paged ID
	// query above already filtered by (is_published = 1 OR user_id = ?), so
	// every ID in pageIds is already visible to the caller. Re-filtering here
	// would be redundant (and would silently drop a simfile if it were
	// unpublished between the two queries — but that TOCTOU window is
	// acceptable: the simfile was visible when the page was computed, and the
	// next page request will exclude it).
	const simfileRows = await orm.select().from(simfiles).where(inArray(simfiles.id, pageIds));
	const dtxRows = await orm
		.select({
			id: dtxFiles.id,
			label: dtxFiles.label,
			level: dtxFiles.level,
			r2Key: dtxFiles.r2Key,
			simfileId: dtxFiles.simfileId
		})
		.from(dtxFiles)
		.where(inArray(dtxFiles.simfileId, pageIds))
		.orderBy(asc(dtxFiles.id));

	// Preserve the recency order from the paged ID query (MAX(updated_at) DESC)
	// instead of falling back to id ordering.
	const simfileById = new Map(simfileRows.map((r) => [r.id, r]));
	const data = pageIds
		.map((id) => simfileById.get(id))
		.filter((row): row is SimfileRow => !!row)
		.map((row) => ({
			...withoutDriveSource(row),
			dtxFiles: dtxRows
				.filter((d) => d.simfileId === row.id)
				.map((d) => ({ id: d.id, level: d.level, label: d.label, r2Key: d.r2Key }))
		}));

	return { data, count };
};

/**
 * Batched caller score lookup: fetches the caller's chart_scores +
 * their scores for many charts at once. Two D1 queries per 99-chart chunk
 * (one for the aggregate rows, one for all their scores), so a scored-simfiles
 * page does not fan out into 2 queries per chart. D1 limits each statement to
 * 100 bound parameters; the userId bind leaves 99 slots per chunk.
 * Returned map is keyed by chart id; scores are best-first then display_order.
 */
export const listUserChartScores = async (
	db: D1Database,
	userId: string,
	chartIds: number[]
): Promise<Map<number, { chartScore: ChartScoreRow; scores: ScoreRow[] }>> => {
	const orm = createDrizzleDb(db);
	const result = new Map<number, { chartScore: ChartScoreRow; scores: ScoreRow[] }>();
	// Deduplicate so repeated IDs don't waste bind slots or produce duplicate rows.
	const uniqueChartIds = [...new Set(chartIds)];
	if (uniqueChartIds.length === 0) return result;

	// D1 limits each statement to 100 bound parameters. The chart_scores query
	// also binds userId, so each chunk can hold at most 99 chart IDs.
	const CHUNK_SIZE = 99;
	const chartScoreRows: ChartScoreRow[] = [];
	for (let i = 0; i < uniqueChartIds.length; i += CHUNK_SIZE) {
		const chunk = uniqueChartIds.slice(i, i + CHUNK_SIZE);
		const rows = await orm
			.select()
			.from(chartScores)
			.where(and(eq(chartScores.userId, userId), inArray(chartScores.chartId, chunk)));
		chartScoreRows.push(...rows);
	}
	if (chartScoreRows.length === 0) return result;

	// Chunk the score query by chart_score_id, staying within the 100-param limit.
	const scoreRows: ScoreRow[] = [];
	for (let i = 0; i < chartScoreRows.length; i += CHUNK_SIZE) {
		const chunk = chartScoreRows.slice(i, i + CHUNK_SIZE);
		const rows = await orm
			.select()
			.from(scores)
			.where(
				inArray(
					scores.chartScoreId,
					chunk.map((c) => c.id)
				)
			)
			.orderBy(desc(scores.isBest), asc(scores.displayOrder));
		scoreRows.push(...rows);
	}

	const scoresByChartScoreId = new Map<number, ScoreRow[]>();
	for (const s of scoreRows) {
		const list = scoresByChartScoreId.get(s.chartScoreId);
		if (list) list.push(s);
		else scoresByChartScoreId.set(s.chartScoreId, [s]);
	}

	for (const cs of chartScoreRows) {
		result.set(cs.chartId, {
			chartScore: cs,
			scores: scoresByChartScoreId.get(cs.id) ?? []
		});
	}
	return result;
};
