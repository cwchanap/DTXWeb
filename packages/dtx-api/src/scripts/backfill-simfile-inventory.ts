/**
 * One-time legacy catalog backfill (HPA-1045). Script-only: the Worker reads
 * D1 inventory; this tool derives the initial `simfile_objects` rows and the
 * exact `dtx_files.r2_key` assignments from the existing R2 layout, using the
 * legacy matcher only for rows that are still unmapped.
 *
 * Usage (always dry-run first):
 *   bun run --filter=dtx-api backfill:inventory --env=local
 *   bun run --filter=dtx-api backfill:inventory --env=local --apply --ids=42,43
 *   bun run --filter=dtx-api backfill:inventory --env=pre-prod --check
 *
 * Production apply additionally requires DTX_ALLOW_PRODUCTION_BACKFILL=1.
 * Run it only against a frozen catalog (writes and BGM jobs paused).
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { asc, eq, inArray } from 'drizzle-orm';
import type { D1Database, R2Bucket } from '@cloudflare/workers-types';
import { createDrizzleDb, replaceSimfileObjects, type SimfileObjectValue } from '../db/queries';
import { dtxFiles, simfileObjects, simfiles } from '../db/schema';
import { listAllR2Objects, type R2ObjectMeta } from '../lib/r2Files';
import { workerLogger } from '../lib/workerLogger';
import {
	createR2CatalogObjectReader,
	matchCatalogFiles,
	selectCatalogPreviewKey,
	type CatalogHeaderRead,
	type CatalogMatch,
	type CatalogObjectReader,
	type CatalogTextRead
} from './legacyCatalogMatcher';

export type BackfillMode = 'dry-run' | 'apply' | 'check';
export type BackfillEnv = 'local' | 'pre-prod' | 'production';

export type BackfillChart = {
	id: number;
	simfileId: number;
	label: string;
	level: number;
	r2Key: string | null;
};

export type BackfillSong = { id: number; title: string };

export type InventoryObject = { key: string; size: number; uploaded: string };

export type SongPlan = {
	simfileId: number;
	/** Unmapped rows the matcher can bind; written on apply. */
	assignments: Array<{ chartId: number; r2Key: string }>;
	/** Rows that stay null because the matcher also found no chart. */
	missingChartIds: number[];
	/** Stored keys that disagree with the legacy matcher, or duplicate binds. */
	conflicts: string[];
};

/**
 * Matches stored chart keys against the legacy matcher output. A song with no
 * unresolved row is never reinterpreted: its declared keys are authoritative.
 * With unresolved rows, the matcher ran over the complete ordered row list;
 * previously stored nonnull keys are preserved and any disagreement blocks the
 * song instead of overwriting.
 */
export const planSongBackfill = (charts: BackfillChart[], match: CatalogMatch | null): SongPlan => {
	const plan: SongPlan = {
		simfileId: charts[0]?.simfileId ?? 0,
		assignments: [],
		missingChartIds: [],
		conflicts: []
	};
	if (!charts.some((chart) => chart.r2Key == null)) return plan;
	if (!match) {
		plan.conflicts.push('matcher output missing for a song with unresolved rows');
		return plan;
	}
	if (match.chartKeys.length !== charts.length) {
		plan.conflicts.push(
			`matcher returned ${match.chartKeys.length} rows for ${charts.length} chart rows`
		);
		return plan;
	}

	const assignedKeys = new Set(charts.flatMap((chart) => (chart.r2Key ? [chart.r2Key] : [])));
	for (const [index, chart] of charts.entries()) {
		const matched = match.chartKeys[index] ?? null;
		if (chart.r2Key != null) {
			if (matched !== chart.r2Key) {
				plan.conflicts.push(
					`chart ${chart.id} keeps ${chart.r2Key} but the legacy matcher maps ${
						matched ?? 'no file'
					}`
				);
			}
			continue;
		}
		if (matched == null) {
			plan.missingChartIds.push(chart.id);
			continue;
		}
		if (assignedKeys.has(matched)) {
			plan.conflicts.push(`chart ${chart.id} would duplicate key ${matched}`);
			continue;
		}
		assignedKeys.add(matched);
		plan.assignments.push({ chartId: chart.id, r2Key: matched });
	}
	return plan;
};

export type BackfillIo = {
	listSongs: (simfileIds?: number[]) => Promise<BackfillSong[]>;
	listCharts: (simfileIds: number[]) => Promise<BackfillChart[]>;
	listInventory: (simfileId: number) => Promise<InventoryObject[]>;
	readPreviewKey: (simfileId: number) => Promise<string | null>;
	listObjects: (simfileId: number) => Promise<R2ObjectMeta[]>;
	readText: (key: string, expectedEtag?: string) => Promise<CatalogTextRead>;
	readHeaderLevel: (
		key: string,
		maxBytes: number,
		expectedEtag?: string
	) => Promise<CatalogHeaderRead>;
	replaceSong: (
		simfileId: number,
		objects: InventoryObject[],
		assignments: Array<{ chartId: number; r2Key: string }>
	) => Promise<void>;
	log?: (message: string) => void;
};

