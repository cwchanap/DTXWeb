// @vitest-environment node
//
// Real-D1 writer tests: uploads.ts and the BGM M4A derivative writer record
// actual successful R2 put metadata in simfile_objects through the shared
// existence-guarded upsert. Miniflare provides real SQLite D1 with the real
// numbered migrations; only the R2 binding is a hand-rolled harness.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { Miniflare } from 'miniflare';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { D1Database, R2Bucket } from '@cloudflare/workers-types';
import type { Ctx } from '../context';
import type { Env } from '../env';
import type { WorkerLogger } from '../lib/workerLogger';
import { uploadSimfileFile } from './uploads';
import { createSimfileWithDtx } from './createSimfile';
import { listChartsWithObjects } from '../db/queries';
import { BGM_TRANSCODE_PROFILE, type GenerateBgmM4aPayload } from './bgmM4a';
import {
	inspectBgmM4aGeneration,
	transcodeAndPublishBgmM4a,
	type BgmSourceIdentity
} from './bgmM4aGeneration';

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

beforeAll(async () => {
	mf = new Miniflare({
		modules: [
			{
				type: 'ESModule',
				path: 'index.js',
				contents: 'export default { async fetch() { return new Response("ok"); } }'
			}
		],
		d1Databases: ['TEST_DB']
	});
	db = await mf.getD1Database('TEST_DB');
	for (const statements of MIGRATIONS) {
		await db.batch(statements.map((statement) => db.prepare(statement)));
	}
});

afterAll(async () => {
	await mf.dispose();
});

beforeEach(async () => {
	await db.prepare('DELETE FROM simfile_objects').run();
	await db.prepare('DELETE FROM dtx_files').run();
	await db.prepare('DELETE FROM simfiles').run();
});

const insertSimfile = async (id: number, userId = 'u1'): Promise<void> => {
	await db
		.prepare(
			`INSERT INTO simfiles (id, title, artist, bpm, user_id, is_published, display_id, preview_url)
			 VALUES (?, 'T', 'A', 120, ?, 0, ?, NULL)`
		)
		.bind(id, userId, id)
		.run();
};

const uploadedAt = new Date('2026-08-27T05:00:00.123Z');
const makeEnv = (overrides: Partial<Env> = {}): Env =>
	({
		DB: db,
		BGM_TRANSCODER: {} as Env['BGM_TRANSCODER'],
		PUBLIC_SIMFILE_BUCKET_URL: 'https://cdn.example.test/simfiles',
		...overrides
	}) as Env;

type PutResult = {
	key: string;
	etag: string;
	version: string;
	uploaded: Date;
	size: number;
};
const makePutResult = (key: string, size: number, uploaded = uploadedAt): PutResult => ({
	key,
	etag: 'etag-1',
	version: 'version-1',
	uploaded,
	size
});

type UploadBucket = {
	bucket: R2Bucket;
	put: ReturnType<typeof vi.fn>;
	deleteObject: ReturnType<typeof vi.fn>;
};
const makeUploadBucket = ({
	size = 5,
	uploaded = uploadedAt,
	failPut = false,
	onPut
}: {
	size?: number;
	uploaded?: Date;
	failPut?: boolean;
	onPut?: (key: string) => Promise<void> | void;
} = {}): UploadBucket => {
	const put = vi.fn(async (key: string) => {
		await onPut?.(key);
		return failPut ? null : makePutResult(key, size, uploaded);
	});
	const deleteObject = vi.fn(async () => undefined);
	return {
		bucket: { put, delete: deleteObject } as unknown as R2Bucket,
		put,
		deleteObject
	};
};

const makeFile = (name: string, size = 5): File =>
	new File([new Uint8Array(size)], name, { type: 'application/octet-stream' });

const inventoryRows = async (simfileId: number) => {
	const { results } = await db
		.prepare(
			'SELECT key, size, uploaded FROM simfile_objects WHERE simfile_id = ? ORDER BY key'
		)
		.bind(simfileId)
		.all<{ key: string; size: number; uploaded: string }>();
	return results;
};

