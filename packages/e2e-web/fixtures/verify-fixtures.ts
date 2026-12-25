// Verify the generated MIDI fixtures are valid
import { readFileSync } from 'fs';
import { DTXFile } from '@dtx/common';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface MidiFileInfo {
	filename: string;
	size: number;
	isValid: boolean;
	format?: number;
	trackCount?: number;
	ticksPerQuarter?: number;
	error?: string;
}

function readUint16BE(buffer: Uint8Array, offset: number): number {
	return (buffer[offset] << 8) | buffer[offset + 1];
}

function readUint32BE(buffer: Uint8Array, offset: number): number {
	return (
		(buffer[offset] << 24) |
		(buffer[offset + 1] << 16) |
		(buffer[offset + 2] << 8) |
		buffer[offset + 3]
	);
}

function verifyMidiFile(filepath: string): MidiFileInfo {
	const filename = path.basename(filepath);

	try {
		const buffer = readFileSync(filepath);
		const data = new Uint8Array(buffer);

		// Check minimum size for MIDI header
		if (data.length < 14) {
			return {
				filename,
				size: data.length,
				isValid: false,
				error: 'File too small for MIDI header'
			};
		}

		// Check MIDI header signature
		const headerSig = String.fromCharCode(data[0], data[1], data[2], data[3]);
		if (headerSig !== 'MThd') {
			return {
				filename,
				size: data.length,
				isValid: false,
				error: `Invalid header signature: ${headerSig}`
			};
		}

		// Read header information
		const headerLength = readUint32BE(data, 4);
		const format = readUint16BE(data, 8);
		const trackCount = readUint16BE(data, 10);
		const ticksPerQuarter = readUint16BE(data, 12);

		if (headerLength !== 6) {
			return {
				filename,
				size: data.length,
				isValid: false,
				error: `Invalid header length: ${headerLength}`
			};
		}

		// Verify track chunks exist
		let offset = 14;
		let actualTrackCount = 0;

		while (offset < data.length) {
			if (offset + 8 > data.length) {
				break;
			}

			const trackSig = String.fromCharCode(
				data[offset],
				data[offset + 1],
				data[offset + 2],
				data[offset + 3]
			);
			if (trackSig !== 'MTrk') {
				break;
			}

			const trackLength = readUint32BE(data, offset + 4);
			if (offset + 8 + trackLength > data.length) {
				return {
					filename,
					size: data.length,
					isValid: false,
					error: `Truncated MTrk chunk at offset ${offset}: expected ${trackLength} bytes`
				};
			}
			offset += 8 + trackLength;
			actualTrackCount++;
		}

		if (actualTrackCount !== trackCount) {
			return {
				filename,
				size: data.length,
				isValid: false,
				error: `Track count mismatch: expected ${trackCount}, found ${actualTrackCount}`
			};
		}

		return {
			filename,
			size: data.length,
			isValid: true,
			format,
			trackCount,
			ticksPerQuarter
		};
	} catch (error) {
		return {
			filename,
			size: 0,
			isValid: false,
			error: error instanceof Error ? error.message : 'Unknown error'
		};
	}
}

// Verify generated DTX chart fixtures. Unlike the MIDI files these are
// checked-in bytes with a required encoding: shift-jis.dtx must be Shift-JIS
// bytes (strict UTF-8 must fail on them) and the other two strict UTF-8.
interface DtxFileInfo {
	filename: string;
	size: number;
	isValid: boolean;
	detail?: string;
	isShiftJis?: boolean;
	isUtf8?: boolean;
}

function verifyDtxFile(
	filepath: string,
	options: { encoding: 'shift-jis' | 'utf-8'; title: string }
): DtxFileInfo {
	const filename = path.basename(filepath);
	try {
		const bytes = new Uint8Array(readFileSync(filepath));
		const detail = `title "${options.title}"`;
		if (options.encoding === 'utf-8') {
			const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
			return {
				filename,
				size: bytes.length,
				isValid: text.includes(`#TITLE:${options.title}`),
				detail,
				isUtf8: true
			};
		}
		// Shift-JIS proof: strict UTF-8 must reject the bytes, then Shift-JIS
		// must decode the expected title. ロストワード is not ASCII, so a
		// UTF-8-encoded file would decode as strict UTF-8 and fail the first
		// check instead.
		let utf8Rejected = false;
		try {
			new TextDecoder('utf-8', { fatal: true }).decode(bytes);
		} catch {
			utf8Rejected = true;
		}
		const text = new TextDecoder('shift-jis', { fatal: true }).decode(bytes);
		return {
			filename,
			size: bytes.length,
			isValid: utf8Rejected && text.includes(`#TITLE:${options.title}`),
			detail,
			isShiftJis: true
		};
	} catch (error) {
		return {
			filename,
			size: 0,
			isValid: false,
			detail: error instanceof Error ? error.message : 'Unknown error'
		};
	}
}

