import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { R2Bucket } from '@cloudflare/workers-types';
import type { Ctx } from '../context';
import { makeEnv, makeCtx, runQuery } from './simfileTestHarness';

vi.mock('../services/drivePublication', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../services/drivePublication')>();
	return { ...actual, reconcileDrivePublicationJob: vi.fn() };
});

vi.mock('../db/queries', async () => {
	const actual = await vi.importActual<typeof import('../db/queries')>('../db/queries');
	return {
		...actual,
		getSimfile: vi.fn(),
		getSimfileOwner: vi.fn(),
		getNextDisplayId: vi.fn(),
		listSimfiles: vi.fn(),
		searchSimfiles: vi.fn(),
		createSimfile: vi.fn(),
		createDtxFiles: vi.fn(),
		updateSimfile: vi.fn(),
		updateSimfileDriveFile: vi.fn(),
		deleteSimfile: vi.fn(),
		hasActiveDrivePublication: vi.fn(),
		listSimfileObjects: vi.fn(),
		listSimfileContentExistence: vi.fn(),
		listChartsWithObjects: vi.fn(),
		listUserChartScores: vi.fn()
	};
});

const { getSimfile, getSimfileOwner, getNextDisplayId, updateSimfile, updateSimfileDriveFile } =
	await import('../db/queries');
const mockedGetSimfile = vi.mocked(getSimfile);
const mockedGetOwner = vi.mocked(getSimfileOwner);
const mockedNextDisplayId = vi.mocked(getNextDisplayId);
const mockedUpdate = vi.mocked(updateSimfile);
const mockedUpdateDriveFile = vi.mocked(updateSimfileDriveFile);

const {
	listSimfileObjects,
	listSimfileContentExistence,
	listChartsWithObjects,
	listUserChartScores
} = await import('../db/queries');
const mockedListObjects = vi.mocked(listSimfileObjects);
const mockedListContentExistence = vi.mocked(listSimfileContentExistence);
const mockedListCharts = vi.mocked(listChartsWithObjects);
const mockedListChartScores = vi.mocked(listUserChartScores);

const publishedSimfile = {
	id: 42,
	title: 'Song A',
	artist: 'Artist A',
	bpm: 120,
	userId: 'u1',
	isPublished: 1 as const,
	displayId: 1,
	downloadUrl: 'https://ext.example/a',
	previewUrl: null,
	r2PreviewKey: null,
	videoPreviewUrl: null,
	publishDate: '2026-05-19T00:00:00Z',
	createdAt: '2026-05-19T00:00:00Z',
	updatedAt: '2026-05-19T00:00:00Z',
	dtxFiles: [{ id: 1, level: 7.5, label: 'BSC', r2Key: null }]
};

beforeEach(() => {
	mockedGetSimfile.mockReset();
	mockedGetOwner.mockReset();
	mockedNextDisplayId.mockReset();
});

describe('Query.simfile', () => {
	it('returns a published simfile anonymously', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 1 });
		mockedGetSimfile.mockResolvedValue(publishedSimfile);

		const result = await runQuery(makeCtx(), {
			query: '{ simfile(id: "42") { id title artist bpm userId isPublished displayId publishDate dtxFiles { level label } } }'
		});
		expect(result.data?.simfile).toEqual({
			id: '42',
			title: 'Song A',
			artist: 'Artist A',
			bpm: 120,
			userId: 'u1',
			isPublished: true,
			displayId: 1,
			publishDate: '2026-05-19T00:00:00Z',
			dtxFiles: [{ level: 7.5, label: 'BSC' }]
		});
	});

	it('exposes compatibility metadata defaults on a published simfile', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 1 });
		mockedGetSimfile.mockResolvedValue(publishedSimfile);

		const result = await runQuery(makeCtx(), {
			query: '{ simfile(id: "42") { id genre tags durationSeconds } }'
		});

		expect(result.errors).toBeUndefined();
		expect(result.data?.simfile).toEqual({
			id: '42',
			genre: null,
			tags: [],
			durationSeconds: null
		});
	});

	it('only exposes googleDriveFileId to the simfile owner while published downloadUrl stays public', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 1 });
		mockedGetSimfile.mockResolvedValue({
			...publishedSimfile,
			googleDriveFileId: 'drive-file-123'
		});
		const query = '{ simfile(id: "42") { googleDriveFileId downloadUrl } }';

		const [owner, anonymous, crossUser, staff] = await Promise.all([
			runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), { query }),
			runQuery(makeCtx(), { query }),
			runQuery(makeCtx({ user: { id: 'u2' } as Ctx['user'] }), { query }),
			runQuery(makeCtx({ user: { id: 'staff-user' } as Ctx['user'] }), { query })
		]);

		expect(owner.data?.simfile).toEqual({
			googleDriveFileId: 'drive-file-123',
			downloadUrl: 'https://ext.example/a'
		});
		expect(anonymous.data?.simfile).toEqual({
			googleDriveFileId: null,
			downloadUrl: 'https://ext.example/a'
		});
		expect(crossUser.data?.simfile).toEqual({
			googleDriveFileId: null,
			downloadUrl: 'https://ext.example/a'
		});
		expect(staff.data?.simfile).toEqual({
			googleDriveFileId: null,
			downloadUrl: 'https://ext.example/a'
		});
	});

	it('filters unsafe stored downloadUrl values on read', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 1 });
		mockedGetSimfile.mockResolvedValue({
			...publishedSimfile,
			downloadUrl: 'javascript:alert(document.cookie)'
		});

		const result = await runQuery(makeCtx(), {
			query: '{ simfile(id: "42") { downloadUrl } }'
		});

		expect(result.data?.simfile).toEqual({ downloadUrl: null });
	});

	it.each([
		{ value: 'not-a-url', expected: null },
		{ value: 'http://ext.example/a', expected: 'http://ext.example/a' }
	])(
		'handles stored downloadUrl value $value according to URL safety',
		async ({ value, expected }) => {
			mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 1 });
			mockedGetSimfile.mockResolvedValue({
				...publishedSimfile,
				downloadUrl: value
			});

			const result = await runQuery(makeCtx(), {
				query: '{ simfile(id: "42") { downloadUrl } }'
			});

			expect(result.data?.simfile).toEqual({ downloadUrl: expected });
		}
	);

	it('filters bucket URLs after URL normalization', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 1 });
		mockedGetSimfile.mockResolvedValue({
			...publishedSimfile,
			downloadUrl: 'HTTPS://CHART.HAPADONA.COM/local-r2/375/bass.ogg'
		});

		const result = await runQuery(
			makeCtx({
				env: {
					...makeEnv(),
					PUBLIC_SIMFILE_BUCKET_URL: 'https://chart.hapadona.com/local-r2'
				}
			}),
			{
				query: '{ simfile(id: "42") { downloadUrl } }'
			}
		);

		expect(result.data?.simfile).toEqual({ downloadUrl: null });
	});

	it('FORBIDDEN for anonymous unpublished', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		const result = await runQuery(makeCtx(), {
			query: '{ simfile(id: "42") { id } }'
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
	});

	it('owner sees own unpublished simfile', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		mockedGetSimfile.mockResolvedValue({ ...publishedSimfile, isPublished: 0 });
		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: '{ simfile(id: "42") { id isPublished } }'
		});
		expect(result.data?.simfile).toEqual({ id: '42', isPublished: false });
	});

	it('FORBIDDEN when non-owner authed and unpublished', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		const result = await runQuery(makeCtx({ user: { id: 'someone-else' } as Ctx['user'] }), {
			query: '{ simfile(id: "42") { id } }'
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
	});

	it('returns null when scope passes but row missing', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 1 });
		mockedGetSimfile.mockResolvedValue(null);
		const result = await runQuery(makeCtx(), {
			query: '{ simfile(id: "42") { id } }'
		});
		expect(result.data?.simfile).toBeNull();
	});

	it('rejects non-integer id with BAD_USER_INPUT', async () => {
		// loadOwner returns null for unsafe ids; scope now passes through so
		// the resolver can validate and throw BAD_USER_INPUT.
		const result = await runQuery(makeCtx(), {
			query: '{ simfile(id: "abc") { id } }'
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
	});

	it.each([0, 2])(
		'returns null when scope passes but fetched row is private (isPublished %i) and unowned (TOCTOU)',
		async (isPublished) => {
			// Simulate race: publicOrOwner scope saw null (simfile missing → passes),
			// but by the time the resolver reads the full row, a private simfile
			// owned by someone else exists.  The defense-in-depth check must
			// return null instead of leaking the private data. The migrated column
			// allows noncanonical integers, so only 1 is public.
			mockedGetOwner.mockResolvedValue(null);
			mockedGetSimfile.mockResolvedValue({
				...publishedSimfile,
				isPublished: isPublished as 0 | 1,
				userId: 'attacker'
			});

			const result = await runQuery(makeCtx(), {
				query: '{ simfile(id: "42") { id } }'
			});
			expect(result.data?.simfile).toBeNull();
			expect(result.errors).toBeUndefined();
		}
	);

	it('returns null when scope passes (missing) and fetched row is private, even for authed user', async () => {
		// Same TOCTOU scenario but with an authenticated non-owner.
		mockedGetOwner.mockResolvedValue(null);
		mockedGetSimfile.mockResolvedValue({
			...publishedSimfile,
			isPublished: 0,
			userId: 'attacker'
		});

		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: '{ simfile(id: "42") { id } }'
		});
		expect(result.data?.simfile).toBeNull();
		expect(result.errors).toBeUndefined();
	});
});