export type BackfillProgress = {
	songs: number;
	objects: number;
	assignedCharts: number;
	missingCharts: number;
	/** First few chart id -> exact key pairs, for operator spot-checking. */
	chartKeySamples: string[];
	conflicts: string[];
	errors: string[];
	inventoryMismatches: string[];
};

export type BackfillResult = { exitCode: number; stdout: string; stderr: string };

const errorMessage = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

const inventoryDifferences = (
	actual: InventoryObject[],
	expected: InventoryObject[],
	limit = 5
): string[] => {
	const actualByKey = new Map(actual.map((object) => [object.key, object]));
	const expectedByKey = new Map(expected.map((object) => [object.key, object]));
	const differences: string[] = [];
	for (const expectedObject of expected) {
		const actualObject = actualByKey.get(expectedObject.key);
		if (!actualObject) {
			differences.push(`missing key ${expectedObject.key}`);
			continue;
		}
		const changed = [
			['size', String(actualObject.size), String(expectedObject.size)],
			['uploaded', actualObject.uploaded, expectedObject.uploaded]
		].filter(([, actualValue, expectedValue]) => actualValue !== expectedValue);
		if (changed.length > 0) {
			differences.push(
				`changed key ${expectedObject.key}: ${changed
					.map(
						([field, actualValue, expectedValue]) =>
							`${field} is ${actualValue}, expected ${expectedValue}`
					)
					.join('; ')}`
			);
		}
	}
	for (const actualObject of actual) {
		if (!expectedByKey.has(actualObject.key)) differences.push(`extra key ${actualObject.key}`);
	}
	if (differences.length <= limit) return differences;
	return [
		...differences.slice(0, limit),
		`and ${differences.length - limit} more inventory difference(s)`
	];
};

const formatReport = (progress: BackfillProgress, mode: BackfillMode, env: BackfillEnv): string => {
	const chartKeyLabel =
		mode === 'dry-run'
			? 'proposed chart keys (dry run, not written)'
			: mode === 'apply'
				? 'assigned chart keys'
				: 'chart keys pending assignment';
	return [
		`environment: ${env}`,
		`mode: ${mode}`,
		`songs: ${progress.songs}`,
		`inventory objects: ${progress.objects}`,
		`${chartKeyLabel}: ${progress.assignedCharts}`,
		`representative chart keys: ${progress.chartKeySamples.length}`,
		...progress.chartKeySamples.map((sample) => `  ${sample}`),
		`missing charts (no legacy candidate): ${progress.missingCharts}`,
		`conflicts: ${progress.conflicts.length}`,
		...progress.conflicts.map((conflict) => `  conflict: ${conflict}`),
		`inventory mismatches: ${progress.inventoryMismatches.length}`,
		...progress.inventoryMismatches.map((mismatch) => `  mismatch: ${mismatch}`),
		`errors: ${progress.errors.length}`,
		...progress.errors.map((error) => `  error: ${error}`)
	].join('\n');
};

