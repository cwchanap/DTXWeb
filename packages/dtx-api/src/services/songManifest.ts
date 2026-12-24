/**
 * Pure song manifest for the cloud Drive ZIP publisher. Given the recursive
 * listing of a song folder, the song's catalog rows and an injected byte
 * reader, it decides which files go into the archive, checks every
 * reference a chart or SET.def makes, matches the charts to the catalog the
 * way the desktop catalogs them, and fingerprints the result. It never talks
 * to Drive or D1.
 */
import {
	decodeChartText,
	listSetDefFileReferences,
	normalizeSetDefFileName,
	parseDtxFileReferences,
	parseSetDefDocumentLevels
} from '@dtx/common/encoding';
import { sanitizeFilename } from '../lib/sanitizeFilename';
import type { DriveOpResult } from '../auth/driveToken';
import type { DriveTreeEntry } from './driveBackup';

const GOOGLE_NATIVE_PREFIX = 'application/vnd.google-apps.';
/** Hidden or system names that Windows and macOS create beside real files. */
const SYSTEM_FILE_NAMES = new Set(['desktop.ini', 'thumbs.db', '__macosx']);

/** Mirrors the native VALID_DTX_FILE_EXTENSIONS (packages/dtx-desktop/src-tauri/src/songs.rs). */
export const SONG_MANIFEST_EXTENSIONS: readonly string[] = [
	'.dtx',
	'.def',
	'.wav',
	'.mp3',
	'.ogg',
	'.flac',
	'.m4a',
	'.aac',
	'.xa',
	'.png',
	'.jpg',
	'.jpeg',
	'.gif',
	'.bmp',
	'.tiff',
	'.tga'
];
/** Included only when a chart references them. */
export const REFERENCED_VIDEO_EXTENSIONS: readonly string[] = [
	'.avi',
	'.mp4',
	'.m4v',
	'.mpg',
	'.mpeg',
	'.wmv',
	'.webm'
];

const MiB = 1024 * 1024;
export const MAX_SONG_MANIFEST_FILES = 2000;
export const MAX_SONG_MANIFEST_BYTES = 1024 * MiB;
/** Per SET.def or chart read in the Worker. */
export const MAX_CHART_TEXT_BYTES = 5 * MiB;
/** Total of every SET.def and chart read for one manifest. */
export const MAX_CHART_TEXT_TOTAL_BYTES = 32 * MiB;

export type SongManifestErrorCode =
	| 'UNSAFE_PATH'
	| 'DUPLICATE_PATH'
	| 'TOO_MANY_FILES'
	| 'SOURCE_TOO_LARGE'
	| 'CHART_TEXT_TOO_LARGE'
	| 'CHART_ENCODING_UNSUPPORTED'
	| 'INVALID_REFERENCE'
	| 'NO_CHART_FILES'
	| 'CATALOG_MISMATCH';

export type SongManifestFile = {
	driveFileId: string;
	/** Archive path: segments joined with `/`, original names kept. */
	path: string;
	size: number;
	md5: string;
	version: string;
};

export type SongManifest = {
	/** Sorted by path. */
	files: SongManifestFile[];
	/** SHA-256 hex over the sorted path, file ID, version, MD5 and size of each file. */
	fingerprint: string;
};

/** Safe relative paths only: control characters removed, all of them kept. */
export type SongManifestFailure = {
	kind: 'failed';
	code: SongManifestErrorCode;
	paths: string[];
};

export type SongManifestDriveFailure = Exclude<DriveOpResult<unknown>, { kind: 'ok' }>;

export type SongManifestResult =
	{ kind: 'ok'; manifest: SongManifest } | SongManifestFailure | SongManifestDriveFailure;

/** One dtx_files row of the song. `r2Key` is null for Drive-only charts. */
export type CatalogChartRow = {
	level: number;
	label: string;
	r2Key: string | null;
};

