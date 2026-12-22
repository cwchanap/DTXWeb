import { GraphQLError } from 'graphql';
import {
	getSimfile,
	getNextDisplayId,
	listSimfiles,
	listUserScoredSimfiles,
	searchSimfiles,
	updateSimfile,
	updateSimfileDriveFile,
	deleteSimfile,
	hasActiveDrivePublication,
	listUserChartScores,
	type SimfileObjectRow,
	type SimfileUpdate,
	type SimfileWithDtxFiles
} from '../db/queries';
import { builder } from './builder';
import { ChartScoreRef } from './score';
import { toPublicR2Url } from '../lib/r2Files';
import { createSimfileWithDtx } from '../services/createSimfile';
import { reconcileDrivePublicationJob } from '../services/drivePublication';
import type { Ctx } from '../context';

// --- enums ---

export const SimfileScopeEnum = builder.enumType('SimfileScope', {
	values: ['MINE', 'PUBLISHED'] as const
});

export const FileEncodingEnum = builder.enumType('FileEncoding', {
	values: ['SHIFT_JIS', 'UTF_8'] as const
});

// --- object types ---

type DtxFileParent = {
	id: number;
	level: number;
	label: string;
	/** Declared exact key; carried internally for the inventory reader. */
	r2Key: string | null;
	simfile: SimfileWithDtxFiles;
};

/**
 * Returns the value if it is a non-empty, non-whitespace string; otherwise
 * null. The DB can store `''` for preview_url/download_url because the
 * ChartDetail form submits empty inputs as empty strings, and the update
 * resolver passes those through verbatim. Treat such values the same as
 * NULL so the stored preview key is used and clients don't receive a
 * blank URL.
 */
const nonBlank = (value: string | null | undefined): string | null =>
	value != null && value.trim() !== '' ? value : null;

/**
 * Filters a download_url value for both read and write paths.
 *
 * R2 bucket URLs (e.g. `https://chart.hapadona.com/375/bass.ogg`) are
 * drum sample chips, not external download links. The old resolver
 * returned discovered sample-chip URLs as downloadUrl, ChartDetail
 * pre-populated the edit form with that value, and saving wrote it
 * back to the DB — polluting download_url for many simfiles.
 *
 * Non-HTTP(S) values (e.g. `javascript:`, `data:`) are also dropped because
 * clients render download_url directly as an anchor href.
 *
 * This helper strips such values so that:
 *   - the read resolver returns null (renders "download not available")
 *   - all write mutations refuse to persist R2 bucket or non-HTTP(S) URLs
 *
 * Genuine external HTTP(S) links (Google Drive, etc.) are preserved.
 */
const filterDownloadUrl = (
	value: string | null | undefined,
	bucketUrl: string | undefined
): string | null => {
	const url = nonBlank(value);
	if (url == null) return null;
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
	if (bucketUrl) {
		try {
			const bucketHref = new URL(bucketUrl).href.replace(/\/+$/, '');
			if (parsed.href === bucketHref || parsed.href.startsWith(`${bucketHref}/`)) return null;
		} catch {
			// An invalid bucket URL cannot be the generated public R2 base.
		}
	}
	return url;
};

const badDriveInput = (message: string): never => {
	throw new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT' } });
};

const normalizeGoogleDriveFileId = (value: string): string => {
	const trimmed = value.trim();
	if (!trimmed) badDriveInput('Google Drive file ID is required');
	if (trimmed.length > 256) badDriveInput('Google Drive file ID is too long');
	return trimmed;
};

const normalizeGoogleDriveDownloadUrl = (value: string, bucketUrl: string | undefined): string => {
	const trimmed = value.trim();
	if (!trimmed) badDriveInput('Download URL is required');
	if (trimmed.length > 2048) badDriveInput('Download URL is too long');
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new GraphQLError('Download URL must be a valid HTTPS URL', {
			extensions: { code: 'BAD_USER_INPUT' }
		});
	}
	if (parsed.protocol !== 'https:') {
		badDriveInput('Download URL must use HTTPS');
	}
	// Restrict to known Google Drive download hosts so a malicious owner
	// cannot publish an arbitrary HTTPS URL as the simfile download target.
	// `drive.google.com` covers the /uc?id=… redirect form;
	// `drive.usercontent.google.com` covers the direct download endpoint.
	if (
		parsed.hostname !== 'drive.google.com' &&
		parsed.hostname !== 'drive.usercontent.google.com'
	) {
		badDriveInput('Download URL must point to Google Drive');
	}
	if (filterDownloadUrl(trimmed, bucketUrl) == null) {
		badDriveInput('Download URL must not point to the simfile bucket');
	}
	return trimmed;
};

