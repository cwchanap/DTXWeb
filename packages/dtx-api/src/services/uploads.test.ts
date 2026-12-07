import { describe, it, expect, vi, beforeEach } from 'vitest';
import { uploadSimfileFile, purgeCacheForFile } from './uploads';
import { workerLogger } from '../lib/workerLogger';
import type { Env } from '../env';
import type { R2Bucket } from '@cloudflare/workers-types';

vi.mock('../lib/workerLogger', () => ({
	workerLogger: {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn()
	}
}));

const { batchMock } = vi.hoisted(() => ({ batchMock: vi.fn() }));

vi.mock('../db/queries', async () => {
	const actual = await vi.importActual<typeof import('../db/queries')>('../db/queries');
	return {
		...actual,
		getSimfileOwner: vi.fn(),
		createDrizzleDb: vi.fn(() => ({ batch: batchMock })),
		buildSimfileObjectUpsert: vi.fn(() => ({ kind: 'inventory-upsert' })),
		buildPreviewKeyUpdate: vi.fn(() => ({ kind: 'preview-update' })),
		classifySimfileObjectUpsert: vi.fn()
	};
});

const {
	getSimfileOwner,
	buildSimfileObjectUpsert,
	buildPreviewKeyUpdate,
	classifySimfileObjectUpsert
} = await import('../db/queries');
const mockedGetOwner = getSimfileOwner as ReturnType<typeof vi.fn>;
const mockedBuildUpsert = buildSimfileObjectUpsert as ReturnType<typeof vi.fn>;
const mockedBuildPreview = buildPreviewKeyUpdate as ReturnType<typeof vi.fn>;
const mockedClassify = classifySimfileObjectUpsert as ReturnType<typeof vi.fn>;

const makeEnv = (overrides: Partial<Env> = {}): Env => ({
	DB: {} as Env['DB'],
	DTXFILE_BUCKET: {} as R2Bucket,
	RATE_LIMIT_API: {} as Env['RATE_LIMIT_API'],
	BETTER_AUTH_URL: 'https://api.test',
	BETTER_AUTH_SECRET: 'test-secret',
	DTX_WEB_URL: 'http://localhost:5173',
	AUTH_COOKIE_PREFIX: 'dtx-test',
	GOOGLE_AUTH_CLIENT_ID: 'google-client-id',
	GOOGLE_AUTH_CLIENT_SECRET: 'google-client-secret',
	RATE_LIMIT_ENV: 'pre-prod',
	GRAPHIQL: 'false',
	CORS_ALLOWED_ORIGINS: '',
	PUBLIC_ENABLE_BLOG_DOWNLOAD: 'false',
	PUBLIC_SIMFILE_BUCKET_URL: 'https://files.example/',
	...overrides
});

const uploadedAt = new Date('2026-08-27T05:00:00.123Z');
const successfulR2Object = {
	key: '42/song.dtx',
	etag: 'etag-1',
	version: 'version-1',
	uploaded: uploadedAt,
	size: 2048
};
type BucketHarness = {
	bucket: R2Bucket;
	put: ReturnType<typeof vi.fn>;
	deleteObject: ReturnType<typeof vi.fn>;
};
const makeBucket = (
	putResult: Record<string, unknown> | null = successfulR2Object
): BucketHarness => {
	const put = vi.fn(async () => putResult);
	const deleteObject = vi.fn(async () => undefined);
	return { bucket: { put, delete: deleteObject } as unknown as R2Bucket, put, deleteObject };
};

const makeFile = (size = 1024, name = 'song.dtx'): File =>
	new File([new Uint8Array(size)], name, { type: 'application/octet-stream' });

beforeEach(() => {
	mockedGetOwner.mockReset();
	mockedBuildUpsert.mockClear();
	mockedBuildPreview.mockClear();
	batchMock.mockReset();
	batchMock.mockResolvedValue([[{ key: '42/song.dtx', simfileId: 42 }], []]);
	mockedClassify.mockReset();
	mockedClassify.mockResolvedValue({ status: 'written' });
});

