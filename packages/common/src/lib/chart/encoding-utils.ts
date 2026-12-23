/**
 * Type definition for content validation callback
 * Returns true if the content appears to be valid for the specific file type
 */
export type ContentValidationCallback = (content: string) => boolean;

/**
 * Detects and decodes file content with automatic encoding detection
 * @param file - The file to decode
 * @param encodings - List of encodings to try in order (optional)
 * @param validateContent - Callback function to validate if content is valid for the file type
 * @param fallbackEncoding - Encoding to use as fallback if detection fails (default: 'utf-8')
 * @returns Object with decoded content and detected encoding
 */
export async function decodeFileWithEncodingDetection(
	file: File,
	validateContent: ContentValidationCallback,
	encodings: string[] = ['utf-8', 'shift-jis', 'utf-16le', 'utf-16be'],
	fallbackEncoding: string = 'utf-8'
): Promise<{ content: string; encoding: string }> {
	const arrayBuffer = await file.arrayBuffer();

	for (const encoding of encodings) {
		try {
			const decoder = new TextDecoder(encoding);
			const content = decoder.decode(arrayBuffer);

			// Use the provided validation callback to check if content is valid
			if (validateContent(content)) {
				// Additional check: ensure no excessive null bytes (which would indicate wrong encoding)
				const nullByteRatio = (content.match(/\0/g) || []).length / content.length;
				if (nullByteRatio < 0.1) {
					return { content, encoding };
				}
			}
		} catch (error) {
			// Continue to next encoding if this one fails
			continue;
		}
	}

	// Fallback to specified encoding if nothing else works
	const decoder = new TextDecoder(fallbackEncoding);
	const content = decoder.decode(arrayBuffer);
	return { content, encoding: fallbackEncoding };
}

/**
 * Backward compatibility function that returns just the content string
 * @param file - The file to decode
 * @param validateContent - Callback function to validate if content is valid for the file type
 * @param encodings - List of encodings to try in order (optional)
 * @param fallbackEncoding - Encoding to use as fallback if detection fails (default: 'utf-8')
 * @returns Decoded file content as string
 */
export async function decodeFileWithEncodingDetectionLegacy(
	file: File,
	validateContent: ContentValidationCallback,
	encodings: string[] = ['utf-8', 'shift-jis', 'utf-16le', 'utf-16be'],
	fallbackEncoding: string = 'utf-8'
): Promise<string> {
	const result = await decodeFileWithEncodingDetection(
		file,
		validateContent,
		encodings,
		fallbackEncoding
	);
	return result.content;
}

/**
 * Detects BOM (UTF-16LE, UTF-16BE or UTF-8) in an ArrayBuffer and decodes
 * accordingly, stripping the BOM character from the result. When no BOM is
 * present, UTF-16 is still detected from the zero-byte parity of the first
 * pairs — the desktop decoder tries UTF-16LE/BE without a BOM, so BOM-less
 * UTF-16 charts reach R2 — and anything else falls back to UTF-8.
 *
 * Used for raw byte sources (e.g. `R2Object.arrayBuffer()`) where the default
 * `text()` path always decodes as UTF-8 and would either garble UTF-16LE
 * content or leave a BOM character on the first directive. set.def files in
 * this app are routinely written as UTF-16LE with BOM
 * (see `write_utf16le_with_bom` in `packages/dtx-desktop/src-tauri/src/songs.rs`).
 *
 * @param buffer - Raw bytes (typically from `R2Object.arrayBuffer()`)
 * @param options.fatal - Reject malformed bytes instead of substituting
 *   U+FFFD. Operator tools that must not reinterpret a broken file (for
 *   example the one-time set.def backfill) pass `fatal: true`.
 * @returns Decoded string with BOM character stripped if present
 */