type ChartObject = { r2Key: string; size: number };

/**
 * Hydrates the chart through the shared request chart loader, which uses the
 * existing exact-key/same-song LEFT JOIN. A declared key without an inventory
 * match (or a legacy row without a key) stays unmatched, so fileUrl is null
 * and the size/encoding fields report INTERNAL.
 */
const findChartObject = async (file: DtxFileParent, ctx: Ctx): Promise<ChartObject | undefined> => {
	const rows = await ctx.chartLoader.load(file.simfile.id);
	const row = rows.get(file.id);
	if (!row || row.r2Key == null || row.size == null) return undefined;
	return { r2Key: row.r2Key, size: row.size };
};

const chartFileUrl = (object: ChartObject | undefined, ctx: Ctx): string | null =>
	object ? toPublicR2Url(ctx.env.PUBLIC_SIMFILE_BUCKET_URL, object.r2Key) : null;

/**
 * Returns the chart's inventory row, or throws an INTERNAL GraphQLError if the
 * declared key has no uploaded object. fileUrl stays nullable so the preview
 * query can drop one missing level instead of null-propagating the whole
 * chart; fileSizeBytes/fileEncoding keep the existing missing-chart error.
 */
const requireChartObject = async (file: DtxFileParent, ctx: Ctx): Promise<ChartObject> => {
	const object = await findChartObject(file, ctx);
	if (!object) {
		ctx.logger.error('DTX chart file missing in R2', {
			simfileId: file.simfile.id,
			label: file.label,
			level: file.level
		});
		throw new GraphQLError('DTX chart file not found in R2', {
			extensions: { code: 'INTERNAL' }
		});
	}
	return object;
};

type R2FileEntry = { key: string; size: number; uploaded: string };

const fileEntry = (object: SimfileObjectRow): R2FileEntry => ({
	key: object.key,
	size: object.size,
	uploaded: object.uploaded
});

const DtxFile = builder.objectRef<DtxFileParent>('DtxFile').implement({
	fields: (t) => ({
		id: t.id({ resolve: (file) => String(file.id) }),
		myChartScore: t.loadable({
			type: ChartScoreRef,
			nullable: true,
			// One request-scoped loader per field: list and detail queries both
			// batch the caller's chart scores through listUserChartScores.
			load: async (chartIds: number[], ctx) => {
				if (!ctx.user) return chartIds.map(() => null);
				const scores = await listUserChartScores(ctx.db, ctx.user.id, chartIds);
				return chartIds.map((chartId) => scores.get(chartId) ?? null);
			},
			resolve: (file) => file.id
		}),
		level: t.exposeFloat('level'),
		label: t.exposeString('label'),
		// Nullable + non-throwing: a declared key without an uploaded object
		// returns null instead of an INTERNAL error, so the /preview query (the
		// only consumer that selects fileUrl) can filter that level out rather
		// than null-propagating and killing the entire chart. fileSizeBytes/
		// fileEncoding still throw (they are not selected by the preview query).
		fileUrl: t.string({
			nullable: true,
			resolve: async (file, _args, ctx) => {
				const object = await findChartObject(file, ctx);
				if (!object) {
					ctx.logger.error('DTX chart file missing in R2', {
						simfileId: file.simfile.id,
						label: file.label,
						level: file.level
					});
					return null;
				}
				return chartFileUrl(object, ctx);
			}
		}),
		fileSizeBytes: t.int({
			resolve: async (file, _args, ctx) => (await requireChartObject(file, ctx)).size
		}),
		fileEncoding: t.field({
			type: FileEncodingEnum,
			resolve: async (file, _args, ctx) => {
				// Presence check keeps the existing missing-chart INTERNAL error;
				// encoding is always SHIFT_JIS because the parser treats absence
				// that way.
				await requireChartObject(file, ctx);
				return 'SHIFT_JIS' as const;
			}
		})
	})
});

const R2File = builder
	.objectRef<{ key: string; size: number; uploaded: string }>('R2File')
	.implement({
		fields: (t) => ({
			key: t.exposeString('key'),
			size: t.exposeInt('size'),
			uploaded: t.exposeString('uploaded')
		})
	});