describe('Query.nextDisplayId', () => {
	it('FORBIDDEN anonymous', async () => {
		const result = await runQuery(makeCtx(), { query: '{ nextDisplayId }' });
		expect(result.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
	});

	it('returns the next id for the authed user', async () => {
		mockedNextDisplayId.mockResolvedValue(42);
		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: '{ nextDisplayId }'
		});
		expect(result.data?.nextDisplayId).toBe(42);
		expect(mockedNextDisplayId).toHaveBeenCalledWith(expect.anything(), 'u1');
	});
});

const { listSimfiles, searchSimfiles } = await import('../db/queries');
const mockedList = vi.mocked(listSimfiles);
const mockedSearch = vi.mocked(searchSimfiles);

describe('Query.simfiles', () => {
	beforeEach(() => {
		mockedList.mockReset();
	});

	it('rejects MINE scope for anonymous (UNAUTHORIZED)', async () => {
		const result = await runQuery(makeCtx(), {
			query: '{ simfiles(scope: MINE) { count data { id } } }'
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('UNAUTHORIZED');
	});

	it('allows PUBLISHED scope anonymously', async () => {
		mockedList.mockResolvedValue({ data: [publishedSimfile], count: 1 });
		const result = await runQuery(makeCtx(), {
			query: '{ simfiles(scope: PUBLISHED, pageSize: 5) { count data { id title } } }'
		});
		expect(result.data?.simfiles).toEqual({
			count: 1,
			data: [{ id: '42', title: 'Song A' }]
		});
		expect(mockedList).toHaveBeenCalledWith(expect.anything(), {
			userId: undefined,
			publishedOnly: true,
			search: undefined,
			page: 1,
			pageSize: 5
		});
	});

	it('exposes compatibility metadata defaults in published list results', async () => {
		mockedList.mockResolvedValue({ data: [publishedSimfile], count: 1 });

		const result = await runQuery(makeCtx(), {
			query: '{ simfiles(scope: PUBLISHED) { count data { id genre tags durationSeconds } } }'
		});

		expect(result.errors).toBeUndefined();
		expect(result.data?.simfiles).toEqual({
			count: 1,
			data: [
				{
					id: '42',
					genre: null,
					tags: [],
					durationSeconds: null
				}
			]
		});
	});

	it('passes user id and search term for MINE scope', async () => {
		mockedList.mockResolvedValue({ data: [], count: 0 });
		await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: '{ simfiles(scope: MINE, search: "abc", page: 2, pageSize: 10) { count } }'
		});
		expect(mockedList).toHaveBeenCalledWith(expect.anything(), {
			userId: 'u1',
			publishedOnly: false,
			search: 'abc',
			page: 2,
			pageSize: 10
		});
	});

	it('uses undefined userId when authed user requests PUBLISHED scope', async () => {
		mockedList.mockResolvedValue({ data: [], count: 0 });
		await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: '{ simfiles(scope: PUBLISHED) { count } }'
		});
		expect(mockedList).toHaveBeenCalledWith(expect.anything(), {
			userId: undefined,
			publishedOnly: true,
			search: undefined,
			page: 1,
			pageSize: 20
		});
	});
});

describe('Query.simfileSearch', () => {
	beforeEach(() => {
		mockedSearch.mockReset();
	});

	it('rejects anonymous', async () => {
		const result = await runQuery(makeCtx(), {
			query: '{ simfileSearch(query: "abc") { id title } }'
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
	});

	it('forwards args to the search service', async () => {
		mockedSearch.mockResolvedValue([
			{ id: 7, title: 'X', artist: 'Y', bpm: 100, isPublished: 1 }
		]);
		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: '{ simfileSearch(query: "abc", excludeIds: ["3","5"], limit: 4) { id title isPublished } }'
		});
		expect(mockedSearch).toHaveBeenCalledWith(expect.anything(), {
			query: 'abc',
			userId: 'u1',
			excludeIds: [3, 5],
			limit: 4
		});
		expect(result.data?.simfileSearch).toEqual([{ id: '7', title: 'X', isPublished: true }]);
	});

	it('coerces invalid excludeIds entries and skips them', async () => {
		mockedSearch.mockResolvedValue([]);
		await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: '{ simfileSearch(query: "abc", excludeIds: ["3", "not-a-number"]) { id } }'
		});
		expect(mockedSearch).toHaveBeenCalledWith(expect.anything(), {
			query: 'abc',
			userId: 'u1',
			excludeIds: [3],
			limit: 8
		});
	});

	it('trims whitespace from the query before forwarding', async () => {
		mockedSearch.mockResolvedValue([]);
		await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: '{ simfileSearch(query: "  test  ") { id } }'
		});
		expect(mockedSearch).toHaveBeenCalledWith(expect.anything(), {
			query: 'test',
			userId: 'u1',
			excludeIds: [],
			limit: 8
		});
	});

	it('returns empty array for whitespace-only query without calling service', async () => {
		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: '{ simfileSearch(query: "   ") { id } }'
		});
		expect(result.data?.simfileSearch).toEqual([]);
		expect(mockedSearch).not.toHaveBeenCalled();
	});
});

vi.mock('../services/createSimfile', () => ({
	createSimfileWithDtx: vi.fn()
}));

const { createSimfileWithDtx } = await import('../services/createSimfile');
const mockedCreateService = vi.mocked(createSimfileWithDtx);