const previewKey = async (simfileId: number): Promise<string | null> => {
	const row = await db
		.prepare('SELECT r2_preview_key FROM simfiles WHERE id = ?')
		.bind(simfileId)
		.first<{ r2_preview_key: string | null }>();
	return row?.r2_preview_key ?? null;
};

const proxyThatFailsFirst = (propertyToFail: 'batch' | 'prepare'): D1Database => {
	let failed = false;
	return new Proxy(db, {
		get(target, property) {
			if (property === propertyToFail && !failed) {
				failed = true;
				return () => {
					throw new Error('D1 unavailable');
				};
			}
			const value = Reflect.get(target, property, target);
			return typeof value === 'function' ? value.bind(target) : value;
		}
	}) as D1Database;
};

describe('uploadSimfileFile inventory writer (real D1)', () => {
	it('records the actual successful put metadata by exact key', async () => {
		await insertSimfile(42);
		const { bucket } = makeUploadBucket({ size: 1234 });

		const result = await uploadSimfileFile(
			makeEnv(),
			{ id: 'u1' },
			'42',
			makeFile('basic.dtx'),
			bucket
		);

		expect(result.response.status).toBe(200);
		expect(await inventoryRows(42)).toEqual([
			{ key: '42/basic.dtx', size: 1234, uploaded: uploadedAt.toISOString() }
		]);
		expect(await previewKey(42)).toBeNull();
	});

	it('records nothing when the R2 put fails', async () => {
		await insertSimfile(42);
		const { bucket } = makeUploadBucket({ failPut: true });

		const result = await uploadSimfileFile(
			makeEnv(),
			{ id: 'u1' },
			'42',
			makeFile('basic.dtx'),
			bucket
		);

		expect(result.response.status).toBe(500);
		expect(await inventoryRows(42)).toEqual([]);
	});

	it('returns 500 on a D1 failure and repairs on the same-key retry', async () => {
		await insertSimfile(42);
		const failingEnv = makeEnv({ DB: proxyThatFailsFirst('batch') });
		const { bucket } = makeUploadBucket();

		const failed = await uploadSimfileFile(
			failingEnv,
			{ id: 'u1' },
			'42',
			makeFile('basic.dtx'),
			bucket
		);
		expect(failed.response.status).toBe(500);
		expect(await inventoryRows(42)).toEqual([]);

		const retried = await uploadSimfileFile(
			makeEnv(),
			{ id: 'u1' },
			'42',
			makeFile('basic.dtx'),
			bucket
		);
		expect(retried.response.status).toBe(200);
		expect(await inventoryRows(42)).toEqual([
			{ key: '42/basic.dtx', size: 5, uploaded: uploadedAt.toISOString() }
		]);
	});

	it('keeps the newer stored metadata when an older completion wins the put', async () => {
		await insertSimfile(42);
		await db
			.prepare(
				'INSERT INTO simfile_objects (key, simfile_id, size, uploaded) VALUES (?, ?, ?, ?)'
			)
			.bind('42/basic.dtx', 42, 99, '2026-09-01T00:00:00.000Z')
			.run();
		const { bucket, deleteObject } = makeUploadBucket({ size: 5 });

		const result = await uploadSimfileFile(
			makeEnv(),
			{ id: 'u1' },
			'42',
			makeFile('basic.dtx'),
			bucket
		);

		expect(result.response.status).toBe(200);
		expect(await inventoryRows(42)).toEqual([
			{ key: '42/basic.dtx', size: 99, uploaded: '2026-09-01T00:00:00.000Z' }
		]);
		expect(deleteObject).not.toHaveBeenCalled();
	});

	it('returns 404 and cleans up the uploaded object when the parent disappears during the put', async () => {
		await insertSimfile(42);
		const { bucket, deleteObject } = makeUploadBucket({
			onPut: async () => {
				await db.prepare('DELETE FROM simfile_objects WHERE simfile_id = 42').run();
				await db.prepare('DELETE FROM simfiles WHERE id = 42').run();
			}
		});

		const result = await uploadSimfileFile(
			makeEnv(),
			{ id: 'u1' },
			'42',
			makeFile('basic.dtx'),
			bucket
		);

		expect(result.response.status).toBe(404);
		expect(result.uploadedObject).toBeUndefined();
		expect(await inventoryRows(42)).toEqual([]);
		expect(deleteObject).toHaveBeenCalledWith('42/basic.dtx');
	});

	it('selects the top-level preview.mp3 regardless of completion order', async () => {
		await insertSimfile(42);
		const { bucket } = makeUploadBucket();

		await uploadSimfileFile(
			makeEnv(),
			{ id: 'u1' },
			'42',
			makeFile('assets/preview.mp3'),
			bucket
		);
		expect(await previewKey(42)).toBe('42/assets/preview.mp3');

		await uploadSimfileFile(makeEnv(), { id: 'u1' }, '42', makeFile('preview.mp3'), bucket);
		expect(await previewKey(42)).toBe('42/preview.mp3');
	});

	it('keeps the top-level preview when a nested preview completes later', async () => {
		await insertSimfile(42);
		const { bucket } = makeUploadBucket();

		await uploadSimfileFile(makeEnv(), { id: 'u1' }, '42', makeFile('preview.mp3'), bucket);
		await uploadSimfileFile(
			makeEnv(),
			{ id: 'u1' },
			'42',
			makeFile('assets/preview.mp3'),
			bucket
		);

		expect(await previewKey(42)).toBe('42/preview.mp3');
	});

	it('preserves an explicit preview_url override while recording inventory', async () => {
		await insertSimfile(42);
		await db
			.prepare(
				`UPDATE simfiles SET preview_url = 'https://elsewhere.example/p.mp3' WHERE id = 42`
			)
			.run();
		const { bucket } = makeUploadBucket();

		await uploadSimfileFile(makeEnv(), { id: 'u1' }, '42', makeFile('preview.mp3'), bucket);

		expect(await previewKey(42)).toBe('42/preview.mp3');
		const row = await db
			.prepare('SELECT preview_url FROM simfiles WHERE id = 42')
			.first<{ preview_url: string }>();
		expect(row?.preview_url).toBe('https://elsewhere.example/p.mp3');
	});

	it('does not reassign chart keys when SET.def or other objects are uploaded', async () => {
		await insertSimfile(42);
		const created = await createSimfileWithDtx(db, {
			userId: 'u1',
			title: 'T',
			artist: 'A',
			bpm: 120,
			isPublished: false,
			displayId: null,
			downloadUrl: null,
			previewUrl: null,
			videoPreviewUrl: null,
			dtxFiles: [
				{ label: 'BASIC', level: 40, fileName: 'basic.dtx' },
				{ label: 'EXT', level: 60, fileName: 'extra.dtx' }
			]
		});
		const simfileId = created.simfile.id;
		const { bucket } = makeUploadBucket();

		await uploadSimfileFile(
			makeEnv(),
			{ id: 'u1' },
			String(simfileId),
			makeFile('SET.def'),
			bucket
		);
		await uploadSimfileFile(
			makeEnv(),
			{ id: 'u1' },
			String(simfileId),
			makeFile('kick.wav'),
			bucket
		);

		const { results: charts } = await db
			.prepare('SELECT label, level, r2_key FROM dtx_files WHERE simfile_id = ? ORDER BY id')
			.bind(simfileId)
			.all<{ label: string; level: number; r2_key: string | null }>();
		expect(charts).toEqual([
			{ label: 'BASIC', level: 40, r2_key: `${simfileId}/basic.dtx` },
			{ label: 'EXT', level: 60, r2_key: `${simfileId}/extra.dtx` }
		]);
	});

	it('persists declared chart keys through the real GraphQL create mutation before upload', async () => {
		const { runQuery, makeCtx } = await import('../schema/simfileTestHarness');
		const ctx = makeCtx({
			user: { id: 'u1' } as Ctx['user'],
			db,
			env: makeEnv(),
			r2: {} as Ctx['r2']
		});

		const result = await runQuery(ctx, {
			query: `mutation {
				createSimfile(input: {
					title: "T", artist: "A", bpm: 120,
					dtxFiles: [
						{ label: "BSC", level: 5.5, fileName: "basic.dtx" },
						{ label: "EXT", level: 9, fileName: "曲名.DTX" }
					]
				}) { id dtxFiles { id label level } }
			}`
		});

		expect(result.errors).toBeUndefined();
		const created = result.data?.createSimfile as {
			id: string;
			dtxFiles: { id: string; label: string; level: number }[];
		};
		const simfileId = Number(created.id);
		// Declared exact keys are durable before any object is uploaded.
		const { results: charts } = await db
			.prepare('SELECT label, r2_key FROM dtx_files WHERE simfile_id = ? ORDER BY id')
			.bind(simfileId)
			.all<{ label: string; r2_key: string }>();
		expect(charts).toEqual([
			{ label: 'BSC', r2_key: `${simfileId}/basic.dtx` },
			{ label: 'EXT', r2_key: `${simfileId}/曲名.DTX` }
		]);
		expect(await inventoryRows(simfileId)).toEqual([]);
	});

	it('exposes a chart only once its exact declared key was uploaded', async () => {
		await insertSimfile(42);
		const created = await createSimfileWithDtx(db, {
			userId: 'u1',
			title: 'T',
			artist: 'A',
			bpm: 120,
			isPublished: false,
			displayId: null,
			downloadUrl: null,
			previewUrl: null,
			videoPreviewUrl: null,
			dtxFiles: [
				{ label: 'BASIC', level: 40, fileName: 'basic.dtx' },
				{ label: 'EXT', level: 60, fileName: 'extra.dtx' }
			]
		});
		const simfileId = created.simfile.id;
		const { bucket } = makeUploadBucket({ size: 77 });

		await uploadSimfileFile(
			makeEnv(),
			{ id: 'u1' },
			String(simfileId),
			makeFile('basic.dtx'),
			bucket
		);

		const charts = await listChartsWithObjects(db, [simfileId]);
		expect(charts).toEqual([
			{
				chartId: expect.any(Number),
				simfileId,
				label: 'BASIC',
				level: 40,
				r2Key: `${simfileId}/basic.dtx`,
				size: 77,
				uploaded: uploadedAt.toISOString()
			},
			{
				chartId: expect.any(Number),
				simfileId,
				label: 'EXT',
				level: 60,
				r2Key: `${simfileId}/extra.dtx`,
				size: null,
				uploaded: null
			}
		]);
	});
	it('maps a mixed-case chart from GraphQL create through exact-key upload to its catalog URL', async () => {
		const { runQuery, makeCtx } = await import('../schema/simfileTestHarness');
		const makeWriteCtx = () =>
			makeCtx({
				user: { id: 'u1' } as Ctx['user'],
				db,
				env: makeEnv(),
				r2: {} as Ctx['r2']
			});
		const createdResult = await runQuery(makeWriteCtx(), {
			query: `mutation {
				createSimfile(input: {
					title: "T", artist: "A", bpm: 120,
					dtxFiles: [{ label: "EXT", level: 9, fileName: "EXT.DTX" }]
				}) { id }
			}`
		});
		expect(createdResult.errors).toBeUndefined();
		const simfileId = String((createdResult.data?.createSimfile as { id: string }).id);

		const { bucket, put } = makeUploadBucket({ size: 123 });
		const upload = await uploadSimfileFile(
			makeEnv(),
			{ id: 'u1' },
			simfileId,
			makeFile('EXT.DTX', 123),
			bucket
		);
		expect(upload.response.status).toBe(200);
		expect(put).toHaveBeenCalledWith(
			`${simfileId}/EXT.DTX`,
			expect.anything(),
			expect.anything()
		);

		const read = await runQuery(makeWriteCtx(), {
			query: `{ simfile(id: "${simfileId}") { dtxFiles { fileUrl fileSizeBytes fileEncoding } } }`
		});
		expect(read.errors).toBeUndefined();
		expect(read.data?.simfile).toEqual({
			dtxFiles: [
				{
					fileUrl: `https://cdn.example.test/simfiles/${simfileId}/EXT.DTX`,
					fileSizeBytes: 123,
					fileEncoding: 'SHIFT_JIS'
				}
			]
		});
	});
});

