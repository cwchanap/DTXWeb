import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createSimfileWithDtx, sanitizeDtxFileName } from './createSimfile';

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
	dtxFiles: [] as { label: string; level: number; fileName: string }[]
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
	googleDriveSourceFolderId: null,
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
		// The general create path never sets a backup source.
		expect(mockedCreate).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ googleDriveSourceFolderId: null })
		);
	});

	it('passes a Drive backup settings guard through to the insert', async () => {
		mockedCreate.mockResolvedValue(baseRow);
		const guard = { userId: 'u1', googleAccountRowId: 'row-1', backupRootFolderId: 'root-1' };
		await createSimfileWithDtx({} as never, { ...baseArgs, driveBackupSettingsGuard: guard });
		expect(mockedCreate).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ driveBackupSettingsGuard: guard })
		);
	});

	it('passes an explicit backup source folder through to the insert', async () => {
		mockedCreate.mockResolvedValue({ ...baseRow, googleDriveSourceFolderId: 'folder-1' });
		await createSimfileWithDtx({} as never, {
			...baseArgs,
			googleDriveSourceFolderId: 'folder-1'
		});
		expect(mockedCreate).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ googleDriveSourceFolderId: 'folder-1' })
		);
	});

	it('stores each chart with the exact key its upload will produce', async () => {
		mockedCreate.mockResolvedValue(baseRow);
		mockedCreateDtx.mockResolvedValue([
			{ id: 1, label: 'BSC', level: 5.5, simfileId: 7, r2Key: '7/basic.dtx' },
			{ id: 2, label: 'ADV', level: 7.5, simfileId: 7, r2Key: '7/advanced.dtx' }
		]);
		const result = await createSimfileWithDtx({} as never, {
			...baseArgs,
			dtxFiles: [
				{ label: 'BSC', level: 5.5, fileName: 'basic.dtx' },
				{ label: 'ADV', level: 7.5, fileName: 'advanced.dtx' }
			]
		});
		expect(result.dtxFiles).toEqual([
			{ id: 1, label: 'BSC', level: 5.5, r2Key: '7/basic.dtx' },
			{ id: 2, label: 'ADV', level: 7.5, r2Key: '7/advanced.dtx' }
		]);
		expect(mockedCreateDtx).toHaveBeenCalledWith(expect.anything(), [
			{ label: 'BSC', level: 5.5, simfileId: 7, r2Key: '7/basic.dtx' },
			{ label: 'ADV', level: 7.5, simfileId: 7, r2Key: '7/advanced.dtx' }
		]);
	});

	it('keeps distinct keys for charts with the same label and level', async () => {
		mockedCreate.mockResolvedValue(baseRow);
		mockedCreateDtx.mockResolvedValue([
			{ id: 1, label: 'EXT', level: 9, simfileId: 7, r2Key: '7/basic.dtx' },
			{ id: 2, label: 'EXT', level: 9, simfileId: 7, r2Key: '7/extra.dtx' }
		]);
		await createSimfileWithDtx({} as never, {
			...baseArgs,
			dtxFiles: [
				{ label: 'EXT', level: 9, fileName: 'basic.dtx' },
				{ label: 'EXT', level: 9, fileName: 'extra.dtx' }
			]
		});
		expect(mockedCreateDtx).toHaveBeenCalledWith(expect.anything(), [
			{ label: 'EXT', level: 9, simfileId: 7, r2Key: '7/basic.dtx' },
			{ label: 'EXT', level: 9, simfileId: 7, r2Key: '7/extra.dtx' }
		]);
	});

	it('preserves Unicode and extension case in the stored key', async () => {
		mockedCreate.mockResolvedValue(baseRow);
		mockedCreateDtx.mockResolvedValue([
			{ id: 1, label: '曲', level: 5, simfileId: 7, r2Key: '7/曲名.DTX' }
		]);
		await createSimfileWithDtx({} as never, {
			...baseArgs,
			dtxFiles: [{ label: '曲', level: 5, fileName: '曲名.DTX' }]
		});
		expect(mockedCreateDtx).toHaveBeenCalledWith(expect.anything(), [
			{ label: '曲', level: 5, simfileId: 7, r2Key: '7/曲名.DTX' }
		]);
	});

	it.each([
		['blank', '   '],
		['path separator', 'folder/song.dtx'],
		['backslash separator', 'folder\\song.dtx'],
		['control character', 'song\u0007.dtx'],
		['non-DTX extension', 'song.txt'],
		['directory-only name', '.dtx'],
		['dot-only stem', '...dtx'],
		['missing extension', 'song']
	])('rejects a %s chart file name before creating the simfile', async (_case, fileName) => {
		await expect(
			createSimfileWithDtx({} as never, {
				...baseArgs,
				dtxFiles: [{ label: 'EXT', level: 9, fileName }]
			})
		).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
		expect(mockedCreate).not.toHaveBeenCalled();
		expect(mockedCreateDtx).not.toHaveBeenCalled();
	});

	it.each([
		['ASCII', `${'a'.repeat(1200)}.dtx`],
		['multibyte', `${'曲'.repeat(400)}.dtx`],
		['C1 control character', 'song\u0085.dtx']
	])(
		'rejects a %s name that would exceed the R2 key byte limit before creating',
		async (_case, fileName) => {
			await expect(
				createSimfileWithDtx({} as never, {
					...baseArgs,
					dtxFiles: [{ label: 'EXT', level: 9, fileName }]
				})
			).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
			expect(mockedCreate).not.toHaveBeenCalled();
			expect(mockedCreateDtx).not.toHaveBeenCalled();
		}
	);

	it('allows a suffix at the R2 key byte boundary', () => {
		// 1000-byte stem + ".dtx" = 1004 bytes, the reserved limit for a
		// 19-digit simfile id prefix plus the slash.
		expect(sanitizeDtxFileName(`${'a'.repeat(1000)}.dtx`)).toBe(`${'a'.repeat(1000)}.dtx`);
		// 333 three-byte characters (999 bytes) + ".dtx" = 1003 bytes.
		expect(sanitizeDtxFileName(`${'曲'.repeat(333)}.dtx`)).toBe(`${'曲'.repeat(333)}.dtx`);
	});

	it('rejects duplicate valid-length file names after sanitization', async () => {
		await expect(
			createSimfileWithDtx({} as never, {
				...baseArgs,
				dtxFiles: [
					{ label: 'ONE', level: 9, fileName: 'song.dtx' },
					{ label: 'TWO', level: 9, fileName: 'song.dtx' }
				]
			})
		).rejects.toMatchObject({
			message: expect.stringContaining('duplicate'),
			extensions: { code: 'BAD_USER_INPUT' }
		});
		expect(mockedCreate).not.toHaveBeenCalled();
	});

	it('sanitizes a valid basename without using the time-based fallback', () => {
		expect(sanitizeDtxFileName('song.dtx')).toBe('song.dtx');
		expect(sanitizeDtxFileName('..song.dtx')).toBe('..song.dtx');
		expect(sanitizeDtxFileName('曲名.DTX')).toBe('曲名.DTX');
	});

	it('rolls back the simfile row when createDtxFiles throws', async () => {
		mockedCreate.mockResolvedValue(baseRow);
		mockedCreateDtx.mockRejectedValue(new Error('dtx insert failed'));
		mockedDelete.mockResolvedValue(undefined as never);
		await expect(
			createSimfileWithDtx({} as never, {
				...baseArgs,
				dtxFiles: [{ label: 'BSC', level: 5.5, fileName: 'basic.dtx' }]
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
				dtxFiles: [{ label: 'BSC', level: 5.5, fileName: 'basic.dtx' }]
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
			{ id: 1, label: 'BSC', level: 5, simfileId: 7, r2Key: '7/basic.dtx' },
			{ id: 2, label: 'ADV', level: 9, simfileId: 7, r2Key: '7/advanced.dtx' }
		]);
		const result = await createSimfileWithDtx({} as never, {
			...baseArgs,
			dtxFiles: [
				{ label: 'BSC', level: 5, fileName: 'basic.dtx' },
				{ label: 'ADV', level: 9, fileName: 'advanced.dtx' }
			]
		});
		expect(mockedCreateDtx).toHaveBeenCalledWith(expect.anything(), [
			{ label: 'BSC', level: 5, simfileId: 7, r2Key: '7/basic.dtx' },
			{ label: 'ADV', level: 9, simfileId: 7, r2Key: '7/advanced.dtx' }
		]);
		expect(result.dtxFiles).toEqual([
			{ id: 1, label: 'BSC', level: 5, r2Key: '7/basic.dtx' },
			{ id: 2, label: 'ADV', level: 9, r2Key: '7/advanced.dtx' }
		]);
	});

	it('passes all level values through unchanged', async () => {
		mockedCreate.mockResolvedValue(baseRow);
		mockedCreateDtx.mockResolvedValue([
			{ id: 1, label: 'BSC', level: 55, simfileId: 7, r2Key: '7/a.dtx' },
			{ id: 2, label: 'ADV', level: 0, simfileId: 7, r2Key: '7/b.dtx' },
			{ id: 3, label: 'EXT', level: 5.5, simfileId: 7, r2Key: '7/c.dtx' }
		]);
		await createSimfileWithDtx({} as never, {
			...baseArgs,
			dtxFiles: [
				{ label: 'BSC', level: 55, fileName: 'a.dtx' },
				{ label: 'ADV', level: 0, fileName: 'b.dtx' },
				{ label: 'EXT', level: 5.5, fileName: 'c.dtx' }
			]
		});
		expect(mockedCreateDtx).toHaveBeenCalledWith(expect.anything(), [
			{ label: 'BSC', level: 55, simfileId: 7, r2Key: '7/a.dtx' },
			{ label: 'ADV', level: 0, simfileId: 7, r2Key: '7/b.dtx' },
			{ label: 'EXT', level: 5.5, simfileId: 7, r2Key: '7/c.dtx' }
		]);
	});
});