describe('Mutation.createSimfile', () => {
	beforeEach(() => mockedCreateService.mockReset());

	it('rejects anonymous', async () => {
		const result = await runQuery(makeCtx(), {
			query: 'mutation { createSimfile(input: { bpm: 120 }) { id } }'
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
	});

	it('accepts bpm: 0 as a valid finite value', async () => {
		mockedCreateService.mockResolvedValue({
			simfile: {
				id: 1,
				title: '',
				artist: '',
				bpm: 0,
				userId: 'u1',
				isPublished: 0 as const,
				displayId: 1,
				downloadUrl: null,
				googleDriveFileId: null,
				googleDriveSourceFolderId: null,
				previewUrl: null,
				r2PreviewKey: null,
				videoPreviewUrl: null,
				publishDate: '2026-05-19T00:00:00Z',
				createdAt: '2026-05-19T00:00:00Z',
				updatedAt: '2026-05-19T00:00:00Z'
			},
			dtxFiles: []
		});
		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: 'mutation { createSimfile(input: { bpm: 0, title: "" }) { id } }'
		});
		expect(result.errors).toBeUndefined();
	});

	it('passes camelCase input through to the service', async () => {
		mockedCreateService.mockResolvedValue({
			simfile: {
				id: 99,
				title: 'T',
				artist: 'A',
				bpm: 120,
				userId: 'u1',
				isPublished: 1 as const,
				displayId: 7,
				downloadUrl: 'https://ext',
				googleDriveFileId: null,
				googleDriveSourceFolderId: null,
				previewUrl: null,
				r2PreviewKey: null,
				videoPreviewUrl: 'https://yt',
				publishDate: '2026-05-19T00:00:00Z',
				createdAt: '2026-05-19T00:00:00Z',
				updatedAt: '2026-05-19T00:00:00Z'
			},
			dtxFiles: [{ id: 1, label: 'BSC', level: 5.5, r2Key: '99/BSC.dtx' }]
		});
		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: `mutation {
					createSimfile(input: {
						title: "T", artist: "A", bpm: 120, isPublished: true,
						displayId: 7, downloadUrl: "https://ext", videoPreviewUrl: "https://yt",
						dtxFiles: [{ label: "BSC", level: 5.5, fileName: "BSC.dtx" }]
					}) { id title isPublished dtxFiles { label level } }
				}`
		});
		expect(mockedCreateService).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				userId: 'u1',
				title: 'T',
				artist: 'A',
				bpm: 120,
				isPublished: true,
				displayId: 7,
				downloadUrl: 'https://ext',
				videoPreviewUrl: 'https://yt',
				dtxFiles: [{ label: 'BSC', level: 5.5, fileName: 'BSC.dtx' }]
			})
		);
		expect(result.data?.createSimfile).toEqual({
			id: '99',
			title: 'T',
			isPublished: true,
			dtxFiles: [{ label: 'BSC', level: 5.5 }]
		});
	});

	it('rejects an old payload whose dtxFiles omit fileName without calling the service', async () => {
		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: `mutation {
					createSimfile(input: { bpm: 120, dtxFiles: [{ label: "BSC", level: 5.5 }] }) { id }
				}`
		});
		expect(result.errors?.[0]?.message).toContain('fileName');
		expect(mockedCreateService).not.toHaveBeenCalled();
	});

	it('rejects invalid publishDate with BAD_USER_INPUT', async () => {
		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: 'mutation { createSimfile(input: { bpm: 120, publishDate: "not-a-date" }) { id } }'
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
	});

	it('strips R2 bucket URLs from downloadUrl input (write-time filter)', async () => {
		// Defense-in-depth: even if a client sends an R2 bucket URL (e.g.
		// a cached bass.ogg value from the old resolver), the mutation must
		// pass null to the service instead of persisting the sample-chip URL.
		mockedCreateService.mockResolvedValue({
			simfile: {
				id: 1,
				title: '',
				artist: '',
				bpm: 120,
				userId: 'u1',
				isPublished: 0 as const,
				displayId: null,
				downloadUrl: null,
				googleDriveFileId: null,
				googleDriveSourceFolderId: null,
				previewUrl: null,
				r2PreviewKey: null,
				videoPreviewUrl: null,
				publishDate: '2026-05-19T00:00:00Z',
				createdAt: '2026-05-19T00:00:00Z',
				updatedAt: '2026-05-19T00:00:00Z'
			},
			dtxFiles: []
		});

		await runQuery(
			makeCtx({
				user: { id: 'u1' } as Ctx['user'],
				env: { ...makeEnv(), PUBLIC_SIMFILE_BUCKET_URL: 'https://chart.hapadona.com' }
			}),
			{
				query: `mutation {
					createSimfile(input: {
						bpm: 120,
						downloadUrl: "https://chart.hapadona.com/375/bass.ogg"
					}) { id }
				}`
			}
		);

		expect(mockedCreateService).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				downloadUrl: null
			})
		);
	});

	it('strips javascript: downloadUrl input (write-time filter)', async () => {
		mockedCreateService.mockResolvedValue({
			simfile: {
				id: 1,
				title: '',
				artist: '',
				bpm: 120,
				userId: 'u1',
				isPublished: 0 as const,
				displayId: null,
				downloadUrl: null,
				googleDriveFileId: null,
				googleDriveSourceFolderId: null,
				previewUrl: null,
				r2PreviewKey: null,
				videoPreviewUrl: null,
				publishDate: '2026-05-19T00:00:00Z',
				createdAt: '2026-05-19T00:00:00Z',
				updatedAt: '2026-05-19T00:00:00Z'
			},
			dtxFiles: []
		});

		await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: `mutation {
				createSimfile(input: {
					bpm: 120,
					downloadUrl: "javascript:alert(document.cookie)"
				}) { id }
			}`
		});

		expect(mockedCreateService).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				downloadUrl: null
			})
		);
	});
});

type InventoryFixture = { key: string; size: number; uploaded: string };

const inventoryMap = (entries: Record<number, InventoryFixture[]>) =>
	new Map(
		Object.entries(entries).map(([id, objects]) => [
			Number(id),
			objects.map((object) => ({ simfileId: Number(id), ...object }))
		])
	);

