import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
	decodeFileWithEncodingDetection,
	decodeFileWithEncodingDetectionLegacy,
	decodeFileWithSpecificEncoding,
	decodeArrayBufferWithBomDetection,
	decodeChartText,
	type ContentValidationCallback
} from './encoding-utils';

// Preserve real TextDecoder before mock replacement so BOM detection tests
// (which exercise real decoding behavior) can opt-in to the runtime impl.
const RealTextDecoder = globalThis.TextDecoder;

// Mock TextDecoder
// ponytail: vitest 4+ forbids non-constructable impls for `new`-ed mocks; wrap
// arrow implementations so `new TextDecoder()` assigns the returned object onto `this`.
const mockTextDecoder = vi.fn() as any;
const rawMockImplementation = mockTextDecoder.mockImplementation.bind(mockTextDecoder);
mockTextDecoder.mockImplementation = (fn: (...args: unknown[]) => unknown) =>
	rawMockImplementation(function (this: object, ...args: unknown[]) {
		const result = fn.apply(this, args);
		if (result && typeof result === 'object') {
			Object.assign(this, result);
		}
		return result;
	});
global.TextDecoder = mockTextDecoder;

const createMockFile = (content: string, fileName: string = 'test.dtx'): File => {
	const blob = new Blob([content], { type: 'text/plain' });
	return new File([blob], fileName);
};

const utf16le = (text: string): number[] =>
	[...text].flatMap((char) => {
		const code = char.charCodeAt(0);
		return [code & 0xff, code >> 8];
	});

const utf16be = (text: string): number[] =>
	[...text].flatMap((char) => {
		const code = char.charCodeAt(0);
		return [code >> 8, code & 0xff];
	});

const createMockArrayBuffer = (content: string): ArrayBuffer => {
	const encoder = new TextEncoder();
	return encoder.encode(content).buffer;
};

const mockValidationCallback: ContentValidationCallback = (content: string) => {
	return content.includes('#TITLE:') || content.includes('#BPM:');
};