export const runBackfill = async ({
	mode,
	env,
	simfileIds,
	io
}: {
	mode: BackfillMode;
	env: BackfillEnv;
	simfileIds?: number[];
	io: BackfillIo;
}): Promise<BackfillResult> => {
	const progress: BackfillProgress = {
		songs: 0,
		objects: 0,
		assignedCharts: 0,
		missingCharts: 0,
		chartKeySamples: [],
		conflicts: [],
		errors: [],
		inventoryMismatches: []
	};
	const log = io.log ?? (() => {});
	const reader: CatalogObjectReader = {
		readText: io.readText,
		readHeaderLevel: io.readHeaderLevel
	};

	try {
		const songs = await io.listSongs(simfileIds);
		progress.songs = songs.length;
		const chartsBySong = new Map<number, BackfillChart[]>();
		for (const chart of await io.listCharts(songs.map((song) => song.id))) {
			const list = chartsBySong.get(chart.simfileId);
			if (list) list.push(chart);
			else chartsBySong.set(chart.simfileId, [chart]);
		}
		for (const song of songs) {
			log(`simfile ${song.id}: reading`);
			try {
				const prefix = `${song.id}/`;
				const objects = (await io.listObjects(song.id)).filter(
					// Exact legacy listing filter: exclude only the prefix itself.
					// Nested marker keys are kept.
					(object) => object.key.length > prefix.length
				);
				const charts = (chartsBySong.get(song.id) ?? []).sort((a, b) => a.id - b.id);
				const hasUnresolved = charts.some((chart) => chart.r2Key == null);
				const match = hasUnresolved
					? await matchCatalogFiles(
							objects,
							{
								simfileId: song.id,
								dtxFiles: charts.map((chart) => ({
									label: chart.label,
									level: chart.level
								}))
							},
							reader,
							workerLogger,
							true
						)
					: null;
				const plan = planSongBackfill(charts, match);
				progress.objects += objects.length;
				progress.missingCharts += plan.missingChartIds.length;
				progress.conflicts.push(
					...plan.conflicts.map((conflict) => `simfile ${song.id}: ${conflict}`)
				);

				if (plan.conflicts.length > 0) {
					log(`simfile ${song.id}: conflict, skipped`);
					continue;
				}

				// Count and sample only assignments this song will actually commit
				// (or, in dry-run/check, that are not blocked by a conflict).
				const recordAssignments = () => {
					progress.assignedCharts += plan.assignments.length;
					for (const assignment of plan.assignments.slice(
						0,
						Math.max(0, 5 - progress.chartKeySamples.length)
					)) {
						progress.chartKeySamples.push(
							`chart ${assignment.chartId} -> ${assignment.r2Key}`
						);
					}
				};

				const inventory: InventoryObject[] = objects.map((object) => ({
					key: object.key,
					size: object.size,
					uploaded:
						object.uploaded instanceof Date
							? object.uploaded.toISOString()
							: String(object.uploaded)
				}));

				if (mode === 'check') {
					const actual = await io.listInventory(song.id);
					const differences = inventoryDifferences(actual, inventory);
					if (differences.length > 0) {
						progress.inventoryMismatches.push(
							`simfile ${song.id}: inventory has ${actual.length} rows, expected ${inventory.length}; ${differences.join('; ')}`
						);
					}
					const expectedPreviewKey = selectCatalogPreviewKey(objects, song.id);
					const storedPreviewKey = await io.readPreviewKey(song.id);
					if (storedPreviewKey !== expectedPreviewKey) {
						progress.inventoryMismatches.push(
							`simfile ${song.id}: preview key is ${storedPreviewKey ?? 'null'}, expected ${expectedPreviewKey ?? 'null'}`
						);
					}
					if (plan.assignments.length > 0) {
						progress.inventoryMismatches.push(
							`simfile ${song.id}: ${plan.assignments.length} chart key(s) not assigned`
						);
					}
					recordAssignments();
					log(`simfile ${song.id}: checked`);
					continue;
				}

				if (mode === 'apply') {
					await io.replaceSong(song.id, inventory, plan.assignments);
					recordAssignments();
					log(`simfile ${song.id}: applied ${inventory.length} objects`);
				} else {
					recordAssignments();
					log(`simfile ${song.id}: dry-run, would write ${inventory.length} objects`);
				}
			} catch (error) {
				const message = `simfile ${song.id}: ${errorMessage(error)}`;
				progress.errors.push(message);
				log(message);
			}
		}
	} catch (error) {
		progress.errors.push(errorMessage(error));
	}

	const failed =
		progress.errors.length > 0 ||
		progress.conflicts.length > 0 ||
		(mode === 'check' && progress.inventoryMismatches.length > 0);
	return {
		exitCode: failed ? 1 : 0,
		stdout: formatReport(progress, mode, env),
		stderr: [...progress.conflicts, ...progress.errors].join('\n')
	};
};

export const parseBackfillArgs = (
	args: string[]
): { mode: BackfillMode; env: BackfillEnv; ids?: number[] } => {
	let mode: BackfillMode = 'dry-run';
	let env: BackfillEnv | undefined;
	let ids: number[] | undefined;
	for (const arg of args) {
		if (arg === '--apply' || arg === '--check') {
			if (mode !== 'dry-run') throw new Error('--apply and --check are mutually exclusive');
			mode = arg === '--apply' ? 'apply' : 'check';
			continue;
		}
		if (arg.startsWith('--env=')) {
			const value = arg.slice('--env='.length);
			if (value !== 'local' && value !== 'pre-prod' && value !== 'production') {
				throw new Error(`Unknown environment: ${value}`);
			}
			env = value;
			continue;
		}
		if (arg.startsWith('--ids=')) {
			ids = arg
				.slice('--ids='.length)
				.split(',')
				.filter(Boolean)
				.map((value) => Number(value));
			if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
				throw new Error('--ids must be positive integers');
			}
			continue;
		}
		throw new Error(`Unknown argument: ${arg}`);
	}
	if (!env) throw new Error('--env=local|pre-prod|production is required');
	return { mode, env, ids };
};

const OPERATOR_CONFIGS: Record<BackfillEnv, string> = {
	local: 'operator/wrangler.local.jsonc',
	'pre-prod': 'operator/wrangler.pre-prod.jsonc',
	production: 'operator/wrangler.production.jsonc'
};