describe('D1 inventory reader (files, chart metadata, preview)', () => {
	beforeEach(() => {
		mockedListObjects.mockReset().mockResolvedValue(new Map());
		mockedListContentExistence.mockReset().mockResolvedValue(new Map());
		mockedListCharts.mockReset().mockResolvedValue([]);
	});

	it('resolves chart fileUrl and size from persisted exact keys, keeping duplicate labels distinct', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 1 });
		mockedGetSimfile.mockResolvedValue({
			...publishedSimfile,
			dtxFiles: [
				{ id: 100, label: 'BSC', level: 3, r2Key: '42/chart-a.dtx' },
				{ id: 101, label: 'BSC', level: 3, r2Key: '42/chart-b.dtx' }
			]
		});
		mockedListCharts.mockResolvedValue([
			{
				chartId: 100,
				simfileId: 42,
				label: 'BSC',
				level: 3,
				r2Key: '42/chart-a.dtx',
				size: 100,
				uploaded: '2026-05-19T00:00:00.000Z'
			},
			{
				chartId: 101,
				simfileId: 42,
				label: 'BSC',
				level: 3,
				r2Key: '42/chart-b.dtx',
				size: 200,
				uploaded: '2026-05-19T00:00:00.000Z'
			}
		]);

		const result = await runQuery(
			makeCtx({ env: { ...makeEnv(), PUBLIC_SIMFILE_BUCKET_URL: 'https://cdn.example' } }),
			{
				query: '{ simfile(id: "42") { dtxFiles { label level fileUrl fileSizeBytes fileEncoding } } }'
			}
		);

		expect(result.errors).toBeUndefined();
		expect(result.data?.simfile).toEqual({
			dtxFiles: [
				{
					label: 'BSC',
					level: 3,
					fileUrl: 'https://cdn.example/42/chart-a.dtx',
					fileSizeBytes: 100,
					fileEncoding: 'SHIFT_JIS'
				},
				{
					label: 'BSC',
					level: 3,
					fileUrl: 'https://cdn.example/42/chart-b.dtx',
					fileSizeBytes: 200,
					fileEncoding: 'SHIFT_JIS'
				}
			]
		});
		// Both chart rows resolve from one indexed exact-key join batch.
		expect(mockedListCharts).toHaveBeenCalledTimes(1);
		expect(mockedListCharts).toHaveBeenCalledWith(expect.anything(), [42]);
		expect(mockedListObjects).not.toHaveBeenCalled();
	});

	it('returns null fileUrl, fileSizeBytes and fileEncoding when the declared key has no inventory row', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 1 });
		mockedGetSimfile.mockResolvedValue({
			...publishedSimfile,
			dtxFiles: [{ id: 100, label: 'MISS', level: 5, r2Key: '42/missing.dtx' }]
		});
		mockedListCharts.mockResolvedValue([
			{
				chartId: 100,
				simfileId: 42,
				label: 'MISS',
				level: 5,
				r2Key: '42/missing.dtx',
				size: null,
				uploaded: null
			}
		]);

		const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
		const urlResult = await runQuery(makeCtx({ logger }), {
			query: '{ simfile(id: "42") { dtxFiles { fileUrl } } }'
		});
		expect(urlResult.errors).toBeUndefined();
		expect(urlResult.data?.simfile).toEqual({ dtxFiles: [{ fileUrl: null }] });
		expect(logger.error).toHaveBeenCalledWith('DTX chart file missing in R2', {
			simfileId: 42,
			label: 'MISS',
			level: 5
		});

		const sizeResult = await runQuery(makeCtx(), {
			query: '{ simfile(id: "42") { dtxFiles { fileSizeBytes } } }'
		});
		expect(sizeResult.errors).toBeUndefined();
		expect(sizeResult.data?.simfile).toEqual({ dtxFiles: [{ fileSizeBytes: null }] });

		const encodingResult = await runQuery(makeCtx(), {
			query: '{ simfile(id: "42") { dtxFiles { fileEncoding } } }'
		});
		expect(encodingResult.errors).toBeUndefined();
		expect(encodingResult.data?.simfile).toEqual({ dtxFiles: [{ fileEncoding: null }] });
	});

	it('keeps a legacy row without a declared key unmatched even when inventory exists', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 1 });
		mockedGetSimfile.mockResolvedValue({
			...publishedSimfile,
			dtxFiles: [{ id: 100, label: 'BSC', level: 3, r2Key: null }]
		});
		mockedListCharts.mockResolvedValue([
			{
				chartId: 100,
				simfileId: 42,
				label: 'BSC',
				level: 3,
				r2Key: null,
				size: null,
				uploaded: null
			}
		]);

		const result = await runQuery(makeCtx(), {
			query: '{ simfile(id: "42") { dtxFiles { fileUrl fileSizeBytes fileEncoding } } }'
		});
		expect(result.errors).toBeUndefined();
		expect(result.data?.simfile).toEqual({
			dtxFiles: [{ fileUrl: null, fileSizeBytes: null, fileEncoding: null }]
		});
	});

	it('returns null chart URL, size and encoding for a Drive-only song and a metadata-only draft', async () => {
		// Drive-only: published with an external link and no R2 chart objects.
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 1 });
		mockedGetSimfile.mockResolvedValue(publishedSimfile);
		const chartFields = 'dtxFiles { label level fileUrl fileSizeBytes fileEncoding }';
		const driveOnlyDetail = await runQuery(makeCtx(), {
			query: `{ simfile(id: "42") { hasUploadedFiles ${chartFields} } }`
		});
		expect(driveOnlyDetail.errors).toBeUndefined();
		expect(driveOnlyDetail.data?.simfile).toEqual({
			hasUploadedFiles: false,
			dtxFiles: [
				{ label: 'BSC', level: 7.5, fileUrl: null, fileSizeBytes: null, fileEncoding: null }
			]
		});

		// Metadata-only draft: unpublished, owner-only, no uploads at all.
		const draft = {
			...publishedSimfile,
			id: 43,
			isPublished: 0 as const,
			downloadUrl: null
		};
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		mockedGetSimfile.mockResolvedValue(draft);
		const owner = makeCtx({ user: { id: 'u1' } as Ctx['user'] });
		const draftDetail = await runQuery(owner, {
			query: `{ simfile(id: "43") { isPublished hasUploadedFiles ${chartFields} } }`
		});
		expect(draftDetail.errors).toBeUndefined();
		expect(draftDetail.data?.simfile).toEqual({
			isPublished: false,
			hasUploadedFiles: false,
			dtxFiles: [
				{ label: 'BSC', level: 7.5, fileUrl: null, fileSizeBytes: null, fileEncoding: null }
			]
		});
	});

	it('lists a Drive-only song publicly and a metadata-only draft to its owner with null chart fields', async () => {
		const chartFields = 'dtxFiles { fileUrl fileSizeBytes fileEncoding }';
		const nullCharts = {
			dtxFiles: [{ fileUrl: null, fileSizeBytes: null, fileEncoding: null }]
		};

		mockedList.mockResolvedValueOnce({ data: [publishedSimfile], count: 1 });
		const published = await runQuery(makeCtx(), {
			query: `{ simfiles(scope: PUBLISHED) { count data { id hasUploadedFiles ${chartFields} } } }`
		});
		expect(published.errors).toBeUndefined();
		expect(published.data?.simfiles).toEqual({
			count: 1,
			data: [{ id: '42', hasUploadedFiles: false, ...nullCharts }]
		});

		const draft = { ...publishedSimfile, id: 43, isPublished: 0 as const, downloadUrl: null };
		mockedList.mockResolvedValueOnce({ data: [draft], count: 1 });
		const mine = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: `{ simfiles(scope: MINE) { count data { id ${chartFields} } } }`
		});
		expect(mine.errors).toBeUndefined();
		expect(mine.data?.simfiles).toEqual({
			count: 1,
			data: [{ id: '43', ...nullCharts }]
		});
	});

	it('serves the explicit preview_url override, then the stored preview key, else null', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 1 });
		mockedGetSimfile
			.mockResolvedValueOnce({
				...publishedSimfile,
				id: 1,
				previewUrl: 'https://db.example/preview.mp3',
				r2PreviewKey: '1/stored.mp3'
			})
			.mockResolvedValueOnce({
				...publishedSimfile,
				id: 2,
				previewUrl: '   ',
				r2PreviewKey: '2/assets/preview.mp3'
			})
			.mockResolvedValueOnce({
				...publishedSimfile,
				id: 3,
				previewUrl: null,
				r2PreviewKey: null
			});

		const env = { ...makeEnv(), PUBLIC_SIMFILE_BUCKET_URL: 'https://bucket.example' };
		expect(
			(await runQuery(makeCtx({ env }), { query: '{ simfile(id: "42") { previewUrl } }' }))
				.data?.simfile
		).toEqual({ previewUrl: 'https://db.example/preview.mp3' });
		expect(
			(await runQuery(makeCtx({ env }), { query: '{ simfile(id: "42") { previewUrl } }' }))
				.data?.simfile
		).toEqual({ previewUrl: 'https://bucket.example/2/assets/preview.mp3' });
		expect(
			(await runQuery(makeCtx({ env }), { query: '{ simfile(id: "42") { previewUrl } }' }))
				.data?.simfile
		).toEqual({ previewUrl: null });
		// Preview is parent-row data; no inventory read is needed.
		expect(mockedListObjects).not.toHaveBeenCalled();
	});

	it('serves files from inventory in stored insertion order', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 1 });
		mockedGetSimfile.mockResolvedValue(publishedSimfile);
		mockedListObjects.mockResolvedValue(
			inventoryMap({
				42: [
					{ key: '42/B.dtx', size: 3, uploaded: '2026-05-19T00:00:00.000Z' },
					{ key: '42/a.dtx', size: 1, uploaded: '2026-05-19T00:00:00.000Z' },
					{ key: '42/preview.jpg', size: 2, uploaded: '2026-05-19T00:00:00.000Z' }
				]
			})
		);

		const result = await runQuery(makeCtx(), {
			query: '{ simfile(id: "42") { files { key size uploaded } } }'
		});
		expect(result.data?.simfile).toEqual({
			files: [
				{ key: '42/B.dtx', size: 3, uploaded: '2026-05-19T00:00:00.000Z' },
				{ key: '42/a.dtx', size: 1, uploaded: '2026-05-19T00:00:00.000Z' },
				{ key: '42/preview.jpg', size: 2, uploaded: '2026-05-19T00:00:00.000Z' }
			]
		});
	});

	it('hasUploadedFiles ignores preview-only inventory and detects catalog objects', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 1 });
		mockedGetSimfile.mockResolvedValue(publishedSimfile);
		mockedListObjects.mockResolvedValue(
			inventoryMap({
				42: [
					{ key: '42/preview.jpg', size: 1, uploaded: '2026-05-19T00:00:00.000Z' },
					{ key: '42/assets/preview.mp3', size: 1, uploaded: '2026-05-19T00:00:00.000Z' }
				]
			})
		);
		mockedListContentExistence.mockResolvedValueOnce(new Map([[42, false]]));
		const previewOnly = await runQuery(makeCtx(), {
			query: '{ simfile(id: "42") { hasUploadedFiles } }'
		});
		expect(previewOnly.data?.simfile).toEqual({ hasUploadedFiles: false });

		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 1 });
		mockedListObjects.mockResolvedValue(
			inventoryMap({
				42: [
					{ key: '42/preview.jpg', size: 1, uploaded: '2026-05-19T00:00:00.000Z' },
					{ key: '42/song.dtx', size: 1, uploaded: '2026-05-19T00:00:00.000Z' }
				]
			})
		);
		mockedListContentExistence.mockResolvedValueOnce(new Map([[42, true]]));
		const withCatalog = await runQuery(makeCtx(), {
			query: '{ simfile(id: "42") { hasUploadedFiles } }'
		});
		expect(withCatalog.data?.simfile).toEqual({ hasUploadedFiles: true });
	});

	it('uses separate batched inventory loaders for files and hasUploadedFiles in a list query', async () => {
		const sim1 = { ...publishedSimfile, id: 1 };
		const sim2 = { ...publishedSimfile, id: 2 };
		const mockedList = vi.mocked((await import('../db/queries')).listSimfiles);
		mockedList.mockResolvedValue({ data: [sim1, sim2], count: 2 });
		mockedListObjects.mockResolvedValue(
			inventoryMap({
				1: [{ key: '1/song.dtx', size: 10, uploaded: '2026-05-19T00:00:00.000Z' }],
				2: [{ key: '2/preview.jpg', size: 5, uploaded: '2026-05-19T00:00:00.000Z' }]
			})
		);

		mockedListContentExistence.mockResolvedValueOnce(
			new Map([
				[1, true],
				[2, false]
			])
		);
		const result = await runQuery(makeCtx(), {
			query: `{
				simfiles(scope: PUBLISHED, pageSize: 2) {
					data { id files { key } hasUploadedFiles }
				}
			}`
		});

		expect(result.errors).toBeUndefined();
		expect(result.data?.simfiles).toEqual({
			data: [
				{ id: '1', files: [{ key: '1/song.dtx' }], hasUploadedFiles: true },
				{ id: '2', files: [{ key: '2/preview.jpg' }], hasUploadedFiles: false }
			]
		});
		// Each field uses its own request-scoped loader, with one batch per loader.
		expect(mockedListObjects).toHaveBeenCalledTimes(1);
		expect(mockedListObjects).toHaveBeenCalledWith(expect.anything(), [1, 2]);
		expect(mockedListContentExistence).toHaveBeenCalledTimes(1);
		expect(mockedListContentExistence).toHaveBeenCalledWith(expect.anything(), [1, 2]);
	});

	it('issues one inventory query and one indexed join for a combined list read', async () => {
		const sim1 = {
			...publishedSimfile,
			id: 1,
			dtxFiles: [{ id: 10, label: 'BSC', level: 3, r2Key: '1/basic.dtx' }]
		};
		const sim2 = {
			...publishedSimfile,
			id: 2,
			dtxFiles: [{ id: 20, label: 'ADV', level: 8, r2Key: '2/adv.dtx' }]
		};
		const mockedList = vi.mocked((await import('../db/queries')).listSimfiles);
		mockedList.mockResolvedValue({ data: [sim1, sim2], count: 2 });
		mockedListObjects.mockResolvedValue(
			inventoryMap({
				1: [{ key: '1/basic.dtx', size: 10, uploaded: '2026-05-19T00:00:00.000Z' }],
				2: [{ key: '2/adv.dtx', size: 20, uploaded: '2026-05-19T00:00:00.000Z' }]
			})
		);
		mockedListCharts.mockResolvedValue([
			{
				chartId: 10,
				simfileId: 1,
				label: 'BSC',
				level: 3,
				r2Key: '1/basic.dtx',
				size: 10,
				uploaded: '2026-05-19T00:00:00.000Z'
			},
			{
				chartId: 20,
				simfileId: 2,
				label: 'ADV',
				level: 8,
				r2Key: '2/adv.dtx',
				size: 20,
				uploaded: '2026-05-19T00:00:00.000Z'
			}
		]);

		const result = await runQuery(
			makeCtx({ env: { ...makeEnv(), PUBLIC_SIMFILE_BUCKET_URL: 'https://cdn.example' } }),
			{
				query: `{
					simfiles(scope: PUBLISHED, pageSize: 2) {
						data { files { key } dtxFiles { fileUrl fileSizeBytes } }
					}
				}`
			}
		);

		expect(result.errors).toBeUndefined();
		expect(result.data?.simfiles).toEqual({
			data: [
				{
					files: [{ key: '1/basic.dtx' }],
					dtxFiles: [{ fileUrl: 'https://cdn.example/1/basic.dtx', fileSizeBytes: 10 }]
				},
				{
					files: [{ key: '2/adv.dtx' }],
					dtxFiles: [{ fileUrl: 'https://cdn.example/2/adv.dtx', fileSizeBytes: 20 }]
				}
			]
		});
		// Separate loaders, each one batch for 2 simfiles — never per song.
		expect(mockedListObjects).toHaveBeenCalledTimes(1);
		expect(mockedListObjects).toHaveBeenCalledWith(expect.anything(), [1, 2]);
		expect(mockedListCharts).toHaveBeenCalledTimes(1);
		expect(mockedListCharts).toHaveBeenCalledWith(expect.anything(), [1, 2]);
	});

	it('chunks a 101-ID inventory batch into 100-ID queries in input order', async () => {
		const ctx = makeCtx();
		mockedListObjects.mockResolvedValue(new Map());
		const ids = Array.from({ length: 101 }, (_, index) => index + 1);

		const loaded = await ctx.inventoryLoader.loadMany(ids);

		expect(loaded).toHaveLength(101);
		expect(mockedListObjects).toHaveBeenCalledTimes(2);
		expect(mockedListObjects.mock.calls[0][1]).toHaveLength(100);
		expect(mockedListObjects.mock.calls[1][1]).toHaveLength(1);
		expect(mockedListObjects.mock.calls[0][1][0]).toBe(1);
		expect(mockedListObjects.mock.calls[1][1][0]).toBe(101);
	});

	it('chunks a 101-ID content-existence batch into 100-ID queries in input order', async () => {
		const ctx = makeCtx();
		mockedListContentExistence.mockResolvedValue(new Map());
		const ids = Array.from({ length: 101 }, (_, index) => index + 1);

		const loaded = await ctx.inventoryExistenceLoader.loadMany(ids);

		expect(loaded).toHaveLength(101);
		expect(mockedListContentExistence).toHaveBeenCalledTimes(2);
		expect(mockedListContentExistence.mock.calls[0][1]).toHaveLength(100);
		expect(mockedListContentExistence.mock.calls[1][1]).toHaveLength(1);
		expect(mockedListContentExistence.mock.calls[0][1][0]).toBe(1);
		expect(mockedListContentExistence.mock.calls[1][1][0]).toBe(101);
	});

	it('propagates inventory failures for files and falls back to false for hasUploadedFiles', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 1 });
		mockedGetSimfile.mockResolvedValue(publishedSimfile);
		mockedListObjects.mockRejectedValue(new Error('D1 unavailable'));
		mockedListContentExistence.mockRejectedValue(new Error('D1 unavailable'));

		const filesResult = await runQuery(makeCtx(), {
			query: '{ simfile(id: "42") { files { key } } }'
		});
		expect(filesResult.errors?.[0]?.message).toContain('D1 unavailable');

		const uploadedResult = await runQuery(makeCtx(), {
			query: '{ simfile(id: "42") { hasUploadedFiles } }'
		});
		expect(uploadedResult.errors).toBeUndefined();
		expect(uploadedResult.data?.simfile).toEqual({ hasUploadedFiles: false });
	});

	it('does not read inventory for plain metadata selections', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 1 });
		mockedGetSimfile.mockResolvedValue(publishedSimfile);
		await runQuery(makeCtx(), {
			query: '{ simfile(id: "42") { id title artist downloadUrl } }'
		});
		expect(mockedListObjects).not.toHaveBeenCalled();
	});

	it('resolves full inventory selection through aliases and fragments', async () => {
		const sim = {
			...publishedSimfile,
			id: 7,
			r2PreviewKey: '7/preview.mp3',
			dtxFiles: [
				{ id: 70, label: 'ADV', level: 5.25, r2Key: '7/adv.dtx' },
				{ id: 71, label: 'EXT', level: 8.75, r2Key: '7/sub/ext.dtx' }
			]
		};
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 1 });
		mockedGetSimfile.mockResolvedValue(sim);
		mockedListObjects.mockResolvedValue(
			inventoryMap({
				7: [
					{ key: '7/adv.dtx', size: 11, uploaded: '2026-05-19T00:00:00.000Z' },
					{ key: '7/preview.mp3', size: 12, uploaded: '2026-05-19T00:00:00.000Z' },
					{ key: '7/sub/ext.dtx', size: 13, uploaded: '2026-05-19T00:00:00.000Z' }
				]
			})
		);
		mockedListCharts.mockResolvedValue([
			{
				chartId: 70,
				simfileId: 7,
				label: 'ADV',
				level: 5.25,
				r2Key: '7/adv.dtx',
				size: 11,
				uploaded: '2026-05-19T00:00:00.000Z'
			},
			{
				chartId: 71,
				simfileId: 7,
				label: 'EXT',
				level: 8.75,
				r2Key: '7/sub/ext.dtx',
				size: 13,
				uploaded: '2026-05-19T00:00:00.000Z'
			}
		]);

		mockedListContentExistence.mockResolvedValueOnce(new Map([[7, true]]));
		const result = await runQuery(
			makeCtx({ env: { ...makeEnv(), PUBLIC_SIMFILE_BUCKET_URL: 'https://cdn.example' } }),
			{
				query: `
					fragment Inventory on Simfile {
						previewUrl
						hasUploadedFiles
						files { key size }
						dtxFiles { id fileUrl fileSizeBytes }
					}
					{ aliased: simfile(id: "7") { ...Inventory } }
				`
			}
		);

		expect(result.errors).toBeUndefined();
		expect(result.data?.aliased).toEqual({
			previewUrl: 'https://cdn.example/7/preview.mp3',
			hasUploadedFiles: true,
			files: [
				{ key: '7/adv.dtx', size: 11 },
				{ key: '7/preview.mp3', size: 12 },
				{ key: '7/sub/ext.dtx', size: 13 }
			],
			dtxFiles: [
				{ id: '70', fileUrl: 'https://cdn.example/7/adv.dtx', fileSizeBytes: 11 },
				{ id: '71', fileUrl: 'https://cdn.example/7/sub/ext.dtx', fileSizeBytes: 13 }
			]
		});
	});

	it('keeps chart score loaders isolated per request user', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'owner-1', isPublished: 1 });
		mockedGetSimfile.mockResolvedValue({
			...publishedSimfile,
			dtxFiles: [{ id: 10, label: 'BSC', level: 3, r2Key: null }]
		});
		const chartScore = {
			chartScore: {
				id: 3,
				chartId: 10,
				userId: 'user-a',
				playCount: 7,
				clearCount: 2,
				fullCombo: 1,
				maxCombo: 100,
				bestAchievementRate: 90,
				bestRankLabel: 'S',
				lastPlayedAt: null,
				createdAt: 't',
				updatedAt: 't'
			},
			scores: []
		};
		mockedListChartScores.mockImplementation(async (_db, userId) =>
			userId === 'user-a' ? new Map([[10, chartScore]]) : new Map()
		);

		const query = '{ simfile(id: "42") { dtxFiles { myChartScore { playCount } } } }';
		const a = await runQuery(makeCtx({ user: { id: 'user-a' } as Ctx['user'] }), { query });
		const b = await runQuery(makeCtx({ user: { id: 'user-b' } as Ctx['user'] }), { query });

		expect(a.data?.simfile).toEqual({ dtxFiles: [{ myChartScore: { playCount: 7 } }] });
		expect(b.data?.simfile).toEqual({ dtxFiles: [{ myChartScore: null }] });
		expect(mockedListChartScores).toHaveBeenCalledWith(expect.anything(), 'user-a', [10]);
		expect(mockedListChartScores).toHaveBeenCalledWith(expect.anything(), 'user-b', [10]);
	});
});

