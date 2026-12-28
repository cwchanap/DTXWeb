import { describe, it, expect } from 'vitest';
import { DTXFile } from './dtx';
import { encodeChartText, readChartText } from './encoding-utils';

// Real-decoder coverage for the shared chart reader and encoder. dtx.test.ts
// cannot host this: it clobbers window.URL and mocks ./encoding-utils
// file-wide, which would intercept the TextDecoder-based byte handling. Here
// the production reader/encoder run against real bytes.

const UTF8_CHART = '#TITLE:テスト\n#ARTIST: アーティスト\n#BPM: 120\n';

const withUtf8Bom = (text: string): ArrayBuffer => {
	const body = new TextEncoder().encode(text);
	const buffer = new ArrayBuffer(3 + body.byteLength);
	const bytes = new Uint8Array(buffer);
	bytes.set([0xef, 0xbb, 0xbf]);
	bytes.set(body, 3);
	return buffer;
};

/** `太鼓` in CP932. */
const TAIKO_BYTES = [0x91, 0xbe, 0x8c, 0xdb];

describe('readChartText', () => {
	it('reads a UTF-8 byte order mark and strips it', () => {
		const result = readChartText(withUtf8Bom(UTF8_CHART));

		expect(result.text).toBe(UTF8_CHART);
		expect(result.damaged).toBe(false);
	});

	it('reads UTF-8 without a byte order mark', () => {
		const result = readChartText(new TextEncoder().encode(UTF8_CHART).buffer);

		expect(result.text).toBe(UTF8_CHART);
		expect(result.damaged).toBe(false);
	});

	it('reads Shift-JIS bytes', () => {
		const bytes = new Uint8Array([...new TextEncoder().encode('#TITLE: '), ...TAIKO_BYTES]);

		const result = readChartText(bytes.buffer);

		expect(result.text).toBe('#TITLE: 太鼓');
		expect(result.damaged).toBe(false);
	});

	it('reports bytes no strict encoding can read and still opens them', () => {
		const bytes = new Uint8Array([
			...new TextEncoder().encode('#TITLE: x'),
			0x81,
			0x0c // invalid as UTF-8 and as strict Shift-JIS
		]);

		const result = readChartText(bytes.buffer);

		expect(result.damaged).toBe(true);
		expect(result.text).toContain('#TITLE: x');
	});
});

describe('damaged charts with a byte order mark', () => {
	it('keeps UTF-8 text readable around a damaged byte', () => {
		const bytes = new Uint8Array([
			0xef,
			0xbb,
			0xbf,
			...new TextEncoder().encode('#TITLE: 日本語\r\n#ARTIST: x'),
			0xff
		]);

		const result = readChartText(bytes.buffer);

		expect(result.damaged).toBe(true);
		expect(result.text).toContain('#TITLE: 日本語\r\n');
		expect(result.text.startsWith('#TITLE')).toBe(true);
	});

	it('keeps UTF-16LE text readable around a lone surrogate', () => {
		const text = '#TITLE: 日本語\r\n';
		const units = Array.from(text).flatMap((char) => {
			const code = char.charCodeAt(0);
			return [code & 0xff, code >> 8];
		});

		const result = readChartText(
			new Uint8Array([0xff, 0xfe, ...units, 0x00, 0xd8, 0x0a, 0x00]).buffer
		);

		expect(result.damaged).toBe(true);
		expect(result.text.startsWith(text)).toBe(true);
	});
});