describe('uploadSimfileFile', () => {
	it('returns 401 when no user', async () => {
		const result = await uploadSimfileFile(
			makeEnv(),
			null,
			'42',
			makeFile(),
			makeBucket().bucket
		);
		expect(result.response.status).toBe(401);
	});

	it('returns 400 for invalid simfileId', async () => {
		const result = await uploadSimfileFile(
			makeEnv(),
			{ id: 'u1' } as { id: string },
			'abc',
			makeFile(),
			makeBucket().bucket
		);
		expect(result.response.status).toBe(400);
	});

	it('returns 400 for oversize file (>50MB)', async () => {
		const big = makeFile(51 * 1024 * 1024);
		const result = await uploadSimfileFile(
			makeEnv(),
			{ id: 'u1' } as { id: string },
			'42',
			big,
			makeBucket().bucket
		);
		expect(result.response.status).toBe(400);
	});

	it('returns 404 when simfile missing', async () => {
		mockedGetOwner.mockResolvedValue(null);
		const result = await uploadSimfileFile(
			makeEnv(),
			{ id: 'u1' } as { id: string },
			'42',
			makeFile(),
			makeBucket().bucket
		);
		expect(result.response.status).toBe(404);
	});

	it('returns 403 when caller is not the owner', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'someone', isPublished: 0 });
		const result = await uploadSimfileFile(
			makeEnv(),
			{ id: 'u1' } as { id: string },
			'42',
			makeFile(),
			makeBucket().bucket
		);
		expect(result.response.status).toBe(403);
	});

	it('puts the file with sanitized key and returns upload identity separately', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		const { bucket } = makeBucket({ ...successfulR2Object, key: '42/escape/song.dtx' });
		const file = makeFile(2048, '../escape/song.dtx');
		const result = await uploadSimfileFile(
			makeEnv(),
			{ id: 'u1' } as { id: string },
			'42',
			file,
			bucket
		);
		expect(result.response.status).toBe(200);
		expect(bucket.put).toHaveBeenCalledWith(
			'42/escape/song.dtx',
			expect.any(ReadableStream),
			expect.objectContaining({
				httpMetadata: expect.objectContaining({
					contentType: 'application/octet-stream',
					cacheControl: 'public, max-age=31536000'
				})
			})
		);
		expect(result.uploadedObject).toEqual({
			simfileId: 42,
			key: '42/escape/song.dtx',
			etag: 'etag-1',
			version: 'version-1',
			uploaded: '2026-08-27T05:00:00.123Z',
			size: 2048
		});
		expect(await result.response.json()).toEqual({
			message: 'File uploaded successfully',
			file: {
				fileName: '../escape/song.dtx',
				key: '42/escape/song.dtx',
				size: 2048,
				contentType: 'application/octet-stream',
				status: 'Uploaded'
			}
		});
	});

	it('records the actual put metadata and recomputes preview in one D1 batch for a preview', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		batchMock.mockResolvedValue([[{ key: '42/preview.mp3', simfileId: 42 }], []]);
		const { bucket } = makeBucket({ ...successfulR2Object, key: '42/preview.mp3' });
		const result = await uploadSimfileFile(
			makeEnv(),
			{ id: 'u1' },
			'42',
			makeFile(2048, 'preview.mp3'),
			bucket
		);

		expect(result.response.status).toBe(200);
		expect(mockedBuildUpsert).toHaveBeenCalledWith(expect.anything(), {
			simfileId: 42,
			key: '42/preview.mp3',
			size: 2048,
			uploaded: '2026-08-27T05:00:00.123Z'
		});
		expect(mockedBuildPreview).toHaveBeenCalledWith(expect.anything(), 42);
		expect(batchMock).toHaveBeenCalledWith([
			{ kind: 'inventory-upsert' },
			{ kind: 'preview-update' }
		]);
		expect(mockedClassify).toHaveBeenCalledWith(expect.anything(), 42, {
			key: '42/preview.mp3',
			simfileId: 42
		});
	});

	it('records a non-preview upload with the guarded upsert alone', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		const { bucket } = makeBucket();
		const result = await uploadSimfileFile(makeEnv(), { id: 'u1' }, '42', makeFile(), bucket);

		expect(result.response.status).toBe(200);
		expect(mockedBuildPreview).not.toHaveBeenCalled();
		expect(batchMock).toHaveBeenCalledWith([{ kind: 'inventory-upsert' }]);
	});

	it('returns 500 without deleting the object when the D1 write fails', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		batchMock.mockRejectedValue(new Error('D1 unavailable'));
		const { bucket, deleteObject } = makeBucket();

		const result = await uploadSimfileFile(makeEnv(), { id: 'u1' }, '42', makeFile(), bucket);

		expect(result.response.status).toBe(500);
		expect(result.uploadedObject).toBeUndefined();
		expect(deleteObject).not.toHaveBeenCalled();
	});

	it('treats a stale completion with a live parent as success without deleting the object', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		mockedClassify.mockResolvedValue({ status: 'stale' });
		const { bucket, deleteObject } = makeBucket();

		const result = await uploadSimfileFile(makeEnv(), { id: 'u1' }, '42', makeFile(), bucket);

		expect(result.response.status).toBe(200);
		expect(result.uploadedObject?.key).toBe('42/song.dtx');
		expect(deleteObject).not.toHaveBeenCalled();
	});

	it('returns 404 and cleans up only when the parent is confirmed missing', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		mockedClassify.mockResolvedValue({ status: 'missing-parent' });
		const { bucket, deleteObject } = makeBucket();

		const result = await uploadSimfileFile(makeEnv(), { id: 'u1' }, '42', makeFile(), bucket);

		expect(result.response.status).toBe(404);
		expect(result.uploadedObject).toBeUndefined();
		expect(deleteObject).toHaveBeenCalledWith('42/song.dtx');
	});

	it('keeps the 404 when orphan cleanup fails after a deleted parent', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		mockedClassify.mockResolvedValue({ status: 'missing-parent' });
		const { bucket, deleteObject } = makeBucket();
		deleteObject.mockRejectedValue(new Error('R2 delete failed'));

		const result = await uploadSimfileFile(makeEnv(), { id: 'u1' }, '42', makeFile(), bucket);

		expect(result.response.status).toBe(404);
	});

	it.each(['bgm.m4a', 'BGM.M4A', './bgm.m4a'])(
		'returns 409 for reserved canonical derivative upload %s',
		async (fileName) => {
			mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
			const { bucket } = makeBucket();

			const result = await uploadSimfileFile(
				makeEnv(),
				{ id: 'u1' },
				'42',
				makeFile(1024, fileName),
				bucket
			);

			expect(result.response.status).toBe(409);
			expect(bucket.put).not.toHaveBeenCalled();
		}
	);

	it.each(['assets/bgm.ogg', 'assets/bgm.m4a', 'music.ogg', 'song.flac'])(
		'allows non-canonical authored upload %s when generation is off',
		async (fileName) => {
			mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
			const { bucket } = makeBucket({
				...successfulR2Object,
				key: `42/${fileName}`,
				size: 1024
			});

			const result = await uploadSimfileFile(
				makeEnv(),
				{ id: 'u1' },
				'42',
				makeFile(1024, fileName),
				bucket
			);

			expect(result.response.status).toBe(200);
			expect(result.uploadedObject?.key).toBe(`42/${fileName}`);
		}
	);

	it.each(['etag', 'version', 'uploaded', 'size'])(
		'returns 500 when successful R2 PUT omits identity field %s',
		async (field) => {
			mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
			const incomplete = { ...successfulR2Object };
			delete incomplete[field as keyof typeof incomplete];

			const result = await uploadSimfileFile(
				makeEnv(),
				{ id: 'u1' },
				'42',
				makeFile(2048),
				makeBucket(incomplete).bucket
			);

			expect(result.response.status).toBe(500);
			expect(result.uploadedObject).toBeUndefined();
		}
	);

	it('returns 500 when R2 PUT returns null', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });

		const result = await uploadSimfileFile(
			makeEnv(),
			{ id: 'u1' },
			'42',
			makeFile(),
			makeBucket(null).bucket
		);

		expect(result.response.status).toBe(500);
		expect(result.uploadedObject).toBeUndefined();
	});
});