describe('Mutation.updateSimfileDriveFile', () => {
	beforeEach(() => {
		mockedUpdateDriveFile.mockReset();
		mockedGetOwner.mockReset();
		mockedGetSimfile.mockReset();
	});

	it('rejects anonymous and cross-user callers', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		const mutation = `mutation {
			updateSimfileDriveFile(
				id: "42"
				googleDriveFileId: "drive-file-123"
				downloadUrl: "https://drive.google.com/uc?id=drive-file-123"
			) { id }
		}`;

		const anonymous = await runQuery(makeCtx(), { query: mutation });
		const crossUser = await runQuery(makeCtx({ user: { id: 'u2' } as Ctx['user'] }), {
			query: mutation
		});

		expect(anonymous.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
		expect(crossUser.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
		expect(mockedUpdateDriveFile).not.toHaveBeenCalled();
	});

	it('rechecks ownership immediately before atomically updating the Drive binding', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		mockedGetSimfile.mockResolvedValue({ ...publishedSimfile, userId: 'attacker' });

		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: `mutation {
				updateSimfileDriveFile(
					id: "42"
					googleDriveFileId: "drive-file-123"
					downloadUrl: "https://drive.google.com/uc?id=drive-file-123"
				) { id }
			}`
		});

		expect(result.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
		expect(mockedUpdateDriveFile).not.toHaveBeenCalled();
	});

	it('trims a Drive ID and preserves the trimmed HTTPS URL query, resource key, and fragment', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		const url = 'https://drive.google.com/uc?export=download&resourcekey=abc123#section';
		mockedGetSimfile
			.mockResolvedValueOnce({
				...publishedSimfile,
				googleDriveFileId: 'drive-file-123',
				downloadUrl: 'https://drive.google.com/old'
			})
			.mockResolvedValueOnce({
				...publishedSimfile,
				googleDriveFileId: 'drive-file-456',
				downloadUrl: url
			});
		mockedUpdateDriveFile.mockResolvedValue(
			{} as Awaited<ReturnType<typeof updateSimfileDriveFile>>
		);

		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: `mutation {
				updateSimfileDriveFile(
					id: "42"
					googleDriveFileId: "  drive-file-456  "
					downloadUrl: "  ${url}  "
				) { id googleDriveFileId downloadUrl }
			}`
		});

		expect(mockedUpdateDriveFile).toHaveBeenCalledWith(expect.anything(), 42, 'u1', {
			googleDriveFileId: 'drive-file-456',
			downloadUrl: url
		});
		expect(result.data?.updateSimfileDriveFile).toEqual({
			id: '42',
			googleDriveFileId: 'drive-file-456',
			downloadUrl: url
		});
	});

	it.each([
		['blank Drive ID', '   ', 'https://drive.google.com/uc?id=file'],
		['overlong Drive ID', 'x'.repeat(257), 'https://drive.google.com/uc?id=file'],
		['blank URL', 'drive-file', '   '],
		['non-HTTPS URL', 'drive-file', 'http://drive.google.com/uc?id=file'],
		['overlong URL', 'drive-file', `https://drive.google.com/${'x'.repeat(2049)}`],
		['non-Drive host', 'drive-file', 'https://evil.example/download?id=file'],
		['R2 bucket URL', 'drive-file', 'https://bucket.example/42/chart.zip'],
		['R2 bucket prefix collision URL', 'drive-file', 'https://bucket.example.evil/42/chart.zip']
	])(
		'rejects %s without changing either existing Drive field',
		async (_case, googleDriveFileId, downloadUrl) => {
			mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
			const existing = {
				...publishedSimfile,
				googleDriveFileId: 'old-drive-file',
				downloadUrl: 'https://drive.google.com/old'
			};
			mockedGetSimfile.mockResolvedValue(existing);

			const result = await runQuery(
				makeCtx({
					user: { id: 'u1' } as Ctx['user'],
					env: { ...makeEnv(), PUBLIC_SIMFILE_BUCKET_URL: 'https://bucket.example' }
				}),
				{
					query: `mutation UpdateDrive($id: ID!, $googleDriveFileId: String!, $downloadUrl: String!) {
					updateSimfileDriveFile(
						id: $id
						googleDriveFileId: $googleDriveFileId
						downloadUrl: $downloadUrl
					) { id }
				}`,
					variables: { id: '42', googleDriveFileId, downloadUrl }
				}
			);

			expect(result.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
			expect(mockedUpdateDriveFile).not.toHaveBeenCalled();
		}
	);

	it('leaves both fields unchanged when the atomic update fails', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		const existing = {
			...publishedSimfile,
			googleDriveFileId: 'old-drive-file',
			downloadUrl: 'https://drive.google.com/old'
		};
		mockedGetSimfile.mockResolvedValue(existing);
		mockedUpdateDriveFile.mockRejectedValue(new Error('Simfile not found'));

		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: `mutation {
				updateSimfileDriveFile(
					id: "42"
					googleDriveFileId: "new-drive-file"
					downloadUrl: "https://drive.google.com/uc?id=new-drive-file"
				) { id }
			}`
		});

		expect(result.errors?.[0]?.extensions?.code).toBe('NOT_FOUND');
	});

	it('keeps Drive IDs out of general create and update inputs', async () => {
		const create = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: `mutation {
				createSimfile(input: { bpm: 120, googleDriveFileId: "drive-file" }) { id }
			}`
		});
		const update = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: `mutation {
				updateSimfile(id: "42", input: { googleDriveFileId: "drive-file" }) { id }
			}`
		});

		expect(create.errors?.[0]?.message).toContain('googleDriveFileId');
		expect(update.errors?.[0]?.message).toContain('googleDriveFileId');
	});
});

