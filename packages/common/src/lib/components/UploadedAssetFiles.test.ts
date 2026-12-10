import { describe, it, expect, vi, beforeEach } from 'vitest';

// Use the real testing library (override global setup mock)
vi.mock('@testing-library/svelte', async () => await vi.importActual('@testing-library/svelte'));

// Mock Accordion from skeleton-svelte with stubs that render their content
vi.mock('@skeletonlabs/skeleton-svelte', async () => {
	const { default: AccordionStub } = await import('../../tests/stubs/AccordionStub.svelte');
	const { default: AccordionItemStub } =
		await import('../../tests/stubs/AccordionItemStub.svelte');
	// Attach Item as a property to match Accordion.Item usage
	(AccordionStub as unknown as Record<string, unknown>).Item = AccordionItemStub;
	return { Accordion: AccordionStub };
});

// Mock lucide icon
vi.mock('@lucide/svelte', () => ({
	DownloadCloud: vi.fn()
}));

import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';
import UploadedAssetFiles from './UploadedAssetFiles.svelte';

const mockAssetFiles = [
	{
		fileName: 'song.dtx',
		size: 1024,
		lastModified: '2024-01-01T00:00:00Z',
		key: 'songs/1/song.dtx'
	},
	{
		fileName: 'bass.xa',
		size: 2048,
		lastModified: '2024-06-15T12:00:00Z',
		key: 'songs/1/bass.xa'
	}
];

const makeProps = (overrides = {}) => ({
	simfileBucketUrl: 'https://cdn.example.com',
	loadAssetFiles: vi.fn().mockResolvedValue(mockAssetFiles),
	...overrides
});

