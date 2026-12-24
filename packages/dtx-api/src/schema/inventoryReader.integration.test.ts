// @vitest-environment node
//
// Real-D1 GraphQL reader tests: the Worker-level read path resolves files,
// chart URLs/sizes, preview and scores from D1 alone. The R2 binding is a real
// instrumented Miniflare bucket, so a list/head/get call is visible and fails
// the zero-probe assertions.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { Miniflare } from 'miniflare';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { D1Database, R2Bucket } from '@cloudflare/workers-types';
import { makeCtx, makeEnv, runQuery, instrumentR2Bucket } from './simfileTestHarness';

vi.setConfig({ testTimeout: 20_000, hookTimeout: 30_000 });

const MIGRATIONS_DIR = join(__dirname, '..', '..', 'd1-migrations');
const stripComments = (sql: string): string =>
	sql
		.split('\n')
		.filter((line) => !line.trim().startsWith('--'))
		.join('\n');
const splitStatements = (sql: string): string[] =>
	sql
		.split(';')
		.map((statement) => statement.trim())
		.filter((statement) => statement.length > 0);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR)
	.filter((fileName) => /^\d{4}_.+\.sql$/.test(fileName))
	.sort()
	.map((fileName) =>
		splitStatements(stripComments(readFileSync(join(MIGRATIONS_DIR, fileName), 'utf8')))
	);

let mf: Miniflare;
let db: D1Database;
let bucket: R2Bucket;

beforeAll(async () => {
	mf = new Miniflare({
		modules: [
			{
				type: 'ESModule',
				path: 'index.js',
				contents: 'export default { async fetch() { return new Response("ok"); } }'
			}
		],
		d1Databases: ['TEST_DB'],
		r2Buckets: ['TEST_BUCKET']
	});
	db = await mf.getD1Database('TEST_DB');
	bucket = (await mf.getR2Bucket('TEST_BUCKET')) as unknown as R2Bucket;
	for (const statements of MIGRATIONS) {
		await db.batch(statements.map((statement) => db.prepare(statement)));
	}
});

afterAll(async () => {
	await mf.dispose();
});

beforeEach(async () => {
	for (const table of [
		'scores',
		'chart_scores',
		'simfile_objects',
		'dtx_files',
		'simfiles',
		'user_profiles'
	]) {
		await db.prepare(`DELETE FROM ${table}`).run();
	}
});

const insertSimfile = async (
	id: number,
	options: {
		userId?: string;
		published?: 0 | 1;
		previewUrl?: string | null;
		r2PreviewKey?: string | null;
	} = {}
): Promise<void> => {
	await db
		.prepare(
			`INSERT INTO simfiles (id, title, artist, bpm, user_id, is_published, display_id, preview_url, r2_preview_key)
			 VALUES (?, ?, 'A', 120, ?, ?, ?, ?, ?)`
		)
		.bind(
			id,
			`Song ${id}`,
			options.userId ?? 'u1',
			options.published ?? 1,
			id,
			options.previewUrl ?? null,
			options.r2PreviewKey ?? null
		)
		.run();
};

const insertChart = async (
	id: number,
	simfileId: number,
	label: string,
	level: number,
	r2Key: string | null
): Promise<void> => {
	await db
		.prepare(
			'INSERT INTO dtx_files (id, simfile_id, label, level, r2_key) VALUES (?, ?, ?, ?, ?)'
		)
		.bind(id, simfileId, label, level, r2Key)
		.run();
};

const insertObject = async (
	key: string,
	simfileId: number,
	size = 10,
	uploaded = '2026-08-27T05:00:00.000Z'
): Promise<void> => {
	await db
		.prepare(
			'INSERT INTO simfile_objects (key, simfile_id, size, uploaded) VALUES (?, ?, ?, ?)'
		)
		.bind(key, simfileId, size, uploaded)
		.run();
};

const insertChartScore = async (
	chartId: number,
	userId: string,
	playCount: number
): Promise<void> => {
	await db
		.prepare(
			`INSERT INTO chart_scores
			 (id, chart_id, user_id, play_count, clear_count, full_combo, max_combo,
			  best_achievement_rate, best_rank_label, last_played_at, created_at, updated_at)
			 VALUES (?, ?, ?, ?, 1, 1, 100, 90, 'S', NULL, 't', 't')`
		)
		.bind(chartId * 10, chartId, userId, playCount)
		.run();
	await db
		.prepare(
			`INSERT INTO scores (chart_score_id, is_best, score, created_at)
			 VALUES (?, 1, 900000, 't')`
		)
		.bind(chartId * 10)
		.run();
};