describe('Mutation.updateSimfile', () => {
	beforeEach(() => {
		mockedUpdate.mockReset();
		mockedGetOwner.mockReset();
		mockedGetSimfile.mockReset();
	});

	it('rejects anonymous (FORBIDDEN via owner scope)', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		const result = await runQuery(makeCtx(), {
			query: 'mutation { updateSimfile(id: "42", input: { title: "X" }) { id } }'
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
	});

	it('rejects non-owner with FORBIDDEN', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'someone-else', isPublished: 0 });
		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: 'mutation { updateSimfile(id: "42", input: { title: "X" }) { id } }'
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
	});

	it('updates a simfile and returns the full record', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		mockedUpdate.mockResolvedValue({} as Awaited<ReturnType<typeof updateSimfile>>);
		mockedGetSimfile.mockResolvedValue({ ...publishedSimfile, title: 'X', isPublished: 1 });

		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: 'mutation { updateSimfile(id: "42", input: { title: "X", isPublished: true }) { id title isPublished } }'
		});
		expect(mockedUpdate).toHaveBeenCalledWith(expect.anything(), 42, {
			title: 'X',
			isPublished: true
		});
		expect(result.data?.updateSimfile).toEqual({
			id: '42',
			title: 'X',
			isPublished: true
		});
	});

	it('preserves explicit nulls for nullable fields', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		mockedUpdate.mockResolvedValue({} as Awaited<ReturnType<typeof updateSimfile>>);
		mockedGetSimfile.mockResolvedValue({
			...publishedSimfile,
			displayId: null,
			downloadUrl: null,
			previewUrl: null,
			videoPreviewUrl: null
		});

		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: `mutation {
				updateSimfile(
					id: "42",
					input: {
						displayId: null,
						downloadUrl: null,
						previewUrl: null,
						videoPreviewUrl: null
					}
				) {
					id
					displayId
					downloadUrl
					previewUrl
					videoPreviewUrl
				}
			}`
		});

		expect(result.errors).toBeUndefined();
		expect(mockedUpdate).toHaveBeenCalledWith(expect.anything(), 42, {
			displayId: null,
			downloadUrl: null,
			previewUrl: null,
			videoPreviewUrl: null
		});
		expect(result.data?.updateSimfile).toEqual({
			id: '42',
			displayId: null,
			downloadUrl: null,
			previewUrl: null,
			videoPreviewUrl: null
		});
	});

	it('clears the existing downloadUrl for an explicit blank input', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		mockedUpdate.mockResolvedValue({} as Awaited<ReturnType<typeof updateSimfile>>);
		mockedGetSimfile.mockResolvedValue({ ...publishedSimfile, downloadUrl: null });

		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: 'mutation { updateSimfile(id: "42", input: { downloadUrl: "" }) { id downloadUrl } }'
		});

		expect(result.errors).toBeUndefined();
		expect(mockedUpdate).toHaveBeenCalledWith(expect.anything(), 42, {
			downloadUrl: null
		});
	});

	it('rejects invalid publishDate with BAD_USER_INPUT', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		mockedGetSimfile.mockResolvedValue(publishedSimfile);
		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: 'mutation { updateSimfile(id: "42", input: { publishDate: "not-a-date" }) { id } }'
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
	});

	it.each(['drive.google.com/file/d/abc/view', 'htps://drive.google.com/file/d/abc/view'])(
		'rejects invalid nonblank downloadUrl input without overwriting the existing link: %s',
		async (downloadUrl) => {
			mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
			mockedGetSimfile.mockResolvedValue(publishedSimfile);

			const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
				query: `mutation {
					updateSimfile(
						id: "42",
						input: { downloadUrl: "${downloadUrl}" }
					) { id downloadUrl }
				}`
			});

			expect(result.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
			expect(mockedUpdate).not.toHaveBeenCalled();
		}
	);

	it('rejects R2 bucket URLs from downloadUrl input without overwriting the existing link', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		mockedGetSimfile.mockResolvedValue(publishedSimfile);

		const result = await runQuery(
			makeCtx({
				user: { id: 'u1' } as Ctx['user'],
				env: { ...makeEnv(), PUBLIC_SIMFILE_BUCKET_URL: 'https://chart.hapadona.com' }
			}),
			{
				query: `mutation {
					updateSimfile(
						id: "42",
						input: { downloadUrl: "https://chart.hapadona.com/375/bass.ogg" }
					) { id downloadUrl }
				}`
			}
		);

		expect(result.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
		expect(mockedUpdate).not.toHaveBeenCalled();
	});

	it('rejects javascript: downloadUrl input without overwriting the existing link', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		mockedGetSimfile.mockResolvedValue(publishedSimfile);

		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: `mutation {
				updateSimfile(
					id: "42",
					input: { downloadUrl: "javascript:alert(document.cookie)" }
				) { id downloadUrl }
			}`
		});

		expect(result.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
		expect(mockedUpdate).not.toHaveBeenCalled();
	});

	it.each(['https://drive.google.com/file/d/abc/view', 'http://download.com/file'])(
		'preserves external downloadUrl input that does not match the R2 bucket: %s',
		async (downloadUrl) => {
			mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
			mockedUpdate.mockResolvedValue({} as Awaited<ReturnType<typeof updateSimfile>>);
			mockedGetSimfile.mockResolvedValue({
				...publishedSimfile,
				downloadUrl
			});

			await runQuery(
				makeCtx({
					user: { id: 'u1' } as Ctx['user'],
					env: { ...makeEnv(), PUBLIC_SIMFILE_BUCKET_URL: 'https://chart.hapadona.com' }
				}),
				{
					query: `mutation {
						updateSimfile(
							id: "42",
							input: { downloadUrl: "${downloadUrl}" }
						) { id downloadUrl }
					}`
				}
			);

			expect(mockedUpdate).toHaveBeenCalledWith(expect.anything(), 42, {
				downloadUrl
			});
		}
	);

	it('drops downloadUrl when the row is Drive-bound (google_drive_file_id set)', async () => {
		// Invariant: when google_drive_file_id is set, download_url is owned by
		// the guarded updateSimfileDriveFile mutation.  A generic updateSimfile
		// call that sends a cached downloadUrl must not independently overwrite
		// it — that would break the file_id <-> url pair and reintroduce the
		// cross-device race where a stale URL overwrites a newer binding.
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		mockedUpdate.mockResolvedValue({} as Awaited<ReturnType<typeof updateSimfile>>);
		mockedGetSimfile.mockResolvedValue({
			...publishedSimfile,
			googleDriveFileId: 'drive-file-abc',
			downloadUrl: 'https://drive.google.com/uc?id=drive-file-abc'
		});

		await runQuery(
			makeCtx({
				user: { id: 'u1' } as Ctx['user'],
				env: { ...makeEnv(), PUBLIC_SIMFILE_BUCKET_URL: 'https://chart.hapadona.com' }
			}),
			{
				query: `mutation {
					updateSimfile(
						id: "42",
						input: {
							title: "New Title",
							downloadUrl: "https://stale.example/old-url"
						}
					) { id }
				}`
			}
		);

		// download_url must NOT be in the update payload; only title is applied.
		expect(mockedUpdate).toHaveBeenCalledWith(expect.anything(), 42, {
			title: 'New Title'
		});
	});

	it('rejects empty input with BAD_USER_INPUT', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		mockedGetSimfile.mockResolvedValue(publishedSimfile);
		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: 'mutation { updateSimfile(id: "42", input: {}) { id } }'
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
	});

	it('NOT_FOUND when updateSimfile throws Simfile not found', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		mockedGetSimfile.mockResolvedValue(publishedSimfile);
		mockedUpdate.mockRejectedValue(new Error('Simfile not found'));

		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: 'mutation { updateSimfile(id: "42", input: { title: "X" }) { id } }'
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('NOT_FOUND');
	});

	it('falls back to updateSimfile return when getSimfile returns null (concurrent delete)', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		const updatedRow = {
			id: 42,
			title: 'Updated',
			artist: 'Artist',
			bpm: 120,
			isPublished: 1,
			displayId: null,
			downloadUrl: null,
			previewUrl: null,
			videoPreviewUrl: null,
			publishDate: '2026-01-01',
			createdAt: '2026-01-01',
			updatedAt: '2026-01-01',
			userId: 'u1'
		};
		mockedUpdate.mockResolvedValue(updatedRow as Awaited<ReturnType<typeof updateSimfile>>);
		// First call: ownership recheck returns the simfile (user_id matches).
		// Second call: re-read returns null (concurrent delete between update and read).
		mockedGetSimfile.mockResolvedValueOnce(publishedSimfile).mockResolvedValueOnce(null);

		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: 'mutation { updateSimfile(id: "42", input: { title: "Updated" }) { id title } }'
		});
		expect(result.errors).toBeUndefined();
		expect(result.data?.updateSimfile).toEqual({ id: '42', title: 'Updated' });
	});

	it('FORBIDDEN when owner scope passes but simfile belongs to another user (TOCTOU)', async () => {
		// Simulate race: owner scope saw null (simfile didn't exist → scope passes),
		// but by the time the resolver runs, a simfile exists owned by someone else.
		mockedGetOwner.mockResolvedValue(null);
		mockedGetSimfile.mockResolvedValue({ ...publishedSimfile, userId: 'attacker' });

		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: 'mutation { updateSimfile(id: "42", input: { title: "X" }) { id } }'
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
		expect(mockedUpdate).not.toHaveBeenCalled();
	});
});

