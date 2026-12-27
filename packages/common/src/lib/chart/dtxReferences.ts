/**
 * Pure DTX header helpers shared by the browser chart model (`DTXFile`) and
 * the dtx-api song manifest. This module has no imports, so the Worker bundle
 * can use it without pulling in the chart classes or UI code.
 */

/**
 * One header line split the way DTXMania reads it: `#`, a command that ends at
 * the first `:` or whitespace, then a value. A `;` starts a comment, so the
 * value stops there and is trimmed, and the text after the `;` is returned as
 * `comment` (for a sound line, the label). A line without a leading `#` has an
 * empty command.
 */
export const parseDtxDirective = (
	line: string
): { command: string; value: string; comment: string } => {
	const match = /^\s*#([^\s:;]*)(?:\s*:|\s)?/.exec(line);
	if (!match) return { command: '', value: '', comment: '' };
	const rest = line.slice(match[0].length);
	const commentStart = rest.indexOf(';');
	const value = (commentStart === -1 ? rest : rest.slice(0, commentStart)).trim();
	const comment = commentStart === -1 ? '' : rest.slice(commentStart + 1).trim();
	return { command: match[1], value, comment };
};

/**
 * One note line's header, recognised the way `DTXFile.parseNotes` does: the
 * RAW line must start with `#` + a digit — leading whitespace means this is
 * not a note line — and carry a colon; the header before the colon is not
 * trimmed. Reader and writer share this one rule, so anything it does not
 * parse the writer leaves in place as "everything else".
 */