export type SongManifestInput = {
	/** The full recursive listing of the song folder. */
	entries: readonly DriveTreeEntry[];
	catalog: readonly CatalogChartRow[];
	/** Bytes of one file. Called only for SET.def and the charts it names. */
	readBytes: (entry: DriveTreeEntry) => Promise<DriveOpResult<ArrayBuffer>>;
};

type SourceFile = DriveTreeEntry & { size: number; md5: string; version: string };

type TextRead = { kind: 'text'; text: string };
type ReadOutcome = TextRead | SongManifestFailure | SongManifestDriveFailure;

const extensionOf = (name: string): string => {
	const dot = name.lastIndexOf('.');
	return dot > 0 ? name.slice(dot).toLowerCase() : '';
};

const hasExtension = (name: string, extensions: readonly string[]): boolean =>
	extensions.includes(extensionOf(name));

const joinPath = (segments: readonly string[]): string => segments.join('/');

const basenameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

const safeDisplay = (value: string): string => value.replace(/\p{Cc}/gu, '');

/** Case and Unicode-normalization key used for collisions and name matching. */
const foldKey = (value: string): string => value.normalize('NFC').toLowerCase();

const failed = (
	code: SongManifestErrorCode,
	paths: readonly string[] = []
): SongManifestFailure => ({
	kind: 'failed',
	code,
	paths: [...new Set(paths.map(safeDisplay))].sort()
});

/** Folders and shortcuts are Google-native types, and so are Docs and Sheets: none has bytes to archive. */
const isBinaryFile = (entry: DriveTreeEntry): entry is SourceFile =>
	!entry.mimeType.startsWith(GOOGLE_NATIVE_PREFIX) &&
	entry.size !== null &&
	entry.md5 !== null &&
	entry.version !== null;

const isHidden = (segments: readonly string[]): boolean =>
	segments.some(
		(segment) => segment.startsWith('.') || SYSTEM_FILE_NAMES.has(segment.toLowerCase())
	);

const isSafePath = (segments: readonly string[]): boolean =>
	segments.every(
		(segment) =>
			segment.trim() !== '' &&
			segment !== '.' &&
			segment !== '..' &&
			!/[\\/]/.test(segment) &&
			!/\p{Cc}/u.test(segment)
	) && !/^[a-zA-Z]:/.test(segments[0] ?? '');

/** Folded keys of a file's parent folders: `a/b/c.wav` gives `a` and `a/b`. */
const parentFolderKeys = (segments: readonly string[]): string[] =>
	segments.slice(0, -1).map((_, index) => foldKey(joinPath(segments.slice(0, index + 1))));

/**
 * Checks a set of files that will be archived: unsafe names, collisions (exact,
 * case-folded, or a file that is a parent folder of another file), then the two
 * limits. Returns null when the set is acceptable.
 */
const checkArchiveSet = (files: readonly SourceFile[]): SongManifestFailure | null => {
	const unsafe = files.filter((file) => !isSafePath(file.path));
	if (unsafe.length > 0)
		return failed(
			'UNSAFE_PATH',
			unsafe.map((file) => joinPath(file.path))
		);

	const byKey = new Map<string, SourceFile[]>();
	for (const file of files) {
		const key = foldKey(joinPath(file.path));
		byKey.set(key, [...(byKey.get(key) ?? []), file]);
	}
	const duplicates = [...byKey.values()].filter((group) => group.length > 1).flat();
	// Drive lets a file and a folder share a name, but an archive cannot hold both:
	// a file clashes with any file at one of its parent folder paths.
	const clashes = files.flatMap((file) => {
		const parentFiles = parentFolderKeys(file.path).flatMap((key) => byKey.get(key) ?? []);
		return parentFiles.length > 0 ? [file, ...parentFiles] : [];
	});
	const conflicting = [...duplicates, ...clashes];
	if (conflicting.length > 0) {
		return failed(
			'DUPLICATE_PATH',
			conflicting.map((file) => joinPath(file.path))
		);
	}

	if (files.length > MAX_SONG_MANIFEST_FILES) return failed('TOO_MANY_FILES');
	const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
	if (totalBytes > MAX_SONG_MANIFEST_BYTES) return failed('SOURCE_TOO_LARGE');
	return null;
};