const makeR2 = (objects: Array<{ key: string }> = []): R2Bucket => {
	const listMock = vi.fn(async () => ({
		objects,
		truncated: false
	}));
	const deleteMock = vi.fn(async () => {});
	return { list: listMock, delete: deleteMock } as unknown as R2Bucket;
};

// Pages must be supplied in order; the last page should have truncated: false.
type R2Page = { objects: Array<{ key: string }>; truncated: boolean; cursor?: string };
const makeR2Pages = (pages: R2Page[]): R2Bucket => {
	let i = 0;
	const listMock = vi.fn(async () => pages[i++] ?? { objects: [], truncated: false });
	const deleteMock = vi.fn(async () => {});
	return { list: listMock, delete: deleteMock } as unknown as R2Bucket;
};

const makeR2ListFailure = (): R2Bucket => {
	const listMock = vi.fn(async () => {
		throw new Error('R2 list failure');
	});
	const deleteMock = vi.fn(async () => {});
	return { list: listMock, delete: deleteMock } as unknown as R2Bucket;
};

const { deleteSimfile, hasActiveDrivePublication } = await import('../db/queries');
const mockedDelete = vi.mocked(deleteSimfile);
const mockedHasActivePublication = vi.mocked(hasActiveDrivePublication);
const { reconcileDrivePublicationJob } = await import('../services/drivePublication');
const mockedReconcile = vi.mocked(reconcileDrivePublicationJob);