export function decodeArrayBufferWithBomDetection(
	buffer: ArrayBuffer,
	options: { fatal?: boolean } = {}
): string {
	const uint8 = new Uint8Array(buffer);
	if (uint8.length === 0) return '';
	const decoderOptions = options.fatal ? { fatal: true } : undefined;
	let text: string;
	if (uint8[0] === 0xff && uint8[1] === 0xfe) {
		// UTF-16LE BOM
		text = new TextDecoder('utf-16le', decoderOptions).decode(buffer);
	} else if (uint8[0] === 0xfe && uint8[1] === 0xff) {
		// UTF-16BE BOM — the desktop uploader's decode_bom recognizes it
		// too, so a BOM'd UTF-16BE chart can be a cataloged row's source.
		text = new TextDecoder('utf-16be', decoderOptions).decode(buffer);
	} else if (uint8[0] === 0xef && uint8[1] === 0xbb && uint8[2] === 0xbf) {
		// UTF-8 BOM
		text = new TextDecoder('utf-8', decoderOptions).decode(buffer);
	} else {
		// No BOM — but the desktop decoder also tries UTF-16LE/BE without
		// a byte-order mark (DTX_DECODING_PRIORITY in
		// packages/dtx-desktop/src-tauri/src/songs.rs), so a BOM-less
		// UTF-16 chart can be a cataloged row's source. Such a file
		// decodes as NUL-interleaved garbage under UTF-8: ASCII-heavy
		// chart text is zero in every second byte (odd offsets for LE,
		// even for BE). Detect that zero-byte parity over the first
		// pairs; anything else defaults to UTF-8 (matching Workers'
		// default text() behavior).
		let evenZeros = 0;
		let oddZeros = 0;
		const pairs = Math.min(uint8.length >> 1, 512);
		for (let i = 0; i < pairs; i++) {
			if (uint8[i * 2] === 0) evenZeros++;
			if (uint8[i * 2 + 1] === 0) oddZeros++;
		}
		let encoding: 'utf-8' | 'utf-16le' | 'utf-16be' = 'utf-8';
		const directiveRegex =
			/^\s*#(?:TITLE|ARTIST|BPM|DLEVEL|COMMENT|WAV|BMP|PREVIEW|L\d+(?:LABEL|FILE|FONT))/im;
		const initialProbeEnd = Math.min(uint8.length & ~1, 2048);
		const maxProbeEnd = Math.min(uint8.length & ~1, 16 * 1024);
		const isValidUtf16Probe = (
			candidate: 'utf-16le' | 'utf-16be',
			probeEnd = initialProbeEnd
		): boolean => {
			if (probeEnd < 2) return false;
			// The even-byte cut can still split a surrogate pair: a non-BMP
			// char (emoji, CJK ext-B) straddling probeEnd leaves a lone
			// high surrogate that fatal decoding rejects even when the probe
			// holds a valid directive. Drop the half pair before sniffing.
			let end = probeEnd;
			const lastUnit =
				candidate === 'utf-16le'
					? uint8[end - 2] | (uint8[end - 1] << 8)
					: (uint8[end - 2] << 8) | uint8[end - 1];
			if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) end -= 2;
			let decoded: string;
			try {
				// Fatal decoding rejects malformed bytes without confusing a real
				// U+FFFD in the chart (a valid scalar value) for a decode failure.
				decoded = new TextDecoder(candidate, { fatal: true }).decode(
					uint8.subarray(0, end)
				);
			} catch {
				return false;
			}
			return !decoded.includes('\u0000') && directiveRegex.test(decoded);
		};
		const chooseUtf16 = (
			preferred: 'utf-16le' | 'utf-16be',
			other: 'utf-16le' | 'utf-16be'
		): 'utf-16le' | 'utf-16be' | undefined => {
			if (isValidUtf16Probe(preferred)) return preferred;
			if (isValidUtf16Probe(other)) return other;
			if (maxProbeEnd > initialProbeEnd) {
				if (isValidUtf16Probe(preferred, maxProbeEnd)) return preferred;
				if (isValidUtf16Probe(other, maxProbeEnd)) return other;
			}
			return undefined;
		};
		if (oddZeros > evenZeros && oddZeros * 4 > pairs) {
			encoding = chooseUtf16('utf-16le', 'utf-16be') ?? 'utf-16le';
		} else if (evenZeros > oddZeros && evenZeros * 4 > pairs) {
			encoding = chooseUtf16('utf-16be', 'utf-16le') ?? 'utf-16be';
		} else if (uint8.length >= 2) {
			// Sparse-zero UTF-16 (e.g. #TITLE: followed by hundreds of CJK chars)
			// fails the zero-byte density test; sniff valid directives in both
			// UTF-16 byte orders before falling back to UTF-8.
			encoding = chooseUtf16('utf-16le', 'utf-16be') ?? 'utf-8';
		}
		text = new TextDecoder(encoding, decoderOptions).decode(buffer);
	}
	// Strip BOM character if it survived decoding
	if (text.charCodeAt(0) === 0xfeff) {
		text = text.slice(1);
	}
	return text;
}

/** Byte-order-mark lengths the reader recognizes, checked at offset 0. */
const bomLength = (uint8: Uint8Array): number => {
	if (uint8[0] === 0xef && uint8[1] === 0xbb && uint8[2] === 0xbf) return 3;
	if ((uint8[0] === 0xff && uint8[1] === 0xfe) || (uint8[0] === 0xfe && uint8[1] === 0xff))
		return 2;
	return 0;
};