export const SimfileRef = builder.objectRef<SimfileWithDtxFiles>('Simfile').implement({
	fields: (t) => ({
		id: t.id({ resolve: (s) => String(s.id) }),
		title: t.exposeString('title'),
		artist: t.exposeString('artist'),
		bpm: t.exposeFloat('bpm'),
		userId: t.id({ nullable: true, resolve: (s) => s.userId ?? null }),
		isPublished: t.boolean({ resolve: (s) => s.isPublished === 1 }),
		displayId: t.int({ nullable: true, resolve: (s) => s.displayId }),
		googleDriveFileId: t.string({
			nullable: true,
			resolve: (simfile, _args, ctx) =>
				ctx.user?.id === simfile.userId ? (simfile.googleDriveFileId ?? null) : null
		}),
		downloadUrl: t.string({
			nullable: true,
			// Only return the user-set DB download_url when it is a genuine
			// external download link (e.g. Google Drive). See filterDownloadUrl
			// for why R2 bucket URLs are stripped (polluted by old resolver).
			// No R2 fallback: only external links are returned.
			resolve: (s, _args, ctx) =>
				filterDownloadUrl(s.downloadUrl, ctx.env.PUBLIC_SIMFILE_BUCKET_URL)
		}),
		previewUrl: t.string({
			nullable: true,
			// Explicit DB override wins; otherwise the stored key discovered by
			// the inventory writer (or the one-time backfill) is served. No R2
			// list/header probe at read time.
			resolve: (s, _args, ctx) =>
				nonBlank(s.previewUrl) ??
				(s.r2PreviewKey
					? toPublicR2Url(ctx.env.PUBLIC_SIMFILE_BUCKET_URL, s.r2PreviewKey)
					: null)
		}),
		videoPreviewUrl: t.string({ nullable: true, resolve: (s) => s.videoPreviewUrl }),
		publishDate: t.string({ resolve: (s) => s.publishDate }),
		createdAt: t.string({ resolve: (s) => s.createdAt }),
		updatedAt: t.string({ resolve: (s) => s.updatedAt }),
		genre: t.string({ nullable: true, resolve: () => null }),
		tags: t.stringList({ resolve: () => [] }),
		durationSeconds: t.int({ nullable: true, resolve: () => null }),
		dtxFiles: t.field({
			type: [DtxFile],
			resolve: (s, _args, ctx) =>
				s.dtxFiles
					.map((file) => ({ ...file, simfile: s }))
					.filter((file): file is DtxFileParent => {
						if (file.id == null) {
							ctx.logger.warn('DTX file row missing id, skipping', {
								simfileId: s.id
							});
							return false;
						}
						return true;
					})
		}),
		files: t.field({
			type: [R2File],
			resolve: async (s, _args, ctx) => (await ctx.inventoryLoader.load(s.id)).map(fileEntry)
		}),
		hasUploadedFiles: t.boolean({
			resolve: async (s, _args, ctx) => {
				try {
					// Preview images/audio alone are not catalog content.
					return await ctx.inventoryExistenceLoader.load(s.id);
				} catch {
					return false;
				}
			}
		})
	})
});

export const SimfileConnectionRef = builder
	.objectRef<{ data: SimfileWithDtxFiles[]; count: number }>('SimfileConnection')
	.implement({
		fields: (t) => ({
			data: t.field({
				type: [SimfileRef],
				// Inventory fields batch through the shared request loaders, so
				// the connection itself has no selection-walking prefetch.
				resolve: (c) => c.data
			}),
			count: t.exposeInt('count')
		})
	});

export const SimfileSearchResultRef = builder
	.objectRef<{
		id: number;
		title: string;
		artist: string;
		bpm: number;
		isPublished: 0 | 1;
	}>('SimfileSearchResult')
	.implement({
		fields: (t) => ({
			id: t.id({ resolve: (s) => String(s.id) }),
			title: t.exposeString('title'),
			artist: t.exposeString('artist'),
			bpm: t.exposeFloat('bpm'),
			isPublished: t.boolean({ resolve: (s) => s.isPublished === 1 })
		})
	});

export const DeleteResultRef = builder
	.objectRef<{
		id: string;
		deleted: boolean;
		partialDeletion?: boolean;
		message?: string;
	}>('DeleteResult')
	.implement({
		fields: (t) => ({
			id: t.exposeID('id'),
			deleted: t.exposeBoolean('deleted'),
			partialDeletion: t.exposeBoolean('partialDeletion', { nullable: true }),
			message: t.exposeString('message', { nullable: true })
		})
	});