describe('Mutation.deleteSimfile', () => {
	beforeEach(() => {
		mockedDelete.mockReset();
		mockedGetOwner.mockReset();
		mockedGetSimfile.mockReset();
		mockedHasActivePublication.mockReset();
		mockedHasActivePublication.mockResolvedValue(false);
		mockedReconcile.mockReset();
		mockedReconcile.mockResolvedValue('idle');
	});

	it('reconciles a lost publication before refusing, and deletes once it is marked lost', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		mockedGetSimfile.mockResolvedValue({ id: 42, userId: 'u1' } as never);
		mockedHasActivePublication.mockResolvedValue(true);
		mockedReconcile.mockImplementation(async () => {
			mockedHasActivePublication.mockResolvedValue(false);
			return 'lost';
		});
		const r2 = makeR2([]);

		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'], r2 }), {
			query: 'mutation { deleteSimfile(id: "42") { id deleted } }'
		});

		expect(result.errors).toBeUndefined();
		expect(mockedReconcile.mock.invocationCallOrder[0]).toBeLessThan(
			mockedHasActivePublication.mock.invocationCallOrder[0]
		);
		expect(mockedDelete).toHaveBeenCalledWith(expect.anything(), 42);
	});

	it('refuses with CONFLICT before any R2 work while a publication runs', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		mockedGetSimfile.mockResolvedValue({ id: 42, userId: 'u1' } as never);
		mockedHasActivePublication.mockResolvedValue(true);
		const r2 = makeR2([{ key: '42/a.dtx' }]);

		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'], r2 }), {
			query: 'mutation { deleteSimfile(id: "42") { id deleted } }'
		});

		expect(result.errors?.[0]?.extensions?.code).toBe('CONFLICT');
		expect(mockedDelete).not.toHaveBeenCalled();
		expect(r2.list).not.toHaveBeenCalled();
		expect(r2.delete).not.toHaveBeenCalled();
	});

	it('refuses a publication that starts after the check, and deletes no R2 object', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		mockedGetSimfile.mockResolvedValue({ id: 42, userId: 'u1' } as never);
		mockedDelete.mockRejectedValue(new Error('Simfile publication is active'));
		const r2 = makeR2([{ key: '42/a.dtx' }]);

		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'], r2 }), {
			query: 'mutation { deleteSimfile(id: "42") { id deleted } }'
		});

		expect(result.errors?.[0]?.extensions?.code).toBe('CONFLICT');
		expect(r2.delete).not.toHaveBeenCalled();
	});

	it('deletes the D1 rows before any R2 object', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		mockedGetSimfile.mockResolvedValue({ id: 42, userId: 'u1' } as never);
		const order: string[] = [];
		mockedDelete.mockImplementation(async () => {
			order.push('d1');
		});
		const r2 = makeR2([{ key: '42/a.dtx' }, { key: '42/b.dtx' }]);
		vi.mocked(r2.delete).mockImplementation(async () => {
			order.push('r2');
		});

		await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'], r2 }), {
			query: 'mutation { deleteSimfile(id: "42") { id deleted } }'
		});

		expect(order).toEqual(['d1', 'r2', 'r2']);
	});

	it('rejects anonymous (FORBIDDEN via owner scope)', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		const result = await runQuery(makeCtx(), {
			query: 'mutation { deleteSimfile(id: "42") { id deleted } }'
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
	});

	it('rejects non-owner with FORBIDDEN', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'someone-else', isPublished: 0 });
		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'] }), {
			query: 'mutation { deleteSimfile(id: "42") { id deleted } }'
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
	});

	it('lists + deletes R2 objects and the DB row', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		mockedGetSimfile.mockResolvedValue({ id: 42, userId: 'u1' } as never);
		const r2 = makeR2([{ key: '42/a.dtx' }, { key: '42/b.dtx' }]);
		mockedDelete.mockResolvedValue(undefined as never);

		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'], r2 }), {
			query: 'mutation { deleteSimfile(id: "42") { id deleted partialDeletion message } }'
		});

		expect(result.data?.deleteSimfile).toEqual({
			id: '42',
			deleted: true,
			partialDeletion: null,
			message: null
		});
		expect(r2.delete).toHaveBeenCalledTimes(2);
		expect(mockedDelete).toHaveBeenCalledWith(expect.anything(), 42);
	});

	it('NOT_FOUND when DB delete fails because simfile is missing', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		// Simulate race condition: row existed for scope check, gone by resolver time.
		mockedGetSimfile.mockResolvedValue(null as never);
		const r2 = makeR2([]);
		mockedDelete.mockRejectedValue(new Error('Simfile not found'));

		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'], r2 }), {
			query: 'mutation { deleteSimfile(id: "42") { id deleted } }'
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('NOT_FOUND');
		// R2 delete should never be called since the pre-check caught the missing row.
		expect(r2.delete).not.toHaveBeenCalled();
	});

	it('does not delete orphaned R2 objects when simfile row is missing', async () => {
		// The owner scope passes for non-existent simfiles (returns true so resolver
		// can return NOT_FOUND). This test verifies that orphaned R2 objects are NOT
		// deleted when the DB row is missing, even if the owner scope let us through.
		mockedGetOwner.mockResolvedValue(null);
		mockedGetSimfile.mockResolvedValue(null as never);
		const r2 = makeR2([{ key: '42/orphaned.dtx' }]);

		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'], r2 }), {
			query: 'mutation { deleteSimfile(id: "42") { id deleted } }'
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('NOT_FOUND');
		expect(r2.list).not.toHaveBeenCalled();
		expect(r2.delete).not.toHaveBeenCalled();
	});

	it('walks multiple R2 pages via cursor before deleting the DB row', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		mockedGetSimfile.mockResolvedValue({ id: 42, userId: 'u1' } as never);
		const r2 = makeR2Pages([
			{ objects: [{ key: '42/a.dtx' }], truncated: true, cursor: 'p2' },
			{ objects: [{ key: '42/b.dtx' }], truncated: false }
		]);
		mockedDelete.mockResolvedValue(undefined as never);

		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'], r2 }), {
			query: 'mutation { deleteSimfile(id: "42") { id deleted partialDeletion message } }'
		});

		expect(result.data?.deleteSimfile).toEqual({
			id: '42',
			deleted: true,
			partialDeletion: null,
			message: null
		});
		expect(r2.list).toHaveBeenCalledTimes(2);
		expect(r2.delete).toHaveBeenCalledTimes(2);
	});

	it('throws INTERNAL when the stalled-cursor guard fires', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		mockedGetSimfile.mockResolvedValue({ id: 42, userId: 'u1' } as never);
		const r2 = makeR2Pages([{ objects: [{ key: '42/a.dtx' }], truncated: true }]);

		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'], r2 }), {
			query: 'mutation { deleteSimfile(id: "42") { id deleted } }'
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('INTERNAL');
		expect(mockedDelete).not.toHaveBeenCalled();
	});

	it('throws INTERNAL when R2 list() rejects', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		mockedGetSimfile.mockResolvedValue({ id: 42, userId: 'u1' } as never);
		const r2 = makeR2ListFailure();

		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'], r2 }), {
			query: 'mutation { deleteSimfile(id: "42") { id deleted } }'
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('INTERNAL');
		expect(mockedDelete).not.toHaveBeenCalled();
	});

	it('continues DB deletion after partial R2 delete failures', async () => {
		mockedGetOwner.mockResolvedValue({ userId: 'u1', isPublished: 0 });
		mockedGetSimfile.mockResolvedValue({ id: 42, userId: 'u1' } as never);
		const listMock = vi.fn(async () => ({
			objects: [{ key: '42/a.dtx' }, { key: '42/b.dtx' }],
			truncated: false
		}));
		let deleteCall = 0;
		const deleteMock = vi.fn(async () => {
			deleteCall++;
			if (deleteCall === 2) throw new Error('R2 delete failed');
		});
		const r2 = { list: listMock, delete: deleteMock } as unknown as R2Bucket;
		mockedDelete.mockResolvedValue(undefined as never);

		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'], r2 }), {
			query: 'mutation { deleteSimfile(id: "42") { id deleted partialDeletion message } }'
		});
		expect(result.data?.deleteSimfile).toEqual({
			id: '42',
			deleted: true,
			partialDeletion: true,
			message: '1 file(s) could not be deleted from storage'
		});
		expect(mockedDelete).toHaveBeenCalledWith(expect.anything(), 42);
	});

	it('FORBIDDEN when owner scope passes but simfile belongs to another user (TOCTOU)', async () => {
		// Simulate race: owner scope saw null (simfile didn't exist → scope passes),
		// but by the time the resolver runs, a simfile exists owned by someone else.
		mockedGetOwner.mockResolvedValue(null);
		mockedGetSimfile.mockResolvedValue({ ...publishedSimfile, userId: 'attacker' } as never);
		const r2 = makeR2([]);

		const result = await runQuery(makeCtx({ user: { id: 'u1' } as Ctx['user'], r2 }), {
			query: 'mutation { deleteSimfile(id: "42") { id deleted } }'
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
		expect(r2.list).not.toHaveBeenCalled();
		expect(mockedDelete).not.toHaveBeenCalled();
	});
});