/**
 * The single chart reader every `.dtx` source goes through: byte order mark
 * first, then strict UTF-8/UTF-16, then strict Shift-JIS (all via
 * {@link decodeChartText}). Damaged bytes that no strict encoding can read
 * fall back to a tolerant Shift-JIS decode so the chart still opens, and
 * `damaged` reports that case — writing the chart back would destroy the
 * bytes it could not read.
 */
export function readChartText(buffer: ArrayBuffer): { text: string; damaged: boolean } {
	const strict = decodeChartText(buffer);
	if (strict !== null) return { text: strict, damaged: false };
	// A damaged chart keeps its byte order mark out of the text: decoding it
	// as Shift-JIS would prepend mojibake to the first directive line and the
	// exact-command parser would lose the chart's first header.
	const uint8 = new Uint8Array(buffer);
	const skip = bomLength(uint8);
	const body = skip ? uint8.subarray(skip) : uint8;
	return { text: new TextDecoder('shift-jis').decode(body), damaged: true };
}

/**
 * Shift-JIS byte sequences keyed by character, built once by decoding every
 * valid byte sequence with the platform's own Shift-JIS decoder. Browsers can
 * decode Shift-JIS but not encode it, and this avoids a dependency. Where a
 * character has several byte sequences the first (lowest) one wins; lead
 * bytes ED and EE are skipped so the web Encoding Standard's form is picked
 * for the ~370 characters with two valid forms (e.g. 髙, ⅰ).
 */
let shiftJisEncodeMap: Map<string, number[]> | null = null;

const getShiftJisEncodeMap = (): Map<string, number[]> => {
	if (shiftJisEncodeMap) return shiftJisEncodeMap;

	const decoder = new TextDecoder('shift-jis');
	const map = new Map<string, number[]>();
	const add = (bytes: number[]) => {
		const chars = Array.from(decoder.decode(new Uint8Array(bytes)));
		if (chars.length !== 1 || chars[0] === '\uFFFD' || map.has(chars[0])) {
			return;
		}
		map.set(chars[0], bytes);
	};

	for (let byte = 0x00; byte <= 0x7f; byte++) add([byte]);
	for (let byte = 0xa1; byte <= 0xdf; byte++) add([byte]);
	for (let lead = 0x81; lead <= 0xfc; lead++) {
		if ((lead > 0x9f && lead < 0xe0) || lead === 0xed || lead === 0xee) continue;
		for (let trail = 0x40; trail <= 0xfc; trail++) {
			if (trail === 0x7f) continue;
			add([lead, trail]);
		}
	}

	shiftJisEncodeMap = map;
	return map;
};

/**
 * Encode chart text for writing (ZIP entry, desktop Save, MIDI to DTX).
 * Text is written as Shift-JIS bytes; characters Shift-JIS cannot represent
 * fall back to UTF-8 with a BOM rather than being silently replaced. The
 * Shift-JIS output is read back through the shared reader first: a few short
 * Shift-JIS texts are also valid UTF-8 (`ﾂｱ` has the same bytes as `±`), and
 * such text is written as UTF-8 with a BOM so it reads back unchanged.
 * Empty charts stay zero-byte.
 */
export function encodeChartText(content: string): string | Uint8Array {
	if (content.length === 0) {
		return content;
	}

	const text = content.startsWith('\uFEFF') ? content.slice(1) : content;
	const encodeMap = getShiftJisEncodeMap();
	const bytes: number[] = [];
	for (const char of text) {
		const encoded = encodeMap.get(char);
		if (!encoded) {
			return `\uFEFF${text}`;
		}
		bytes.push(...encoded);
	}

	const shiftJisBytes = new Uint8Array(bytes);
	const readBack = readChartText(shiftJisBytes.buffer);
	return readBack.text === text ? shiftJisBytes : `\uFEFF${text}`;
}

/**
 * Decodes chart or SET.def bytes for server-side matching. A byte-order mark
 * is authoritative: malformed bytes after one return null rather than being
 * reinterpreted. Without a mark, strict UTF-16/UTF-8 detection runs first
 * (see {@link decodeArrayBufferWithBomDetection}), and Shift_JIS is the last
 * resort, since many DTX charts are Shift_JIS. Returns null when no encoding
 * decodes the bytes strictly.
 */
export function decodeChartText(buffer: ArrayBuffer): string | null {
	const uint8 = new Uint8Array(buffer);
	const hasBom =
		(uint8[0] === 0xff && uint8[1] === 0xfe) ||
		(uint8[0] === 0xfe && uint8[1] === 0xff) ||
		(uint8[0] === 0xef && uint8[1] === 0xbb && uint8[2] === 0xbf);
	try {
		return decodeArrayBufferWithBomDetection(buffer, { fatal: true });
	} catch {
		if (hasBom) return null;
	}
	try {
		return new TextDecoder('shift_jis', { fatal: true }).decode(buffer);
	} catch {
		return null;
	}
}