// --- input types (registered now; consumers added in later tasks) ---

export const DtxFileInput = builder.inputType('DtxFileInput', {
	fields: (t) => ({
		label: t.string({ required: true }),
		level: t.float({ required: true }),
		// Exact top-level parsed basename; required so a chart is stored with
		// the key its upload will produce instead of being matched later.
		fileName: t.string({ required: true })
	})
});

export const CreateSimfileInput = builder.inputType('CreateSimfileInput', {
	fields: (t) => ({
		title: t.string({ required: false }),
		artist: t.string({ required: false }),
		bpm: t.float({ required: true }),
		isPublished: t.boolean({ required: false }),
		displayId: t.int({ required: false }),
		downloadUrl: t.string({ required: false }),
		previewUrl: t.string({ required: false }),
		videoPreviewUrl: t.string({ required: false }),
		publishDate: t.string({ required: false }),
		dtxFiles: t.field({ type: [DtxFileInput], required: false })
	})
});

export const UpdateSimfileInput = builder.inputType('UpdateSimfileInput', {
	fields: (t) => ({
		title: t.string({ required: false }),
		artist: t.string({ required: false }),
		bpm: t.float({ required: false }),
		isPublished: t.boolean({ required: false }),
		displayId: t.int({ required: false }),
		downloadUrl: t.string({ required: false }),
		previewUrl: t.string({ required: false }),
		videoPreviewUrl: t.string({ required: false }),
		publishDate: t.string({ required: false })
	})
});

// --- Query.simfile ---

builder.queryField('simfile', (t) =>
	t.field({
		type: SimfileRef,
		nullable: true,
		args: { id: t.arg.id({ required: true }) },
		authScopes: (_root, args) => ({ publicOrOwner: { simfileId: String(args.id) } }),
		resolve: async (_root, { id }, ctx) => {
			const numeric = Number(id);
			if (!Number.isSafeInteger(numeric)) {
				throw new GraphQLError('Invalid simfile id', {
					extensions: { code: 'BAD_USER_INPUT' }
				});
			}
			const row = await getSimfile(ctx.db, numeric);
			if (!row) return null;
			// Defense-in-depth: re-verify visibility after fetch.  If the
			// simfile was inserted between the publicOrOwner scope check and
			// here (scope passed because the row was missing), enforce the
			// same is_published / ownership rules on the actual row. Only the
			// canonical 1 value is public; the migrated column allows other
			// integers that previous mapping treated as private.
			if (row.isPublished !== 1 && row.userId !== ctx.user?.id) {
				return null;
			}
			return row;
		}
	})
);

// --- Query.nextDisplayId ---

builder.queryField('nextDisplayId', (t) =>
	t.int({
		authScopes: { user: true },
		resolve: async (_root, _args, ctx) => getNextDisplayId(ctx.db, ctx.user!.id)
	})
);

// --- Query.simfiles ---

builder.queryField('simfiles', (t) =>
	t.field({
		type: SimfileConnectionRef,
		args: {
			scope: t.arg({ type: SimfileScopeEnum, required: true }),
			search: t.arg.string({ required: false }),
			page: t.arg.int({ required: false, defaultValue: 1 }),
			pageSize: t.arg.int({ required: false, defaultValue: 20 })
		},
		resolve: async (_root, args, ctx) => {
			if (args.scope === 'MINE' && !ctx.user) {
				throw new GraphQLError('Authentication required for scope MINE', {
					extensions: { code: 'UNAUTHORIZED' }
				});
			}
			return listSimfiles(ctx.db, {
				userId: args.scope === 'MINE' ? ctx.user!.id : undefined,
				publishedOnly: args.scope === 'PUBLISHED',
				search: args.search ?? undefined,
				page: args.page ?? 1, // defaultValue may not narrow to non-null in this Pothos version
				pageSize: args.pageSize ?? 20 // defaultValue may not narrow to non-null in this Pothos version
			});
		}
	})
);

// --- Query.myScoredSimfiles ---

builder.queryField('myScoredSimfiles', (t) =>
	t.field({
		type: SimfileConnectionRef,
		args: {
			page: t.arg.int({ required: false, defaultValue: 1 }),
			pageSize: t.arg.int({ required: false, defaultValue: 20 })
		},
		authScopes: { user: true },
		resolve: async (_root, args, ctx) =>
			listUserScoredSimfiles(ctx.db, {
				userId: ctx.user!.id,
				page: args.page ?? 1,
				pageSize: args.pageSize ?? 20
			})
	})
);