describe('encoding-utils', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	describe('decodeFileWithEncodingDetection', () => {
		it('should decode file with first valid encoding', async () => {
			const testContent = '#TITLE: Test Song\n#BPM: 120';
			const mockFile = createMockFile(testContent);

			// Mock File.arrayBuffer()
			vi.spyOn(mockFile, 'arrayBuffer').mockResolvedValue(createMockArrayBuffer(testContent));

			// Mock TextDecoder to return valid content for UTF-8
			mockTextDecoder.mockImplementation(() => ({
				decode: vi.fn().mockReturnValue(testContent)
			}));

			const result = await decodeFileWithEncodingDetection(
				mockFile,
				mockValidationCallback,
				['utf-8', 'shift-jis'],
				'utf-8'
			);

			expect(result.content).toBe(testContent);
			expect(result.encoding).toBe('utf-8');
			expect(mockTextDecoder).toHaveBeenCalledWith('utf-8');
		});

		it('should try multiple encodings until finding valid one', async () => {
			const testContent = '#TITLE: Test Song';
			const mockFile = createMockFile(testContent);

			vi.spyOn(mockFile, 'arrayBuffer').mockResolvedValue(createMockArrayBuffer(testContent));

			// Mock TextDecoder to fail for first encoding but succeed for second
			mockTextDecoder.mockImplementation((encoding: string) => ({
				decode: vi.fn().mockImplementation(() => {
					if (encoding === 'utf-8') {
						return 'invalid content without markers';
					}
					if (encoding === 'shift-jis') {
						return testContent;
					}
					return 'other content';
				})
			}));

			const result = await decodeFileWithEncodingDetection(
				mockFile,
				mockValidationCallback,
				['utf-8', 'shift-jis'],
				'utf-8'
			);

			expect(result.content).toBe(testContent);
			expect(result.encoding).toBe('shift-jis');
		});

		it('should use fallback encoding when all encodings fail validation', async () => {
			const fallbackContent = '#TITLE: Fallback Song';
			const mockFile = createMockFile('invalid content');

			vi.spyOn(mockFile, 'arrayBuffer').mockResolvedValue(
				createMockArrayBuffer('invalid content')
			);

			let callCount = 0;
			mockTextDecoder.mockImplementation((encoding: string) => ({
				decode: vi.fn().mockImplementation(() => {
					callCount++;
					if (encoding === 'utf-8' && callCount > 2) {
						// Fallback call
						return fallbackContent;
					}
					return 'invalid content without markers';
				})
			}));

			const result = await decodeFileWithEncodingDetection(
				mockFile,
				mockValidationCallback,
				['shift-jis', 'utf-16le'],
				'utf-8'
			);

			expect(result.content).toBe(fallbackContent);
			expect(result.encoding).toBe('utf-8');
		});

		it('should reject content with excessive null bytes', async () => {
			const contentWithNulls = '#TITLE: Test\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0';
			const goodContent = '#TITLE: Good Song';
			const mockFile = createMockFile('test');

			vi.spyOn(mockFile, 'arrayBuffer').mockResolvedValue(createMockArrayBuffer('test'));

			mockTextDecoder.mockImplementation((encoding: string) => ({
				decode: vi.fn().mockImplementation(() => {
					if (encoding === 'utf-8') {
						return contentWithNulls; // Has too many null bytes
					}
					if (encoding === 'shift-jis') {
						return goodContent; // Clean content
					}
					return 'other';
				})
			}));

			const result = await decodeFileWithEncodingDetection(
				mockFile,
				mockValidationCallback,
				['utf-8', 'shift-jis'],
				'utf-8'
			);

			expect(result.content).toBe(goodContent);
			expect(result.encoding).toBe('shift-jis');
		});

		it('should handle TextDecoder errors gracefully', async () => {
			const testContent = '#TITLE: Test Song';
			const mockFile = createMockFile(testContent);

			vi.spyOn(mockFile, 'arrayBuffer').mockResolvedValue(createMockArrayBuffer(testContent));

			mockTextDecoder.mockImplementation((encoding: string) => ({
				decode: vi.fn().mockImplementation(() => {
					if (encoding === 'invalid-encoding') {
						throw new Error('Unsupported encoding');
					}
					return testContent;
				})
			}));

			const result = await decodeFileWithEncodingDetection(
				mockFile,
				mockValidationCallback,
				['invalid-encoding', 'utf-8'],
				'utf-8'
			);

			expect(result.content).toBe(testContent);
			expect(result.encoding).toBe('utf-8');
		});

		it('should use default encodings when none provided', async () => {
			const testContent = '#BPM: 120';
			const mockFile = createMockFile(testContent);

			vi.spyOn(mockFile, 'arrayBuffer').mockResolvedValue(createMockArrayBuffer(testContent));

			mockTextDecoder.mockImplementation(() => ({
				decode: vi.fn().mockReturnValue(testContent)
			}));

			const result = await decodeFileWithEncodingDetection(mockFile, mockValidationCallback);

			expect(result.content).toBe(testContent);
			expect(mockTextDecoder).toHaveBeenCalledWith('utf-8'); // Should try UTF-8 first by default
		});

		it('should use custom fallback encoding', async () => {
			const fallbackContent = '#TITLE: Shift-JIS Song';
			const mockFile = createMockFile('test');

			vi.spyOn(mockFile, 'arrayBuffer').mockResolvedValue(createMockArrayBuffer('test'));

			let callCount = 0;
			mockTextDecoder.mockImplementation((encoding: string) => ({
				decode: vi.fn().mockImplementation(() => {
					callCount++;
					// First call is utf-8 (in encodings array) - return invalid content
					if (callCount === 1 && encoding === 'utf-8') {
						return 'invalid content';
					}
					// Second call is shift-jis (fallback) - return valid content
					if (callCount === 2 && encoding === 'shift-jis') {
						return fallbackContent;
					}
					return 'invalid content';
				})
			}));

			const result = await decodeFileWithEncodingDetection(
				mockFile,
				mockValidationCallback,
				['utf-8'],
				'shift-jis'
			);

			expect(result.content).toBe(fallbackContent);
			expect(result.encoding).toBe('shift-jis');
		});

		it('should work with different validation callbacks', async () => {
			const xmlContent = '<?xml version="1.0"?><root></root>';
			const customValidation: ContentValidationCallback = (content) => {
				return content.includes('<?xml') || content.includes('<root>');
			};

			const mockFile = createMockFile(xmlContent);
			vi.spyOn(mockFile, 'arrayBuffer').mockResolvedValue(createMockArrayBuffer(xmlContent));

			mockTextDecoder.mockImplementation(() => ({
				decode: vi.fn().mockReturnValue(xmlContent)
			}));

			const result = await decodeFileWithEncodingDetection(
				mockFile,
				customValidation,
				['utf-8'],
				'utf-8'
			);

			expect(result.content).toBe(xmlContent);
			expect(result.encoding).toBe('utf-8');
		});

		it('should handle empty file content', async () => {
			const emptyContent = '';
			const mockFile = createMockFile(emptyContent);

			vi.spyOn(mockFile, 'arrayBuffer').mockResolvedValue(new ArrayBuffer(0));

			mockTextDecoder.mockImplementation(() => ({
				decode: vi.fn().mockReturnValue(emptyContent)
			}));

			// Validation that accepts empty content
			const emptyValidation: ContentValidationCallback = (content) => content === '';

			const result = await decodeFileWithEncodingDetection(
				mockFile,
				emptyValidation,
				['utf-8'],
				'utf-8'
			);

			expect(result.content).toBe(emptyContent);
			expect(result.encoding).toBe('utf-8');
		});

		it('should handle binary content appropriately', async () => {
			const binaryContent = '\xFF\xFE\x00\x01\x02\x03'; // Binary data
			const textContent = '#TITLE: Text Song';
			const mockFile = createMockFile('binary');

			vi.spyOn(mockFile, 'arrayBuffer').mockResolvedValue(createMockArrayBuffer('binary'));

			mockTextDecoder.mockImplementation((encoding: string) => ({
				decode: vi.fn().mockImplementation(() => {
					if (encoding === 'utf-16le') {
						return binaryContent; // Contains null bytes, should be rejected
					}
					if (encoding === 'utf-8') {
						return textContent; // Clean text content
					}
					return 'other';
				})
			}));

			const result = await decodeFileWithEncodingDetection(
				mockFile,
				mockValidationCallback,
				['utf-16le', 'utf-8'],
				'utf-8'
			);

			expect(result.content).toBe(textContent);
			expect(result.encoding).toBe('utf-8');
		});

		it('should handle file reading errors', async () => {
			const mockFile = createMockFile('test');

			// Mock arrayBuffer to throw an error
			vi.spyOn(mockFile, 'arrayBuffer').mockRejectedValue(new Error('File read error'));

			await expect(
				decodeFileWithEncodingDetection(
					mockFile,
					mockValidationCallback,
					['utf-8'],
					'utf-8'
				)
			).rejects.toThrow('File read error');
		});
	});

	describe('decodeFileWithEncodingDetectionLegacy', () => {
		it('should return just the content string (not an object)', async () => {
			const testContent = '#TITLE: Test Song\n#BPM: 120';
			const mockFile = createMockFile(testContent);

			vi.spyOn(mockFile, 'arrayBuffer').mockResolvedValue(createMockArrayBuffer(testContent));

			mockTextDecoder.mockImplementation(() => ({
				decode: vi.fn().mockReturnValue(testContent)
			}));

			const result = await decodeFileWithEncodingDetectionLegacy(
				mockFile,
				mockValidationCallback,
				['utf-8'],
				'utf-8'
			);

			expect(typeof result).toBe('string');
			expect(result).toBe(testContent);
		});

		it('should use default encodings when none provided', async () => {
			const testContent = '#BPM: 120';
			const mockFile = createMockFile(testContent);

			vi.spyOn(mockFile, 'arrayBuffer').mockResolvedValue(createMockArrayBuffer(testContent));

			mockTextDecoder.mockImplementation(() => ({
				decode: vi.fn().mockReturnValue(testContent)
			}));

			const result = await decodeFileWithEncodingDetectionLegacy(
				mockFile,
				mockValidationCallback
			);

			expect(result).toBe(testContent);
			expect(mockTextDecoder).toHaveBeenCalledWith('utf-8');
		});

		it('should fall back and return content from fallback encoding', async () => {
			const fallbackContent = '#TITLE: Fallback';
			const mockFile = createMockFile('test');

			vi.spyOn(mockFile, 'arrayBuffer').mockResolvedValue(createMockArrayBuffer('test'));

			mockTextDecoder.mockImplementation((encoding: string) => ({
				decode: vi.fn().mockImplementation(() => {
					if (encoding === 'utf-8') return 'no match';
					if (encoding === 'shift-jis') return fallbackContent;
					return 'other encoding';
				})
			}));

			const result = await decodeFileWithEncodingDetectionLegacy(
				mockFile,
				(content) => content.includes('#TITLE:'),
				['utf-8'],
				'shift-jis'
			);

			expect(result).toBe(fallbackContent);
			expect(mockTextDecoder).toHaveBeenCalledWith('utf-8');
			expect(mockTextDecoder).toHaveBeenCalledWith('shift-jis');
		});
	});

	describe('decodeFileWithSpecificEncoding', () => {
		it('should decode file using the specified encoding', async () => {
			const testContent = 'Hello World';
			const mockFile = createMockFile(testContent);

			vi.spyOn(mockFile, 'arrayBuffer').mockResolvedValue(createMockArrayBuffer(testContent));

			mockTextDecoder.mockImplementation(() => ({
				decode: vi.fn().mockReturnValue(testContent)
			}));

			const result = await decodeFileWithSpecificEncoding(mockFile, 'utf-8');

			expect(result).toBe(testContent);
			expect(mockTextDecoder).toHaveBeenCalledWith('utf-8');
		});

		it('should use the specified encoding without trying alternatives', async () => {
			const content = 'Shift-JIS content';
			const mockFile = createMockFile(content);

			vi.spyOn(mockFile, 'arrayBuffer').mockResolvedValue(createMockArrayBuffer(content));

			mockTextDecoder.mockImplementation(() => ({
				decode: vi.fn().mockReturnValue(content)
			}));

			const result = await decodeFileWithSpecificEncoding(mockFile, 'shift-jis');

			expect(result).toBe(content);
			expect(mockTextDecoder).toHaveBeenCalledWith('shift-jis');
			expect(mockTextDecoder).toHaveBeenCalledTimes(1);
		});

		it('should propagate errors from arrayBuffer', async () => {
			const mockFile = createMockFile('test');

			vi.spyOn(mockFile, 'arrayBuffer').mockRejectedValue(new Error('Read error'));

			await expect(decodeFileWithSpecificEncoding(mockFile, 'utf-8')).rejects.toThrow(
				'Read error'
			);
		});
	});

	describe('ContentValidationCallback type', () => {
		it('should accept valid callback function', () => {
			const callback: ContentValidationCallback = (content: string) => {
				return content.includes('valid');
			};

			expect(callback('valid content')).toBe(true);
			expect(callback('test content')).toBe(false);
		});

		it('should work with DTX validation logic', () => {
			const dtxCallback: ContentValidationCallback = (content: string) => {
				return (
					content.includes('#TITLE') ||
					content.includes('#BPM') ||
					content.includes('#WAV')
				);
			};

			expect(dtxCallback('#TITLE: Song Name')).toBe(true);
			expect(dtxCallback('#BPM: 120')).toBe(true);
			expect(dtxCallback('#WAV01: audio.wav')).toBe(true);
			expect(dtxCallback('invalid content')).toBe(false);
		});

		it('should work with complex validation patterns', () => {
			const midiCallback: ContentValidationCallback = (content: string) => {
				// Check for MIDI file header patterns
				return content.includes('MThd') || content.includes('MTrk');
			};

			expect(midiCallback('MThd\x00\x00\x00\x06')).toBe(true);
			expect(midiCallback('MTrk\x00\x00\x00\x20')).toBe(true);
			expect(midiCallback('Not a MIDI file')).toBe(false);
		});
	});

	describe('decodeArrayBufferWithBomDetection', () => {
		// These tests exercise the real runtime TextDecoder behavior, so restore
		// the global mock to the platform implementation for this block.
		const originalDecoder = global.TextDecoder;
		beforeEach(() => {
			global.TextDecoder = RealTextDecoder;
		});
		afterEach(() => {
			global.TextDecoder = originalDecoder;
		});

		it('decodes UTF-8 without BOM as UTF-8', () => {
			const text = '#L1LABEL BASIC\n#L1FILE basic.dtx\n';
			const buffer = new TextEncoder().encode(text).buffer;
			expect(decodeArrayBufferWithBomDetection(buffer)).toBe(text);
		});

		it('decodes UTF-8 BOM and strips the BOM character', () => {
			const text = '#TITLE UTF8 BOM\n#L1LABEL BASIC\n';
			const bytes = new TextEncoder().encode(text);
			const buffer = new Uint8Array([0xef, 0xbb, 0xbf, ...bytes]).buffer;
			// Without BOM stripping, the first directive would start with \uFEFF
			// and fail to match `^#L` regex parsing.
			const decoded = decodeArrayBufferWithBomDetection(buffer);
			expect(decoded).toBe(text);
			expect(decoded.charCodeAt(0)).not.toBe(0xfeff);
		});

		it('rejects malformed UTF-8 bytes only when fatal decoding is requested', () => {
			// BOM + '#' + a continuation byte with no lead byte. The default
			// decode silently substitutes U+FFFD; the operator backfill must
			// not treat that as a readable set.def.
			const buffer = new Uint8Array([0xef, 0xbb, 0xbf, 0x23, 0x80]).buffer;
			expect(decodeArrayBufferWithBomDetection(buffer)).toContain('\uFFFD');
			expect(() => decodeArrayBufferWithBomDetection(buffer, { fatal: true })).toThrow();
		});

		it('rejects malformed BOM-marked UTF-16 only when fatal decoding is requested', () => {
			// BOM + a lone high surrogate with no low surrogate.
			const buffer = new Uint8Array([0xff, 0xfe, 0x00, 0xd8]).buffer;
			expect(decodeArrayBufferWithBomDetection(buffer)).not.toBe('');
			expect(() => decodeArrayBufferWithBomDetection(buffer, { fatal: true })).toThrow();
		});

		it('decodes UTF-16LE BOM and strips the BOM character', () => {
			const text = '#TITLE UTF16LE BOM\n#L1LABEL BASIC\n#L1FILE bas.dtx\n';
			const utf16Bytes = new Uint8Array(text.length * 2);
			for (let i = 0; i < text.length; i++) {
				const codeUnit = text.charCodeAt(i);
				utf16Bytes[i * 2] = codeUnit & 0xff;
				utf16Bytes[i * 2 + 1] = (codeUnit >> 8) & 0xff;
			}
			const buffer = new Uint8Array([0xff, 0xfe, ...utf16Bytes]).buffer;
			const decoded = decodeArrayBufferWithBomDetection(buffer);
			expect(decoded).toBe(text);
			expect(decoded.charCodeAt(0)).not.toBe(0xfeff);
		});

		it('decodes UTF-16BE BOM and strips the BOM character', () => {
			const text = '#TITLE UTF16BE BOM\n#L1LABEL BASIC\n#L1FILE bas.dtx\n';
			const utf16Bytes = new Uint8Array(text.length * 2);
			for (let i = 0; i < text.length; i++) {
				const codeUnit = text.charCodeAt(i);
				utf16Bytes[i * 2] = (codeUnit >> 8) & 0xff;
				utf16Bytes[i * 2 + 1] = codeUnit & 0xff;
			}
			const buffer = new Uint8Array([0xfe, 0xff, ...utf16Bytes]).buffer;
			const decoded = decodeArrayBufferWithBomDetection(buffer);
			expect(decoded).toBe(text);
			expect(decoded.charCodeAt(0)).not.toBe(0xfeff);
		});

		it.each([
			[
				'UTF-16LE',
				(i: number, codeUnit: number, bytes: Uint8Array) => {
					bytes[i * 2] = codeUnit & 0xff;
					bytes[i * 2 + 1] = (codeUnit >> 8) & 0xff;
				}
			],
			[
				'UTF-16BE',
				(i: number, codeUnit: number, bytes: Uint8Array) => {
					bytes[i * 2] = (codeUnit >> 8) & 0xff;
					bytes[i * 2 + 1] = codeUnit & 0xff;
				}
			]
		])('decodes BOM-less %s from the zero-byte parity', (_name, writeUnit) => {
			// The desktop decoder tries UTF-16 without a BOM, so such charts
			// reach R2 — decoding them as UTF-8 interleaves NULs and hides
			// every directive.
			const text = '#TITLE: Song\n#DLEVEL: 60\n';
			const utf16Bytes = new Uint8Array(text.length * 2);
			for (let i = 0; i < text.length; i++) {
				writeUnit(i, text.charCodeAt(i), utf16Bytes);
			}
			expect(decodeArrayBufferWithBomDetection(utf16Bytes.buffer)).toBe(text);
		});

		it.each([
			[
				'UTF-16LE',
				(i: number, codeUnit: number, bytes: Uint8Array) => {
					bytes[i * 2] = codeUnit & 0xff;
					bytes[i * 2 + 1] = (codeUnit >> 8) & 0xff;
				}
			],
			[
				'UTF-16BE',
				(i: number, codeUnit: number, bytes: Uint8Array) => {
					bytes[i * 2] = (codeUnit >> 8) & 0xff;
					bytes[i * 2 + 1] = codeUnit & 0xff;
				}
			]
		])('decodes BOM-less %s with sparse zero bytes (long CJK title)', (_name, writeUnit) => {
			const text = `#TITLE: ${'漢'.repeat(512)}\n#DLEVEL: 60\n`;
			const utf16Bytes = new Uint8Array(text.length * 2);
			for (let i = 0; i < text.length; i++) {
				writeUnit(i, text.charCodeAt(i), utf16Bytes);
			}
			expect(decodeArrayBufferWithBomDetection(utf16Bytes.buffer)).toBe(text);
		});

		it.each([
			[
				'UTF-16LE',
				(i: number, codeUnit: number, bytes: Uint8Array) => {
					bytes[i * 2] = codeUnit & 0xff;
					bytes[i * 2 + 1] = (codeUnit >> 8) & 0xff;
				}
			],
			[
				'UTF-16BE',
				(i: number, codeUnit: number, bytes: Uint8Array) => {
					bytes[i * 2] = (codeUnit >> 8) & 0xff;
					bytes[i * 2 + 1] = codeUnit & 0xff;
				}
			]
		])(
			'validates byte order when non-ASCII chars skew zero-byte parity (%s)',
			(_name, writeUnit) => {
				// U+4E00 ('一') has a 0x00 high byte, inverting the parity heuristic
				// over the first 512 pairs when repeated before #DLEVEL.
				const text = `#TITLE: ${'一'.repeat(512)}\n#DLEVEL: 60\n`;
				const utf16Bytes = new Uint8Array(text.length * 2);
				for (let i = 0; i < text.length; i++) {
					writeUnit(i, text.charCodeAt(i), utf16Bytes);
				}
				expect(decodeArrayBufferWithBomDetection(utf16Bytes.buffer)).toBe(text);
			}
		);

		it.each([
			[
				'UTF-16LE',
				(i: number, codeUnit: number, bytes: Uint8Array) => {
					bytes[i * 2] = codeUnit & 0xff;
					bytes[i * 2 + 1] = (codeUnit >> 8) & 0xff;
				}
			],
			[
				'UTF-16BE',
				(i: number, codeUnit: number, bytes: Uint8Array) => {
					bytes[i * 2] = (codeUnit >> 8) & 0xff;
					bytes[i * 2 + 1] = codeUnit & 0xff;
				}
			]
		])('decodes BOM-less %s when the probe cut splits a surrogate pair', (_name, writeUnit) => {
			// Reproduced from PR #365 review: the 2048-byte probe ends inside
			// the emoji at code-unit 1023, leaving a lone high surrogate that
			// decodes as U+FFFD — rejecting UTF-16 even though #TITLE: is in
			// the probe. CJK padding keeps the zero-byte density below the
			// parity threshold so the sniffing path runs.
			const text = `#TITLE: ${'漢'.repeat(1015)}🥁\n#DLEVEL: 60\n`;
			// The emoji's high surrogate must be the last unit inside the probe.
			expect(text.charCodeAt(1023)).toBe(0xd83e);
			const utf16Bytes = new Uint8Array(text.length * 2);
			for (let i = 0; i < text.length; i++) {
				writeUnit(i, text.charCodeAt(i), utf16Bytes);
			}
			expect(decodeArrayBufferWithBomDetection(utf16Bytes.buffer)).toBe(text);
		});

		it('accepts a legitimate U+FFFD character in valid UTF-16 probe bytes', () => {
			const text = `#TITLE: 漢\uFFFD\n#DLEVEL: 60\n`;
			const utf16Bytes = new Uint8Array(text.length * 2);
			for (let i = 0; i < text.length; i++) {
				const codeUnit = text.charCodeAt(i);
				utf16Bytes[i * 2] = codeUnit & 0xff;
				utf16Bytes[i * 2 + 1] = (codeUnit >> 8) & 0xff;
			}

			expect(decodeArrayBufferWithBomDetection(utf16Bytes.buffer)).toBe(text);
		});

		it('searches past the first probe when a long UTF-16 comment delays every directive', () => {
			// U+4E00 in LE bytes is 00 4E, so a long comment skews the zero-byte
			// parity toward BE. The first 2048 bytes contain no directive at all;
			// trusting parity there decodes the chart in the wrong byte order.
			const text = `;${'一'.repeat(1100)}\n#DLEVEL: 60\n`;
			const utf16Bytes = new Uint8Array(text.length * 2);
			for (let i = 0; i < text.length; i++) {
				const codeUnit = text.charCodeAt(i);
				utf16Bytes[i * 2] = codeUnit & 0xff;
				utf16Bytes[i * 2 + 1] = (codeUnit >> 8) & 0xff;
			}

			expect(decodeArrayBufferWithBomDetection(utf16Bytes.buffer)).toBe(text);
		});

		it('returns empty string for empty buffer', () => {
			expect(decodeArrayBufferWithBomDetection(new ArrayBuffer(0))).toBe('');
		});

		it('handles single-byte buffer without throwing (no BOM match)', () => {
			const buffer = new Uint8Array([0x41]).buffer; // "A"
			expect(decodeArrayBufferWithBomDetection(buffer)).toBe('A');
		});
	});
	describe('decodeChartText', () => {
		const originalDecoder = global.TextDecoder;
		beforeEach(() => {
			global.TextDecoder = RealTextDecoder;
		});
		afterEach(() => {
			global.TextDecoder = originalDecoder;
		});

		const bytesOf = (...values: number[]): ArrayBuffer => new Uint8Array(values).buffer;
		// Shift_JIS for "#TITLE: 日本" and "#L1FILE: 曲.dtx" (checked with Python's codec).
		const SHIFT_JIS_TITLE = bytesOf(
			0x23,
			0x54,
			0x49,
			0x54,
			0x4c,
			0x45,
			0x3a,
			0x20,
			0x93,
			0xfa,
			0x96,
			0x7b
		);
		const SHIFT_JIS_FILE = bytesOf(
			0x23,
			0x4c,
			0x31,
			0x46,
			0x49,
			0x4c,
			0x45,
			0x3a,
			0x20,
			0x8b,
			0xc8,
			0x2e,
			0x64,
			0x74,
			0x78
		);

		it('decodes UTF-8 with a BOM and strips the BOM character', () => {
			const bytes = new Uint8Array([
				0xef,
				0xbb,
				0xbf,
				...new TextEncoder().encode('#TITLE: 曲')
			]);
			expect(decodeChartText(bytes.buffer)).toBe('#TITLE: 曲');
		});

		it('decodes BOM-less UTF-8 Japanese text', () => {
			const buffer = new TextEncoder().encode('#L1FILE: 曲.dtx').buffer;
			expect(decodeChartText(buffer)).toBe('#L1FILE: 曲.dtx');
		});

		it('decodes UTF-16LE and UTF-16BE with a BOM', () => {
			const le = new Uint8Array([0xff, 0xfe, ...utf16le('#TITLE: Song')]);
			const be = new Uint8Array([0xfe, 0xff, ...utf16be('#TITLE: Song')]);

			expect(decodeChartText(le.buffer)).toBe('#TITLE: Song');
			expect(decodeChartText(be.buffer)).toBe('#TITLE: Song');
		});

		it('decodes BOM-less UTF-16LE with a Japanese file name', () => {
			const le = new Uint8Array([...utf16le('#TITLE: 曲\r\n#L1FILE: 曲.dtx\r\n')]);
			expect(decodeChartText(le.buffer)).toBe('#TITLE: 曲\r\n#L1FILE: 曲.dtx\r\n');
		});

		it('falls back to Shift_JIS when the bytes are not valid UTF-8', () => {
			expect(decodeChartText(SHIFT_JIS_TITLE)).toBe('#TITLE: 日本');
			expect(decodeChartText(SHIFT_JIS_FILE)).toBe('#L1FILE: 曲.dtx');
		});

		it('does not fall back to Shift_JIS when a UTF-8 BOM is malformed', () => {
			const malformed = bytesOf(0xef, 0xbb, 0xbf, 0x93, 0xfa);
			expect(decodeChartText(malformed)).toBeNull();
		});

		it('returns null when neither UTF-8 nor Shift_JIS can decode the bytes', () => {
			// 0x80 alone is not a Shift_JIS character boundary: strict decoding fails.
			expect(decodeChartText(bytesOf(0x41, 0x81))).toBeNull();
		});

		it('returns an empty string for an empty buffer', () => {
			expect(decodeChartText(new ArrayBuffer(0))).toBe('');
		});
	});
});