describe('UploadedAssetFiles', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('renders without crashing when no simfileId provided', () => {
		render(UploadedAssetFiles, { props: makeProps() });
		expect(screen.getByText('Asset Files Section')).toBeInTheDocument();
	});

	it('shows empty state when no files and simfileId provided', async () => {
		const loadAssetFiles = vi.fn().mockResolvedValue([]);
		render(UploadedAssetFiles, {
			props: makeProps({ simfileId: 'sim-1', loadAssetFiles })
		});
		await waitFor(() => {
			expect(screen.getByText('No asset files found for this simfile.')).toBeInTheDocument();
		});
	});

	it('calls loadAssetFiles with simfileId when simfileId is provided', async () => {
		const loadAssetFiles = vi.fn().mockResolvedValue([]);
		render(UploadedAssetFiles, {
			props: makeProps({ simfileId: 'sim-42', loadAssetFiles })
		});
		await waitFor(() => {
			expect(loadAssetFiles).toHaveBeenCalledWith('sim-42');
		});
	});

	it('does not call loadAssetFiles when simfileId is empty', async () => {
		const loadAssetFiles = vi.fn().mockResolvedValue([]);
		render(UploadedAssetFiles, {
			props: makeProps({ simfileId: '', loadAssetFiles })
		});
		// Flush microtasks and verify no call was made
		await Promise.resolve();
		expect(loadAssetFiles).not.toHaveBeenCalled();
	});

	it('renders cloud file names after loading', async () => {
		render(UploadedAssetFiles, { props: makeProps({ simfileId: 'sim-1' }) });
		await waitFor(() => {
			expect(screen.getByText('song.dtx')).toBeInTheDocument();
			expect(screen.getByText('bass.xa')).toBeInTheDocument();
		});
	});

	it('renders file sizes using formatFileSize', async () => {
		render(UploadedAssetFiles, { props: makeProps({ simfileId: 'sim-1' }) });
		await waitFor(() => {
			expect(screen.getByText('1 KB')).toBeInTheDocument();
			expect(screen.getByText('2 KB')).toBeInTheDocument();
		});
	});

	it('formats 0 bytes correctly', async () => {
		const loadAssetFiles = vi.fn().mockResolvedValue([
			{
				fileName: 'empty.dtx',
				size: 0,
				lastModified: '2024-01-01T00:00:00Z',
				key: 'songs/1/empty.dtx'
			}
		]);
		render(UploadedAssetFiles, { props: makeProps({ simfileId: 'sim-1', loadAssetFiles }) });
		await waitFor(() => {
			expect(screen.getByText('0 Bytes')).toBeInTheDocument();
		});
	});

	it('renders download links for cloud files', async () => {
		render(UploadedAssetFiles, { props: makeProps({ simfileId: 'sim-1' }) });
		await waitFor(() => {
			const links = screen.getAllByTitle('Download file');
			expect(links.length).toBe(2);
			expect(links[0]).toHaveAttribute('href', 'https://cdn.example.com/songs/1/song.dtx');
		});
	});

	it('encodes each key segment in download URLs (special chars, spaces, non-ASCII)', async () => {
		const loadAssetFiles = vi.fn().mockResolvedValue([
			{
				fileName: 'snare#1.wav',
				size: 100,
				lastModified: '2024-01-01T00:00:00Z',
				key: 'songs/1/snare#1.wav'
			}
		]);
		render(UploadedAssetFiles, { props: makeProps({ simfileId: 'sim-1', loadAssetFiles }) });
		await waitFor(() => {
			const link = screen.getByTitle('Download file');
			// `#` must be encoded to %23, else the browser treats it as a URL fragment.
			expect(link).toHaveAttribute('href', 'https://cdn.example.com/songs/1/snare%231.wav');
		});
	});

	it('defeats percent-encoded path-traversal keys in download URLs', async () => {
		// sanitizeFilename does not decode percent-encoding, so a stored key of
		// `%2e%2e/secret.dtx` reaches the UI unchanged. The download URL must
		// encode the `%` to `%25` so the browser treats `%2e%2e` as a literal
		// segment instead of decoding it to `..` and escaping the simfile prefix.
		const cases = [
			{ key: '%2e%2e/secret.dtx', expected: '%252e%252e' },
			{ key: '.%2e/secret.dtx', expected: '.%252e' },
			{ key: '%2E%2E/secret.dtx', expected: '%252E%252E' } // mixed-case encoding
		];
		for (const { key, expected } of cases) {
			const loadAssetFiles = vi
				.fn()
				.mockResolvedValue([
					{ fileName: 'secret.dtx', size: 100, lastModified: '2024-01-01T00:00:00Z', key }
				]);
			const { unmount } = render(UploadedAssetFiles, {
				props: makeProps({ simfileId: 'sim-1', loadAssetFiles })
			});
			await waitFor(() => {
				const link = screen.getByTitle('Download file');
				const href = link.getAttribute('href') ?? '';
				// The traversal sequence is double-encoded (the `%` becomes `%25`),
				// so the browser never decodes it back to `..`.
				expect(href).toContain(expected);
				expect(href).not.toMatch(/(?<!%25)\.\.(?=\/|$)/);
			});
			unmount();
		}
	});

	it('shows error state when loadAssetFiles throws', async () => {
		const loadAssetFiles = vi.fn().mockRejectedValue(new Error('Network failed'));
		render(UploadedAssetFiles, {
			props: makeProps({ simfileId: 'sim-1', loadAssetFiles })
		});
		await waitFor(() => {
			expect(screen.getByText('Network failed')).toBeInTheDocument();
		});
	});

	it('shows retry button when error occurs', async () => {
		const loadAssetFiles = vi.fn().mockRejectedValue(new Error('Connection error'));
		render(UploadedAssetFiles, {
			props: makeProps({ simfileId: 'sim-1', loadAssetFiles })
		});
		await waitFor(() => {
			expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
		});
	});

	it('retries loading when Retry button clicked', async () => {
		const loadAssetFiles = vi
			.fn()
			.mockRejectedValueOnce(new Error('fail'))
			.mockResolvedValue([]);
		render(UploadedAssetFiles, {
			props: makeProps({ simfileId: 'sim-1', loadAssetFiles })
		});
		await waitFor(() => screen.getByRole('button', { name: 'Retry' }));
		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		await waitFor(() => {
			expect(loadAssetFiles).toHaveBeenCalledTimes(2);
		});
	});

	it('handles non-Error thrown objects', async () => {
		const loadAssetFiles = vi.fn().mockRejectedValue('string error');
		render(UploadedAssetFiles, {
			props: makeProps({ simfileId: 'sim-1', loadAssetFiles })
		});
		await waitFor(() => {
			expect(screen.getByText('Error loading files')).toBeInTheDocument();
		});
	});

	it('auto-selects new user files when added', async () => {
		const validFile = new File(['content'], 'test.dtx', { type: 'text/plain' });
		render(UploadedAssetFiles, {
			props: makeProps({ simfileId: 'sim-1', userFiles: [validFile] })
		});
		await waitFor(() => {
			// File should appear in the merged list
			expect(screen.getByText('test.dtx')).toBeInTheDocument();
		});
	});

	it('filters out invalid file extensions from userFiles', async () => {
		const invalidFile = new File(['content'], 'video.mp4', { type: 'video/mp4' });
		render(UploadedAssetFiles, {
			props: makeProps({ simfileId: '', userFiles: [invalidFile] })
		});
		// No files should appear (.mp4 is not a valid DTX file extension)
		expect(screen.queryByText('video.mp4')).not.toBeInTheDocument();
	});

	it('renders column headers when files are present', async () => {
		render(UploadedAssetFiles, { props: makeProps({ simfileId: 'sim-1' }) });
		await waitFor(() => {
			expect(screen.getByText('File Name')).toBeInTheDocument();
			expect(screen.getByText('Size')).toBeInTheDocument();
			expect(screen.getByText('Last Modified')).toBeInTheDocument();
		});
	});

	it('shows dash for local-only user files with no cloud key', async () => {
		const localFile = new File(['content'], 'local.dtx', { type: 'text/plain' });
		const loadAssetFiles = vi.fn().mockResolvedValue([]);
		render(UploadedAssetFiles, {
			props: makeProps({ simfileId: 'sim-1', userFiles: [localFile], loadAssetFiles })
		});
		await waitFor(() => {
			expect(screen.getByText('local.dtx')).toBeInTheDocument();
		});
	});

	it('disableUploads prop hides upload controls', async () => {
		render(UploadedAssetFiles, {
			props: makeProps({ simfileId: 'sim-1', isDesktop: true, disableUploads: true })
		});
		await waitFor(() => {
			// No checkbox column header when uploads are disabled
			expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
		});
	});

	it('shows "Replacing" status when user file matches a cloud file name', async () => {
		// A user file whose name matches one of the mockAssetFiles (song.dtx)
		const replacingFile = new File(['content'], 'song.dtx', { type: 'text/plain' });
		render(UploadedAssetFiles, {
			props: makeProps({
				simfileId: 'sim-1',
				isDesktop: true,
				userFiles: [replacingFile]
			})
		});
		await waitFor(() => {
			// getMergedFiles merges user file with existing cloud file → "replacing" status
			expect(screen.getByText('Replacing')).toBeInTheDocument();
		});
	});

	it('shows "New" status for user file with no cloud counterpart', async () => {
		const newFile = new File(['content'], 'brand-new.dtx', { type: 'text/plain' });
		render(UploadedAssetFiles, {
			props: makeProps({
				simfileId: 'sim-1',
				isDesktop: true,
				userFiles: [newFile]
			})
		});
		await waitFor(() => {
			expect(screen.getByText('New')).toBeInTheDocument();
		});
	});

	it('renders distinct local-only files and cloud/local replacements without duplicate keys', async () => {
		// Local-only rows carry `key: ''`, so the keyed each must qualify the
		// fallback by source; keying by `file.key` alone would collide for the
		// two local rows and throw each_key_duplicate during render.
		const replacingFile = new File(['x'], 'song.dtx', { type: 'text/plain' });
		const localKick = new File(['x'], 'kick.wav', { type: 'text/plain' });
		const localSnare = new File(['x'], 'snare.wav', { type: 'text/plain' });
		render(UploadedAssetFiles, {
			// `uploadFile` is set on the literal — not inside `makeProps` — because
			// `makeProps`'s `...overrides` is untyped and drops it from the props
			// type, which the component's props type cascade reports as missing.
			props: {
				...makeProps({
					simfileId: 'sim-1',
					isDesktop: true,
					userFiles: [replacingFile, localKick, localSnare]
				}),
				uploadFile: vi.fn().mockResolvedValue({ success: true })
			}
		});
		await waitFor(() => {
			expect(screen.getByText('kick.wav')).toBeInTheDocument();
			expect(screen.getByText('snare.wav')).toBeInTheDocument();
			expect(screen.getByText('Replacing')).toBeInTheDocument();
			expect(screen.getAllByText('New')).toHaveLength(2);
		});
		// The untouched cloud row and the replaced row each render exactly once.
		expect(screen.getAllByText('bass.xa')).toHaveLength(1);
		expect(screen.getAllByText('song.dtx')).toHaveLength(1);
	});

	it('shows bulk upload button when isDesktop, file is selected, and simfileId present', async () => {
		const dtxFile = new File(['content'], 'song.dtx', { type: 'text/plain' });
		render(UploadedAssetFiles, {
			props: makeProps({
				simfileId: 'sim-1',
				isDesktop: true,
				userFiles: [dtxFile]
			})
		});
		await waitFor(() => {
			// Checkbox for the file should auto-select → shows bulk upload button
			expect(screen.getByRole('button', { name: /Bulk Upload/i })).toBeInTheDocument();
		});
	});

	it('calls the injected uploadFile handler for desktop bulk uploads', async () => {
		const uploadFile = vi.fn().mockResolvedValue({ success: true });

		const dtxFile = new File(['content'], 'song.dtx', { type: 'text/plain' });
		const loadAssetFiles = vi.fn().mockResolvedValue([]);
		render(UploadedAssetFiles, {
			props: makeProps({
				simfileId: 'sim-1',
				isDesktop: true,
				songFolderPath: '/songs/sim-1',
				userFiles: [dtxFile],
				loadAssetFiles,
				uploadFile
			})
		});

		await waitFor(() => {
			expect(screen.getByRole('button', { name: /Bulk Upload/i })).toBeInTheDocument();
		});

		await fireEvent.click(screen.getByRole('button', { name: /Bulk Upload/i }));

		await waitFor(() => {
			expect(uploadFile).toHaveBeenCalledWith('song.dtx', '/songs/sim-1', 'sim-1');
			expect(screen.getByText('Uploaded')).toBeInTheDocument();
		});
	});

	it('preserves mixed-case file names when calling the desktop upload handler', async () => {
		const uploadFile = vi.fn().mockResolvedValue({ success: true });
		const dtxFile = new File(['content'], 'EXT.DTX', { type: 'text/plain' });
		render(UploadedAssetFiles, {
			props: makeProps({
				simfileId: 'sim-1',
				isDesktop: true,
				songFolderPath: '/songs/sim-1',
				userFiles: [dtxFile],
				loadAssetFiles: vi.fn().mockResolvedValue([]),
				uploadFile
			})
		});

		await waitFor(() => screen.getByRole('button', { name: /Bulk Upload/i }));
		await fireEvent.click(screen.getByRole('button', { name: /Bulk Upload/i }));

		await waitFor(() => {
			expect(uploadFile).toHaveBeenCalledWith('EXT.DTX', '/songs/sim-1', 'sim-1');
		});
	});

	it('publishes new samples under lowercased keys while keeping chart names exact', async () => {
		const uploadFile = vi.fn().mockResolvedValue({ success: true });
		const bgm = new File(['content'], 'BGM.ogg', { type: 'audio/ogg' });
		const chart = new File(['content'], 'EXT.DTX', { type: 'text/plain' });
		render(UploadedAssetFiles, {
			props: makeProps({
				simfileId: '42',
				isDesktop: true,
				songFolderPath: '/songs/song',
				userFiles: [bgm, chart],
				loadAssetFiles: vi.fn().mockResolvedValue([]),
				uploadFile
			})
		});

		await waitFor(() => screen.getByRole('button', { name: /Bulk Upload/i }));
		await fireEvent.click(screen.getByRole('button', { name: /Bulk Upload/i }));

		await waitFor(() => {
			expect(uploadFile).toHaveBeenCalledTimes(2);
			// Local source names stay exact for the host read; only the cloud
			// target of a new sample is lowercased to match SoundChip lookups.
			expect(uploadFile).toHaveBeenCalledWith('BGM.ogg', '/songs/song', '42', 'bgm.ogg');
			expect(uploadFile).toHaveBeenCalledWith('EXT.DTX', '/songs/song', '42');
		});
	});

	it('uploads only one file when differently cased samples share a lowercased target', async () => {
		const uploadFile = vi.fn().mockResolvedValue({ success: true });
		const upperSample = new File(['upper-content'], 'BGM.ogg', { type: 'audio/ogg' });
		const lowerSample = new File(['lower-content'], 'bgm.ogg', { type: 'audio/ogg' });
		// Charts keep case-sensitive targets, so both must still upload.
		const upperChart = new File(['upper-chart'], 'BAS.dtx', { type: 'text/plain' });
		const lowerChart = new File(['lower-chart'], 'bas.dtx', { type: 'text/plain' });
		render(UploadedAssetFiles, {
			props: makeProps({
				simfileId: '42',
				isDesktop: true,
				songFolderPath: '/songs/song',
				userFiles: [upperSample, lowerSample, upperChart, lowerChart],
				loadAssetFiles: vi.fn().mockResolvedValue([]),
				uploadFile
			})
		});

		await waitFor(() => screen.getByRole('button', { name: /Bulk Upload/i }));
		await fireEvent.click(screen.getByRole('button', { name: /Bulk Upload/i }));

		await waitFor(() => {
			// 2 samples collapse to one `bgm.ogg` write (exact lowercase source
			// wins) plus both charts = 3 uploads, never two racing writes.
			expect(uploadFile).toHaveBeenCalledTimes(3);
			expect(uploadFile).toHaveBeenCalledWith('bgm.ogg', '/songs/song', '42', 'bgm.ogg');
			expect(uploadFile).toHaveBeenCalledWith('BAS.dtx', '/songs/song', '42');
			expect(uploadFile).toHaveBeenCalledWith('bas.dtx', '/songs/song', '42');
			expect(uploadFile).not.toHaveBeenCalledWith('BGM.ogg', '/songs/song', '42', 'bgm.ogg');
		});
	});

	it('does not race a new sample against an existing lowercase cloud row with the same target', async () => {
		const uploadFile = vi.fn().mockResolvedValue({ success: true });
		const lowerSample = new File(['lower-content'], 'bgm.ogg', { type: 'audio/ogg' });
		const upperSample = new File(['upper-content'], 'BGM.ogg', { type: 'audio/ogg' });
		render(UploadedAssetFiles, {
			props: makeProps({
				simfileId: '42',
				isDesktop: true,
				songFolderPath: '/songs/song',
				userFiles: [lowerSample, upperSample],
				loadAssetFiles: vi.fn().mockResolvedValue([
					{
						fileName: 'bgm.ogg',
						size: 100,
						lastModified: '2024-01-01T00:00:00Z',
						key: '42/bgm.ogg'
					}
				]),
				uploadFile
			})
		});

		await waitFor(() => screen.getByRole('button', { name: /Bulk Upload/i }));
		await fireEvent.click(screen.getByRole('button', { name: /Bulk Upload/i }));

		await waitFor(() => {
			expect(uploadFile).toHaveBeenCalledTimes(1);
			expect(uploadFile).toHaveBeenCalledWith('bgm.ogg', '/songs/song', '42', 'bgm.ogg');
		});
	});

	it('prefers an exact-case cloud match before case-insensitive fallback', async () => {
		const uploadFile = vi.fn().mockResolvedValue({ success: true });
		const localFile = new File(['content'], 'bas.dtx', { type: 'text/plain' });
		const loadAssetFiles = vi.fn().mockResolvedValue([
			{
				fileName: 'BAS.dtx',
				size: 100,
				lastModified: '2024-01-01T00:00:00Z',
				key: '42/BAS.dtx'
			},
			{
				fileName: 'bas.dtx',
				size: 100,
				lastModified: '2024-01-01T00:00:00Z',
				key: '42/bas.dtx'
			}
		]);
		render(UploadedAssetFiles, {
			props: makeProps({
				simfileId: '42',
				isDesktop: true,
				songFolderPath: '/songs/song',
				userFiles: [localFile],
				loadAssetFiles,
				uploadFile
			})
		});

		await waitFor(() => screen.getByRole('button', { name: /Bulk Upload/i }));
		await fireEvent.click(screen.getByRole('button', { name: /Bulk Upload/i }));

		await waitFor(() => {
			expect(uploadFile).toHaveBeenCalledTimes(1);
			expect(uploadFile).toHaveBeenCalledWith('bas.dtx', '/songs/song', '42', 'bas.dtx');
		});
	});

	it('uploads a case-insensitive replacement under the existing cloud file name', async () => {
		const uploadFile = vi.fn().mockResolvedValue({ success: true });
		const localFile = new File(['content'], 'EXT.DTX', { type: 'text/plain' });
		const loadAssetFiles = vi.fn().mockResolvedValue([
			{
				fileName: 'ext.dtx',
				size: 100,
				lastModified: '2024-01-01T00:00:00Z',
				key: '42/ext.dtx'
			}
		]);
		render(UploadedAssetFiles, {
			props: makeProps({
				simfileId: '42',
				isDesktop: true,
				songFolderPath: '/songs/song',
				userFiles: [localFile],
				loadAssetFiles,
				uploadFile
			})
		});

		await waitFor(() => {
			expect(screen.getByText('Replacing')).toBeInTheDocument();
		});
		await fireEvent.click(screen.getByRole('button', { name: /Bulk Upload/i }));

		await waitFor(() => {
			expect(uploadFile).toHaveBeenCalledWith('EXT.DTX', '/songs/song', '42', 'ext.dtx');
		});
	});

	it('shows "Failed" status when the uploadFile handler returns an error', async () => {
		const uploadFile = vi.fn().mockResolvedValue({ success: false, error: 'Upload failed' });

		const dtxFile = new File(['content'], 'song.dtx', { type: 'text/plain' });
		const loadAssetFiles = vi.fn().mockResolvedValue([]);
		render(UploadedAssetFiles, {
			props: makeProps({
				simfileId: 'sim-1',
				isDesktop: true,
				songFolderPath: '/songs/sim-1',
				userFiles: [dtxFile],
				loadAssetFiles,
				uploadFile
			})
		});

		await waitFor(() => screen.getByRole('button', { name: /Bulk Upload/i }));
		await fireEvent.click(screen.getByRole('button', { name: /Bulk Upload/i }));

		await waitFor(() => {
			expect(screen.getByText('Failed')).toBeInTheDocument();
		});
	});

	it('shows "Failed" status when no uploadFile handler is provided', async () => {
		const dtxFile = new File(['content'], 'song.dtx', { type: 'text/plain' });
		const loadAssetFiles = vi.fn().mockResolvedValue([]);
		render(UploadedAssetFiles, {
			props: makeProps({
				simfileId: 'sim-1',
				isDesktop: true,
				songFolderPath: '/songs/sim-1',
				userFiles: [dtxFile],
				loadAssetFiles
			})
		});

		await waitFor(() => screen.getByRole('button', { name: /Bulk Upload/i }));
		await fireEvent.click(screen.getByRole('button', { name: /Bulk Upload/i }));

		await waitFor(() => {
			expect(screen.getByText('Failed')).toBeInTheDocument();
		});
	});

	it('upload controls are not shown when isDesktop is false', async () => {
		const dtxFile = new File(['content'], 'song.dtx', { type: 'text/plain' });

		render(UploadedAssetFiles, {
			props: makeProps({
				simfileId: 'sim-1',
				isDesktop: false,
				userFiles: [dtxFile]
			})
		});

		await waitFor(() => {
			expect(screen.queryByRole('button', { name: /Bulk Upload/i })).not.toBeInTheDocument();
			expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
		});
	});
});