// ---------------------------------------------------------------------------
// BGM derivative writer
// ---------------------------------------------------------------------------

const payload: GenerateBgmM4aPayload = {
	simfileId: 42,
	sourceKey: '42/custom.flac',
	sourceUploaded: uploadedAt.toISOString(),
	expectedSourceEtag: 'etag-1',
	expectedSourceVersion: 'version-1',
	profile: BGM_TRANSCODE_PROFILE
};

const capturedSource: BgmSourceIdentity = {
	etag: 'etag-1',
	version: 'version-1',
	uploaded: uploadedAt.toISOString()
};

const derivativeMetadata = {
	'source-etag': capturedSource.etag,
	'source-version': capturedSource.version,
	'source-uploaded': capturedSource.uploaded,
	'transcode-profile': BGM_TRANSCODE_PROFILE
};

const logger: WorkerLogger = {
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
	debug: vi.fn()
};

const { getContainerMock } = vi.hoisted(() => ({ getContainerMock: vi.fn() }));
vi.mock('@cloudflare/containers', () => ({ getContainer: getContainerMock }));

const makeBgmBucket = ({
	derivative = null,
	onPut
}: {
	derivative?: { size: number; uploaded: Date } | null;
	onPut?: (key: string) => Promise<void> | void;
} = {}) => {
	const list = vi.fn(async () => ({
		objects: [{ key: payload.sourceKey, size: 10, uploaded: uploadedAt }],
		truncated: false
	}));
	const head = vi.fn(async (key: string) => {
		if (key === payload.sourceKey) {
			return {
				key,
				etag: capturedSource.etag,
				version: capturedSource.version,
				uploaded: new Date(capturedSource.uploaded),
				size: 10
			};
		}
		if (key === '42/bgm.m4a' && derivative) {
			return {
				key,
				etag: 'derivative-etag',
				version: 'derivative-version',
				uploaded: derivative.uploaded,
				size: derivative.size,
				customMetadata: derivativeMetadata
			};
		}
		return null;
	});
	const get = vi.fn(async (key: string) =>
		key === payload.sourceKey
			? {
					key,
					etag: capturedSource.etag,
					version: capturedSource.version,
					uploaded: new Date(capturedSource.uploaded),
					size: 10,
					body: new ReadableStream<Uint8Array>()
				}
			: null
	);
	const put = vi.fn(async (key: string) => {
		await onPut?.(key);
		return {
			key,
			etag: 'derivative-etag',
			version: 'derivative-version',
			uploaded: new Date(uploadedAt.getTime() + 1000),
			size: 400
		};
	});
	const deleteObject = vi.fn(async () => undefined);
	return {
		bucket: { list, head, get, put, delete: deleteObject } as unknown as R2Bucket,
		head,
		put,
		deleteObject
	};
};

