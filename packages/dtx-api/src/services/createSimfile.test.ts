import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createSimfileWithDtx } from './createSimfile';

vi.mock('../db/queries', async () => {
	const actual = await vi.importActual<typeof import('../db/queries')>('../db/queries');
	return {
		...actual,
		createSimfile: vi.fn(),
		createDtxFiles: vi.fn(),
		deleteSimfile: vi.fn()
	};
});

const { createSimfile, createDtxFiles, deleteSimfile } = await import('../db/queries');
const mockedCreate = vi.mocked(createSimfile);
const mockedCreateDtx = vi.mocked(createDtxFiles);
const mockedDelete = vi.mocked(deleteSimfile);

beforeEach(() => {
	mockedCreate.mockReset();
	mockedCreateDtx.mockReset();
	mockedDelete.mockReset();
});

const baseArgs = {
	userId: 'u1',
	title: 'T',
	artist: 'A',
	bpm: 120,
	isPublished: false,
	displayId: null,
	downloadUrl: null,
	previewUrl: null,
	videoPreviewUrl: null,
	dtxFiles: [] as { label: string; level: number }[]
};

const baseRow = {
	id: 7,
	title: 'T',
	artist: 'A',
	bpm: 120,
	userId: 'u1',
	isPublished: 0 as const,
	displayId: 1,
	downloadUrl: null,
	googleDriveFileId: null,
	previewUrl: null,
	r2PreviewKey: null,
	videoPreviewUrl: null,
	publishDate: '2026-05-19T00:00:00Z',
	createdAt: '2026-05-19T00:00:00Z',
	updatedAt: '2026-05-19T00:00:00Z'
};

describe('createSimfileWithDtx', () => {
	it('creates a simfile with no dtxFiles', async () => {
		mockedCreate.mockResolvedValue(baseRow);
		const result = await createSimfileWithDtx({} as never, baseArgs);
		expect(result.simfile).toEqual(baseRow);
		expect(result.dtxFiles).toEqual([]);
		expect(mockedCreateDtx).not.toHaveBeenCalled();
	});

	it('creates a simfile and its dtxFiles', async () => {
		mockedCreate.mockResolvedValue(baseRow);
		mockedCreateDtx.mockResolvedValue([
			{ id: 1, label: 'BSC', level: 5.5, simfileId: 7, r2Key: null },
			{ id: 2, label: 'ADV', level: 7.5, simfileId: 7, r2Key: null }
		]);
		const result = await createSimfileWithDtx({} as never, {
			...baseArgs,
			dtxFiles: [
				{ label: 'BSC', level: 5.5 },
				{ label: 'ADV', level: 7.5 }
			]
		});
		expect(result.dtxFiles).toEqual([
			{ id: 1, label: 'BSC', level: 5.5 },
			{ id: 2, label: 'ADV', level: 7.5 }
		]);
		expect(mockedCreateDtx).toHaveBeenCalledWith(expect.anything(), [
			{ label: 'BSC', level: 5.5, simfileId: 7 },
			{ label: 'ADV', level: 7.5, simfileId: 7 }
		]);
	});

	it('rolls back the simfile row when createDtxFiles throws', async () => {
		mockedCreate.mockResolvedValue(baseRow);
		mockedCreateDtx.mockRejectedValue(new Error('dtx insert failed'));
		mockedDelete.mockResolvedValue(undefined as never);
		await expect(
			createSimfileWithDtx({} as never, {
				...baseArgs,
				dtxFiles: [{ label: 'BSC', level: 5.5 }]
			})
		).rejects.toThrow('dtx insert failed');
		expect(mockedDelete).toHaveBeenCalledWith(expect.anything(), 7);
	});

	it('swallows rollback failures', async () => {
		mockedCreate.mockResolvedValue(baseRow);
		mockedCreateDtx.mockRejectedValue(new Error('dtx insert failed'));
		mockedDelete.mockRejectedValue(new Error('rollback also failed'));
		await expect(
			createSimfileWithDtx({} as never, {
				...baseArgs,
				dtxFiles: [{ label: 'BSC', level: 5.5 }]
			})
		).rejects.toThrow('dtx insert failed');
		expect(mockedDelete).toHaveBeenCalledWith(expect.anything(), 7);
	});

	it('passes bare 1–9 levels through unchanged (raw #DLEVEL is already canonical)', async () => {
		// The raw #DLEVEL value is stored directly — it is already in
		// DTXManiaCX's canonical encoding (≥100 = hundredths, <100 = tenths).
		// A bare 5 decodes as 0.50 via the ×10 branch, which is a valid
		// sub-1.0 level. No encoding or normalization is applied at the
		// API boundary.
		mockedCreate.mockResolvedValue(baseRow);
		mockedCreateDtx.mockResolvedValue([
			{ id: 1, label: 'BSC', level: 5, simfileId: 7, r2Key: null },
			{ id: 2, label: 'ADV', level: 9, simfileId: 7, r2Key: null }
		]);
		const result = await createSimfileWithDtx({} as never, {
			...baseArgs,
			dtxFiles: [
				{ label: 'BSC', level: 5 },
				{ label: 'ADV', level: 9 }
			]
		});
		expect(mockedCreateDtx).toHaveBeenCalledWith(expect.anything(), [
			{ label: 'BSC', level: 5, simfileId: 7 },
			{ label: 'ADV', level: 9, simfileId: 7 }
		]);
		expect(result.dtxFiles).toEqual([
			{ id: 1, label: 'BSC', level: 5 },
			{ id: 2, label: 'ADV', level: 9 }
		]);
	});

	it('passes all level values through unchanged', async () => {
		mockedCreate.mockResolvedValue(baseRow);
		mockedCreateDtx.mockResolvedValue([
			{ id: 1, label: 'BSC', level: 55, simfileId: 7, r2Key: null },
			{ id: 2, label: 'ADV', level: 0, simfileId: 7, r2Key: null },
			{ id: 3, label: 'EXT', level: 5.5, simfileId: 7, r2Key: null }
		]);
		await createSimfileWithDtx({} as never, {
			...baseArgs,
			dtxFiles: [
				{ label: 'BSC', level: 55 },
				{ label: 'ADV', level: 0 },
				{ label: 'EXT', level: 5.5 }
			]
		});
		expect(mockedCreateDtx).toHaveBeenCalledWith(expect.anything(), [
			{ label: 'BSC', level: 55, simfileId: 7 },
			{ label: 'ADV', level: 0, simfileId: 7 },
			{ label: 'EXT', level: 5.5, simfileId: 7 }
		]);
	});
});