/**
 * Splits one reference into segments under `base`. Backslashes and leading
 * `./` are normalized first. Rooted or drive-letter paths, empty segments,
 * `.`/`..` and control characters are not references at all.
 */
const parseReference = (value: string, base: readonly string[]): string[] | null => {
	const normalized = normalizeSetDefFileName(value);
	if (/^[a-zA-Z]:/.test(normalized)) return null;
	const parts = normalized.split('/');
	if (
		parts.some((part) => part === '' || part === '.' || part === '..' || /\p{Cc}/u.test(part))
	) {
		return null;
	}
	return [...base, ...parts];
};

const displayReference = (base: readonly string[], value: string): string =>
	safeDisplay(joinPath([...base, normalizeSetDefFileName(value)]));

/**
 * Exact path first, then the single file whose NFC, case-folded path matches.
 * Two or more matches are ambiguous and resolve to nothing.
 */
const resolveFile = (
	files: readonly SourceFile[],
	segments: readonly string[]
): SourceFile | null => {
	const wanted = joinPath(segments);
	const exact = files.filter((file) => joinPath(file.path) === wanted);
	if (exact.length === 1) return exact[0];
	if (exact.length > 1) return null;
	const key = foldKey(wanted);
	const folded = files.filter((file) => foldKey(joinPath(file.path)) === key);
	return folded.length === 1 ? folded[0] : null;
};

/**
 * The desktop's number for a #DLEVEL value (parse_number): the leading run of
 * digits, `.`, `+` and `-`, parsed as a float. Null when that run does not parse.
 */
const parseDesktopNumber = (value: string): number | null => {
	const leading = /^[0-9.+-]*/.exec(value.trimStart())?.[0] ?? '';
	if (leading === '') return null;
	const parsed = Number(leading);
	return Number.isNaN(parsed) ? null : parsed;
};

/**
 * The chart's #DLEVEL as the desktop reads it: the first directive whose value
 * parses. Null when no value parses, and a zero level is not catalogued.
 */