const makeContainerResponse = () => {
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new Uint8Array([1, 2, 3, 4]));
			controller.close();
		}
	});
	return {
		ok: true,
		status: 200,
		headers: new Headers({ 'content-length': '4' }),
		body
	} as unknown as Response;
};

beforeEach(() => {
	getContainerMock.mockReset();
	vi.mocked(logger.warn).mockReset();
	vi.stubGlobal(
		'FixedLengthStream',
		class FixedLengthStream<T = unknown> extends TransformStream<T, T> {
			constructor(_length?: number) {
				super();
			}
		}
	);
});

describe('BGM M4A derivative writer (real D1)', () => {
	it('records the existing derivative HEAD identity in the cached branch', async () => {
		await insertSimfile(42);
		const { bucket } = makeBgmBucket({
			derivative: { size: 321, uploaded: new Date('2026-08-01T00:00:00.000Z') }
		});

		await expect(
			inspectBgmM4aGeneration(makeEnv({ DTXFILE_BUCKET: bucket }), payload)
		).resolves.toEqual({ status: 'cached' });
		expect(await inventoryRows(42)).toEqual([
			{ key: '42/bgm.m4a', size: 321, uploaded: '2026-08-01T00:00:00.000Z' }
		]);
	});

	it('returns superseded without writing when the parent is missing in the cached branch', async () => {
		const { bucket } = makeBgmBucket({
			derivative: { size: 321, uploaded: new Date('2026-08-01T00:00:00.000Z') }
		});

		await expect(
			inspectBgmM4aGeneration(makeEnv({ DTXFILE_BUCKET: bucket }), payload)
		).resolves.toEqual({ status: 'superseded' });
		expect(await inventoryRows(42)).toEqual([]);
	});

	it('records the published derivative and returns ready', async () => {
		await insertSimfile(42);
		const { bucket } = makeBgmBucket();
		getContainerMock.mockReturnValue({
			fetch: vi.fn().mockResolvedValue(makeContainerResponse())
		});

		await expect(
			transcodeAndPublishBgmM4a(
				makeEnv({ DTXFILE_BUCKET: bucket }),
				payload,
				capturedSource,
				logger
			)
		).resolves.toEqual({ status: 'ready' });
		expect(await inventoryRows(42)).toEqual([
			{
				key: '42/bgm.m4a',
				size: 400,
				uploaded: new Date(uploadedAt.getTime() + 1000).toISOString()
			}
		]);
	});

	it('deletes the orphan derivative when the parent vanishes during the put', async () => {
		await insertSimfile(42);
		const { bucket, deleteObject } = makeBgmBucket({
			onPut: async () => {
				await db.prepare('DELETE FROM simfile_objects WHERE simfile_id = 42').run();
				await db.prepare('DELETE FROM simfiles WHERE id = 42').run();
			}
		});
		getContainerMock.mockReturnValue({
			fetch: vi.fn().mockResolvedValue(makeContainerResponse())
		});

		await expect(
			transcodeAndPublishBgmM4a(
				makeEnv({ DTXFILE_BUCKET: bucket }),
				payload,
				capturedSource,
				logger
			)
		).resolves.toEqual({ status: 'superseded' });
		expect(await inventoryRows(42)).toEqual([]);
		expect(deleteObject).toHaveBeenCalledWith('42/bgm.m4a');
	});

	it('keeps a newer stored object and stays ready when metadata is stale', async () => {
		await insertSimfile(42);
		await db
			.prepare(
				'INSERT INTO simfile_objects (key, simfile_id, size, uploaded) VALUES (?, ?, ?, ?)'
			)
			.bind('42/bgm.m4a', 42, 999, '2026-09-01T00:00:00.000Z')
			.run();
		const { bucket, deleteObject } = makeBgmBucket();
		getContainerMock.mockReturnValue({
			fetch: vi.fn().mockResolvedValue(makeContainerResponse())
		});

		await expect(
			transcodeAndPublishBgmM4a(
				makeEnv({ DTXFILE_BUCKET: bucket }),
				payload,
				capturedSource,
				logger
			)
		).resolves.toEqual({ status: 'ready' });
		expect(await inventoryRows(42)).toEqual([
			{ key: '42/bgm.m4a', size: 999, uploaded: '2026-09-01T00:00:00.000Z' }
		]);
		expect(deleteObject).not.toHaveBeenCalled();
	});

	it('logs a failed orphan cleanup and does not retry', async () => {
		await insertSimfile(42);
		const { bucket, deleteObject } = makeBgmBucket({
			onPut: async () => {
				await db.prepare('DELETE FROM simfile_objects WHERE simfile_id = 42').run();
				await db.prepare('DELETE FROM simfiles WHERE id = 42').run();
			}
		});
		deleteObject.mockRejectedValue(new Error('R2 delete failed'));
		getContainerMock.mockReturnValue({
			fetch: vi.fn().mockResolvedValue(makeContainerResponse())
		});

		await expect(
			transcodeAndPublishBgmM4a(
				makeEnv({ DTXFILE_BUCKET: bucket }),
				payload,
				capturedSource,
				logger
			)
		).resolves.toEqual({ status: 'superseded' });
		expect(deleteObject).toHaveBeenCalledTimes(1);
		expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
			expect.stringContaining('orphan BGM derivative'),
			expect.objectContaining({ simfileId: 42 })
		);
	});

	it('propagates a genuine D1 failure as a retryable error', async () => {
		await insertSimfile(42);
		const { bucket } = makeBgmBucket();
		getContainerMock.mockReturnValue({
			fetch: vi.fn().mockResolvedValue(makeContainerResponse())
		});

		await expect(
			transcodeAndPublishBgmM4a(
				makeEnv({ DB: proxyThatFailsFirst('prepare'), DTXFILE_BUCKET: bucket }),
				payload,
				capturedSource,
				logger
			)
		).rejects.toThrow('D1 unavailable');
	});
});
