import DataLoader from 'dataloader';
import type { D1Database } from '@cloudflare/workers-types';
import {
	listChartsWithObjects,
	listSimfileContentExistence,
	listSimfileObjects,
	type ChartObjectRow,
	type SimfileObjectRow
} from '../db/queries';

/** D1 allows 100 bound parameters per statement. */
export const INVENTORY_BATCH_SIZE = 100;

/**
 * One request-scoped inventory loader. `files` and `hasUploadedFiles` read
 * inventory through this instance, so a query selecting both for the same
 * songs issues one batch per 100 simfile IDs instead of one query per field.
 * Chart fileUrl/fileSizeBytes hydrate through the chart loader below, which
 * joins the declared key to inventory.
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

/**
 * Batched boolean loader for list pages that need only catalog-content
 * existence, excluding preview.jpg/preview.mp3. Kept separate from the full
 * inventory loader so those pages do not hydrate every object row.
 */
export const createSimfileContentExistenceLoader = (db: D1Database): DataLoader<number, boolean> =>
	new DataLoader(
		async (simfileIds) => {
			const existsBySimfileId = await listSimfileContentExistence(db, [...simfileIds]);
			return simfileIds.map((id) => existsBySimfileId.get(id) ?? false);
		},
		{ maxBatchSize: INVENTORY_BATCH_SIZE }
	);

/**
 * One request-scoped chart loader. Chart hydration uses the existing exact
 * (simfile_id, r2_key) LEFT JOIN so a list/detail query issues one join query
 * per 100 simfiles instead of matching inventory rows per chart. `files` and
 * `hasUploadedFiles` stay on the inventory loader above.
 */
export const createSimfileChartLoader = (
	db: D1Database
): DataLoader<number, Map<number, ChartObjectRow>> =>
	new DataLoader(
		async (simfileIds) => {
			const rows = await listChartsWithObjects(db, [...simfileIds]);
			const bySimfileId = new Map<number, Map<number, ChartObjectRow>>(
				simfileIds.map((id) => [id, new Map()])
			);
			for (const row of rows) bySimfileId.get(row.simfileId)?.set(row.chartId, row);
			return simfileIds.map((id) => bySimfileId.get(id) ?? new Map());
		},
		{ maxBatchSize: INVENTORY_BATCH_SIZE }
	);