describe('DTXFile through the chart reader', () => {
	it('reads a UTF-8 file without a byte order mark as UTF-8, not Shift-JIS', async () => {
		const file = new File([UTF8_CHART], 'test.dtx', { type: 'text/plain' });
		const dtxFile = new DTXFile(file);

		await dtxFile.parse();

		expect(dtxFile.title).toBe('テスト');
		expect(dtxFile.artist).toBe('アーティスト');
		expect(dtxFile.hasDamagedBytes).toBe(false);
	});

	it('reads a UTF-8 file with a byte order mark', async () => {
		const file = new File([withUtf8Bom(UTF8_CHART)], 'test.dtx');
		const dtxFile = new DTXFile(file);

		await dtxFile.parse();

		expect(dtxFile.title).toBe('テスト');
		expect(dtxFile.hasDamagedBytes).toBe(false);
	});

	it('reads a Shift-JIS file', async () => {
		const bytes = new Uint8Array([
			...new TextEncoder().encode('#TITLE: '),
			...TAIKO_BYTES,
			0x0d,
			0x0a
		]);
		const file = new File([bytes], 'test.dtx');
		const dtxFile = new DTXFile(file);

		await dtxFile.parse();

		expect(dtxFile.title).toBe('太鼓');
		expect(dtxFile.hasDamagedBytes).toBe(false);
	});

	it('reports damaged bytes on the parsed file', async () => {
		const bytes = new Uint8Array([...new TextEncoder().encode('#TITLE: x\r\n'), 0x81, 0x0c]);
		const file = new File([bytes], 'test.dtx');
		const dtxFile = new DTXFile(file);

		await dtxFile.parse();

		expect(dtxFile.hasDamagedBytes).toBe(true);
		expect(dtxFile.title).toBe('x');
	});

	it('keeps the first header of a damaged byte-order-marked chart', async () => {
		// The tolerant fallback must not leave the BOM in the text, or the
		// exact-command parser misses the chart's first directive line.
		const bytes = new Uint8Array([
			0xef,
			0xbb,
			0xbf,
			...new TextEncoder().encode('#TITLE: 太鼓'),
			0x0d,
			0x0a,
			0x81,
			0x0c
		]);
		const dtxFile = new DTXFile(new File([bytes], 'test.dtx'));

		await dtxFile.parse();

		expect(dtxFile.hasDamagedBytes).toBe(true);
		expect(dtxFile.title).toBe('太鼓');
	});

	it('never reports damaged bytes for a string source', async () => {
		const dtxFile = new DTXFile(UTF8_CHART);

		await dtxFile.parse();

		expect(dtxFile.hasDamagedBytes).toBe(false);
		expect(dtxFile.title).toBe('テスト');
	});
});

describe('encodeChartText', () => {
	const decodeSjis = (value: string | Uint8Array) =>
		new TextDecoder('shift-jis').decode(value as Uint8Array);

	it('encodes Japanese text as Shift-JIS bytes that round-trip through the decoder', () => {
		const text = '#TITLE: 太鼓の達人 ｶﾀｶﾅ ①\\path\r\n#ARTIST: テスト';
		const encoded = encodeChartText(text);

		expect(encoded).toBeInstanceOf(Uint8Array);
		expect(decodeSjis(encoded)).toBe(text);
	});

	it('produces the exact CP932 bytes for kanji', () => {
		expect(Array.from(encodeChartText('太鼓') as Uint8Array)).toEqual(TAIKO_BYTES);
	});

	it('keeps plain ASCII as bytes', () => {
		expect(Array.from(encodeChartText('#TITLE: x') as Uint8Array)).toEqual([
			...new TextEncoder().encode('#TITLE: x')
		]);
	});

	it('ignores a leading BOM character when encoding', () => {
		const encoded = encodeChartText('\uFEFF#TITLE: x');
		expect(decodeSjis(encoded)).toBe('#TITLE: x');
	});

	it('falls back to UTF-8 with a BOM when a character is not representable', () => {
		expect(encodeChartText('#TITLE: 🥁')).toBe('\uFEFF#TITLE: 🥁');
	});

	it('falls back to UTF-8 with a BOM when the Shift-JIS bytes read back differently', () => {
		// ﾂｱ encodes to the same bytes as the UTF-8 text `±`, so a strict
		// read-back returns different text — the chart must keep its
		// characters and is written as UTF-8 with a BOM instead.
		expect(encodeChartText('ﾂｱ')).toBe('\uFEFFﾂｱ');
	});

	it('keeps an empty chart zero-byte', () => {
		expect(encodeChartText('')).toBe('');
	});
});
