import type { D1Database } from '@cloudflare/workers-types';
import { GraphQLError } from 'graphql';
import { createSimfile, createDtxFiles, deleteSimfile } from '../db/queries';
import type { DriveBackupSettingsGuard, SimfileRow } from '../db/queries';
import { sanitizeFilename } from '../lib/sanitizeFilename';

export type CreateSimfileArgs = {
	userId: string;
	title: string;
	artist: string;
	bpm: number;
	isPublished: boolean;
	displayId: number | null;
	downloadUrl: string | null;
	previewUrl: string | null;
	videoPreviewUrl: string | null;
	/** HPA-1191: private Drive backup source, set only by createLinkedDraft
	 * in the initial insert; the general create path leaves it null. */
	googleDriveSourceFolderId?: string | null;
	/** HPA-1191 fix round 1: when set, the initial insert only lands while
	 * this settings snapshot is still current (else nothing is written). */
	driveBackupSettingsGuard?: DriveBackupSettingsGuard;
	publishDate?: string;
	/** `fileName` is the exact parsed top-level basename, not a label. */
	dtxFiles: { label: string; level: number; fileName: string }[];
};

export type CreateSimfileResult = {
	simfile: SimfileRow;
	dtxFiles: { id: number; label: string; level: number; r2Key: string | null }[];
};

/**
 * R2 limits an object key to 1024 UTF-8 bytes. The simfile ID is unknown until
 * after insertion, so reserve the largest possible `<id>/` prefix (a 19-digit
 * i64 row id plus the slash) when validating the chart suffix.
 */
const MAX_R2_KEY_BYTES = 1024;
const MAX_SIMFILE_ID_PREFIX_BYTES = 20;
const MAX_DTX_SUFFIX_BYTES = MAX_R2_KEY_BYTES - MAX_SIMFILE_ID_PREFIX_BYTES;

const utf8Bytes = new TextEncoder();

const invalidDtxFileName = (fileName: string, reason: string): never => {
	throw new GraphQLError(`Invalid DTX file name: ${reason}`, {
		extensions: { code: 'BAD_USER_INPUT', fileName }
	});
};

/**
 * Validates the raw parsed basename and returns the sanitized key suffix.
 * Runs before `sanitizeFilename` so its time-based fallback can never mask an
 * unusable name, and before any simfile row is inserted. The same sanitizer
 * derives the stored key that `uploadSimfileFile` uses for the uploaded object.
 */
export const sanitizeDtxFileName = (fileName: string): string => {
	if (fileName.trim() === '') invalidDtxFileName(fileName, 'name must not be blank');
	if (fileName.includes('/') || fileName.includes('\\')) {
		invalidDtxFileName(fileName, 'name must be a top-level basename');
	}
	if (/\p{Cc}/u.test(fileName)) {
		invalidDtxFileName(fileName, 'name must not contain control characters');
	}
	if (!/\.dtx$/i.test(fileName)) {
		invalidDtxFileName(fileName, 'name must have a .dtx extension');
	}
	const stem = fileName.slice(0, -4);
	if (stem === '' || /^\.+$/.test(stem)) {
		invalidDtxFileName(fileName, 'name must have a nonempty, non-dot-only stem');
	}

	const sanitized = sanitizeFilename(fileName);
	const sanitizedStem = sanitized.slice(0, -4);
	if (!/\.dtx$/i.test(sanitized) || sanitizedStem === '' || /^\.+$/.test(sanitizedStem)) {
		invalidDtxFileName(fileName, 'sanitized name is not a usable .dtx file');
	}
	if (utf8Bytes.encode(sanitized).byteLength > MAX_DTX_SUFFIX_BYTES) {
		invalidDtxFileName(fileName, 'name is too long for an R2 object key');
	}
	return sanitized;
};

export const createSimfileWithDtx = async (
	db: D1Database,
	args: CreateSimfileArgs
): Promise<CreateSimfileResult> => {
	// Validate every chart name before inserting the simfile row so a rejected
	// payload cannot leave an orphan record behind.
	const sanitizedSuffixes = new Set<string>();
	const validatedDtxFiles = args.dtxFiles.map((file) => {
		const suffix = sanitizeDtxFileName(file.fileName);
		if (sanitizedSuffixes.has(suffix)) {
			invalidDtxFileName(file.fileName, 'duplicate chart file name after sanitization');
		}
		sanitizedSuffixes.add(suffix);
		return { ...file, suffix };
	});

	const simfile = await createSimfile(db, {
		title: args.title,
		artist: args.artist,
		bpm: args.bpm,
		userId: args.userId,
		isPublished: args.isPublished,
		displayId: args.displayId,
		downloadUrl: args.downloadUrl,
		googleDriveSourceFolderId: args.googleDriveSourceFolderId ?? null,
		driveBackupSettingsGuard: args.driveBackupSettingsGuard,
		previewUrl: args.previewUrl,
		videoPreviewUrl: args.videoPreviewUrl,
		publishDate: args.publishDate
	});

	if (validatedDtxFiles.length === 0) {
		return { simfile, dtxFiles: [] };
	}

	try {
		const created = await createDtxFiles(
			db,
			validatedDtxFiles.map((f) => ({
				label: f.label,
				level: f.level,
				simfileId: simfile.id,
				r2Key: `${simfile.id}/${f.suffix}`
			}))
		);
		return {
			simfile,
			dtxFiles: created.map((d) => ({
				id: d.id,
				label: d.label,
				level: d.level,
				r2Key: d.r2Key
			}))
		};
	} catch (err) {
		try {
			await deleteSimfile(db, simfile.id);
		} catch (rollbackErr) {
			// Attach rollback error as cause so both errors are visible during triage.
			if (err instanceof Error) {
				err.cause = rollbackErr;
			}
		}
		throw err;
	}
};
