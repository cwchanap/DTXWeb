import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SimFile } from './simFile';

const mockJSZip = vi.hoisted(() => {
	const mockLoadAsync = vi.fn();
	// ponytail: vitest 4+ requires constructable mocks; plain function supports `new JSZip()`
	const MockJSZip = vi.fn(function (this: any) {
		this.loadAsync = mockLoadAsync;
		this.file = vi.fn();
		this.generateAsync = vi.fn().mockResolvedValue(new Blob());
	});
	(MockJSZip as any).mockLoadAsync = mockLoadAsync;
	return MockJSZip;
});

vi.mock('jszip', () => ({ default: mockJSZip }));

const mockDTXParse = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const MockDTXFile = vi.hoisted(() => vi.fn());

const createMockDTXFile = function (this: any, file?: File | string, label?: string) {
	this.parse = mockDTXParse;
	this.label = label;
	this.getFileName = () => (file instanceof File ? file.name : null);
};

vi.mock('./dtx', () => ({
	DTXFile: MockDTXFile
}));

// Simple tests focusing on public API and structure
describe('SimFile', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockDTXParse.mockResolvedValue(undefined);
		MockDTXFile.mockImplementation(createMockDTXFile);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	describe('parseHeader', () => {
		it('parses title from def file content', async () => {
			const defContent = '#TITLE My Song\n#L1LABEL BASIC\n#L1FILE bas.dtx\n';
			const defFile = new File([defContent], 'set.def');
			const dtxFile = new File(['dtx data'], 'bas.dtx');
			const simFile = new SimFile([defFile, dtxFile]);

			await simFile.parseHeader(defFile);

			expect(simFile.title).toBe('My Song');
		});

		it('sets empty title when #TITLE not found', async () => {
			const defContent = '#L1LABEL BASIC\n#L1FILE bas.dtx\n';
			const defFile = new File([defContent], 'set.def');
			const dtxFile = new File(['dtx data'], 'bas.dtx');
			const simFile = new SimFile([defFile, dtxFile]);

			await simFile.parseHeader(defFile);

			expect(simFile.title).toBe('');
		});

		it('populates levels from def file', async () => {
			const defContent = '#TITLE Test\n#L1LABEL BASIC\n#L1FILE bas.dtx\n';
			const defFile = new File([defContent], 'set.def');
			const dtxFile = new File(['dtx data'], 'bas.dtx');
			const simFile = new SimFile([defFile, dtxFile]);

			await simFile.parseHeader(defFile);

			expect(simFile.levels[1]).toBeDefined();
			expect(simFile.levels[1]?.label).toBe('BASIC');
		});

		it('skips level when dtx file not found in files array', async () => {
			const defContent = '#TITLE Test\n#L2LABEL ADVANCED\n#L2FILE adv.dtx\n';
			const defFile = new File([defContent], 'set.def');
			// No adv.dtx in the files array
			const simFile = new SimFile([defFile]);

			await simFile.parseHeader(defFile);

			expect(simFile.levels[2]).toBeUndefined();
		});

		it('parses multiple levels from def file', async () => {
			const defContent =
				'#TITLE Multi\n#L1LABEL BASIC\n#L1FILE bas.dtx\n#L3LABEL EXTREME\n#L3FILE ext.dtx\n';
			const defFile = new File([defContent], 'set.def');
			const dtxFile1 = new File(['dtx'], 'bas.dtx');
			const dtxFile3 = new File(['dtx'], 'ext.dtx');
			const simFile = new SimFile([defFile, dtxFile1, dtxFile3]);

			await simFile.parseHeader(defFile);

			expect(simFile.levels[1]).toBeDefined();
			expect(simFile.levels[3]).toBeDefined();
			expect(simFile.levels[2]).toBeUndefined();
		});

		it('parses colon-separated def directives', async () => {
			const defContent = '#TITLE: Colon Song\n#L1LABEL: BASIC\n#L1FILE: bas.dtx\n';
			const defFile = new File([defContent], 'set.def');
			const dtxFile = new File(['dtx'], 'bas.dtx');
			const simFile = new SimFile([defFile, dtxFile]);

			await simFile.parseHeader(defFile);

			expect(simFile.title).toBe('Colon Song');
			expect(simFile.levels[1]?.label).toBe('BASIC');
		});

		it('preserves multiword labels from the def file', async () => {
			const defContent = '#L1LABEL Basic Plus\n#L1FILE bas.dtx\n';
			const defFile = new File([defContent], 'set.def');
			const dtxFile = new File(['dtx'], 'bas.dtx');
			const simFile = new SimFile([defFile, dtxFile]);

			await simFile.parseHeader(defFile);

			expect(simFile.levels[1]?.label).toBe('Basic Plus');
		});

		it('parses levels beyond L5 from the def file', async () => {
			const defContent = '#L6LABEL MANIAC\n#L6FILE maniac.dtx\n';
			const defFile = new File([defContent], 'set.def');
			const dtxFile = new File(['dtx'], 'maniac.dtx');
			const simFile = new SimFile([defFile, dtxFile]);

			await simFile.parseHeader(defFile);

			expect(simFile.levels[6]?.label).toBe('MANIAC');
		});

		it('resolves def file references with backslashes and ./ prefixes', async () => {
			// SET.def written on Windows stores `.\\maniac.dtx` / `sub\\lead.dtx`;
			// File names (and zip entries) use `maniac.dtx` / `sub/lead.dtx`.
			const defContent =
				'#L1LABEL BASIC\n#L1FILE .\\bas.dtx\n#L6LABEL MANIAC\n#L6FILE sub\\lead.dtx\n';
			const defFile = new File([defContent], 'set.def');
			const simFile = new SimFile([
				defFile,
				new File(['dtx'], 'bas.dtx'),
				new File(['dtx'], 'sub/lead.dtx')
			]);

			await simFile.parseHeader(defFile);

			expect(simFile.levels[1]?.label).toBe('BASIC');
			expect(simFile.levels[6]?.label).toBe('MANIAC');
		});

		it('resolves local chart references relative to the SET.def directory before root fallback', async () => {
			const defContent =
				'#L1LABEL BASIC\n#L1FILE root.dtx\n#L6LABEL MANIAC\n#L6FILE lead.dtx\n';
			const defFile = new File([defContent], 'song/set.def');
			const simFile = new SimFile([
				defFile,
				new File(['dtx'], 'root.dtx'),
				new File(['dtx'], 'song/lead.dtx')
			]);

			await simFile.parseHeader(defFile);

			expect(simFile.levels[1]?.file.getFileName()).toBe('root.dtx');
			expect(simFile.levels[6]?.file.getFileName()).toBe('song/lead.dtx');
		});

		it('URL-encodes path segments when fetching remote SET.def charts', async () => {
			const defContent = '#L6LABEL LEAD\n#L6FILE sub/lead#take2.dtx\n';
			const fetchSpy = vi.fn((url: string) =>
				Promise.resolve({
					ok: true,
					blob: () =>
						Promise.resolve(new Blob([url.endsWith('/set.def') ? defContent : 'dtx'])),
					clone() {
						return this;
					}
				})
			);
			vi.stubGlobal('fetch', fetchSpy);

			const simFile = await SimFile.parseFromRemoteURL('42', 'https://cdn.example');

			expect(fetchSpy).toHaveBeenCalledWith('https://cdn.example/42/set.def', undefined);
			expect(fetchSpy).toHaveBeenCalledWith(
				'https://cdn.example/42/sub/lead%23take2.dtx',
				undefined
			);
			expect(simFile.levels[6]?.file.getFileName()).toBe('sub/lead#take2.dtx');
		});

		it('parses a UTF-16LE-with-BOM def file whose directives are lowercase', async () => {
			// parseSetDef is case-insensitive, but the encoding validation
			// callback required uppercase '#TITLE'/'#L1…' — a lowercase UTF-16LE
			// file failed every encoding heuristic and fell back to UTF-8
			// garbage, yielding an empty title and no levels.
			const text =
				'#title Lowercase Song\n#l1label Basic\n#l1file bas.dtx\n' +
				'#l6label Maniac\n#l6file man.dtx\n';
			const bytes = [0xff, 0xfe]; // UTF-16LE BOM
			for (let i = 0; i < text.length; i++) {
				bytes.push(text.charCodeAt(i) & 0xff, (text.charCodeAt(i) >> 8) & 0xff);
			}
			const defFile = new File([new Uint8Array(bytes)], 'set.def');
			const simFile = new SimFile([
				defFile,
				new File(['dtx'], 'bas.dtx'),
				new File(['dtx'], 'man.dtx')
			]);

			await simFile.parse();

			expect(simFile.title).toBe('Lowercase Song');
			expect(simFile.levels[1]?.label).toBe('Basic');
			expect(simFile.levels[6]?.label).toBe('Maniac');
		});
	});

	describe('parse', () => {
		it('calls parseHeader with the def file', async () => {
			const defContent = '#TITLE Test Song\n';
			const defFile = new File([defContent], 'set.def');
			const simFile = new SimFile([defFile]);
			const parseHeaderSpy = vi.spyOn(simFile, 'parseHeader').mockResolvedValue(undefined);

			await simFile.parse();

			expect(parseHeaderSpy).toHaveBeenCalledWith(defFile);
		});
	});
	describe('constructor', () => {
		it('should create SimFile with files', () => {
			const mockFiles = [new File(['test'], 'test.dtx')];
			const simFile = new SimFile(mockFiles);
			expect(simFile.files).toBe(mockFiles);
		});

		it('should create SimFile with bucket URL', () => {
			const mockFiles = [new File(['test'], 'test.dtx')];
			const bucketUrl = 'https://example.com';
			const simFile = new SimFile(mockFiles, bucketUrl);
			expect(simFile.files).toBe(mockFiles);
		});
	});

	describe('generateDefFileContent', () => {
		it('should generate def file content with default values', () => {
			const simFile = new SimFile([]);

			const content = simFile.generateDefFileContent();

			expect(content).toContain('#L1LABEL BASIC');
			expect(content).toContain('#L1FILE bas.dtx');
			expect(content).toContain('#L2LABEL ADVANCED');
			expect(content).toContain('#L2FILE adv.dtx');
			expect(content).toContain('#L3LABEL EXTREME');
			expect(content).toContain('#L3FILE ext.dtx');
			expect(content).toContain('#L4LABEL MASTER');
			expect(content).toContain('#L4FILE mas.dtx');
			expect(content).toContain('#L5LABEL REAL');
			expect(content).toContain('#L5FILE real.dtx');
		});

		it('should generate def file content with title when set', () => {
			const simFile = new SimFile([]);
			simFile.title = 'Test Song';

			const content = simFile.generateDefFileContent();

			expect(content).toContain('#TITLE Test Song');
		});

		it('should not include title when empty', () => {
			const simFile = new SimFile([]);

			const content = simFile.generateDefFileContent();

			expect(content).not.toContain('#TITLE');
		});
	});

	describe('getHighestLevel', () => {
		it('should throw error when no levels found', () => {
			const simFile = new SimFile([]);

			expect(() => simFile.getHighestLevel()).toThrow('No levels found');
		});

		it('should return highest priority level when multiple exist', () => {
			const simFile = new SimFile([]);
			const mockDTX1 = { parse: vi.fn() } as any;
			const mockDTX5 = { parse: vi.fn() } as any;

			simFile.levels[1] = { label: 'BASIC', file: mockDTX1 };
			simFile.levels[5] = { label: 'REAL', file: mockDTX5 };

			expect(simFile.getHighestLevel()).toBe(mockDTX5); // Level 5 has priority over 1
		});

		it('should return a level beyond L5 when it is the highest present', () => {
			const simFile = new SimFile([]);
			const mockDTX1 = { parse: vi.fn() } as any;
			const mockDTX6 = { parse: vi.fn() } as any;

			simFile.levels[1] = { label: 'BASIC', file: mockDTX1 };
			simFile.levels[6] = { label: 'MANIAC', file: mockDTX6 };

			expect(simFile.getHighestLevel()).toBe(mockDTX6);
		});

		it('should fallback to lower levels when higher ones unavailable', () => {
			const simFile = new SimFile([]);
			const mockDTX2 = { parse: vi.fn() } as any;

			simFile.levels[2] = { label: 'ADVANCED', file: mockDTX2 };

			expect(simFile.getHighestLevel()).toBe(mockDTX2); // Should get level 2 when 5,4,3 not available
		});
	});

	describe('level management', () => {
		it('should handle level parsing and retrieval', () => {
			const simFile = new SimFile([]);
			simFile.levels = [
				{ label: 'BASIC', difficulty: 1 },
				{ label: 'ADVANCED', difficulty: 5 },
				{ label: 'EXTREME', difficulty: 8 }
			] as any;

			expect(() => simFile.getHighestLevel()).not.toThrow();
		});

		it('should properly validate level structure', () => {
			const simFile = new SimFile([]);

			// Test with empty levels - should throw
			expect(() => simFile.getHighestLevel()).toThrow('No levels found');
		});
	});

	describe('def file content generation logic', () => {
		it('should generate consistent def file structure', () => {
			const simFile = new SimFile([]);
			const content = simFile.generateDefFileContent();

			// Check that all level entries are present
			const levelPattern = /#L\d+LABEL/g;
			const filePattern = /#L\d+FILE/g;

			const labelMatches = content.match(levelPattern);
			const fileMatches = content.match(filePattern);

			expect(labelMatches).toHaveLength(5); // BASIC, ADVANCED, EXTREME, MASTER, REAL
			expect(fileMatches).toHaveLength(5);
		});

		it('should handle title inclusion logic correctly', () => {
			const simFile = new SimFile([]);

			// Test with title
			simFile.title = 'Test Song';
			const contentWithTitle = simFile.generateDefFileContent();
			expect(contentWithTitle).toContain('#TITLE Test Song');

			// Test without title
			simFile.title = '';
			const contentWithoutTitle = simFile.generateDefFileContent();
			expect(contentWithoutTitle).not.toContain('#TITLE');
		});
	});

	describe('error handling', () => {
		it('should throw error when no .def file found during parse', async () => {
			const mockFiles = [new File(['test'], 'test.dtx'), new File(['audio'], 'test.mp3')];
			const simFile = new SimFile(mockFiles);

			await expect(simFile.parse()).rejects.toThrow('No .def file found');
		});

		it('should throw error when preview file not found', () => {
			const simFile = new SimFile([]);
			const mockDTX = {
				parse: vi.fn(),
				preview: 'missing_preview.wav'
			} as any;

			simFile.levels[1] = { label: 'BASIC', file: mockDTX };

			expect(() => simFile.getPreviewFile()).toThrow('Preview file not found');
		});

		it('should throw error when sound preview file not found', () => {
			const simFile = new SimFile([]);
			const mockDTX = {
				parse: vi.fn(),
				soundPreview: 'missing_sound_preview.wav'
			} as any;

			simFile.levels[1] = { label: 'BASIC', file: mockDTX };

			expect(() => simFile.getSoundPreviewFile()).toThrow('Preview file not found');
		});

		it('should validate SimFile constructor parameters', () => {
			const files = [new File(['content'], 'test.def')];
			const bucketUrl = 'https://example.com/bucket';

			const simFile = new SimFile(files, bucketUrl);
			expect(simFile.files).toBe(files);

			const simFileWithoutBucket = new SimFile(files);
			expect(simFileWithoutBucket.files).toBe(files);
		});
	});

	describe('getLevel method', () => {
		it('should return specific level when requested and available', () => {
			const simFile = new SimFile([]);
			const mockDTX = { parse: vi.fn() } as any;

			simFile.levels[3] = { label: 'EXTREME', file: mockDTX };

			expect(simFile.getLevel(3)).toBe(mockDTX);
		});

		it('should return highest level when level parameter is undefined', () => {
			const simFile = new SimFile([]);
			const mockDTX = { parse: vi.fn() } as any;

			simFile.levels[2] = { label: 'ADVANCED', file: mockDTX };

			expect(simFile.getLevel(undefined)).toBe(mockDTX);
		});

		it('should return undefined when requested level not available', () => {
			const simFile = new SimFile([]);
			const mockDTX1 = { parse: vi.fn() } as any;

			simFile.levels[1] = { label: 'BASIC', file: mockDTX1 };

			// Request level 4 but only level 1 exists, should return undefined since levels[4] doesn't exist
			expect(simFile.getLevel(4)).toBeUndefined();
		});

		it('should fallback to highest level when level parameter is falsy', () => {
			const simFile = new SimFile([]);
			const mockDTX1 = { parse: vi.fn() } as any;

			simFile.levels[1] = { label: 'BASIC', file: mockDTX1 };

			// When level is 0 (falsy), should return highest level
			expect(simFile.getLevel(0)).toBe(mockDTX1);
		});
	});

	describe('ZIP handling', () => {
		it('should create JSZip instance with files', () => {
			const mockFiles = [
				new File(['def content'], 'set.def'),
				new File(['dtx content'], 'bas.dtx')
			];
			const simFile = new SimFile(mockFiles);

			const zip = simFile.getZip();
			expect(zip).toBeDefined();
			expect(typeof zip.generateAsync).toBe('function');
		});
	});

	describe('getPreview and getSoundPreview', () => {
		it('should return object URL for preview file', () => {
			const previewFile = new File(['preview data'], 'preview.wav');
			const simFile = new SimFile([previewFile]);
			const mockDTX = { parse: vi.fn(), preview: 'preview.wav' } as any;
			simFile.levels[1] = { label: 'BASIC', file: mockDTX };

			const mockUrl = 'blob:http://localhost/preview-url';
			vi.stubGlobal('URL', { createObjectURL: vi.fn().mockReturnValue(mockUrl) });

			const result = simFile.getPreview();

			expect(result).toBe(mockUrl);
			expect(URL.createObjectURL).toHaveBeenCalledWith(previewFile);
		});

		it('should return object URL for sound preview file', () => {
			const soundFile = new File(['sound data'], 'preview_sound.ogg');
			const simFile = new SimFile([soundFile]);
			const mockDTX = { parse: vi.fn(), soundPreview: 'preview_sound.ogg' } as any;
			simFile.levels[1] = { label: 'BASIC', file: mockDTX };

			const mockUrl = 'blob:http://localhost/sound-url';
			vi.stubGlobal('URL', { createObjectURL: vi.fn().mockReturnValue(mockUrl) });

			const result = simFile.getSoundPreview();

			expect(result).toBe(mockUrl);
			expect(URL.createObjectURL).toHaveBeenCalledWith(soundFile);
		});

		it('should find preview file case-sensitively by name', () => {
			const drumFile = new File(['audio'], 'drum.wav');
			const exactPreviewFile = new File(['preview lowercase'], 'preview.mp3');
			const wrongCasePreviewFile = new File(['preview uppercase'], 'Preview.mp3');
			const simFile = new SimFile([drumFile, exactPreviewFile, wrongCasePreviewFile]);
			const mockDTX = { parse: vi.fn(), preview: 'preview.mp3' } as any;
			simFile.levels[1] = { label: 'BASIC', file: mockDTX };

			const createObjectURLMock = vi.fn().mockReturnValue('blob:url');
			vi.stubGlobal('URL', { createObjectURL: createObjectURLMock });

			simFile.getPreview();

			// Verify the exact file passed — name must be lowercase 'preview.mp3', not 'Preview.mp3'
			expect(createObjectURLMock).toHaveBeenCalledTimes(1);
			const passedFile = createObjectURLMock.mock.calls[0][0] as File;
			expect(passedFile.name).toBe('preview.mp3');
			expect(passedFile.name).not.toBe('Preview.mp3');
		});
	});

	describe('parseFromRemoteURL', () => {
		it('should throw when set.def fetch fails', async () => {
			vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Network error')));

			await expect(
				SimFile.parseFromRemoteURL('sim-fail', 'https://example.com')
			).rejects.toThrow('Network error');
		});

		it('should throw when set.def returns non-ok response', async () => {
			vi.stubGlobal(
				'fetch',
				vi.fn().mockResolvedValue({
					ok: false,
					status: 404,
					statusText: 'Not Found',
					blob: () => Promise.resolve(new Blob(['not found'])),
					clone() {
						return this;
					}
				})
			);

			await expect(
				SimFile.parseFromRemoteURL('sim-missing', 'https://example.com')
			).rejects.toThrow('Failed to fetch set.def for sim-missing: 404 Not Found');
		});

		it('fetches set.def and creates a SimFile from remote URL', async () => {
			const mockBlob = new Blob(['#TITLE Remote Song\n#L1LABEL BASIC\n#L1FILE bas.dtx\n']);
			vi.stubGlobal(
				'fetch',
				vi.fn().mockResolvedValue({
					ok: true,
					blob: () => Promise.resolve(mockBlob),
					clone() {
						return this;
					}
				})
			);
			MockDTXFile.mockImplementation(createMockDTXFile);

			const dtxBlob = new Blob(['dtx content']);
			vi.mocked(global.fetch)
				.mockResolvedValueOnce({
					ok: true,
					blob: () => Promise.resolve(mockBlob),
					clone() {
						return this;
					}
				} as any)
				.mockResolvedValue({
					ok: true,
					blob: () => Promise.resolve(dtxBlob),
					clone() {
						return this;
					}
				} as any);

			const simFile = await SimFile.parseFromRemoteURL('sim-001', 'https://example.com');

			expect(simFile).toBeInstanceOf(SimFile);
			expect(simFile.title).toBe('Remote Song');
		});

		it('records the winning objectKey for an ambiguous id-prefixed SET.def reference', async () => {
			const defContent = '#TITLE Keys\n#L1LABEL LEAD\n#L1FILE 42/lead.dtx\n';
			const defBlob = new Blob([defContent]);
			const dtxBlob = new Blob(['dtx content']);
			const fetchSpy = vi.fn(async (url: string) => {
				if (url === 'https://cdn.example/42/set.def') {
					return {
						ok: true,
						status: 200,
						blob: () => Promise.resolve(defBlob),
						clone() {
							return this;
						}
					};
				}
				if (url === 'https://cdn.example/42/42/lead.dtx') {
					return {
						ok: true,
						status: 200,
						blob: () => Promise.resolve(dtxBlob),
						clone() {
							return this;
						}
					};
				}
				return {
					ok: false,
					status: 404,
					blob: vi.fn(),
					clone() {
						return this;
					}
				};
			});
			vi.stubGlobal('fetch', fetchSpy);
			MockDTXFile.mockImplementation(createMockDTXFile);

			const simFile = await SimFile.parseFromRemoteURL('42', 'https://cdn.example');

			expect(fetchSpy.mock.calls.map((c) => c[0])).toEqual([
				'https://cdn.example/42/set.def',
				'https://cdn.example/42/lead.dtx',
				'https://cdn.example/42/42/lead.dtx'
			]);
			expect(simFile.levels[1]?.objectKey).toBe('42/42/lead.dtx');
		});
	});

	describe('parseFromRemoteURLWithMetadata', () => {
		it('creates a SimFile using server-provided metadata', async () => {
			const dtxBlob = new Blob(['dtx content']);
			vi.stubGlobal(
				'fetch',
				vi.fn().mockResolvedValue({
					ok: true,
					blob: () => Promise.resolve(dtxBlob),
					clone() {
						return this;
					}
				})
			);
			MockDTXFile.mockImplementation(createMockDTXFile);

			const metadata = {
				title: 'Metadata Song',
				levels: {
					1: { label: 'BASIC', fileName: 'bas.dtx' },
					3: { label: 'EXTREME', fileName: 'ext.dtx' }
				}
			};

			const simFile = await SimFile.parseFromRemoteURLWithMetadata(
				'sim-002',
				'https://example.com',
				metadata
			);

			expect(simFile).toBeInstanceOf(SimFile);
			expect(simFile.title).toBe('Metadata Song');
			expect(simFile.levels[1]).toBeDefined();
			expect(simFile.levels[3]).toBeDefined();
			expect(simFile.levels[2]).toBeUndefined();
		});

		it('loads levels beyond L5 from server-provided metadata', async () => {
			const dtxBlob = new Blob(['dtx content']);
			const fetchSpy = vi.fn().mockResolvedValue({
				ok: true,
				blob: () => Promise.resolve(dtxBlob),
				clone() {
					return this;
				}
			});
			vi.stubGlobal('fetch', fetchSpy);
			MockDTXFile.mockImplementation(createMockDTXFile);

			const metadata = {
				title: 'Deep Song',
				levels: {
					1: { label: 'BASIC', fileName: 'bas.dtx' },
					6: { label: 'MANIAC', fileName: 'maniac.dtx' }
				}
			};

			const simFile = await SimFile.parseFromRemoteURLWithMetadata(
				'sim-l6',
				'https://example.com',
				metadata
			);

			// The remote editor must actually reach the L6 chart, not just
			// have the server parse it.
			expect(simFile.levels[6]?.label).toBe('MANIAC');
			expect(fetchSpy).toHaveBeenCalledWith(
				'https://example.com/sim-l6/maniac.dtx',
				undefined
			);
			expect(simFile.getHighestLevel()).toBe(simFile.levels[6]?.file);
		});

		it('normalizes Windows-style fileName prefixes before fetching', async () => {
			// Server metadata passes parseSetDef's verbatim fileName through.
			// Browsers already normalize `\` and `./` inside HTTPS URLs, so
			// the fetch itself would resolve either way — what actually
			// depends on normalizeSetDefFileName is the File name retained
			// on DTXFile (getFileName feeds the editor title and
			// generateDefFileContent's `#LxFILE` output).
			const dtxBlob = new Blob(['dtx content']);
			const fetchSpy = vi.fn().mockResolvedValue({
				ok: true,
				blob: () => Promise.resolve(dtxBlob),
				clone() {
					return this;
				}
			});
			vi.stubGlobal('fetch', fetchSpy);
			MockDTXFile.mockImplementation(createMockDTXFile);

			const metadata = {
				title: 'Windows Song',
				levels: {
					1: { label: 'BASIC', fileName: '.\\bas.dtx' },
					6: { label: 'MANIAC', fileName: './sub/maniac.dtx' }
				}
			};

			const simFile = await SimFile.parseFromRemoteURLWithMetadata(
				'sim-007',
				'https://example.com',
				metadata
			);

			expect(fetchSpy).toHaveBeenCalledWith('https://example.com/sim-007/bas.dtx', undefined);
			expect(fetchSpy).toHaveBeenCalledWith(
				'https://example.com/sim-007/sub/maniac.dtx',
				undefined
			);
			expect(simFile.levels[1]?.label).toBe('BASIC');
			expect(simFile.levels[6]?.label).toBe('MANIAC');
			expect(simFile.levels[1]?.file.getFileName()).toBe('bas.dtx');
			expect(simFile.levels[6]?.file.getFileName()).toBe('sub/maniac.dtx');
		});

		it('skips levels where fetch response is not ok', async () => {
			vi.stubGlobal(
				'fetch',
				vi.fn().mockResolvedValue({
					ok: false,
					blob: vi.fn(),
					clone() {
						return this;
					}
				})
			);
			MockDTXFile.mockImplementation(createMockDTXFile);

			const metadata = {
				title: 'Partial Song',
				levels: {
					1: { label: 'BASIC', fileName: 'bas.dtx' }
				}
			};

			const simFile = await SimFile.parseFromRemoteURLWithMetadata(
				'sim-003',
				'https://example.com',
				metadata
			);

			expect(simFile.levels[1]).toBeUndefined();
		});

		it('handles fetch errors gracefully and continues processing', async () => {
			vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Network error')));

			const metadata = {
				title: 'Error Song',
				levels: {
					1: { label: 'BASIC', fileName: 'bas.dtx' }
				}
			};

			const simFile = await SimFile.parseFromRemoteURLWithMetadata(
				'sim-004',
				'https://example.com',
				metadata
			);

			expect(simFile).toBeInstanceOf(SimFile);
			expect(simFile.levels[1]).toBeUndefined();
		});

		it('returns a SimFile with empty levels for empty metadata', async () => {
			const metadata = {
				title: 'Empty Song',
				levels: {}
			};

			const simFile = await SimFile.parseFromRemoteURLWithMetadata(
				'sim-005',
				'https://example.com',
				metadata
			);

			expect(simFile).toBeInstanceOf(SimFile);
			expect(simFile.title).toBe('Empty Song');
		});

		it('avoids double-prefixing bare simfile keys while keeping ./ relative keys under simfileID', async () => {
			const fetchSpy = vi.fn().mockResolvedValue({
				ok: true,
				blob: () => Promise.resolve(new Blob(['dtx'])),
				clone() {
					return this;
				}
			});
			vi.stubGlobal('fetch', fetchSpy);

			const simFile = await SimFile.parseFromRemoteURLWithMetadata(
				'42',
				'https://cdn.example',
				{
					title: 'Key Test',
					levels: {
						1: { label: 'ADV', fileName: '42/advanced.dtx' },
						2: { label: 'EXT', fileName: './42/nested.dtx' },
						6: { label: 'LEAD', fileName: 'sub/lead#take2.dtx' }
					}
				}
			);

			expect(fetchSpy.mock.calls.map((c) => c[0])).toEqual([
				'https://cdn.example/42/advanced.dtx',
				'https://cdn.example/42/42/nested.dtx',
				'https://cdn.example/42/sub/lead%23take2.dtx'
			]);
			expect(simFile.levels[6]?.file.getFileName()).toBe('sub/lead#take2.dtx');
		});

		it('records the objectKey of the chart folder on the level', async () => {
			const dtxBlob = new Blob(['dtx content']);
			vi.stubGlobal(
				'fetch',
				vi.fn().mockResolvedValue({
					ok: true,
					blob: () => Promise.resolve(dtxBlob),
					clone() {
						return this;
					}
				})
			);
			MockDTXFile.mockImplementation(createMockDTXFile);

			const simFile = await SimFile.parseFromRemoteURLWithMetadata(
				'42',
				'https://cdn.example',
				{
					title: 'Folder Song',
					levels: {
						5: { label: 'MASTER', fileName: 'song/master.dtx' }
					}
				}
			);

			expect(simFile.levels[5]?.objectKey).toBe('42/song/master.dtx');
		});

		it('preserves explicit-relative SET.def references through def regeneration', async () => {
			vi.stubGlobal(
				'fetch',
				vi.fn().mockResolvedValue({
					ok: true,
					blob: () => Promise.resolve(new Blob(['dtx'])),
					clone() {
						return this;
					}
				})
			);

			const simFile = await SimFile.parseFromRemoteURLWithMetadata(
				'42',
				'https://cdn.example',
				{
					title: 'Round Trip Song',
					levels: {
						1: { label: 'EXT', fileName: './42/nested.dtx' },
						2: { label: 'BASIC', fileName: 'bas.dtx' }
					}
				}
			);

			const content = simFile.generateDefFileContent();
			expect(content).toContain('#L1FILE ./42/nested.dtx');
			expect(content).toContain('#L2FILE bas.dtx');
		});

		it('falls back to the nested simfile-relative key when a bare ID-prefixed path returns 404', async () => {
			const fetchSpy = vi.fn(async (url: string) => {
				if (url === 'https://cdn.example/42/42/lead.dtx') {
					return {
						ok: true,
						status: 200,
						blob: () => Promise.resolve(new Blob(['dtx'])),
						clone() {
							return this;
						}
					};
				}
				return {
					ok: false,
					status: url === 'https://cdn.example/42/err.dtx' ? 500 : 404,
					blob: vi.fn(),
					clone() {
						return this;
					}
				};
			});
			vi.stubGlobal('fetch', fetchSpy);
			MockDTXFile.mockImplementation(createMockDTXFile);

			const simFile = await SimFile.parseFromRemoteURLWithMetadata(
				'42',
				'https://cdn.example',
				{
					title: 'ID Subfolder Song',
					levels: {
						1: { label: 'LEAD', fileName: '42/lead.dtx' },
						2: { label: 'REL', fileName: './42/missing.dtx' },
						3: { label: 'ERR', fileName: '42/err.dtx' }
					}
				}
			);

			expect(fetchSpy.mock.calls.map((c) => c[0])).toEqual([
				'https://cdn.example/42/lead.dtx',
				'https://cdn.example/42/42/missing.dtx',
				'https://cdn.example/42/err.dtx',
				'https://cdn.example/42/42/lead.dtx'
			]);
			expect(simFile.levels[1]?.label).toBe('LEAD');
			expect(simFile.levels[1]?.file.getFileName()).toBe('42/lead.dtx');
			expect(simFile.levels[2]).toBeUndefined();
			expect(simFile.levels[3]).toBeUndefined();
		});
	});

	describe('parseLevelFromRemoteURL', () => {
		it('fetches the level URL, parses it, and returns a DTXFile with the derived filename', async () => {
			const dtxBlob = new Blob(['dtx content']);
			const fetchSpy = vi.fn().mockResolvedValue({
				ok: true,
				blob: () => Promise.resolve(dtxBlob),
				clone() {
					return this;
				}
			});
			vi.stubGlobal('fetch', fetchSpy);
			MockDTXFile.mockImplementation(createMockDTXFile);

			const dtx = await SimFile.parseLevelFromRemoteURL(
				'https://cdn.example/42/advanced.dtx',
				'ADVANCED'
			);

			// Fetches exactly the provided URL — no set.def, no other levels.
			expect(fetchSpy).toHaveBeenCalledTimes(1);
			expect(fetchSpy.mock.calls[0][0]).toBe('https://cdn.example/42/advanced.dtx');
			// Filename is derived from the URL tail so DTXFile.getFileName() works.
			expect(MockDTXFile).toHaveBeenCalledWith(expect.any(File), 'ADVANCED');
			const passedFile = MockDTXFile.mock.calls[0][0] as File;
			expect(passedFile.name).toBe('advanced.dtx');
			expect(mockDTXParse).toHaveBeenCalled();
			expect(dtx).toEqual({
				parse: expect.any(Function),
				label: 'ADVANCED',
				getFileName: expect.any(Function)
			});
		});

		it('throws when the level fetch returns a non-ok response', async () => {
			vi.stubGlobal(
				'fetch',
				vi.fn().mockResolvedValue({
					ok: false,
					status: 404,
					statusText: 'Not Found',
					blob: () => Promise.resolve(new Blob(['not found'])),
					clone() {
						return this;
					}
				})
			);

			await expect(
				SimFile.parseLevelFromRemoteURL('https://cdn.example/42/missing.dtx', 'BASIC')
			).rejects.toThrow(
				'Failed to fetch DTX file https://cdn.example/42/missing.dtx: 404 Not Found'
			);
		});

		it('decodes percent-encoded filenames from the URL tail', async () => {
			vi.stubGlobal(
				'fetch',
				vi.fn().mockResolvedValue({
					ok: true,
					blob: () => Promise.resolve(new Blob(['dtx'])),
					clone() {
						return this;
					}
				})
			);
			MockDTXFile.mockImplementation(createMockDTXFile);

			await SimFile.parseLevelFromRemoteURL(
				'https://cdn.example/42/%E6%97%A5%E6%9C%AC.dtx',
				'JP'
			);

			const passedFile = MockDTXFile.mock.calls[0][0] as File;
			expect(passedFile.name).toBe('日本.dtx');
		});

		it('strips query/hash suffixes from signed URLs before deriving the filename', async () => {
			// R2/CDN signed URLs append `?X-Amz-Signature=...` (or a `#hash`).
			// Those must not leak into the File name, which DTXFile.getFileName()
			// returns and the editor/MIDI export rely on.
			vi.stubGlobal(
				'fetch',
				vi.fn().mockResolvedValue({
					ok: true,
					blob: () => Promise.resolve(new Blob(['dtx'])),
					clone() {
						return this;
					}
				})
			);
			MockDTXFile.mockImplementation(createMockDTXFile);

			await SimFile.parseLevelFromRemoteURL(
				'https://cdn.example/42/extreme.dtx?X-Amz-Signature=abc123&X-Amz-Date=20260101',
				'EXTREME'
			);

			const passedFile = MockDTXFile.mock.calls[0][0] as File;
			expect(passedFile.name).toBe('extreme.dtx');
		});
	});

	describe('parseFromZip', () => {
		it('should extract files from zip, exclude directories, and parse title', async () => {
			const defBlob = new Blob(['#TITLE Zip Song\n#L1LABEL BASIC\n#L1FILE bas.dtx\n']);
			const dtxBlob = new Blob(['dtx content']);

			(mockJSZip as any).mockLoadAsync.mockResolvedValue({
				files: {
					'set.def': { dir: false, async: vi.fn().mockResolvedValue(defBlob) },
					'bas.dtx': { dir: false, async: vi.fn().mockResolvedValue(dtxBlob) },
					'subdir/': { dir: true, async: vi.fn() }
				}
			});

			MockDTXFile.mockImplementation(createMockDTXFile);

			const simFile = await SimFile.parseFromZip('dummy-zip-path');

			expect(simFile).toBeInstanceOf(SimFile);
			expect(simFile.files).toHaveLength(2);
			expect(simFile.files.map((f) => f.name)).toEqual(
				expect.arrayContaining(['set.def', 'bas.dtx'])
			);
			expect(simFile.files.map((f) => f.name)).not.toContain('subdir/');
		});
	});

	describe('parseFromRemoteURL with non-ok DTX fetch', () => {
		it('skips levels where DTX fetch response is not ok', async () => {
			const defContent = '#TITLE Bad DTX\n#L1LABEL BASIC\n#L1FILE bas.dtx\n';
			const defBlob = new Blob([defContent]);

			vi.stubGlobal(
				'fetch',
				vi
					.fn()
					.mockResolvedValueOnce({
						ok: true,
						blob: () => Promise.resolve(defBlob),
						clone() {
							return this;
						}
					})
					.mockResolvedValue({
						ok: false,
						blob: vi.fn(),
						clone() {
							return this;
						}
					})
			);
			MockDTXFile.mockImplementation(createMockDTXFile);

			const simFile = await SimFile.parseFromRemoteURL('sim-bad', 'https://example.com');

			expect(simFile).toBeInstanceOf(SimFile);
			expect(simFile.title).toBe('Bad DTX');
			expect(simFile.levels[1]).toBeUndefined();
		});
	});

	describe('parseHeader with only #L1FILE content', () => {
		it('parses header when content has only #L1FILE (no #TITLE or #L1LABEL)', async () => {
			// Content that will trigger the third branch of validateSimFileContent
			const defContent = '#L1FILE bas.dtx\n';
			const defFile = new File([defContent], 'set.def');
			const dtxFile = new File(['dtx data'], 'bas.dtx');
			const simFile = new SimFile([defFile, dtxFile]);

			await simFile.parseHeader(defFile);

			expect(simFile.title).toBe('');
		});
	});

	describe('generateDefFileContent with existing levels', () => {
		it('should use existing level data when available', () => {
			const simFile = new SimFile([]);
			const mockDTX = {
				parse: vi.fn(),
				getFileName: vi.fn().mockReturnValue('extreme.dtx')
			} as any;
			simFile.levels[3] = { label: 'EXTREME', file: mockDTX };

			const content = simFile.generateDefFileContent();

			expect(content).toContain('#L3LABEL EXTREME');
			expect(content).toContain('#L3FILE extreme.dtx');
		});

		it('should use defaultFile when getFileName returns null', () => {
			const simFile = new SimFile([]);
			const mockDTX = {
				parse: vi.fn(),
				getFileName: vi.fn().mockReturnValue(null)
			} as any;
			simFile.levels[2] = { label: 'ADVANCED', file: mockDTX };

			const content = simFile.generateDefFileContent();

			expect(content).toContain('#L2LABEL ADVANCED');
			expect(content).toContain('#L2FILE adv.dtx');
		});

		it('retains populated levels beyond L5 alongside the L1-L5 defaults', () => {
			const simFile = new SimFile([]);
			const mockDTX = {
				parse: vi.fn(),
				getFileName: vi.fn().mockReturnValue('maniac.dtx')
			} as any;
			simFile.levels[6] = { label: 'MANIAC', file: mockDTX };

			const content = simFile.generateDefFileContent();

			expect(content).toContain('#L1FILE bas.dtx');
			expect(content).toContain('#L5FILE real.dtx');
			expect(content).toContain('#L6LABEL MANIAC');
			expect(content).toContain('#L6FILE maniac.dtx');
		});
	});
});