const packageRoot = new URL('../../', import.meta.url);

/** Wires Wrangler's getPlatformProxy bindings into the backfill IO. */
const createProxyIo = async (db: D1Database, bucket: R2Bucket): Promise<BackfillIo> => {
	const orm = createDrizzleDb(db);
	const reader = createR2CatalogObjectReader(bucket);
	return {
		listSongs: async (simfileIds) => {
			const rows = await orm
				.select({ id: simfiles.id, title: simfiles.title })
				.from(simfiles)
				.orderBy(asc(simfiles.id));
			const filtered =
				simfileIds && simfileIds.length > 0
					? rows.filter((row) => simfileIds.includes(row.id))
					: rows;
			if (simfileIds && filtered.length !== new Set(simfileIds).size) {
				throw new Error('one or more --ids do not exist');
			}
			return filtered;
		},
		listCharts: async (simfileIds) => {
			const uniqueIds = [...new Set(simfileIds)];
			const rows: BackfillChart[] = [];
			const CHUNK_SIZE = 100;
			for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
				const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
				rows.push(
					...(await orm
						.select({
							id: dtxFiles.id,
							simfileId: dtxFiles.simfileId,
							label: dtxFiles.label,
							level: dtxFiles.level,
							r2Key: dtxFiles.r2Key
						})
						.from(dtxFiles)
						.where(inArray(dtxFiles.simfileId, chunk))
						.orderBy(asc(dtxFiles.simfileId), asc(dtxFiles.id)))
				);
			}
			return rows;
		},
		listInventory: async (simfileId) => {
			const rows = await orm
				.select()
				.from(simfileObjects)
				.where(eq(simfileObjects.simfileId, simfileId))
				.orderBy(asc(simfileObjects.key));
			return rows.map((row) => ({
				key: row.key,
				size: row.size,
				uploaded: row.uploaded
			}));
		},
		readPreviewKey: async (simfileId) => {
			const [row] = await orm
				.select({ previewKey: simfiles.r2PreviewKey })
				.from(simfiles)
				.where(eq(simfiles.id, simfileId))
				.limit(1);
			return row?.previewKey ?? null;
		},
		listObjects: async (simfileId) => {
			const prefix = `${simfileId}/`;
			const objects = await listAllR2Objects(bucket, prefix);
			return objects.filter((object) => object.key.length > prefix.length);
		},
		readText: reader.readText,
		readHeaderLevel: reader.readHeaderLevel,
		replaceSong: async (simfileId, objects, assignments) => {
			const values: SimfileObjectValue[] = objects.map((object) => ({
				key: object.key,
				size: object.size,
				uploaded: object.uploaded
			}));
			await replaceSimfileObjects(db, simfileId, values, assignments);
		}
	};
};

export const runCli = async (
	args: string[],
	env: Record<string, string | undefined> = process.env
): Promise<BackfillResult> => {
	let proxy: { env: Record<string, unknown>; dispose: () => Promise<void> } | undefined;
	try {
		const parsed = parseBackfillArgs(args);
		if (parsed.env === 'production' && parsed.mode === 'apply') {
			if (env.DTX_ALLOW_PRODUCTION_BACKFILL !== '1') {
				throw new Error(
					'production apply requires DTX_ALLOW_PRODUCTION_BACKFILL=1 and explicit authorization'
				);
			}
		}
		const { getPlatformProxy } = await import('wrangler');
		const configPath = fileURLToPath(new URL(OPERATOR_CONFIGS[parsed.env], packageRoot));
		const platformProxy = await getPlatformProxy({
			configPath,
			...(parsed.env === 'local'
				? {
						persist: {
							path:
								env.DTX_BACKFILL_PERSIST_TO ??
								fileURLToPath(new URL('.wrangler/state/v3', packageRoot))
						}
					}
				: { remoteBindings: true })
		});
		proxy = platformProxy;
		const io = await createProxyIo(
			platformProxy.env.DB as D1Database,
			platformProxy.env.DTXFILE_BUCKET as R2Bucket
		);
		return await runBackfill({
			mode: parsed.mode,
			env: parsed.env,
			simfileIds: parsed.ids,
			io: { ...io, log: (message) => console.error(message) }
		});
	} catch (error) {
		return { exitCode: 1, stdout: '', stderr: errorMessage(error) };
	} finally {
		await proxy?.dispose();
	}
};

/** Shared entry point for the Node operator wrapper and direct Bun runs. */
export const main = async (args: string[]): Promise<void> => {
	const result = await runCli(args);
	if (result.stdout) console.log(result.stdout);
	if (result.stderr) console.error(result.stderr);
	process.exitCode = result.exitCode;
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	await main(process.argv.slice(2));
}