type CountingDb = {
	db: D1Database;
	inventoryQueries: string[];
	existenceQueries: string[];
	chartJoinQueries: string[];
};
const countInventoryQueries = (): CountingDb => {
	const inventoryQueries: string[] = [];
	const existenceQueries: string[] = [];
	const chartJoinQueries: string[] = [];
	const proxy = new Proxy(db, {
		get(target, property) {
			if (property === 'prepare') {
				return (sql: string) => {
					// Chart hydration and inventory hydration are counted
					// separately so a per-song fan-out in either path fails.
					const normalizedSql = sql.toLowerCase();
					if (normalizedSql.includes('left join "simfile_objects"')) {
						chartJoinQueries.push(sql);
					} else if (normalizedSql.includes('exists (')) {
						existenceQueries.push(sql);
					} else if (normalizedSql.includes('from "simfile_objects"')) {
						inventoryQueries.push(sql);
					}
					return target.prepare(sql);
				};
			}
			const value = Reflect.get(target, property);
			return typeof value === 'function' ? value.bind(target) : value;
		}
	}) as D1Database;
	return { db: proxy, inventoryQueries, existenceQueries, chartJoinQueries };
};

const makeReadCtx = (options: { userId?: string; db: D1Database; bucket: R2Bucket }) =>
	makeCtx({
		user: options.userId ? ({ id: options.userId } as never) : null,
		db: options.db,
		r2: options.bucket,
		env: {
			...makeEnv(),
			DB: options.db,
			DTXFILE_BUCKET: options.bucket,
			PUBLIC_SIMFILE_BUCKET_URL: 'https://cdn.example.test'
		}
	});

const FULL_SINGLE_QUERY = `
	fragment DtxFileFields on DtxFile {
		id label level fileUrl fileSizeBytes fileEncoding
		myChartScore { playCount clearCount scores { isBest score } }
	}
	query FullSingle($id: ID!) {
		simfile(id: $id) {
			id title artist downloadUrl previewUrl hasUploadedFiles
			files { key size uploaded }
			dtxFiles { ...DtxFileFields }
		}
	}
`;

const FULL_LIST_QUERY = `
	query FullList {
		simfiles(scope: PUBLISHED, pageSize: 20) {
			count
			data {
				id previewUrl hasUploadedFiles
				files { key size uploaded }
				dtxFiles { id fileUrl fileSizeBytes fileEncoding myChartScore { playCount } }
			}
		}
	}
`;