// --- Query.simfileSearch ---

builder.queryField('simfileSearch', (t) =>
	t.field({
		type: [SimfileSearchResultRef],
		args: {
			query: t.arg.string({ required: true }),
			excludeIds: t.arg.idList({ required: false }),
			limit: t.arg.int({ required: false, defaultValue: 8 })
		},
		authScopes: { user: true },
		resolve: async (_root, args, ctx) => {
			const trimmed = args.query.trim();
			if (!trimmed) return [];
			const excludeIds = (args.excludeIds ?? [])
				.map((id) => Number(id))
				.filter((n) => Number.isSafeInteger(n) && n > 0);
			return searchSimfiles(ctx.db, {
				query: trimmed,
				userId: ctx.user!.id,
				excludeIds,
				limit: args.limit ?? 8 // defaultValue may not narrow to non-null in this Pothos version
			});
		}
	})
);

// --- Mutation.createSimfile ---

builder.mutationField('createSimfile', (t) =>
	t.field({
		type: SimfileRef,
		args: { input: t.arg({ type: CreateSimfileInput, required: true }) },
		authScopes: { user: true },
		resolve: async (_root, { input }, ctx) => {
			if (!Number.isFinite(input.bpm)) {
				throw new GraphQLError('Invalid bpm', { extensions: { code: 'BAD_USER_INPUT' } });
			}
			if (input.publishDate != null && Number.isNaN(Date.parse(input.publishDate))) {
				throw new GraphQLError('Invalid publishDate', {
					extensions: { code: 'BAD_USER_INPUT' }
				});
			}

			const { simfile, dtxFiles } = await createSimfileWithDtx(ctx.db, {
				userId: ctx.user!.id,
				title: input.title ?? '',
				artist: input.artist ?? '',
				bpm: input.bpm,
				isPublished: input.isPublished ?? false,
				displayId: input.displayId ?? null,
				downloadUrl: filterDownloadUrl(
					input.downloadUrl,
					ctx.env.PUBLIC_SIMFILE_BUCKET_URL
				),
				previewUrl: input.previewUrl ?? null,
				videoPreviewUrl: input.videoPreviewUrl ?? null,
				publishDate: input.publishDate ?? undefined,
				dtxFiles: (input.dtxFiles ?? []).map((f) => ({
					label: f.label,
					level: f.level,
					fileName: f.fileName
				}))
			});

			// A mutation can change what a later field in the same request may
			// read; drop any cached inventory/join rows for the affected song.
			ctx.inventoryLoader.clear(simfile.id);
			ctx.inventoryExistenceLoader.clear(simfile.id);
			ctx.chartLoader.clear(simfile.id);
			// Never carry the private backup source into the general projection.
			const { googleDriveSourceFolderId: omittedSource, ...general } = simfile;
			void omittedSource;
			return { ...general, dtxFiles };
		}
	})
);

// --- Mutation.updateSimfileDriveFile ---

const resolveUpdateSimfileDriveFile = async (
	ctx: Ctx,
	id: string,
	googleDriveFileId: string,
	downloadUrl: string,
	guards?: { expectedPreviousDriveFileId?: string; expectNoExistingDriveFile?: boolean }
): Promise<SimfileWithDtxFiles> => {
	const numeric = Number(id);
	if (!Number.isSafeInteger(numeric)) {
		throw new GraphQLError('Invalid simfile id', {
			extensions: { code: 'BAD_USER_INPUT' }
		});
	}

	const existing = await getSimfile(ctx.db, numeric);
	if (!existing) {
		throw new GraphQLError('Simfile not found', {
			extensions: { code: 'NOT_FOUND' }
		});
	}
	if (existing.userId !== ctx.user!.id) {
		throw new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
	}

	const normalizedDriveFileId = normalizeGoogleDriveFileId(googleDriveFileId);
	const normalizedDownloadUrl = normalizeGoogleDriveDownloadUrl(
		downloadUrl,
		ctx.env.PUBLIC_SIMFILE_BUCKET_URL
	);

	try {
		await updateSimfileDriveFile(ctx.db, numeric, ctx.user!.id, {
			googleDriveFileId: normalizedDriveFileId,
			downloadUrl: normalizedDownloadUrl,
			expectedPreviousDriveFileId: guards?.expectedPreviousDriveFileId,
			expectNoExistingDriveFile: guards?.expectNoExistingDriveFile
		});
	} catch (error) {
		if (guards && error instanceof Error && error.message.includes('Drive binding mismatch')) {
			throw new GraphQLError(
				'Simfile Drive binding changed since the expected previous value',
				{ extensions: { code: 'DRIVE_BINDING_MISMATCH' } }
			);
		}
		if (error instanceof Error && error.message.includes('not found')) {
			throw new GraphQLError('Simfile not found', {
				extensions: { code: 'NOT_FOUND' }
			});
		}
		throw error;
	}

	const full = await getSimfile(ctx.db, numeric);
	if (!full) {
		throw new GraphQLError('Simfile not found', {
			extensions: { code: 'NOT_FOUND' }
		});
	}
	ctx.inventoryLoader.clear(numeric);
	ctx.inventoryExistenceLoader.clear(numeric);
	ctx.chartLoader.clear(numeric);
	return full;
};

