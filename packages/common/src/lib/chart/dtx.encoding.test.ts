import { describe, it, expect } from 'vitest';
import { DTXFile } from './dtx';

// Real-detector coverage for the charset shortcut in parseWithEncodingDetection.
// dtx.test.ts cannot host this: it clobbers window.URL and mocks
// ./encoding-utils file-wide, which makes vi.importActual unreliable. Here the
// production decodeFileWithEncodingDetection (encoding order, validateContent,
// NUL-ratio check) runs for real.

const UTF8_CHART = '#TITLE:テスト\n#ARTIST: アーティスト\n#BPM: 120\n';

describe('DTXFile encoding detection (real detector)', () => {
	it('reads the File as UTF-8 text when its type declares charset=utf-8', async () => {
		const file = new File([UTF8_CHART], 'test.dtx', {
			type: 'text/plain;charset=utf-8'
		});
		const dtxFile = new DTXFile(file);

		await dtxFile.parse();

		expect(dtxFile.title).toBe('テスト');
		expect(dtxFile.artist).toBe('アーティスト');
		expect(dtxFile.detectedEncoding).toBeUndefined();
	});

	it('keeps shift-jis-first detection for the same bytes without a charset', async () => {
		const file = new File([UTF8_CHART], 'test.dtx', { type: 'text/plain' });
		const dtxFile = new DTXFile(file);

		await dtxFile.parse();

		// UTF-8 bytes decode as mojibake under shift-jis, which DTXFile tries
		// first — the pre-shortcut behavior the charset declaration bypasses.
		expect(dtxFile.detectedEncoding).toBe('shift-jis');
		expect(dtxFile.title).not.toBe('テスト');
	});
});