describe('D1 GraphQL reader (real D1, instrumented R2)', () => {
	it('serves a full single read without any R2 list/head/get probe', async () => {
		await insertSimfile(42, { r2PreviewKey: '42/preview.mp3' });
		await insertChart(1, 42, 'BASIC', 4, '42/basic.dtx');
		await insertChart(2, 42, 'ADVANCED', 8, '42/adv.dtx');
		await insertObject('42/basic.dtx', 42, 11);
		await insertObject('42/adv.dtx', 42, 22);
		await insertObject('42/preview.mp3', 42, 33);
		await insertObject('42/bgm.m4a', 42, 44);
		await insertObject('42/unmapped.dtx', 42, 55);
		await insertChartScore(1, 'u1', 3);

		const counted = countInventoryQueries();
		const instrumented = instrumentR2Bucket(bucket);
		const result = await runQuery(
			makeReadCtx({ userId: 'u1', db: counted.db, bucket: instrumented }),
			{ query: FULL_SINGLE_QUERY, variables: { id: '42' } }
		);

		expect(result.errors).toBeUndefined();
		const simfile = result.data?.simfile as {
			previewUrl: string;
			hasUploadedFiles: boolean;
			files: { key: string }[];
			dtxFiles: {
				id: string;
				fileUrl: string | null;
				fileSizeBytes: number;
				fileEncoding: string;
				myChartScore: { playCount: number } | null;
			}[];
		};
		expect(simfile.previewUrl).toBe('https://cdn.example.test/42/preview.mp3');
		expect(simfile.hasUploadedFiles).toBe(true);
		expect(simfile.files.map((file) => file.key)).toEqual([
			'42/basic.dtx',
			'42/adv.dtx',
			'42/preview.mp3',
			'42/bgm.m4a',
			'42/unmapped.dtx'
		]);
		expect(simfile.dtxFiles[0]).toMatchObject({
			id: '1',
			fileUrl: 'https://cdn.example.test/42/basic.dtx',
			fileSizeBytes: 11,
			fileEncoding: 'SHIFT_JIS',
			myChartScore: { playCount: 3 }
		});
		// One inventory batch, one existence batch, and one indexed chart join.
		expect(counted.inventoryQueries).toHaveLength(1);
		expect(counted.existenceQueries).toHaveLength(1);
		expect(counted.chartJoinQueries).toHaveLength(1);
		expect(instrumented.calls).toEqual([]);
	});

	it('serves a full list read with one inventory batch and no R2 probe', async () => {
		for (const id of [1, 2, 3]) {
			await insertSimfile(id);
			await insertChart(id * 10, id, 'BASIC', 4, `${id}/basic.dtx`);
			await insertObject(`${id}/basic.dtx`, id, id);
		}
		await insertSimfile(4, { r2PreviewKey: '4/preview.jpg' });
		await insertObject('4/preview.jpg', 4, 4);

		const counted = countInventoryQueries();
		const instrumented = instrumentR2Bucket(bucket);
		const result = await runQuery(makeReadCtx({ db: counted.db, bucket: instrumented }), {
			query: FULL_LIST_QUERY
		});

		expect(result.errors).toBeUndefined();
		const connection = result.data?.simfiles as {
			data: { id: string; files: { key: string }[]; hasUploadedFiles: boolean }[];
		};
		expect(connection.data.map((row) => row.id).sort()).toEqual(['1', '2', '3', '4']);
		const rowFor = (id: string) => connection.data.find((row) => row.id === id)!;
		expect(rowFor('1').files).toEqual([
			{ key: '1/basic.dtx', size: 1, uploaded: '2026-08-27T05:00:00.000Z' }
		] as never);
		expect(rowFor('2').hasUploadedFiles).toBe(true);
		expect(rowFor('4').hasUploadedFiles).toBe(false);
		// 4 simfiles => still one query per loader, not one per row.
		expect(counted.inventoryQueries).toHaveLength(1);
		expect(counted.existenceQueries).toHaveLength(1);
		expect(counted.chartJoinQueries).toHaveLength(1);
		expect(instrumented.calls).toEqual([]);
		const firstChart = (
			connection.data.find((row) => row.id === '1') as unknown as {
				dtxFiles: { fileEncoding: string; fileSizeBytes: number }[];
			}
		).dtxFiles[0];
		expect(firstChart).toMatchObject({ fileEncoding: 'SHIFT_JIS', fileSizeBytes: 1 });
	});

	it('dedupes aliased and fragmented inventory selections into the same batch', async () => {
		await insertSimfile(7, { r2PreviewKey: '7/preview.mp3' });
		await insertChart(70, 7, 'BSC', 4, '7/basic.dtx');
		await insertObject('7/basic.dtx', 7, 7);
		await insertObject('7/preview.mp3', 7, 8);

		const counted = countInventoryQueries();
		const result = await runQuery(
			makeReadCtx({ db: counted.db, bucket: instrumentR2Bucket(bucket) }),
			{
				query: `
					fragment Inv on Simfile {
						files { key }
						hasUploadedFiles
						dtxFiles { fileUrl }
					}
					{ a: simfile(id: "7") { ...Inv } b: simfile(id: "7") { ...Inv } }
				`
			}
		);

		expect(result.errors).toBeUndefined();
		expect(result.data?.a).toEqual({
			files: [{ key: '7/basic.dtx' }, { key: '7/preview.mp3' }],
			hasUploadedFiles: true,
			dtxFiles: [{ fileUrl: 'https://cdn.example.test/7/basic.dtx' }]
		});
		expect(result.data?.b).toEqual(result.data?.a);
		expect(counted.inventoryQueries).toHaveLength(1);
		expect(counted.existenceQueries).toHaveLength(1);
		expect(counted.chartJoinQueries).toHaveLength(1);
	});

	it('prefers the explicit preview override and preserves insertion order', async () => {
		await insertSimfile(9, {
			previewUrl: 'https://db.example/override.mp3',
			r2PreviewKey: '9/preview.mp3'
		});
		for (const [index, key] of ['9/B.dtx', '9/a.dtx', '9/preview.mp3'].entries()) {
			await insertObject(key, 9, index + 1);
		}

		const result = await runQuery(
			makeReadCtx({ db: countInventoryQueries().db, bucket: instrumentR2Bucket(bucket) }),
			{ query: '{ simfile(id: "9") { previewUrl files { key } } }' }
		);

		expect(result.data?.simfile).toEqual({
			previewUrl: 'https://db.example/override.mp3',
			files: [{ key: '9/B.dtx' }, { key: '9/a.dtx' }, { key: '9/preview.mp3' }]
		});
	});

	it('uses a batched existence probe when a list selects only hasUploadedFiles', async () => {
		for (const id of [21, 22, 23]) await insertSimfile(id);
		await insertObject('21/preview.jpg', 21);
		await insertObject('22/assets/preview.mp3', 22);
		await insertObject('23/song.dtx', 23);

		const counted = countInventoryQueries();
		const result = await runQuery(
			makeReadCtx({ db: counted.db, bucket: instrumentR2Bucket(bucket) }),
			{ query: '{ simfiles(scope: PUBLISHED) { data { id hasUploadedFiles } } }' }
		);

		expect(result.errors).toBeUndefined();
		const rows = (result.data?.simfiles as { data: Array<Record<string, unknown>> }).data;
		expect(rows).toHaveLength(3);
		expect(rows).toEqual(
			expect.arrayContaining([
				{ id: '21', hasUploadedFiles: false },
				{ id: '22', hasUploadedFiles: false },
				{ id: '23', hasUploadedFiles: true }
			])
		);
		expect(counted.inventoryQueries).toHaveLength(0);
		expect(counted.existenceQueries).toHaveLength(1);
		expect(counted.existenceQueries[0]).not.toContain('uploaded');
	});

	it('returns null chart size/encoding for a missing object and isolates scores per user', async () => {
		await insertSimfile(11);
		await insertChart(110, 11, 'BSC', 4, '11/missing.dtx');
		await insertChart(111, 11, 'ADV', 8, '11/adv.dtx');
		await insertObject('11/adv.dtx', 11, 12);
		await insertChartScore(111, 'user-a', 5);

		const sizeCounted = countInventoryQueries();
		const sizeResult = await runQuery(
			makeReadCtx({ db: sizeCounted.db, bucket: instrumentR2Bucket(bucket) }),
			{ query: '{ simfile(id: "11") { dtxFiles { label fileSizeBytes fileEncoding } } }' }
		);
		expect(sizeResult.errors).toBeUndefined();
		expect(sizeResult.data?.simfile).toEqual({
			dtxFiles: expect.arrayContaining([
				{ label: 'BSC', fileSizeBytes: null, fileEncoding: null },
				{ label: 'ADV', fileSizeBytes: 12, fileEncoding: 'SHIFT_JIS' }
			])
		});
		// Chart-only hydration uses the indexed join, not the inventory loader.
		expect(sizeCounted.chartJoinQueries).toHaveLength(1);
		expect(sizeCounted.inventoryQueries).toHaveLength(0);
		expect(sizeCounted.existenceQueries).toHaveLength(0);

		const query = '{ simfile(id: "11") { dtxFiles { id myChartScore { playCount } } } }';
		const a = await runQuery(
			makeReadCtx({
				userId: 'user-a',
				db: countInventoryQueries().db,
				bucket: instrumentR2Bucket(bucket)
			}),
			{ query }
		);
		const b = await runQuery(
			makeReadCtx({
				userId: 'user-b',
				db: countInventoryQueries().db,
				bucket: instrumentR2Bucket(bucket)
			}),
			{ query }
		);

		expect(a.data?.simfile).toEqual({
			dtxFiles: [
				{ id: '110', myChartScore: null },
				{ id: '111', myChartScore: { playCount: 5 } }
			]
		});
		expect(b.data?.simfile).toEqual({
			dtxFiles: [
				{ id: '110', myChartScore: null },
				{ id: '111', myChartScore: null }
			]
		});
	});
});