export const parseNoteLineHeader = (
	line: string
): { measure: number; laneID: string } | undefined => {
	if (!/^#\d+/.test(line)) return undefined;
	const colonIndex = line.indexOf(':');
	if (colonIndex === -1) return undefined;
	const header = line.slice(0, colonIndex);
	return { measure: parseInt(header.slice(1, 4)), laneID: header.slice(4, 6) };
};

/**
 * The reader's effective volume/pan for one sound id, plus the line a save
 * must rewrite. The VALUE is loaded from the FIRST line of the modern
 * spelling (`#VOLUME`/`#PAN`) when it parses, else the FIRST line of the
 * legacy spelling (`#WAVVOL`/`#WAVPAN`) when it parses, else `fallback`.
 * R32: the rewrite CARRIER is the FIRST modern occurrence whenever one
 * exists — whatever it currently holds (a valid value, an empty `#VOLUME01:`,
 * a bare `#VOLUME01`) — so filling it makes the effective value unambiguous
 * and leaves any legacy line untouched; the legacy spelling is the carrier
 * only when no modern line appears. `carrier` is null when neither spelling
 * appears. `id` is the two-character sound id (`01`, `A1`). Number parsing
 * is the reader's own (`parseInt`, no radix), so reader and writer cannot
 * diverge.
 */

/** A sound-control command carrying its two-character id: `#VOLUME01`, `#wavpanA1`. */
const SOUND_CONTROL_COMMAND = /^(?:VOLUME|PAN|WAVVOL|WAVPAN)[0-9A-Z]{2}$/;

export interface SoundControlLookup {
	/** The reader's effective volume/pan for one sound id (see
	 * {@link effectiveSoundControl}). */
	lookup: (
		id: string,
		modern: 'VOLUME' | 'PAN',
		legacy: 'WAVVOL' | 'WAVPAN',
		fallback: number
	) => { value: number; carrier: number | null };
}

/** Parses every line once and indexes, per exact uppercased sound-control
 * command, the FIRST occurrence's line index and parsed value (`parseInt`,
 * no radix; NaN → undefined). One pass replaces the O(lines) scan per
 * `effectiveSoundControl` call when a caller needs several ids.
 */
export const indexSoundControls = (lines: readonly string[]): SoundControlLookup => {
	const first = new Map<string, { index: number; value: number | undefined }>();
	for (let index = 0; index < lines.length; index++) {
		const { command, value } = parseDtxDirective(lines[index]);
		const name = command.toUpperCase();
		if (!SOUND_CONTROL_COMMAND.test(name) || first.has(name)) continue;
		const parsed = parseInt(value);
		first.set(name, { index, value: Number.isNaN(parsed) ? undefined : parsed });
	}
	return {
		lookup: (id, modern, legacy, fallback) => {
			const modernLine = first.get(`${modern}${id}`);
			const legacyLine = first.get(`${legacy}${id}`);
			// R32: the rewrite target is the first modern line whenever one exists;
			// the value still follows the reader's own rule (first modern when it
			// parses, else first legacy, else the fallback).
			const carrier = (modernLine ?? legacyLine)?.index ?? null;
			const value = modernLine?.value ?? legacyLine?.value ?? fallback;
			return { value, carrier };
		}
	};
};

/**
 * The reader's effective volume/pan for one sound id, plus the line a save
 * must rewrite. The VALUE is loaded from the FIRST line of the modern
 * spelling (`#VOLUME`/`#PAN`) when it parses, else the FIRST line of the
 * legacy spelling (`#WAVVOL`/`#WAVPAN`) when it parses, else `fallback`.
 * R32: the rewrite CARRIER is the FIRST modern occurrence whenever one
 * exists — whatever it currently holds (a valid value, an empty `#VOLUME01:`,
 * a bare `#VOLUME01`) — so filling it makes the effective value unambiguous
 * and leaves any legacy line untouched; the legacy spelling is the carrier
 * only when no modern line appears. `carrier` is null when neither spelling
 * appears. `id` is the two-character sound id (`01`, `A1`). Number parsing
 * is the reader's own (`parseInt`, no radix), so reader and writer cannot
 * diverge.
 */
export const effectiveSoundControl = (
	lines: readonly string[],
	id: string,
	modern: 'VOLUME' | 'PAN',
	legacy: 'WAVVOL' | 'WAVPAN',
	fallback: number
): { value: number; carrier: number | null } =>
	indexSoundControls(lines).lookup(id, modern, legacy, fallback);

/** The reader's DLEVEL rule: `parseInt` with no radix (so `0x1A` reads as
 * 26, the way the chart reader loads it), else 0. Shared by the reader and
 * the writer so an unedited line never gets normalized. */
export const parseDtxLevel = (raw: string): number => parseInt(raw) || 0;

/** Value of the first `#PATH_WAV` directive, trimmed, or undefined when absent. */
export const parseDtxPathWav = (lines: readonly string[]): string | undefined => {
	// The command must match exactly, so #PATH_WAV_EXTRA or #PATH_WAV2 cannot
	// shadow the real line.
	const pathWavLine = lines.find(
		(line) => parseDtxDirective(line).command.toUpperCase() === 'PATH_WAV'
	);
	return pathWavLine === undefined ? undefined : parseDtxDirective(pathWavLine).value;
};

/**
 * The `#PATH_WAV` directory when it stays inside the song folder, with `/`
 * separators and no `.` or empty segments. Absolute paths and `..` that
 * escape the folder return undefined, so WAV names resolve next to the chart.
 */
export const containedPathWavDirectory = (pathWav: string | undefined): string | undefined => {
	if (!pathWav) return undefined;
	const normalized = pathWav.replaceAll('\\', '/');
	if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return undefined;
	const segments: string[] = [];
	for (const segment of normalized.split('/')) {
		if (!segment || segment === '.') continue;
		if (segment === '..') {
			if (segments.length === 0) return undefined;
			segments.pop();
			continue;
		}
		segments.push(segment);
	}
	return segments.length > 0 ? segments.join('/') : undefined;
};

const WAV_COMMAND = /^WAV(?:[0-9A-Z]{2})?$/;
const IMAGE_OR_VIDEO_COMMAND = /^(?:BMP|AVI|VIDEO)(?:[0-9A-Z]{2})?$/;
/** BMPTEX with its two-character ID: a BGA texture image. */
const TEXTURE_IMAGE_COMMAND = /^BMPTEX[0-9A-Z]{2}$/;
/** RESULTIMAGE or RESULTMOVIE, with an optional rank suffix from `_SS` to `_E`. */
const RESULT_FILE_COMMAND = /^RESULT(?:IMAGE|MOVIE)(?:_(?:SS|S|A|B|C|D|E))?$/;
const HEADER_FILE_COMMANDS = new Set([
	'PREVIEW',
	'PREIMAGE',
	'PREMOVIE',
	'BACKGROUND',
	'BACKGROUND_GR',
	'WALL',
	'STAGEFILE'
]);
/** Leading `./` or `.\` segments, which name the same folder and add nothing to a directory. */
const LEADING_CURRENT_DIRECTORY = /^(?:\.[/\\])+/;
/** A value that starts at a root (`/x`, `\x`, `C:\x`) rather than inside the chart's folder. */
const ROOTED_PATH = /^(?:[/\\]|[a-zA-Z]:)/;

/**
 * Every value in a chart that names a file next to it: WAV samples (with a
 * contained `#PATH_WAV` applied), BMP and BMPTEXxx images, AVI/VIDEO clips,
 * PREMOVIE, the preview, jacket, background (BACKGROUND and BACKGROUND_GR),
 * wall and stage headers, and RESULTIMAGE/RESULTMOVIE with an optional rank
 * suffix. Values are returned as written, relative to the chart's folder. A WAV
 * value under `#PATH_WAV` loses its leading `./` segments before the directory
 * is joined; a rooted WAV value is returned as written. Empty values are
 * skipped, and the command match is case-insensitive and exact.
 */
export const parseDtxFileReferences = (lines: readonly string[]): string[] => {
	const wavDirectory = containedPathWavDirectory(parseDtxPathWav(lines));
	const references: string[] = [];
	for (const line of lines) {
		const { command, value } = parseDtxDirective(line);
		if (!value) continue;
		const name = command.toUpperCase();
		if (WAV_COMMAND.test(name)) {
			const relative = value.replace(LEADING_CURRENT_DIRECTORY, '');
			references.push(
				wavDirectory && !ROOTED_PATH.test(relative) ? `${wavDirectory}/${relative}` : value
			);
		} else if (
			IMAGE_OR_VIDEO_COMMAND.test(name) ||
			TEXTURE_IMAGE_COMMAND.test(name) ||
			RESULT_FILE_COMMAND.test(name) ||
			HEADER_FILE_COMMANDS.has(name)
		) {
			references.push(value);
		}
	}
	return references;
};