// I9: the bar-length line must be a real channel-02 directive (#NNN02), not
// the malformed `#002` it replaced — assert the READER's parsed map so the
// round-trip checks cannot pass against a fixture without bar lengths.
const verifyMeasureLengths = (filepath: string, expected: [number, number][]): void => {
	const bytes = new Uint8Array(readFileSync(filepath));
	const text = new TextDecoder('shift-jis').decode(bytes);
	const dtx = new DTXFile(text);
	dtx.parseFromText(text);
	const parsed = [...dtx.parseMeasureLengths().entries()].sort((a, b) => a[0] - b[0]);
	const want = expected.sort((a, b) => a[0] - b[0]);
	if (JSON.stringify(parsed) !== JSON.stringify(want)) {
		throw new Error(
			`${path.basename(filepath)}: measure lengths ${JSON.stringify(parsed)} != ${JSON.stringify(want)}`
		);
	}
	console.log(`   ✅ Measure lengths parsed: ${JSON.stringify(parsed)}`);
};

verifyMeasureLengths(path.join(__dirname, 'shift-jis.dtx'), [[2, 2]]);

const dtxFixtures: DtxFileInfo[] = [
	verifyDtxFile(path.join(__dirname, 'shift-jis.dtx'), {
		encoding: 'shift-jis',
		title: 'ロストワード'
	}),
	verifyDtxFile(path.join(__dirname, 'utf8-japanese.dtx'), {
		encoding: 'utf-8',
		title: 'もうひとつの譜面'
	}),
	verifyDtxFile(path.join(__dirname, 'preview-capitals.dtx'), {
		encoding: 'utf-8',
		title: 'Capital Sounds'
	})
];

console.log('🔍 Verifying DTX fixtures...\n');

dtxFixtures.forEach((fixture) => {
	console.log(`📄 ${fixture.filename}:`);
	console.log(`   Size: ${fixture.size} bytes`);
	console.log(`   Encoding: ${fixture.isShiftJis ? 'Shift-JIS' : 'UTF-8'}`);

	if (fixture.isValid) {
		console.log('   ✅ Valid DTX fixture');
	} else {
		console.log('   ❌ Invalid DTX fixture');
		console.log(`   Error: ${fixture.detail}`);
	}
	console.log('');
});

const validDtxCount = dtxFixtures.filter((fixture) => fixture.isValid).length;
console.log(`📊 Summary: ${validDtxCount}/${dtxFixtures.length} fixtures are valid DTX files\n`);

if (validDtxCount !== dtxFixtures.length) {
	process.exit(1);
}

// Verify all MIDI fixtures
const fixtures: MidiFileInfo[] = [
	verifyMidiFile(path.join(__dirname, 'test-sample.mid')),
	verifyMidiFile(path.join(__dirname, 'empty-sample.mid')),
	verifyMidiFile(path.join(__dirname, 'multi-track-sample.mid')),
	verifyMidiFile(path.join(__dirname, 'drum-off-grid.mid')),
	verifyMidiFile(path.join(__dirname, 'drum-convert.mid'))
];

console.log('🔍 Verifying MIDI fixtures...\n');

fixtures.forEach((fixture) => {
	console.log(`📄 ${fixture.filename}:`);
	console.log(`   Size: ${fixture.size} bytes`);

	if (fixture.isValid) {
		console.log('   ✅ Valid MIDI file');
		console.log(`   Format: ${fixture.format}`);
		console.log(`   Tracks: ${fixture.trackCount}`);
		console.log(`   Ticks per quarter: ${fixture.ticksPerQuarter}`);
	} else {
		console.log('   ❌ Invalid MIDI file');
		console.log(`   Error: ${fixture.error}`);
	}
	console.log('');
});

// Summary
const validCount = fixtures.filter((f) => f.isValid).length;
const totalCount = fixtures.length;

console.log(`📊 Summary: ${validCount}/${totalCount} fixtures are valid MIDI files`);

if (validCount === totalCount) {
	console.log('🎯 All fixtures verified successfully!');
	process.exit(0);
} else {
	console.log('⚠️  Some fixtures have issues');
	process.exit(1);
}