builder.mutationField('updateSimfileDriveFile', (t) =>
	t.field({
		type: SimfileRef,
		args: {
			id: t.arg.id({ required: true }),
			googleDriveFileId: t.arg.string({ required: true }),
			downloadUrl: t.arg.string({ required: true })
		},
		authScopes: (_root, args) => ({ owner: { simfileId: String(args.id) } }),
		resolve: async (_root, { id, googleDriveFileId, downloadUrl }, ctx) =>
			resolveUpdateSimfileDriveFile(ctx, String(id), googleDriveFileId, downloadUrl)
	})
);

// --- Mutation.updateSimfileDriveFileGuarded ---
//
// Desktop-only variant of `updateSimfileDriveFile` that adds
// optimistic-concurrency guard arguments (`expectedPreviousDriveFileId` /
// `expectNoExistingDriveFile`). The desktop Tauri client uses these to
// prevent a TOCTOU race where a concurrent replacement on another device
// could be silently overwritten. The web client does not participate in
// Drive binding ownership and therefore calls the base
// `updateSimfileDriveFile` mutation instead. Splitting the two keeps the
// guard surface out of the public web schema while keeping it in the shared
// API service for the desktop client.

builder.mutationField('updateSimfileDriveFileGuarded', (t) =>
	t.field({
		type: SimfileRef,
		args: {
			id: t.arg.id({ required: true }),
			googleDriveFileId: t.arg.string({ required: true }),
			downloadUrl: t.arg.string({ required: true }),
			expectedPreviousDriveFileId: t.arg.string({ required: false }),
			expectNoExistingDriveFile: t.arg.boolean({ required: false })
		},
		authScopes: (_root, args) => ({ owner: { simfileId: String(args.id) } }),
		resolve: async (
			_root,
			{
				id,
				googleDriveFileId,
				downloadUrl,
				expectedPreviousDriveFileId,
				expectNoExistingDriveFile
			},
			ctx
		) =>
			resolveUpdateSimfileDriveFile(
				ctx,
				String(id),
				googleDriveFileId,
				downloadUrl,
				expectedPreviousDriveFileId != null || expectNoExistingDriveFile != null
					? {
							expectedPreviousDriveFileId: expectedPreviousDriveFileId ?? undefined,
							expectNoExistingDriveFile: expectNoExistingDriveFile ?? undefined
						}
					: undefined
			)
	})
);

// --- Mutation.updateSimfile ---