describe('purgeCacheForFile', () => {
	it('returns false (and logs warn) when secrets are missing', async () => {
		const env = makeEnv({ CLOUDFLARE_ZONE_ID: undefined, CLOUDFLARE_API_TOKEN: undefined });
		const spy = vi.spyOn(workerLogger, 'warn').mockImplementation(() => {});
		const result = await purgeCacheForFile(env, 'https://x', workerLogger);
		expect(result).toBe(false);
		expect(spy).toHaveBeenCalledWith(expect.stringContaining('Cloudflare cache purge skipped'));
		spy.mockRestore();
	});

	it('calls the Cloudflare API when both secrets are set', async () => {
		const env = makeEnv({ CLOUDFLARE_ZONE_ID: 'z1', CLOUDFLARE_API_TOKEN: 'tok' });
		const fetchSpy = vi
			.spyOn(globalThis, 'fetch')
			.mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }));
		const result = await purgeCacheForFile(
			env,
			'https://files.example/42/song.dtx',
			workerLogger
		);
		expect(result).toBe(true);
		expect(fetchSpy).toHaveBeenCalledWith(
			'https://api.cloudflare.com/client/v4/zones/z1/purge_cache',
			expect.objectContaining({
				method: 'POST',
				headers: expect.objectContaining({ Authorization: 'Bearer tok' })
			})
		);
		fetchSpy.mockRestore();
	});
});
