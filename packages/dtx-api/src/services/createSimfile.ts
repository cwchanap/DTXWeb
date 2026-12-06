import type { D1Database } from '@cloudflare/workers-types';
import { createSimfile, createDtxFiles, deleteSimfile } from '../db/queries';
import type { SimfileRow } from '../db/queries';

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
	publishDate?: string;
	dtxFiles: { label: string; level: number }[];
};

export type CreateSimfileResult = {
	simfile: SimfileRow;
	dtxFiles: { id: number; label: string; level: number }[];
};

export const createSimfileWithDtx = async (
	db: D1Database,
	args: CreateSimfileArgs
): Promise<CreateSimfileResult> => {
	const simfile = await createSimfile(db, {
		title: args.title,
		artist: args.artist,
		bpm: args.bpm,
		userId: args.userId,
		isPublished: args.isPublished,
		displayId: args.displayId,
		downloadUrl: args.downloadUrl,
		previewUrl: args.previewUrl,
		videoPreviewUrl: args.videoPreviewUrl,
		publishDate: args.publishDate
	});

	if (args.dtxFiles.length === 0) {
		return { simfile, dtxFiles: [] };
	}

	try {
		const created = await createDtxFiles(
			db,
			args.dtxFiles.map((f) => ({
				label: f.label,
				level: f.level,
				simfileId: simfile.id
			}))
		);
		return {
			simfile,
			dtxFiles: created.map((d) => ({ id: d.id, label: d.label, level: d.level }))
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
