import DataLoader from 'dataloader';
import type { D1Database } from '@cloudflare/workers-types';
import { listSimfileObjects, type SimfileObjectRow } from '../db/queries';

/** D1 allows 100 bound parameters per statement. */
export const INVENTORY_BATCH_SIZE = 100;

/**
 * One request-scoped inventory loader. `files`, `hasUploadedFiles` and chart
 * fileUrl/fileSizeBytes all read inventory through this instance, so a query
 * selecting several inventory-backed fields for the same songs issues one
 * batch per 100 simfile IDs instead of one query per field.
 */
export const createSimfileInventoryLoader = (
	db: D1Database
): DataLoader<number, SimfileObjectRow[]> =>
	new DataLoader(
		async (simfileIds) => {
			const bySimfileId = await listSimfileObjects(db, [...simfileIds]);
			// DataLoader requires one value per requested key, in input order.
			return simfileIds.map((id) => bySimfileId.get(id) ?? []);
		},
		{ maxBatchSize: INVENTORY_BATCH_SIZE }
	);