const chartLevel = (lines: readonly string[]): number | null => {
	for (const line of lines) {
		const trimmed = line.trimStart();
		if (!/^#DLEVEL(?:[:\s]|$)/i.test(trimmed)) continue;
		// The directive's one separator (`:` or whitespace) is skipped; the rest is the value.
		const level = parseDesktopNumber(trimmed.slice('#DLEVEL'.length + 1));
		if (level !== null) return level;
	}
	return null;
};

/**
 * The label the desktop gives a chart when SET.def gives none: the file's stem
 * with its ASCII letters capitalized. Other characters are unchanged.
 */
const fallbackLabelOf = (name: string): string =>
	name
		.slice(0, -'.dtx'.length)
		.replace(/[a-z]+/g, (run) => run.toUpperCase())
		.trim();

/** SET.def labels by folded file name, from the folded view the desktop uses. */
const setDefLabelsByFile = (setDefText: string): Map<string, string[]> => {
	const labels = new Map<string, string[]>();
	for (const level of parseSetDefDocumentLevels(setDefText)) {
		const key = foldKey(normalizeSetDefFileName(level.fileName));
		labels.set(key, [...(labels.get(key) ?? []), level.label.trim()]);
	}
	return labels;
};

/** A chart the desktop catalogs: a top-level .dtx with a nonzero #DLEVEL. */
type ExpectedChart = {
	path: string;
	/** Folded sanitized file name, which a keyed row stores. */
	key: string;
	level: number;
	/** The labels the desktop can give this chart: its SET.def label, then the fallback. */
	labels: ReadonlySet<string>;
};

/** One dtx_files row. `name` is the stored file name, null for a Drive-only row. */
type CatalogMatch = {
	level: number;
	label: string;
	name: string | null;
};

const hasReplacementCharacter = (label: string): boolean => label.includes('\uFFFD');

const chartMatchesRow = (chart: ExpectedChart, row: CatalogMatch): boolean => {
	if (row.level !== chart.level) return false;
	if (row.name === null)
		return !hasReplacementCharacter(row.label) && chart.labels.has(row.label);
	if (foldKey(row.name) !== chart.key) return false;
	// A label garbled by the native decoder is not evidence; the file name is.
	return hasReplacementCharacter(row.label) || chart.labels.has(row.label);
};

const fingerprintOf = async (files: readonly SongManifestFile[]): Promise<string> => {
	const rows = files.map((file) => [
		file.path,
		file.driveFileId,
		file.version,
		file.md5,
		file.size
	]);
	const digest = await crypto.subtle.digest(
		'SHA-256',
		new TextEncoder().encode(JSON.stringify(rows))
	);
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
};

const compareByPath = (a: { path: string }, b: { path: string }): number =>
	a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

/**
 * Builds the archive manifest for one song folder. Steps: candidate files
 * (binary, not hidden), the allowlist, unsafe names and collisions, the two
 * limits, SET.def when there is one, every #LnFILE value, every top-level
 * chart and every chart reference (all missing or unsupported ones reported
 * together), the archive limits again, the catalog match in both directions,
 * then the fingerprint. Chart and SET.def bytes are read one at a time, each
 * under 5 MiB and 32 MiB in total.
 */
export const buildSongManifest = async ({
	entries,
	catalog,
	readBytes
}: SongManifestInput): Promise<SongManifestResult> => {
	const binaries = entries.filter(isBinaryFile);
	// Unsafe names are rejected even under a hidden name: `..` is traversal,
	// not a hidden folder to skip.
	const allowlisted = binaries.filter((file) =>
		hasExtension(file.name, SONG_MANIFEST_EXTENSIONS)
	);
	const unsafe = allowlisted.filter((file) => !isSafePath(file.path));
	if (unsafe.length > 0)
		return failed(
			'UNSAFE_PATH',
			unsafe.map((file) => joinPath(file.path))
		);

	const candidates = binaries.filter((entry) => !isHidden(entry.path));
	const allowed = candidates.filter((file) => hasExtension(file.name, SONG_MANIFEST_EXTENSIONS));
	const earlyFailure = checkArchiveSet(allowed);
	if (earlyFailure) return earlyFailure;

	let textBytes = 0;
	const readText = async (file: SourceFile): Promise<ReadOutcome> => {
		if (
			file.size > MAX_CHART_TEXT_BYTES ||
			textBytes + file.size > MAX_CHART_TEXT_TOTAL_BYTES
		) {
			return failed('CHART_TEXT_TOO_LARGE', [joinPath(file.path)]);
		}
		textBytes += file.size;
		const read = await readBytes(file);
		if (read.kind !== 'ok') return read;
		const text = decodeChartText(read.value);
		if (text === null) return failed('CHART_ENCODING_UNSUPPORTED', [joinPath(file.path)]);
		return { kind: 'text', text };
	};

	// SET.def is optional. Without one, every chart takes its fallback label.
	let setDefText = '';
	const setDef = allowed.find(
		(file) => file.path.length === 1 && file.name.toLowerCase() === 'set.def'
	);
	if (setDef) {
		const setDefRead = await readText(setDef);
		if (setDefRead.kind !== 'text') return setDefRead;
		setDefText = setDefRead.text;
	}

	const charts = new Map<string, { file: SourceFile; text: string }>();
	const loadChart = async (
		file: SourceFile
	): Promise<SongManifestFailure | SongManifestDriveFailure | null> => {
		if (charts.has(file.id)) return null;
		const read = await readText(file);
		if (read.kind !== 'text') return read;
		charts.set(file.id, { file, text: read.text });
		return null;
	};

	const referencedFiles = new Map<string, SourceFile>();
	const invalidReferences = new Set<string>();

	for (const reference of listSetDefFileReferences(setDefText)) {
		const segments = parseReference(reference.fileName, []);
		const target = segments ? resolveFile(candidates, segments) : null;
		if (!target || !hasExtension(target.name, ['.dtx'])) {
			invalidReferences.add(displayReference([], reference.fileName));
			continue;
		}
		const failure = await loadChart(target);
		if (failure) return failure;
	}

	// Every top-level chart is read, whether SET.def lists it or not: the desktop
	// catalogs each one with a nonzero #DLEVEL, and its sounds and videos belong
	// in the archive.
	const topLevelCharts = allowed.filter(
		(file) => file.path.length === 1 && hasExtension(file.name, ['.dtx'])
	);
	for (const chart of topLevelCharts) {
		const failure = await loadChart(chart);
		if (failure) return failure;
	}

	const allowedReferenceExtensions = [
		...SONG_MANIFEST_EXTENSIONS,
		...REFERENCED_VIDEO_EXTENSIONS
	];
	for (const { file: chart, text } of charts.values()) {
		const chartDirectory = chart.path.slice(0, -1);
		for (const value of parseDtxFileReferences(text.split(/\r?\n/))) {
			const segments = parseReference(value, chartDirectory);
			const target = segments ? resolveFile(candidates, segments) : null;
			if (!target || !hasExtension(target.name, allowedReferenceExtensions)) {
				invalidReferences.add(displayReference(chartDirectory, value));
				continue;
			}
			referencedFiles.set(target.id, target);
		}
	}

	if (invalidReferences.size > 0) return failed('INVALID_REFERENCE', [...invalidReferences]);
	// A song needs at least one chart. A folder with none is not a song, whatever the catalog says.
	if (charts.size === 0) return failed('NO_CHART_FILES', []);

	const included = new Map<string, SourceFile>();
	for (const file of [...allowed, ...referencedFiles.values()]) included.set(file.id, file);
	const includedFiles = [...included.values()];
	const archiveFailure = checkArchiveSet(includedFiles);
	if (archiveFailure) return archiveFailure;

	// Catalog match, as the desktop catalogs: every top-level chart with a nonzero
	// #DLEVEL needs exactly one row, and every row exactly one chart.
	const labelsByFile = setDefLabelsByFile(setDefText);
	const expectedCharts: ExpectedChart[] = [];
	for (const chart of topLevelCharts) {
		const text = charts.get(chart.id)?.text ?? '';
		const level = chartLevel(text.split(/\r?\n/));
		if (level === null || level === 0) continue;
		expectedCharts.push({
			path: chart.name,
			key: foldKey(sanitizeFilename(chart.name)),
			level,
			labels: new Set([
				...(labelsByFile.get(foldKey(chart.name)) ?? []),
				fallbackLabelOf(chart.name)
			])
		});
	}
	const rows: CatalogMatch[] = catalog.map((row) => ({
		level: row.level,
		label: row.label.trim(),
		name: row.r2Key === null ? null : basenameOf(row.r2Key)
	}));
	const unmatchedCharts = expectedCharts.filter(
		(chart) => rows.filter((row) => chartMatchesRow(chart, row)).length !== 1
	);
	const unmatchedRows = rows.filter(
		(row) => expectedCharts.filter((chart) => chartMatchesRow(chart, row)).length !== 1
	);
	if (unmatchedCharts.length > 0 || unmatchedRows.length > 0) {
		return failed('CATALOG_MISMATCH', [
			...unmatchedCharts.map((chart) => chart.path),
			...unmatchedRows.flatMap((row) => (row.name === null ? [] : [row.name]))
		]);
	}

	const files: SongManifestFile[] = includedFiles
		.map((file) => ({
			driveFileId: file.id,
			path: joinPath(file.path),
			size: file.size,
			md5: file.md5,
			version: file.version
		}))
		.sort(compareByPath);
	return { kind: 'ok', manifest: { files, fingerprint: await fingerprintOf(files) } };
};