builder.mutationField('updateSimfile', (t) =>
	t.field({
		type: SimfileRef,
		args: {
			id: t.arg.id({ required: true }),
			input: t.arg({ type: UpdateSimfileInput, required: true })
		},
		authScopes: (_root, args) => ({ owner: { simfileId: String(args.id) } }),
		resolve: async (_root, { id, input }, ctx) => {
			const numeric = Number(id);
			if (!Number.isSafeInteger(numeric)) {
				throw new GraphQLError('Invalid simfile id', {
					extensions: { code: 'BAD_USER_INPUT' }
				});
			}

			// Defense-in-depth: re-verify the row exists and belongs to the
			// authenticated user.  The owner scope intentionally passes for
			// missing simfiles so the resolver can return NOT_FOUND, but that
			// opens a theoretical TOCTOU window.  Re-reading the row here
			// closes it.
			const existing = await getSimfile(ctx.db, numeric);
			if (!existing) {
				throw new GraphQLError('Simfile not found', {
					extensions: { code: 'NOT_FOUND' }
				});
			}
			if (existing.userId !== ctx.user!.id) {
				throw new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
			}

			const updateData: SimfileUpdate = {};
			if (input.title != null) updateData.title = input.title;
			if (input.artist != null) updateData.artist = input.artist;
			if (input.bpm != null) {
				if (!Number.isFinite(input.bpm)) {
					throw new GraphQLError('Invalid bpm', {
						extensions: { code: 'BAD_USER_INPUT' }
					});
				}
				updateData.bpm = input.bpm;
			}
			if (input.isPublished != null) updateData.isPublished = input.isPublished;
			if (input.displayId !== undefined) updateData.displayId = input.displayId;
			// When the row is Drive-bound (google_drive_file_id is set), the
			// download_url is owned by the `updateSimfileDriveFile` mutation,
			// which atomically updates both fields with optimistic-concurrency
			// guards.  Allowing a generic `updateSimfile` call to independently
			// overwrite download_url would break the invariant
			// (file_id <-> url) and reintroduce the cross-device race where a
			// stale cached URL overwrites a newer binding URL without
			// touching the file ID.  Silently drop the field here so existing
			// clients (web chart editor, desktop generic saves) that still send
			// a cached downloadUrl do not corrupt the pair.  An intentional
			// switch to a manually managed URL must go through an explicit
			// operation that atomically clears google_drive_file_id.
			if (input.downloadUrl !== undefined && !existing.googleDriveFileId) {
				const downloadUrl = filterDownloadUrl(
					input.downloadUrl,
					ctx.env.PUBLIC_SIMFILE_BUCKET_URL
				);
				if (nonBlank(input.downloadUrl) != null && downloadUrl == null) {
					throw new GraphQLError('Invalid downloadUrl', {
						extensions: { code: 'BAD_USER_INPUT' }
					});
				}
				updateData.downloadUrl = downloadUrl;
			}
			if (input.previewUrl !== undefined) updateData.previewUrl = input.previewUrl;
			if (input.videoPreviewUrl !== undefined)
				updateData.videoPreviewUrl = input.videoPreviewUrl;
			if (input.publishDate != null) {
				if (Number.isNaN(Date.parse(input.publishDate))) {
					throw new GraphQLError('Invalid publishDate', {
						extensions: { code: 'BAD_USER_INPUT' }
					});
				}
				updateData.publishDate = input.publishDate;
			}

			if (Object.keys(updateData).length === 0) {
				throw new GraphQLError('No fields to update', {
					extensions: { code: 'BAD_USER_INPUT' }
				});
			}

			try {
				const updatedRow = await updateSimfile(ctx.db, numeric, updateData);
				// Re-read to get the joined DTX files; fall back to the authoritative
				// RETURNING row if the simfile is concurrently deleted between
				// update and read (avoids a false NOT_FOUND on a successful update).
				const full = await getSimfile(ctx.db, numeric);
				ctx.inventoryLoader.clear(numeric);
				ctx.inventoryExistenceLoader.clear(numeric);
				ctx.chartLoader.clear(numeric);
				if (full) return full;
				const { googleDriveSourceFolderId: omittedSource, ...general } = updatedRow;
				void omittedSource;
				return { ...general, dtxFiles: [] };
			} catch (err) {
				if (err instanceof Error && err.message.includes('not found')) {
					throw new GraphQLError('Simfile not found', {
						extensions: { code: 'NOT_FOUND' }
					});
				}
				throw err;
			}
		}
	})
);

// --- Mutation.deleteSimfile ---

