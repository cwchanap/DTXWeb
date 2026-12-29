// TypeScript script to create the DTX chart fixtures as BYTES.
//
// A Shift-JIS fixture cannot be written as committed text: git stores UTF-8,
// so the file must be generated. Browsers (and Bun) cannot TextEncoder-encode
// Shift-JIS, so the chart text goes through the shared chart encoder
// `encodeChartText` from @dtx/common — the same encoder the lossless writer
// uses — and the resulting bytes are committed as-is.
//
// Generated fixtures:
//   shift-jis.dtx       Shift-JIS chart: Japanese title, comments, DTXC_*
//                       settings, images, bar length, BPM change, a labelled
//                       and panned sound under #PATH_WAV, and one note.
//   utf8-japanese.dtx   A DIFFERENT Japanese title in strict UTF-8 (no BOM),
//                       so the double-import check proves the second chart
//                       landed and cannot pass against the first one.
//   preview-capitals.dtx Chart whose sound name uses capital letters for the
//                       public preview page's lowercase lookup check.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeChartText } from '@dtx/common';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SHIFT_JIS_TITLE = 'ロストワード';
// Deliberately different from the Shift-JIS fixture's title: the import
// check asserts each import lands its own title, so a second import that
// silently kept the first chart cannot pass.
const UTF8_TITLE = 'もうひとつの譜面';

// The import/export fixture: everything the writer must keep byte-identical
// when nothing was edited (comments, DTXC_* settings, images, bar lengths,
// #BPMxx definitions, line endings and the final newline), plus a note at
// measure 0 in the SN lane so an edit has something to move.
const shiftJisLines = [
	'#TITLE:' + SHIFT_JIS_TITLE,
	'#ARTIST:テストアーティスト',
	'#BPM:120',
	'#DLEVEL:70',
	'#COMMENT:これはE2E用の譜面です',
	'#PREIMAGE: preview.png',
	'#BACKGROUND: backdrop.png',
	'#STAGEFILE: stage.png',
	'#DTXC_LATE: 0',
	'#DTXC_GAP: 89',
	'#PATH_WAV: #PATH_WAV',
	'#WAV01: kick.wav ; Kick Drum',
	'#PAN01: -50',
	'#00202: 2',
	'#BPMAA: 150',
	'#00008: 00AA',
	'#00012: 0001',
	''
];

const utf8Lines = [
	'#TITLE:' + UTF8_TITLE,
	'#ARTIST:テストアーティスト',
	'#BPM:120',
	'#DLEVEL:70',
	''
];

// The sound name mixes cases on purpose: the web reader lowercases the
// lookup path, so the preview page must request `kickdrum.wav`, never the
// authored spelling.
const previewCapitalsLines = [
	'#TITLE:Capital Sounds',
	'#BPM:120',
	'#DLEVEL:70',
	'#WAV01: KickDrum.WAV',
	'#00012: 0001',
	''
];

const toText = (lines: string[]): string => lines.join('\r\n');

writeFileSync(
	path.join(__dirname, 'shift-jis.dtx'),
	encodeChartText(toText(shiftJisLines)) as Uint8Array
);
writeFileSync(
	path.join(__dirname, 'utf8-japanese.dtx'),
	new TextEncoder().encode(toText(utf8Lines))
);
writeFileSync(
	path.join(__dirname, 'preview-capitals.dtx'),
	new TextEncoder().encode(toText(previewCapitalsLines))
);

console.log('✅ Generated shift-jis.dtx, utf8-japanese.dtx, preview-capitals.dtx');