builder.mutationField('deleteSimfile', (t) =>
	t.field({
		type: DeleteResultRef,
		args: { id: t.arg.id({ required: true }) },
		authScopes: (_root, args) => ({ owner: { simfileId: String(args.id) } }),
		resolve: async (_root, { id }, ctx) => {
			const numeric = Number(id);
			if (!Number.isSafeInteger(numeric)) {
				throw new GraphQLError('Invalid simfile id', {
					extensions: { code: 'BAD_USER_INPUT' }
				});
			}

			// Verify the DB row exists AND belongs to the caller before
			// touching R2 objects.  The owner scope intentionally passes for
			// missing simfiles so the resolver can return NOT_FOUND, but that
			// opens a theoretical TOCTOU window.  Re-reading here closes it
			// and ensures we never act on a row the user doesn't own.
			const existing = await getSimfile(ctx.db, numeric);
			if (!existing) {
				throw new GraphQLError('Simfile not found', {
					extensions: { code: 'NOT_FOUND' }
				});
			}
			if (existing.userId !== ctx.user!.id) {
				throw new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
			}
			// A publication whose Workflow was lost releases the song first. A running one holds it:
			// refuse before any R2 work. The guarded D1 batch below repeats this check against races.
			await reconcileDrivePublicationJob(ctx.env, numeric);
			if (await hasActiveDrivePublication(ctx.db, numeric)) {
				throw new GraphQLError('A Drive publication is running for this song', {
					extensions: { code: 'CONFLICT' }
				});
			}

			// Port of dtx-web's cursor-paginated R2 list+delete.
			// Hard cap iterations so a misbehaving R2 (or test mock) can't loop us
			// into the Worker CPU limit; 1000 pages × 1000 keys = 1M objects max.
			// Phase 1: collect all keys before deleting anything so a later list
			// failure doesn't leave a partially-deleted prefix with a live DB row.
			const MAX_PAGES = 1000;
			let cursor: string | undefined;
			let truncated = true;
			let pages = 0;
			const allKeys: string[] = [];
			while (truncated) {
				if (++pages > MAX_PAGES) {
					ctx.logger.error('R2 pagination exceeded MAX_PAGES while deleting', {
						simfileId: numeric
					});
					throw new GraphQLError('Failed to list all files for deletion', {
						extensions: { code: 'INTERNAL' }
					});
				}
				let listResult;
				try {
					listResult = await ctx.r2.list({
						prefix: `${numeric}/`,
						limit: 1000,
						cursor
					});
				} catch (err) {
					ctx.logger.error('R2 list failed while deleting', {
						simfileId: numeric,
						error: err instanceof Error ? err.message : String(err)
					});
					throw new GraphQLError('Failed to list files for deletion', {
						extensions: { code: 'INTERNAL' }
					});
				}
				const objects = listResult.objects ?? [];
				for (const obj of objects) {
					allKeys.push(obj.key);
				}
				truncated = listResult.truncated === true;
				if (truncated) {
					const nextCursor = (listResult as { cursor?: string }).cursor;
					if (!nextCursor || nextCursor === cursor) {
						ctx.logger.error('R2 pagination stalled while deleting', {
							simfileId: numeric
						});
						throw new GraphQLError('Failed to list all files for deletion', {
							extensions: { code: 'INTERNAL' }
						});
					}
					cursor = nextCursor;
				}
			}

			// Phase 2: the guarded D1 batch runs first. A batch refused by a publication
			// that started after the check above throws here, so no R2 object is touched.
			try {
				await deleteSimfile(ctx.db, numeric);
			} catch (err) {
				if (err instanceof Error && err.message.includes('not found')) {
					throw new GraphQLError('Simfile not found', {
						extensions: { code: 'NOT_FOUND' }
					});
				}
				if (err instanceof Error && err.message.includes('publication is active')) {
					throw new GraphQLError('A Drive publication is running for this song', {
						extensions: { code: 'CONFLICT' }
					});
				}
				throw err;
			}
			ctx.inventoryLoader.clear(numeric);
			ctx.inventoryExistenceLoader.clear(numeric);
			ctx.chartLoader.clear(numeric);

			// Phase 3: delete collected keys in bounded chunks to avoid exhausting
			// Worker memory or R2 subrequest concurrency. Failures are logged and
			// reported as a partial deletion; the database rows are already gone.
			const DELETE_CHUNK_SIZE = 50;
			const allFailures: string[] = [];
			for (let i = 0; i < allKeys.length; i += DELETE_CHUNK_SIZE) {
				const chunk = allKeys.slice(i, i + DELETE_CHUNK_SIZE);
				const results = await Promise.allSettled(chunk.map((key) => ctx.r2.delete(key)));
				const failed = results
					.map((r, j) => (r.status === 'rejected' ? chunk[j] : null))
					.filter((k): k is string => k !== null);
				allFailures.push(...failed);
			}
			if (allFailures.length > 0) {
				ctx.logger.error('R2 delete failed for some objects while deleting simfile', {
					simfileId: numeric,
					failedKeys: allFailures
				});
			}

			return {
				id: String(numeric),
				deleted: true,
				partialDeletion: allFailures.length > 0 ? true : undefined,
				message:
					allFailures.length > 0
						? `${allFailures.length} file(s) could not be deleted from storage`
						: undefined
			};
		}
	})
);
