import {
	decodeArrayBufferWithBomDetection,
	parseSetDefDocumentLevels,
	normalizeSetDefFileName,
	normalizeLevel
} from '@dtx/common/encoding';
import type { WorkerLogger } from '../lib/workerLogger';
import type { R2Bucket } from '@cloudflare/workers-types';
import {
	FULL_TRACK_AUDIO_EXTENSIONS,
	isPreviewKey,
	isPreviewMp3Key,
	isTopLevelNamedR2Key,
	isTopLevelR2Key,
	listAllR2Objects,
	listR2ObjectPages,
	r2FileName,
	selectTopLevelFullTrackObject,
	toPublicR2Url,
	type R2ObjectMeta
} from '../lib/r2Files';
import { isCanonicalBgmDerivativeKey } from './bgmM4a';

export type R2FileEntry = {
	key: string;
	size: number;
	uploaded: string;
};

export type CatalogDtxFileInput = {
	label: string;
	level: number;
};

/**
 * Catalog chart file with the fileUrl/fileSizeBytes coupling invariant
 * expressed in the type: both fields are either set (R2 object present)
 * or null (R2 object missing). fileEncoding is always set because the
 * parser treats absence as SHIFT_JIS.
 */
export type CatalogChartFilePresent = CatalogDtxFileInput & {
	fileUrl: string;
	fileSizeBytes: number;
	fileEncoding: 'SHIFT_JIS';
};

export type CatalogChartFileMissing = CatalogDtxFileInput & {
	fileUrl: null;
	fileSizeBytes: null;
	fileEncoding: 'SHIFT_JIS';
};

export type CatalogChartFile = CatalogChartFilePresent | CatalogChartFileMissing;

export type CatalogFileDiscovery = {
	previewUrl: string | null;
	downloadUrl: string | null;
	charts: CatalogChartFile[];
	/**
	 * False when the caller passed an empty `dtxFiles` array (URL-only
	 * discovery), meaning `charts` is empty because chart matching was
	 * intentionally skipped — not because no .dtx files exist in R2.
	 * Chart resolvers check this flag to detect stale URL-only cache
	 * entries and trigger a full re-discovery on demand.
	 */
	chartsPopulated: boolean;
};

export type CatalogDiscoveryOptions = {
	simfileId: number;
	dtxFiles: CatalogDtxFileInput[];
	publicBaseUrl: string;
};

/**
 * Maximum number of concurrent R2 list calls when batch-enriching
 * hasUploadedFiles for a list of simfiles. Matches the cap used in the
 * dtx-web REST endpoint (MAX_CONCURRENT_R2_CHECKS = 4).
 */
const MAX_CONCURRENT_R2_LIST = 4;

/**
 * Only the chart header is probed for #DLEVEL, so same-label pairing
 * downloads the head of each candidate instead of the whole body —
 * preview-only resolutions otherwise pay full chart downloads for
 * rows they never serve. A #DLEVEL beyond the window leaves the ref
 * unprobed, which the claim loop already tolerates.
 */
const CHART_LEVEL_PROBE_BYTES = 16 * 1024;

/**
 * The ambiguous root stem-claim reads deeper than the pairing window —
 * a #DLEVEL behind a long #WAV/comment header is still a valid rating —
 * but stays bounded: uploads allow 50 MiB per file and batches run four
 * deep, so an unbounded read could buffer hundreds of MiB into one
 * isolate. A miss past this window reports unprobed, not unrated.
 */
const CHART_LEVEL_DEEP_PROBE_BYTES = 1024 * 1024;

/**
 * Workers isolates commonly serve many requests. Cache definitive header
 * probes across those requests, keyed by the object's listing identity so an
 * overwrite cannot reuse a stale rating. Undefined results are not cached:
 * they include transient R2 failures as well as truncated probe windows.
 * The small FIFO bound keeps a large bucket corpus from growing isolate memory.
 */
const MAX_SHARED_CHART_LEVEL_PROBES = 512;
const sharedChartLevelProbeValues = new Map<string, number | null>();

type SetDefFileRef = {
	file: string;
	/**
	 * True when the raw #LxFILE value carried an explicit `./` or `.\`
	 * current-directory prefix. Normalization strips that prefix, so
	 * without this marker `./42/basic.dtx` becomes indistinguishable
	 * from the already-prefixed bucket key `42/basic.dtx` — yet the two
	 * resolve differently when the first path segment equals the
	 * simfile id (`42/` + `42/basic.dtx` = `42/42/basic.dtx`).
	 */
	explicitlyRelative: boolean;
};

const parseSetDefFilesByLabel = (setDefText: string): Map<string, SetDefFileRef[]> => {
	// A single label can legitimately appear on multiple L-slots (e.g. two
	// charts both labelled "BASIC"). Collecting an array per label — rather
	// than a single value keyed by label alone — preserves every distinct
	// file so the consumer can assign one file per matching DB row instead
	// of overwriting earlier entries and silently collapsing two rows onto
	// the same R2 object. The slots are sorted by numeric level, so each
	// array stays in L-slot order (L1 before L2 …) regardless of the line
	// order inside set.def. The whole document is read, not just the first
	// #TITLE section: the desktop uploader's parse_set_def_labels folds every
	// section into one slot map, so rows exist for later sections' charts.
	const filesByLabel = new Map<string, SetDefFileRef[]>();
	for (const { label, fileName } of parseSetDefDocumentLevels(setDefText)) {
		// Store the normalized filename plus the explicit-relative marker.
		// Path resolution is deferred to the caller (discoverCatalogFiles),
		// which has access to the R2 object map and can try the set.def's
		// directory first with a simfile-root fallback. This matches
		// the DTX convention — confirmed by the desktop parser at
		// packages/dtx-desktop/src-tauri/src/songs.rs (read_set_def_labels),
		// which reads set.def and .dtx files from the SAME folder — that
		// #LxFILE references are relative to the set.def's directory, not
		// the simfile root.
		const ref: SetDefFileRef = {
			file: normalizeSetDefFileName(fileName),
			explicitlyRelative: /^\.[\\/]/.test(fileName)
		};
		// A directory-only reference (`#L1FILE ./`, `.\`, `.`) normalizes to
		// no usable filename — it can never match an R2 object. Skipping it
		// keeps the row unclaimed so the sorted-key fallback can still bind
		// a real chart instead of being suppressed by a claim that cannot
		// resolve.
		if (!ref.file || /^[./]+$/.test(ref.file)) continue;
		const key = label.toLowerCase();
		const list = filesByLabel.get(key);
		if (list) {
			list.push(ref);
		} else {
			filesByLabel.set(key, [ref]);
		}
	}
	return filesByLabel;
};

/**
 * Extract a chart file's raw #DLEVEL value. Mirrors the desktop uploader's
 * `directive_value('#DLEVEL')` + `parse_number` in
 * packages/dtx-desktop/src-tauri/src/songs.rs — the same parse that produced
 * each row's stored level: leading whitespace allowed, directive name
 * case-insensitive and ending at a `:` or whitespace separator, and the
 * value keeps fractions (`4.5`). parse_dtx_metadata keeps scanning until a
 * directive parses — a blank or malformed #DLEVEL leaves the level unset
 * rather than shadowing a later valid one — so the first PARSEABLE
 * directive wins, not the first directive. Returns undefined when no
 * directive parses so the caller can keep slot order for unreadable charts.
 */
const extractChartRawLevel = (text: string): number | undefined => {
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trimStart();
		if (!/^#DLEVEL[\s:]/i.test(trimmed)) continue;
		// The separator is a single character — ':' or one whitespace —
		// so the value always starts at directive length + 1.
		const token = trimmed
			.slice('#DLEVEL'.length + 1)
			.trimStart()
			.match(/^[0-9.+-]*/)?.[0];
		const raw = token ? Number(token) : NaN;
		if (!Number.isNaN(raw)) return raw;
	}
	return undefined;
};

/**
 * Download a chart's head window and return its #DLEVEL on the normalized
 * scale. Returns null when the whole object was read but carries no
 * parseable #DLEVEL — parse_dtx_folder catalogs only non-zero-rated
 * charts, so such a file can never be a row's source, the same as an
 * explicit `#DLEVEL 0` (which returns 0). Returns undefined when the
 * object cannot be fetched OR the window cut the file short — a
 * truncated window cannot prove "no #DLEVEL anywhere", so a miss there
 * is unprobed rather than unrated.
 */
const probeChartHeaderLevel = async (
	bucket: R2Bucket,
	key: string,
	logger: WorkerLogger,
	maxBytes: number = CHART_LEVEL_PROBE_BYTES,
	expectedEtag?: string
): Promise<number | null | undefined> => {
	try {
		// Request one byte past the window: a short reply means EOF was
		// reached and the scan was complete, while a full reply proves
		// the file continues and a miss is only "unprobed". When the
		// listing supplied an etag, pin the read to that object version:
		// an overwrite between listing and GET must not cache the
		// replacement's rating under the old version's identity.
		const body = await bucket.get(key, {
			range: { offset: 0, length: maxBytes + 1 },
			...(expectedEtag ? { onlyIf: { etagMatches: expectedEtag } } : {})
		});
		if (!body) return undefined;
		// A failed R2 precondition returns metadata without a body. Comparing
		// the etag as well keeps nonstandard test adapters honest.
		if (expectedEtag && (!('body' in body) || body.etag !== expectedEtag)) return undefined;
		const buffer = await body.arrayBuffer();
		const truncated =
			typeof body.size === 'number'
				? buffer.byteLength < body.size
				: buffer.byteLength > maxBytes;
		let head = decodeArrayBufferWithBomDetection(buffer);
		// NUL characters in the decoded header mean the bytes are an
		// encoding the decoder could not place — undecodable, not unrated.
		// Reporting unprobed keeps the caller from reserving the object as
		// a proven rating-less chart (or pairing it positionally off a
		// rating nobody read).
		if (head.includes('\u0000')) return undefined;
		if (truncated) {
			// A full window means the file may continue past it —
			// the last line can be cut mid-value (`#DLEVEL: 45` of a
			// truncated `455` reads as level 4.50, not 4.55). Drop
			// the partial line instead of trusting a truncated header.
			head = head.slice(0, head.lastIndexOf('\n') + 1);
		}
		const rawLevel = extractChartRawLevel(head);
		if (rawLevel === undefined) return truncated ? undefined : null;
		return normalizeLevel(rawLevel);
	} catch (err) {
		logger.warn('chart header level probe failed; treating chart as unprobed', {
			key,
			error: err instanceof Error ? err.message : String(err)
		});
		return undefined;
	}
};

const readSetDefFilesByLabel = async (
	bucket: R2Bucket,
	setDefKey: string | undefined,
	logger: WorkerLogger
): Promise<Map<string, SetDefFileRef[]>> => {
	if (!setDefKey) return new Map();

	try {
		const object = await bucket.get(setDefKey);
		if (!object) return new Map();
		// Decode with BOM detection: set.def files in this app are routinely
		// written as UTF-16LE with BOM (see write_utf16le_with_bom in
		// packages/dtx-desktop/src-tauri/src/songs.rs) or UTF-8 with BOM.
		// The default R2 text() path decodes as UTF-8 and
		// would either garble UTF-16LE content or leave a BOM on the first
		// directive, making it unparseable and silently falling back to
		// sorted-key pairing.
		const setDefText = decodeArrayBufferWithBomDetection(await object.arrayBuffer());
		return parseSetDefFilesByLabel(setDefText);
	} catch (err) {
		// Transient R2 errors or unexpected body issues: fall through
		// to the deterministic sorted-key fallback instead of failing
		// the entire catalog discovery. Logged (not rethrown) because
		// the fallback is the intended graceful-degradation path.
		logger.warn('set.def read failed; falling back to sorted-key matching', {
			setDefKey,
			error: err instanceof Error ? err.message : String(err)
		});
		return new Map();
	}
};

export const discoverCatalogFiles = async (
	bucket: R2Bucket,
	{ simfileId, dtxFiles, publicBaseUrl }: CatalogDiscoveryOptions,
	logger: WorkerLogger
): Promise<CatalogFileDiscovery> => {
	const prefix = `${simfileId}/`;
	const objects = (await listAllR2Objects(bucket, prefix)).filter(
		(obj: R2ObjectMeta) => obj.key.length > prefix.length
	);
	const objectsByKey = new Map(objects.map((obj: R2ObjectMeta) => [obj.key, obj]));
	// Case-insensitive fallback map: SET.DEF file references may use a
	// different case than the actual R2 object key (e.g. SET.DEF says
	// BASIC.DTX while R2 stores 42/basic.dtx). Uploads from case-
	// insensitive filesystems (Windows, default macOS) routinely produce
	// this mismatch. The desktop parseDtxFiles path lowercases both sides
	// of the comparison; we mirror that here as a fallback after exact
	// match to avoid marking valid charts as missing.
	const objectsByKeyLower = new Map(
		objects.map((obj: R2ObjectMeta) => [obj.key.toLowerCase(), obj])
	);

	// Preview selection: prefer the canonical top-level key
	// `{simfileId}/preview.mp3` (case-insensitive) over any nested
	// `preview.mp3` (e.g. `42/assets/preview.mp3`). DTX simfiles routinely
	// ship packaged sample chips under `assets/` and the public preview
	// contract is the top-level path — selecting by basename alone plus
	// alphabetic sort would return the nested asset first because
	// `42/assets/preview.mp3` sorts before `42/preview.mp3`.
	const previewObject =
		objects.find((obj: R2ObjectMeta) => isTopLevelNamedR2Key(obj.key, prefix, 'preview.mp3')) ??
		objects.find((obj: R2ObjectMeta) => isPreviewMp3Key(obj.key));
	const previewUrl = previewObject ? toPublicR2Url(publicBaseUrl, previewObject.key) : null;

	const isAudio = (key: string): boolean => {
		const lower = key.toLowerCase();
		return (
			FULL_TRACK_AUDIO_EXTENSIONS.some((extension) => lower.endsWith(extension)) &&
			!isPreviewMp3Key(key)
		);
	};
	// A top-level audio file lives directly under the simfile prefix
	// (e.g. 42/song.ogg) rather than in a subdirectory (e.g.
	// 42/assets/kick.ogg). DTX simfiles ship individual drum sample
	// chips under assets/, which are not full-audio files. When
	// selecting a downloadUrl fallback we must prefer the top-level
	// full-audio candidate over nested samples, otherwise lexicographic
	// sort would return the sample chip first because
	// '42/assets/...' sorts before '42/song.ogg' — mirroring the
	// canonical-vs-nested preference used for preview.mp3 and set.def.
	// Top-level must win over extension: a top-level .mp3 backing track
	// is the full-audio download candidate even when nested .ogg sample
	// chips exist, because .ogg has higher extension priority. Checking
	// extension first would sort the nested sample ahead of the backing
	// track and point downloadUrl at a drum chip instead of full audio.
	const topLevelDownloadObject = selectTopLevelFullTrackObject(objects, prefix, (object) =>
		isCanonicalBgmDerivativeKey(object.key, simfileId)
	);
	const nestedAudioObjects = objects
		.filter((obj: R2ObjectMeta) => !isTopLevelR2Key(obj.key, prefix) && isAudio(obj.key))
		.sort((a, b) => {
			const aExt = FULL_TRACK_AUDIO_EXTENSIONS.findIndex((extension) =>
				a.key.toLowerCase().endsWith(extension)
			);
			const bExt = FULL_TRACK_AUDIO_EXTENSIONS.findIndex((extension) =>
				b.key.toLowerCase().endsWith(extension)
			);
			if (aExt !== bExt) return aExt - bExt;
			return a.key.localeCompare(b.key);
		});
	const downloadObject = topLevelDownloadObject ?? nestedAudioObjects[0];
	const downloadUrl = downloadObject ? toPublicR2Url(publicBaseUrl, downloadObject.key) : null;

	// Sort chart keys in the uploader's filename order: read_top_level_files
	// uses Rust's case-sensitive path sort (songs.rs), which is what
	// produced the catalog rows' id order. Rust orders paths by UTF-8
	// bytes — code-point order — so compare code points, not UTF-16 code
	// units: a supplementary character's leading surrogate (0xD800–0xDBFF)
	// sorts below every BMP unit above it, inverting e.g. 'Ａ.dtx'
	// (U+FF21) against '𠀀.dtx' (U+20000). Locale collation does not
	// reproduce the order either: it places 'basic.dtx' before
	// 'Expert.dtx' while the uploader kept 'Expert.dtx' first, so pairing
	// the two orders swaps previews.
	const compareByCodePoint = (a: string, b: string): number => {
		const aPoints = Array.from(a, (ch) => ch.codePointAt(0) ?? 0);
		const bPoints = Array.from(b, (ch) => ch.codePointAt(0) ?? 0);
		for (let index = 0; index < Math.min(aPoints.length, bPoints.length); index++) {
			const diff = aPoints[index] - bPoints[index];
			if (diff !== 0) return diff;
		}
		return aPoints.length - bPoints.length;
	};
	const dtxObjects = objects
		.filter((obj: R2ObjectMeta) => obj.key.toLowerCase().endsWith('.dtx'))
		.sort((a: R2ObjectMeta, b: R2ObjectMeta) => compareByCodePoint(a.key, b.key));
	const dtxObjectKeys = dtxObjects.map((obj: R2ObjectMeta) => obj.key);
	const usedDtxKeys = new Set<string>();
	// Refs under different SET.def labels can resolve to one object (./a.dtx
	// and a.dtx, or a case-insensitive collide). A header read proves the
	// same rating for every ref, so share the in-flight probe rather than
	// fetching the same window once per label.
	const probeCache = new Map<string, Promise<number | null | undefined>>();
	const probeChartLevel = (
		key: string,
		maxBytes: number = CHART_LEVEL_PROBE_BYTES
	): Promise<number | null | undefined> => {
		const cacheKey = `${maxBytes}:${key}`;
		let probe = probeCache.get(cacheKey);
		if (!probe) {
			const object = objectsByKey.get(key);
			const uploaded =
				object?.uploaded instanceof Date
					? object.uploaded.toISOString()
					: String(object?.uploaded);
			const sharedKey = [
				maxBytes,
				key,
				object?.etag ?? '',
				object?.size ?? '',
				uploaded
			].join('|');
			if (object?.etag && sharedChartLevelProbeValues.has(sharedKey)) {
				probe = Promise.resolve(sharedChartLevelProbeValues.get(sharedKey));
			}
			if (!probe) {
				const readProbe = probeChartHeaderLevel(
					bucket,
					key,
					logger,
					maxBytes,
					object?.etag
				);
				if (!object?.etag) {
					probe = readProbe;
				} else {
					probe = readProbe.then((level) => {
						if (level !== undefined) {
							sharedChartLevelProbeValues.set(sharedKey, level);
							if (sharedChartLevelProbeValues.size > MAX_SHARED_CHART_LEVEL_PROBES) {
								const oldest = sharedChartLevelProbeValues.keys().next().value;
								if (oldest) sharedChartLevelProbeValues.delete(oldest);
							}
						}
						return level;
					});
				}
			}
			probeCache.set(cacheKey, probe);
		}
		return probe;
	};

	// Prefer the canonical top-level key `{simfileId}/set.def`
	// (case-insensitive) over any nested `set.def` (e.g.
	// `42/assets/set.def`). DTX simfiles routinely ship packaged
	// sample chips and other assets under `assets/`, and basename-only
	// matching would pick the nested copy first because
	// `42/assets/set.def` sorts before `42/set.def` — causing chart
	// labels to be read from the wrong/empty SET.DEF and `fileUrl`
	// pairing to fall back to incorrect sorted-key matching.
	const setDefKey =
		objects.find((obj: R2ObjectMeta) => isTopLevelNamedR2Key(obj.key, prefix, 'set.def'))
			?.key ??
		objects.find((obj: R2ObjectMeta) => r2FileName(obj.key).toLowerCase() === 'set.def')?.key;
	// Skip fetching set.def when no chart rows need matching — preview-only
	// requests never read filesByLabel, so we avoid an unnecessary R2 GET.
	const filesByLabel =
		dtxFiles.length > 0
			? await readSetDefFilesByLabel(bucket, setDefKey, logger)
			: new Map<string, SetDefFileRef[]>();
	// Derive the directory that contains the selected set.def so relative
	// #LxFILE references resolve against it (e.g. 42/song/basic.dtx when
	// set.def is 42/song/set.def) instead of always the simfile root.
	// Uploads preserve directory structure, so sibling chart files live
	// next to the set.def. Falls back to the simfile root when set.def is
	// at the top level or not found.
	const setDefBaseDir = setDefKey
		? setDefKey.slice(0, setDefKey.lastIndexOf('/') + 1) || prefix
		: prefix;
	// Catalog-eligible charts sit directly at the simfile root or beside
	// the selected set.def — parse_dtx_folder catalogs only top-level
	// files, so a deeper-nested .dtx can never be a row's chart and must
	// not claim one by rating or take a positional slot while an
	// eligible candidate remains.
	const isCatalogEligibleKey = (key: string): boolean =>
		isTopLevelR2Key(key, prefix) || isTopLevelR2Key(key, setDefBaseDir);

	const matchedKeysByRowIndex = new Map<number, string>();
	const assignedMatchedKeys = new Set<string>();
	const setMatchedKey = (rowIndex: number, key: string): void => {
		const previous = matchedKeysByRowIndex.get(rowIndex);
		if (previous !== undefined) assignedMatchedKeys.delete(previous);
		matchedKeysByRowIndex.set(rowIndex, key);
		assignedMatchedKeys.add(key);
	};
	const deleteMatchedKey = (rowIndex: number): void => {
		const previous = matchedKeysByRowIndex.get(rowIndex);
		if (previous !== undefined) assignedMatchedKeys.delete(previous);
		matchedKeysByRowIndex.delete(rowIndex);
	};
	const catalogEligibleKeySet = new Set(dtxObjectKeys.filter(isCatalogEligibleKey));
	const stemByKey = new Map<string, string>();
	const eligibleKeysByStem = new Map<string, string[]>();
	for (const key of dtxObjectKeys) {
		const stem = r2FileName(key)
			.replace(/\.dtx$/i, '')
			.toLowerCase();
		stemByKey.set(key, stem);
		if (catalogEligibleKeySet.has(key)) {
			const list = eligibleKeysByStem.get(stem);
			if (list) list.push(key);
			else eligibleKeysByStem.set(stem, [key]);
		}
	}
	const selectUniqueStemKey = (keys: string[]): string | undefined => {
		const rootKeys =
			keys.length > 1 ? keys.filter((candidate) => isTopLevelR2Key(candidate, prefix)) : keys;
		const stemKeys = rootKeys.length === 1 ? rootKeys : keys;
		return stemKeys.length === 1 ? stemKeys[0] : undefined;
	};
	const uniqueEligibleStemKeyByStem = new Map<string, string>();
	for (const [stem, keys] of eligibleKeysByStem) {
		const uniqueKey = selectUniqueStemKey(keys);
		if (uniqueKey) uniqueEligibleStemKeyByStem.set(stem, uniqueKey);
	}
	const rowIndexesByLabel = new Map<string, number[]>();
	const rowIndexesByNormalizedLevel = new Map<number, number[]>();
	for (const [index, file] of dtxFiles.entries()) {
		const label = file.label.toLowerCase();
		const labelRows = rowIndexesByLabel.get(label);
		if (labelRows) labelRows.push(index);
		else rowIndexesByLabel.set(label, [index]);
		const level = normalizeLevel(file.level);
		const levelRows = rowIndexesByNormalizedLevel.get(level);
		if (levelRows) levelRows.push(index);
		else rowIndexesByNormalizedLevel.set(level, [index]);
	}
	// Rows with an explicit set.def label→file mapping are "claimed" by
	// set.def even when the referenced R2 object is missing, unless the
	// row has another usable set.def candidate or a viable catalog-eligible
	// chart matching its label stem. Otherwise the missing ref claims the
	// row and suppresses the sorted-key fallback, returning a null chart
	// instead of silently assigning an unrelated .dtx key.
	const rowsClaimedBySetDef = new Set<number>();
	// Resolve a SET.def file reference to an R2 object. Absolute paths
	// (already include the simfile id) are tried as-is first; relative
	// names are resolved against the set.def's directory first, then the
	// simfile root prefix as a fallback for legacy flat uploads where
	// chart files live at the root despite a nested set.def. An explicit
	// `./`/`.\` prefix forces the relative branch even when the normalized
	// name collides with the id prefix — `./42/basic.dtx` means
	// `42/42/basic.dtx`, not `42/basic.dtx`. A bare id-prefixed name is
	// ambiguous between those readings (bucket key vs same-named
	// subfolder), so it also falls back to the relative candidates when
	// the direct key is absent — the same retry
	// SimFile.parseFromRemoteURLWithMetadata applies on 404 — otherwise
	// the claimed row resolves to nothing and the nested object stays
	// unreachable. Exact match first; fall back to a case-insensitive
	// lookup so that SET.DEF references like BASIC.DTX still resolve when
	// the R2 key is basic.dtx. Without these fallbacks the row is marked
	// as claimed-but-missing, which surfaces as an INTERNAL error via
	// requireCatalogChart even though the chart object exists.
	// Refs that resolve only through the ambiguous-ID retry land in a
	// subfolder below set.def — below the directory the uploader's
	// top-level-only catalog scans — so they can never be a row's
	// cataloged chart. Track them so an equal-rating exact-match tie
	// prefers a directly resolved ref over the deeper fallback object,
	// unless the fallback landed directly beside setDefBaseDir (e.g.
	// `42/42/novice.dtx` when set.def itself sits at `42/42/set.def`).
	const refsResolvedViaIdFallback = new Set<SetDefFileRef>();
	const resolveSetDefObject = (setDefRef: SetDefFileRef): R2ObjectMeta | undefined => {
		const relativeCandidates =
			setDefBaseDir === prefix
				? [`${prefix}${setDefRef.file}`]
				: [`${setDefBaseDir}${setDefRef.file}`, `${prefix}${setDefRef.file}`];
		const hasDirectCandidate =
			!setDefRef.explicitlyRelative && setDefRef.file.startsWith(prefix);
		const candidates = hasDirectCandidate
			? [setDefRef.file, ...relativeCandidates]
			: relativeCandidates;
		for (const [index, candidateKey] of candidates.entries()) {
			if (!candidateKey.toLowerCase().endsWith('.dtx')) continue;
			const matchedObject =
				objectsByKey.get(candidateKey) ?? objectsByKeyLower.get(candidateKey.toLowerCase());
			if (matchedObject) {
				if (
					hasDirectCandidate &&
					index > 0 &&
					!isTopLevelR2Key(matchedObject.key, setDefBaseDir)
				) {
					refsResolvedViaIdFallback.add(setDefRef);
				}
				return matchedObject;
			}
		}
		return undefined;
	};

	// A repeated label yields multiple candidate files, but nothing
	// enforces ascending #DLEVEL across L-slots — slot order is not a
	// difficulty signal. Each row's level IS its own chart's #DLEVEL, so
	// probe the referenced charts' headers and match rows to files on the
	// same normalized scale. Files that can't be resolved, fetched, or
	// parsed carry no probed level — the claim loop treats them as
	// possible matches only after exact-level matches fail.
	const rowCountByLabel = new Map<string, number>();
	for (const file of dtxFiles) {
		const label = file.label.toLowerCase();
		rowCountByLabel.set(label, (rowCountByLabel.get(label) ?? 0) + 1);
	}
	// A one-row/one-ref label is deterministic only when SET.def names
	// every .dtx object in the folder. When an unlisted chart exists, the
	// single ref can be an unrated placeholder (#DLEVEL 0) that
	// parse_dtx_folder skipped while cataloging the unlisted file under
	// this label — claiming it unprobed would bind the placeholder and
	// suppress the fallback that holds the row's real chart.
	const referencedKeys = new Set<string>();
	// Refs under different labels can resolve to one R2 object (./a.dtx
	// and a.dtx, or a case-insensitive collide). The claim loop consumes
	// one object per claim, so a shared key is ambiguous: a non-exact
	// claim by one label's row would take it before a row in the other
	// label holding its exact probed rating can claim it. Track the
	// label set per resolved key so shared keys can be probed and their
	// exact claims settled first.
	const labelsByResolvedKey = new Map<string, Set<string>>();
	const resolvableRefCountByLabel = new Map<string, number>();
	for (const [label, refs] of filesByLabel) {
		let resolvableCount = 0;
		for (const ref of refs) {
			const object = resolveSetDefObject(ref);
			if (!object) continue;
			resolvableCount += 1;
			referencedKeys.add(object.key);
			const labels = labelsByResolvedKey.get(object.key);
			if (labels) labels.add(label);
			else labelsByResolvedKey.set(object.key, new Set([label]));
		}
		if (resolvableCount > 0) resolvableRefCountByLabel.set(label, resolvableCount);
	}
	const hasUnlistedChart = dtxObjects.some((obj) => !referencedKeys.has(obj.key));
	// A label with no DB rows (or surplus resolvable refs) can still hold a
	// chart the uploader cataloged under another row's stem (e.g. BASIC ->
	// placeholder.dtx, EXTRA -> ./basic.dtx). Probe placeholders in that case
	// so an unrated chart is disqualified instead of suppressing stem lookup.
	let hasOtherLabelCandidate = false;
	for (const [label, count] of resolvableRefCountByLabel) {
		if (count > (rowCountByLabel.get(label) ?? 0)) {
			hasOtherLabelCandidate = true;
			break;
		}
	}
	const fileLevelByRef = new Map<SetDefFileRef, number>();
	const fileLevelByKey = new Map<string, number>();
	const levelProbes: Promise<void>[] = [];
	for (const [label, refs] of filesByLabel) {
		const rows = rowCountByLabel.get(label) ?? 0;
		if (rows === 0) continue;
		for (const ref of refs) {
			const object = resolveSetDefObject(ref);
			if (!object) continue;
			// Probe only ambiguous groups: one row claiming its label's single
			// reference is already deterministic. Ambiguity needs either side
			// to multiply — multiple refs, or multiple rows sharing one
			// remaining ref (e.g. a directory placeholder removed the other) —
			// or an unlisted chart / other-label candidate the named ref could
			// wrongly displace. A key another label's ref also resolves to is
			// ambiguous too: a cross-label row can hold its exact rating.
			if (
				rows === 1 &&
				refs.length === 1 &&
				!hasUnlistedChart &&
				!hasOtherLabelCandidate &&
				(labelsByResolvedKey.get(object.key)?.size ?? 0) <= 1
			)
				continue;
			levelProbes.push(
				(async () => {
					const level = await probeChartLevel(object.key);
					// A complete read with no #DLEVEL (null) proves the chart is
					// unrated — record it as 0 so the claim loop disqualifies it
					// the same as an explicit `#DLEVEL 0`. Only an unprobed
					// result (undefined) stays out of the map.
					if (level !== undefined) {
						const probedLevel = level ?? 0;
						fileLevelByRef.set(ref, probedLevel);
						fileLevelByKey.set(object.key, probedLevel);
					}
				})()
			);
		}
	}
	await Promise.all(levelProbes);

	// Consume one SET.def file per matching row so that duplicate labels
	// each claim a distinct R2 object instead of all collapsing onto the
	// last-inserted entry. Rows arrive in id (insertion) order — the
	// uploader's filename order, not slot order — so they claim in
	// ascending normalized level (rows store the raw #DLEVEL value, whose
	// encoding differs above and below 100 — normalize before comparing
	// or 450 (4.50) outranks 60 (6.00)); index order breaks ties for the
	// genuinely ambiguous equal-level case. Each row prefers the file
	// whose probed #DLEVEL equals its own — identical metadata means that
	// file IS the row's chart. Failing that it takes the first ref it
	// could still own: a probed level disqualifies only when it equals a
	// DIFFERENT row's level in this label — provably that row's chart —
	// while a header matching no row just disagrees with the upload
	// metadata and SET.def still names the file for the slot.
	const claimOrder = dtxFiles
		.map((file, index) => ({ file, index }))
		.sort(
			(a, b) =>
				normalizeLevel(a.file.level) - normalizeLevel(b.file.level) || a.index - b.index
		);
	// Settle every exact SET.def claim before any non-exact one. A row's
	// reference may resolve to an object another label also aliases
	// (./a.dtx vs a.dtx); the other label's exact claim must win that
	// object first, or reserving the unused alias leaves the first row
	// without its chart even though the other row took a different file.
	const dtxKeyOrder = new Map(dtxObjectKeys.map((key, idx) => [key, idx]));
	// The desktop uploader maps SET.def labels by raw filename (lowercased,
	// without ./ or directory prefixes), so a bare non-./ reference matching
	// the object's filename represents raw-filename ownership rather than a
	// cross-label alias.
	const isDirectRawRef = (ref: SetDefFileRef, key: string): boolean =>
		!ref.explicitlyRelative &&
		Boolean(key) &&
		ref.file.toLowerCase() === r2FileName(key).toLowerCase();
	const directRawOwnerRowIndexesByKey = new Map<string, number[]>();
	for (const [ownerIndex, owner] of dtxFiles.entries()) {
		const ownerRefs = filesByLabel.get(owner.label.toLowerCase());
		if (!ownerRefs) continue;
		for (const ownerRef of ownerRefs) {
			const obj = resolveSetDefObject(ownerRef);
			if (!obj || !isDirectRawRef(ownerRef, obj.key)) continue;
			const owners = directRawOwnerRowIndexesByKey.get(obj.key);
			if (!owners) directRawOwnerRowIndexesByKey.set(obj.key, [ownerIndex]);
			else if (owners[owners.length - 1] !== ownerIndex) owners.push(ownerIndex);
		}
	}
	const keysDeferredForExactMatch = new Set<string>();
	const pendingSetDefClaims = new Set<number>();
	// A missing reference that trails a stem-owner or shared-reference block
	// must stay protected across pending retries even after another row claims
	// that earlier blocked reference.
	const blockedRefsByRowIndex = new Map<number, Set<SetDefFileRef>>();
	const recordBlockedRef = (rowIndex: number, ref: SetDefFileRef): void => {
		const blockedRefs = blockedRefsByRowIndex.get(rowIndex);
		if (blockedRefs) blockedRefs.add(ref);
		else blockedRefsByRowIndex.set(rowIndex, new Set([ref]));
	};
	const exactStemKeyByRowIndex = new Map<number, string>();
	// A reference the claim loop leaves to a stem-only row is that row's
	// ordinary fallback capacity while later references are evaluated.
	const preservedStemKeyByRowIndex = new Map<number, string>();
	// The reference that stopped the last claim attempt for a pending row.
	// The stem guard only yields to a direct reference deferred by a rating
	// conflict, not to one hidden behind an earlier alias block.
	const pendingSetDefClaimDeferrals = new Map<
		number,
		{ ref: SetDefFileRef; reason: 'rating' | 'rawOwner' | 'ineligibleAlias' }
	>();
	// Rows whose mismatched stem claim yielded to a pending direct SET.def
	// reference. The direct reference must retry before retained copies or
	// unprobed shortage fillers reach the fallback.
	const pendingDirectRefRows = new Set<number>();
	const probedLevelByKey = new Map<string, number>();
	let exactRatingFallbackComplete = false;
	// `usedDtxKeys` also carries leftover reservations. SET.def retries must
	// exclude only keys actually bound to a row, or a deferred row's own later
	// reference becomes unavailable before its retry.
	const keyIsAssignedToRow = (key: string): boolean => assignedMatchedKeys.has(key);
	const keyHasUnclaimedRawOwner = (key: string, excludedRowIndex?: number): boolean => {
		const owners = directRawOwnerRowIndexesByKey.get(key);
		if (!owners) return false;
		for (const ownerIndex of owners) {
			if (ownerIndex !== excludedRowIndex && !rowsClaimedBySetDef.has(ownerIndex)) {
				return true;
			}
		}
		return false;
	};
	const hasAvailableExactStemMatch = (rowIndex: number): boolean => {
		const key = exactStemKeyByRowIndex.get(rowIndex);
		return Boolean(
			key &&
			!usedDtxKeys.has(key) &&
			!keyIsAssignedToRow(key) &&
			!keyHasUnclaimedRawOwner(key, rowIndex)
		);
	};

	// A nested same-stem copy that a leftover SET.def ref reserved for another
	// row's exact rating stays claimable by that rating, but is still a
	// duplicate for positional pairing.
	const sameStemAlternativeKeys = new Set<string>();
	// Legacy/manual catalog rows can carry level 0 even though the desktop
	// uploader now skips unrated charts. While such a row remains unclaimed an
	// unrated object is a possible exact/positional match, not a placeholder to
	// reserve; once no zero row remains, zero-probed objects are reserved again.
	const hasUnclaimedLevelZeroRow = (excludedRowIndexes?: ReadonlySet<number>): boolean =>
		dtxFiles.some(
			(file, index) =>
				!rowsClaimedBySetDef.has(index) &&
				!(excludedRowIndexes?.has(index) ?? false) &&
				normalizeLevel(file.level) === 0
		);
	// freedKey/freedKeyClaimantIndex model the skip-claim baseline: a shared
	// key the claimant's level still names stays contested for every other
	// claim, except the key that claimant is being asked to give up.
	const usableIneligibleAliasRefsFor = (
		rowIndex: number,
		freedKey?: string,
		freedKeyClaimantIndex?: number
	): SetDefFileRef[] => {
		const row = dtxFiles[rowIndex];
		const label = row.label.toLowerCase();
		const rowLevel = normalizeLevel(row.level);
		const refs = filesByLabel.get(label) ?? [];
		const usable: SetDefFileRef[] = [];
		const seenKeys = new Set<string>();
		for (const ref of refs) {
			const object = resolveSetDefObject(ref);
			if (
				!object ||
				keyIsAssignedToRow(object.key) ||
				isCatalogEligibleKey(object.key) ||
				isDirectRawRef(ref, object.key)
			) {
				continue;
			}
			const probed = fileLevelByRef.get(ref) ?? probedLevelByKey.get(object.key);
			if (probed === 0) continue;
			const namesAnotherRowInLabel = dtxFiles.some(
				(other, otherIndex) =>
					otherIndex !== rowIndex &&
					other.label.toLowerCase() === label &&
					!rowsClaimedBySetDef.has(otherIndex) &&
					!(otherIndex === freedKeyClaimantIndex && object.key === freedKey) &&
					normalizeLevel(other.level) === probed &&
					probed !== rowLevel
			);
			if (namesAnotherRowInLabel) continue;
			const sharedLabels = labelsByResolvedKey.get(object.key);
			if (sharedLabels && sharedLabels.size > 1) {
				let stillNeededElsewhere = false;
				for (const otherLabel of sharedLabels) {
					if (otherLabel === label) continue;
					const stillNeedsKey = dtxFiles.some(
						(other, otherIndex) =>
							!rowsClaimedBySetDef.has(otherIndex) &&
							!(otherIndex === freedKeyClaimantIndex && object.key === freedKey) &&
							other.label.toLowerCase() === otherLabel &&
							normalizeLevel(other.level) === probed
					);
					if (stillNeedsKey) {
						stillNeededElsewhere = true;
						break;
					}
				}
				if (stillNeededElsewhere) continue;
			}
			const labelHasDirectRawRef = refs.some(
				(candidateRef) =>
					resolveSetDefObject(candidateRef)?.key === object.key &&
					isDirectRawRef(candidateRef, object.key)
			);
			if (
				!labelHasDirectRawRef &&
				keyHasUnclaimedRawOwner(
					object.key,
					object.key === freedKey ? freedKeyClaimantIndex : undefined
				)
			) {
				continue;
			}
			if (seenKeys.has(object.key)) continue;
			seenKeys.add(object.key);
			usable.push(ref);
		}
		return usable;
	};
	const usableIneligibleAliasKeysFor = (
		rowIndex: number,
		freedKey?: string,
		freedKeyClaimantIndex?: number
	): string[] =>
		usableIneligibleAliasRefsFor(rowIndex, freedKey, freedKeyClaimantIndex)
			.map((ref) => resolveSetDefObject(ref)?.key)
			.filter((key): key is string => Boolean(key));
	const hasUsableIneligibleAlias = (rowIndex: number): boolean =>
		usableIneligibleAliasRefsFor(rowIndex).length > 0;
	const maximumKeyCoverage = (
		rowIndexes: readonly number[],
		keysForRow: (rowIndex: number) => string[]
	): Map<string, number> => {
		const keyOwner = new Map<string, number>();
		const assign = (rowIndex: number, seenKeys: Set<string>): boolean => {
			for (const key of keysForRow(rowIndex)) {
				if (seenKeys.has(key)) continue;
				seenKeys.add(key);
				const owner = keyOwner.get(key);
				if (owner === undefined || assign(owner, seenKeys)) {
					keyOwner.set(key, rowIndex);
					return true;
				}
			}
			return false;
		};
		for (const rowIndex of rowIndexes) assign(rowIndex, new Set());
		return keyOwner;
	};
	const maximumAliasCoverage = (rowIndexes: readonly number[]): number =>
		maximumKeyCoverage(rowIndexes, usableIneligibleAliasKeysFor).size;
	const countsAsOrdinaryFallbackCapacity = (
		key: string,
		levelZeroRowsRemain = hasUnclaimedLevelZeroRow()
	): boolean =>
		!usedDtxKeys.has(key) &&
		isCatalogEligibleKey(key) &&
		!sameStemAlternativeKeys.has(key) &&
		(levelZeroRowsRemain || probedLevelByKey.get(key) !== 0);
	const collectReleasableReservedReferenceKeys = async (
		targetRowIndexes: readonly number[],
		claimingRowIndex: number,
		claimedKey: string
	): Promise<Set<string>> => {
		const releasableKeys = new Set<string>();
		for (const index of targetRowIndexes) {
			if (index === claimingRowIndex) continue;
			const row = dtxFiles[index];
			const label = row.label.toLowerCase();
			const rowLevel = normalizeLevel(row.level);
			for (const ref of filesByLabel.get(label) ?? []) {
				const object = resolveSetDefObject(ref);
				if (
					!object ||
					object.key === claimedKey ||
					!usedDtxKeys.has(object.key) ||
					keyIsAssignedToRow(object.key) ||
					!isCatalogEligibleKey(object.key) ||
					sameStemAlternativeKeys.has(object.key)
				)
					continue;
				if (
					!(await hasAvailableExactRatedFallback(index, object.key, claimedKey)) &&
					isSetDefRefUsableForRow(
						ref,
						index,
						label,
						rowLevel,
						undefined,
						claimingRowIndex
					)
				)
					releasableKeys.add(object.key);
			}
		}
		return releasableKeys;
	};
	// Direct raw-filename ownership can override a stale rating, but not when the
	// row has another usable reference and taking the chart would leave too few
	// ordinary charts for the other unclaimed rows. Count feasible row-to-chart
	// assignments rather than files: two remaining files can both fit the same
	// row while leaving another row without capacity.
	const fallbackBackedDirectClaimCoverageAfterClaim = async (
		rowIndex: number,
		directKey: string,
		protectedFallbackKey?: string,
		includeClaimantInDemand = false
	): Promise<{ coveredRowCount: number; positionalRisk: boolean }> => {
		const otherUnclaimedRowIndexes = dtxFiles.flatMap((_, index) =>
			index === rowIndex
				? includeClaimantInDemand && !rowsClaimedBySetDef.has(index)
					? [index]
					: []
				: !rowsClaimedBySetDef.has(index)
					? [index]
					: []
		);
		// One usable bare reference in a single-row label is committed by later
		// SET.def passes even when its rating is stale. It is a fixed assignment,
		// not ordinary capacity another row can borrow in this matching estimate.
		const fixedDirectCandidateKeyByRowIndex = new Map<number, string>();
		const blockedDirectReferenceKeysByRowIndex = new Map<number, Set<string>>();
		for (const index of otherUnclaimedRowIndexes) {
			const row = dtxFiles[index];
			const label = row.label.toLowerCase();
			if ((rowCountByLabel.get(label) ?? 0) !== 1) continue;
			const rowLevel = normalizeLevel(row.level);
			const usableDirectKeys = new Set<string>();
			for (const ref of filesByLabel.get(label) ?? []) {
				const object = resolveSetDefObject(ref);
				if (
					!object ||
					(object.key === directKey &&
						(index === rowIndex || !includeClaimantInDemand)) ||
					!isDirectRawRef(ref, object.key)
				)
					continue;
				const probed = fileLevelByRef.get(ref) ?? probedLevelByKey.get(object.key);
				const sharedLabels = labelsByResolvedKey.get(object.key);
				let blockedBySharedExactClaim = false;
				if (sharedLabels && sharedLabels.size > 1) {
					for (const otherLabel of sharedLabels) {
						if (otherLabel === label) continue;
						blockedBySharedExactClaim = dtxFiles.some(
							(other, otherIndex) =>
								!rowsClaimedBySetDef.has(otherIndex) &&
								other.label.toLowerCase() === otherLabel &&
								normalizeLevel(other.level) === probed
						);
						if (blockedBySharedExactClaim) break;
					}
				}
				// A bare reference that the claim loop will yield to another
				// label's exact-rated shared alias is not a fixed assignment.
				if (blockedBySharedExactClaim) {
					const blockedKeys = blockedDirectReferenceKeysByRowIndex.get(index);
					if (blockedKeys) blockedKeys.add(object.key);
					else blockedDirectReferenceKeysByRowIndex.set(index, new Set([object.key]));
					continue;
				}
				if (!isSetDefRefUsableForRow(ref, index, label, rowLevel)) continue;
				usableDirectKeys.add(object.key);
			}
			if (usableDirectKeys.size === 1) {
				fixedDirectCandidateKeyByRowIndex.set(index, [...usableDirectKeys][0]);
			}
		}
		// Two rows can name the same sole bare reference, but only one can own
		// that object. Keep unmatched rows in demand instead of treating both as
		// fixed consumers of one chart.
		const fixedDirectClaimAssignment = maximumKeyCoverage(otherUnclaimedRowIndexes, (index) => {
			const key = fixedDirectCandidateKeyByRowIndex.get(index);
			return key ? [key] : [];
		});
		const directClaimKeyByRowIndex = new Map<number, string>();
		for (const [key, index] of fixedDirectClaimAssignment) {
			directClaimKeyByRowIndex.set(index, key);
		}
		const directClaimedKeys = new Set(directClaimKeyByRowIndex.values());
		const rowsWithoutDirectClaims = otherUnclaimedRowIndexes.filter(
			(index) => !directClaimKeyByRowIndex.has(index)
		);
		// The claimant cannot settle on the key this claim is evaluating: in
		// the skip-claim baseline directKey stays free for other rows, and in
		// the after-claim world the claimant already owns it.
		const aliasAssignment = maximumKeyCoverage(rowsWithoutDirectClaims, (index) =>
			usableIneligibleAliasKeysFor(
				index,
				includeClaimantInDemand ? directKey : undefined,
				includeClaimantInDemand ? rowIndex : undefined
			).filter((key) => index !== rowIndex || key !== directKey)
		);
		const aliasCoveredRows = new Set(aliasAssignment.values());
		const ordinaryDemandRowIndexes = rowsWithoutDirectClaims.filter(
			(index) => !aliasCoveredRows.has(index) && !rowHasPreservedStemAlternative(index)
		);
		const outsideOrdinaryDemand = ordinaryDemandRowIndexes.length;
		// The before/after comparison measures what the claim costs OTHER
		// rows: both estimates count only rows besides the claimant, so a
		// claimant that can cover itself elsewhere does not inflate either
		// side.
		const coveredRowsExcludingClaimant = (keyOwner: Map<string, number>): number => {
			const rows = new Set<number>([
				...directClaimKeyByRowIndex.keys(),
				...aliasCoveredRows,
				...keyOwner.values()
			]);
			rows.delete(rowIndex);
			return rows.size;
		};
		if (outsideOrdinaryDemand <= 0)
			return {
				coveredRowCount: coveredRowsExcludingClaimant(new Map()),
				positionalRisk: false
			};
		const preservedStemKeys = new Set(
			[...preservedStemKeyByRowIndex]
				.filter(([index]) => rowHasPreservedStemAlternative(index))
				.map(([, key]) => key)
		);
		// The skip-claim baseline keeps the claimant unclaimed (level-zero
		// demand and stem ownership still apply) and leaves directKey free so
		// other rows can be covered by the capacity this claim would consume.
		const levelZeroRowsRemain = hasUnclaimedLevelZeroRow(
			includeClaimantInDemand ? undefined : new Set([rowIndex])
		);
		const releasableReservedReferenceKeys = await collectReleasableReservedReferenceKeys(
			otherUnclaimedRowIndexes,
			rowIndex,
			directKey
		);
		const ordinaryCandidatePool = dtxObjectKeys.filter(
			(key) =>
				(key !== directKey || includeClaimantInDemand) &&
				!directClaimedKeys.has(key) &&
				!preservedStemKeys.has(key) &&
				(countsAsOrdinaryFallbackCapacity(key, levelZeroRowsRemain) ||
					releasableReservedReferenceKeys.has(key))
		);
		// Keep probes inside this read-only check local so we never mutate
		// probedLevelByKey or usedDtxKeys while evaluating a hypothetical claim.
		const localProbedLevelByKey = new Map<string, number | null | undefined>();
		const knownLevelForCheck = (key: string): number | null | undefined =>
			localProbedLevelByKey.has(key)
				? localProbedLevelByKey.get(key)
				: (fileLevelByKey.get(key) ?? probedLevelByKey.get(key));
		const otherUnclaimedRowCountByLabel = new Map<string, number>();
		for (const index of otherUnclaimedRowIndexes) {
			const label = dtxFiles[index].label.toLowerCase();
			otherUnclaimedRowCountByLabel.set(
				label,
				(otherUnclaimedRowCountByLabel.get(label) ?? 0) + 1
			);
		}
		const claimingLabel = dtxFiles[rowIndex].label.toLowerCase();
		// Once this row commits to directKey, its other references become
		// surplus rather than remaining reserved for that row. They can then
		// complete the same positional assignment the capacity check is
		// estimating. Duplicate unclaimed rows in the label still share the
		// refs, so only a settled last row releases them.
		const keyIsReleasedByDirectClaim = (key: string): boolean => {
			if (key === directKey || !labelsByResolvedKey.get(key)?.has(claimingLabel)) {
				return false;
			}
			return dtxFiles.every(
				(file, index) =>
					file.label.toLowerCase() !== claimingLabel ||
					index === rowIndex ||
					rowsClaimedBySetDef.has(index)
			);
		};
		const isKeyCompatibleWithDemandRow = (
			demandRowIndex: number,
			key: string,
			level: number | null | undefined
		): boolean => {
			if (
				!levelZeroRowsRemain &&
				!releasableReservedReferenceKeys.has(key) &&
				(level === 0 || level === null)
			)
				return false;
			const row = dtxFiles[demandRowIndex];
			const rowLabel = row.label.toLowerCase();
			const refLabels = labelsByResolvedKey.get(key);
			if (!refLabels) return true;
			if (blockedDirectReferenceKeysByRowIndex.get(demandRowIndex)?.has(key)) return false;
			if (refLabels.has(rowLabel)) return true;
			// A released reference is positional capacity for other rows, but
			// not for the row whose exact-rated chart this direct claim is
			// consuming; otherwise the estimate trades exact evidence for a
			// positional guess even when the claimant can use the released ref.
			const releasedKeyLevel = knownLevelForCheck(key);
			const releasedKeyHasExactEvidence =
				typeof releasedKeyLevel === 'number' &&
				releasedKeyLevel !== 0 &&
				dtxFiles.some((file) => normalizeLevel(file.level) === releasedKeyLevel);
			if (
				keyIsReleasedByDirectClaim(key) &&
				releasedKeyHasExactEvidence &&
				normalizeLevel(dtxFiles[demandRowIndex].level) !== knownLevelForCheck(directKey)
			)
				return true;
			const stem = stemByKey.get(key) ?? '';
			if (rowLabel === stem && (otherUnclaimedRowCountByLabel.get(stem) ?? 0) === 1)
				return true;
			if (
				key === protectedFallbackKey &&
				!otherUnclaimedRowIndexes.some(
					(index) => normalizeLevel(dtxFiles[index].level) === level
				)
			)
				return true;
			// A leftover reference stays available when its rating names the row.
			return normalizeLevel(row.level) === level;
		};
		const compatibleKeysByRow = new Map<number, string[]>(
			ordinaryDemandRowIndexes.map((index) => [index, []])
		);
		const ordinaryLevelByKey = new Map<string, number | null | undefined>();
		const unprobedCandidateKeys: string[] = [];
		const addCandidateIfCompatible = (key: string, level: number | null | undefined): void => {
			if (
				!levelZeroRowsRemain &&
				!releasableReservedReferenceKeys.has(key) &&
				(level === 0 || level === null)
			)
				return;
			ordinaryLevelByKey.set(key, level);
			for (const demandRowIndex of ordinaryDemandRowIndexes) {
				if (demandRowIndex === rowIndex && key === directKey) continue;
				if (isKeyCompatibleWithDemandRow(demandRowIndex, key, level)) {
					compatibleKeysByRow.get(demandRowIndex)!.push(key);
				}
			}
		};
		for (const key of ordinaryCandidatePool) {
			const knownLevel = knownLevelForCheck(key);
			if (knownLevel === undefined) {
				unprobedCandidateKeys.push(key);
			} else {
				addCandidateIfCompatible(key, knownLevel);
			}
		}
		let ordinaryKeyOwner = maximumKeyCoverage(
			ordinaryDemandRowIndexes,
			(index) => compatibleKeysByRow.get(index) ?? []
		);
		let ordinaryCoverage = ordinaryKeyOwner.size;
		if (ordinaryCoverage >= outsideOrdinaryDemand)
			return {
				coveredRowCount: coveredRowsExcludingClaimant(ordinaryKeyOwner),
				positionalRisk: false
			};
		// Only download unprobed charts when already-known levels cannot cover
		// outsideOrdinaryDemand, and stop as soon as coverage settles.
		let probeCursor = 0;
		while (
			ordinaryCoverage < outsideOrdinaryDemand &&
			probeCursor < unprobedCandidateKeys.length
		) {
			const needed = Math.max(1, outsideOrdinaryDemand - ordinaryCoverage);
			const batch = unprobedCandidateKeys.slice(probeCursor, probeCursor + needed);
			probeCursor += batch.length;
			const probedLevels = await Promise.all(batch.map((key) => probeChartLevel(key)));
			for (let i = 0; i < batch.length; i++) {
				const key = batch[i];
				const rawLevel = probedLevels[i];
				const normalized = rawLevel === 0 || rawLevel === null ? 0 : rawLevel;
				localProbedLevelByKey.set(key, normalized);
				addCandidateIfCompatible(key, normalized);
			}
			ordinaryKeyOwner = maximumKeyCoverage(
				ordinaryDemandRowIndexes,
				(index) => compatibleKeysByRow.get(index) ?? []
			);
			ordinaryCoverage = ordinaryKeyOwner.size;
		}
		if (ordinaryCoverage >= outsideOrdinaryDemand)
			return {
				coveredRowCount: coveredRowsExcludingClaimant(ordinaryKeyOwner),
				positionalRisk: false
			};
		const ordinaryCandidates = ordinaryCandidatePool.filter((key) => {
			if (releasableReservedReferenceKeys.has(key) || levelZeroRowsRemain) return true;
			const level = knownLevelForCheck(key);
			return level !== 0 && level !== null;
		});
		// Referenced keys are reserved unless exact-rating or filename-stem
		// evidence keeps them available for another row. Those keys — and every
		// unreferenced key — must be consumed before positional pairing; any
		// survivor prevents the deep-only positional branch from running. Match
		// that evidence as a bipartite problem because keys can share one owner.
		const stemOwnerAfterDirectClaimByKey = new Map<string, number>();
		const stemOwnerAfterDirectClaim = (key: string): number => {
			const cached = stemOwnerAfterDirectClaimByKey.get(key);
			if (cached !== undefined) return cached;
			const ownerIndex = uniqueUnclaimedStemOwnerIndex(
				key,
				includeClaimantInDemand ? -1 : rowIndex
			);
			stemOwnerAfterDirectClaimByKey.set(key, ownerIndex);
			return ownerIndex;
		};
		const keyHasPrePositionalEvidence = (key: string): boolean => {
			if (stemOwnerAfterDirectClaim(key) !== -1) return true;
			const level = ordinaryLevelByKey.get(key);
			return otherUnclaimedRowIndexes.some(
				(index) => normalizeLevel(dtxFiles[index].level) === level
			);
		};
		// Rows consume their directly referenced ordinary candidates before
		// exact-rating fallback. Keep those rows out of the evidence matching so
		// a displaced exact or stem chart is not counted as pre-positional capacity.
		const referencedClaimAssignment = maximumKeyCoverage(ordinaryDemandRowIndexes, (index) => {
			const rowLabel = dtxFiles[index].label.toLowerCase();
			return ordinaryCandidates.filter((key) => labelsByResolvedKey.get(key)?.has(rowLabel));
		});
		const referencedClaimedRows = new Set(referencedClaimAssignment.values());
		const referencedClaimedKeys = new Set(referencedClaimAssignment.keys());
		const positionalRiskKeys = ordinaryCandidates.filter(
			(key) =>
				!referencedClaimedKeys.has(key) &&
				(!referencedKeys.has(key) || keyHasPrePositionalEvidence(key))
		);
		if (positionalRiskKeys.length > 0) {
			const evidenceRowIndexes = ordinaryDemandRowIndexes.filter(
				(index) => !referencedClaimedRows.has(index)
			);
			const evidenceKeysByRow = new Map<number, string[]>();
			for (const demandRowIndex of evidenceRowIndexes) {
				const rowLevel = normalizeLevel(dtxFiles[demandRowIndex].level);
				evidenceKeysByRow.set(
					demandRowIndex,
					positionalRiskKeys.filter(
						(key) =>
							ordinaryLevelByKey.get(key) === rowLevel ||
							stemOwnerAfterDirectClaim(key) === demandRowIndex
					)
				);
			}
			const prePositionalConsumption = maximumKeyCoverage(
				evidenceRowIndexes,
				(index) => evidenceKeysByRow.get(index) ?? []
			).size;
			if (prePositionalConsumption < positionalRiskKeys.length)
				return {
					coveredRowCount: coveredRowsExcludingClaimant(ordinaryKeyOwner),
					positionalRisk: true
				};
		}
		// Deep positional capacity can cover rows ordinary matching leaves
		// behind, but only when the residual rows and deep files pair one-to-one.
		// Referenced deep keys are claimed or reserved by SET.def, not free deep
		// capacity.
		const deepFallbackKeyCount = dtxObjectKeys.filter(
			(key) =>
				key !== directKey &&
				!usedDtxKeys.has(key) &&
				!isCatalogEligibleKey(key) &&
				!sameStemAlternativeKeys.has(key) &&
				(!referencedKeys.has(key) || keysDeferredForExactMatch.has(key))
		).length;
		const ordinaryCoveredRowIndexes = new Set(ordinaryKeyOwner.values());
		const deepResidualRows = ordinaryDemandRowIndexes.filter(
			(index) => !ordinaryCoveredRowIndexes.has(index)
		);
		const deepPositionalCoverage =
			deepFallbackKeyCount === deepResidualRows.length
				? deepResidualRows.filter((index) => index !== rowIndex).length
				: 0;
		// Deep positional pairing is weaker than an explicit reference to the
		// claimed key; treating that substitution as risk-free can displace
		// direct evidence with a positional guess.
		const directKeyLabels = labelsByResolvedKey.get(directKey);
		const substitutesDirectReference = deepResidualRows.some(
			(index) =>
				index !== rowIndex && directKeyLabels?.has(dtxFiles[index].label.toLowerCase())
		);
		return {
			coveredRowCount:
				coveredRowsExcludingClaimant(ordinaryKeyOwner) + deepPositionalCoverage,
			positionalRisk:
				deepFallbackKeyCount !== deepResidualRows.length || substitutesDirectReference
		};
	};
	const fallbackBackedDirectClaimWouldStrandRow = async (
		rowIndex: number,
		directKey: string,
		protectedFallbackKey?: string,
		compareAchievableCoverage = false
	): Promise<boolean> => {
		// Compare achievable coverage instead of gating on the raw object
		// count: an unreferenced unrated chart can make the count look
		// complete while usable capacity still falls short of the rows.
		const beforeClaim = compareAchievableCoverage
			? await fallbackBackedDirectClaimCoverageAfterClaim(
					rowIndex,
					directKey,
					protectedFallbackKey,
					true
				)
			: undefined;
		const alreadyClaimed = rowsClaimedBySetDef.has(rowIndex);
		const alreadyUsed = usedDtxKeys.has(directKey);
		const previousMatchedKey = matchedKeysByRowIndex.get(rowIndex);
		// Judge the row's exact-rated alternatives in the pre-claim world: the
		// claim marks the row, which hides its ownership evidence from the check.
		const hadExactRatedStemFallback = await rowHasExactRatedStemFallback(rowIndex, directKey);
		const claimIsDirectRawOwned =
			directRawOwnerRowIndexesByKey.get(directKey)?.includes(rowIndex) ?? false;
		// Non-stem exact evidence is weaker than direct raw ownership. When it is
		// not already known, only referenced surplus charts are worth probing: an
		// unreferenced chart may be positional evidence another row still needs.
		const hadNonStemExactRatedFallback =
			!hadExactRatedStemFallback &&
			!claimIsDirectRawOwned &&
			(await hasAvailableExactRatedFallback(rowIndex, directKey, undefined, {
				excludeRowStem: true,
				probeUnreferencedKeys: false
			}));
		rowsClaimedBySetDef.add(rowIndex);
		usedDtxKeys.add(directKey);
		setMatchedKey(rowIndex, directKey);
		try {
			// The claim is only optional when the row has another path to its
			// chart — a usable SET.def reference or exact-rated fallback outside
			// the claim. Without either, rejecting the
			// claim would just move the stranding onto this row.
			if (
				!hasUsableSetDefFallback(rowIndex, directKey) &&
				!hadExactRatedStemFallback &&
				!hadNonStemExactRatedFallback
			)
				return false;
			const afterClaim = await fallbackBackedDirectClaimCoverageAfterClaim(
				rowIndex,
				directKey,
				protectedFallbackKey
			);
			if (!beforeClaim) return afterClaim.positionalRisk;
			return (
				afterClaim.coveredRowCount < beforeClaim.coveredRowCount ||
				(afterClaim.coveredRowCount === beforeClaim.coveredRowCount &&
					afterClaim.positionalRisk &&
					!beforeClaim.positionalRisk)
			);
		} finally {
			if (!alreadyUsed) usedDtxKeys.delete(directKey);
			if (previousMatchedKey === undefined) deleteMatchedKey(rowIndex);
			else setMatchedKey(rowIndex, previousMatchedKey);
			if (!alreadyClaimed) rowsClaimedBySetDef.delete(rowIndex);
		}
	};

	const uniqueUnclaimedStemOwnerIndex = (key: string, claimedRowIndex = -1): number => {
		if (!catalogEligibleKeySet.has(key)) return -1;
		const stem = stemByKey.get(key);
		if (!stem || uniqueEligibleStemKeyByStem.get(stem) !== key) return -1;
		const ownerRows = rowIndexesByLabel.get(stem);
		if (!ownerRows) return -1;
		let found = -1;
		for (const ownerIndex of ownerRows) {
			if (rowsClaimedBySetDef.has(ownerIndex) || ownerIndex === claimedRowIndex) continue;
			if (found !== -1) return -1;
			found = ownerIndex;
		}
		return found;
	};

	const rowHasPreservedStemAlternative = (rowIndex: number): boolean => {
		if (rowsClaimedBySetDef.has(rowIndex)) return false;
		const key = preservedStemKeyByRowIndex.get(rowIndex);
		return Boolean(key && !usedDtxKeys.has(key) && !keyIsAssignedToRow(key));
	};
	const keyHasStemOwnerWithoutRatingConflict = (
		key: string,
		probed: number | undefined,
		claimingRowIndex: number,
		releasableStemOwnerIndex = -1
	): boolean => {
		const ownerIndex = uniqueUnclaimedStemOwnerIndex(key);
		if (
			ownerIndex === -1 ||
			ownerIndex === claimingRowIndex ||
			ownerIndex === releasableStemOwnerIndex
		)
			return false;
		const ownerLevel = normalizeLevel(dtxFiles[ownerIndex].level);
		if (typeof probed !== 'number') return true;
		return !(
			probed !== ownerLevel &&
			dtxFiles.some(
				(file, index) =>
					index !== ownerIndex &&
					!rowsClaimedBySetDef.has(index) &&
					index !== claimingRowIndex &&
					!rowHasPreservedStemAlternative(index) &&
					normalizeLevel(file.level) === probed
			)
		);
	};

	const isSetDefRefUsableForRow = (
		setDefRef: SetDefFileRef,
		rowIndex: number,
		rowLabel: string,
		rowLevel: number,
		releasableStemOwnerIndex?: number,
		excludedRawOwnerIndex?: number
	): R2ObjectMeta | undefined => {
		const object = resolveSetDefObject(setDefRef);
		if (!object || keyIsAssignedToRow(object.key)) return undefined;
		const probed = fileLevelByRef.get(setDefRef) ?? probedLevelByKey.get(object.key);
		if (probed === 0) return undefined;
		const namesRowInLabel = dtxFiles.some(
			(other, otherIndex) =>
				otherIndex !== rowIndex &&
				other.label.toLowerCase() === rowLabel &&
				!rowsClaimedBySetDef.has(otherIndex) &&
				normalizeLevel(other.level) === probed &&
				probed !== rowLevel
		);
		if (namesRowInLabel) return undefined;
		// A rating that identifies another unclaimed row's chart disqualifies
		// the ref as this row's fallback, matching the claim loop's rating
		// conflict deferral. A bare filename in a single-row label is the
		// uploader's direct ownership evidence and keeps its claim.
		const namesAnotherUnclaimedRow =
			typeof probed === 'number' &&
			probed !== rowLevel &&
			!(
				isDirectRawRef(setDefRef, object.key) && (rowCountByLabel.get(rowLabel) ?? 0) === 1
			) &&
			dtxFiles.some(
				(other, otherIndex) =>
					otherIndex !== rowIndex &&
					!rowsClaimedBySetDef.has(otherIndex) &&
					normalizeLevel(other.level) === probed
			);
		if (namesAnotherUnclaimedRow) return undefined;
		if (
			!isDirectRawRef(setDefRef, object.key) &&
			(keyHasStemOwnerWithoutRatingConflict(
				object.key,
				probed,
				rowIndex,
				releasableStemOwnerIndex
			) ||
				keyHasUnclaimedRawOwner(object.key, excludedRawOwnerIndex))
		) {
			return undefined;
		}
		return object;
	};

	// A row can fall back to any usable SET.def reference, not only an
	// ineligible nested alias. The stem pass must account for that reference
	// before claiming the stem chart, or it can leave a no-fallback row
	// without a positional candidate.
	const stemOwnerHasUsableSetDefFallback = (ownerIndex: number, stemKey: string): boolean => {
		const owner = dtxFiles[ownerIndex];
		const ownerLabel = owner.label.toLowerCase();
		const ownerLevel = normalizeLevel(owner.level);
		return (filesByLabel.get(ownerLabel) ?? []).some((ownerRef) => {
			const object = isSetDefRefUsableForRow(ownerRef, ownerIndex, ownerLabel, ownerLevel);
			return Boolean(object && object.key !== stemKey);
		});
	};
	const stemOnlyFallbackOwnerIndex = (
		key: string,
		probed: number | undefined,
		claimingRowIndex: number
	): number => {
		const stemOwnerIndex = uniqueUnclaimedStemOwnerIndex(key);
		if (stemOwnerIndex === -1 || stemOwnerIndex === claimingRowIndex) return -1;
		if (stemOwnerHasUsableSetDefFallback(stemOwnerIndex, key)) return -1;
		return keyHasStemOwnerWithoutRatingConflict(key, probed, claimingRowIndex)
			? stemOwnerIndex
			: -1;
	};
	const isSetDefRefUsableWithReleasableStemOwner = (
		ref: SetDefFileRef,
		rowIndex: number,
		rowLabel: string,
		rowLevel: number
	): R2ObjectMeta | undefined => {
		const unresolvedObject = resolveSetDefObject(ref);
		const stemOwnerIndex = unresolvedObject
			? uniqueUnclaimedStemOwnerIndex(unresolvedObject.key)
			: -1;
		const releasableStemOwnerIndex =
			unresolvedObject &&
			stemOwnerIndex !== -1 &&
			stemOwnerIndex !== rowIndex &&
			stemOwnerHasUsableSetDefFallback(stemOwnerIndex, unresolvedObject.key)
				? stemOwnerIndex
				: undefined;
		return isSetDefRefUsableForRow(ref, rowIndex, rowLabel, rowLevel, releasableStemOwnerIndex);
	};
	const hasReleasableStemOwnedRef = (rowIndex: number): boolean => {
		const row = dtxFiles[rowIndex];
		const label = row.label.toLowerCase();
		const rowLevel = normalizeLevel(row.level);
		return (filesByLabel.get(label) ?? []).some((ref) => {
			const object = resolveSetDefObject(ref);
			if (!object || keyIsAssignedToRow(object.key) || isDirectRawRef(ref, object.key)) {
				return false;
			}
			const stemOwnerIndex = uniqueUnclaimedStemOwnerIndex(object.key);
			if (stemOwnerIndex === -1 || stemOwnerIndex === rowIndex) return false;
			if (!stemOwnerHasUsableSetDefFallback(stemOwnerIndex, object.key)) return false;
			return Boolean(isSetDefRefUsableForRow(ref, rowIndex, label, rowLevel, stemOwnerIndex));
		});
	};
	const hasUsableResolvedRefAfter = (rowIndex: number, refIndex: number): boolean => {
		const row = dtxFiles[rowIndex];
		const label = row.label.toLowerCase();
		const rowLevel = normalizeLevel(row.level);
		const refs = filesByLabel.get(label) ?? [];
		for (let index = refIndex + 1; index < refs.length; index++) {
			if (isSetDefRefUsableForRow(refs[index], rowIndex, label, rowLevel)) return true;
		}
		return false;
	};
	const hasUsableSetDefFallback = (rowIndex: number, excludedKey: string): boolean => {
		if (hasUsableIneligibleAlias(rowIndex)) return true;
		const row = dtxFiles[rowIndex];
		const label = row.label.toLowerCase();
		const rowLevel = normalizeLevel(row.level);
		return (filesByLabel.get(label) ?? []).some((ref) => {
			const object = isSetDefRefUsableWithReleasableStemOwner(ref, rowIndex, label, rowLevel);
			return Boolean(object && object.key !== excludedKey);
		});
	};
	const exactFallbackProbeLevelByKey = new Map<string, number | null | undefined>();
	const hasAvailableExactRatedFallback = async (
		rowIndex: number,
		excludedKey?: string,
		rejectedExactStemKey?: string,
		{
			excludeRowStem = false,
			probeUnreferencedKeys = true
		}: { excludeRowStem?: boolean; probeUnreferencedKeys?: boolean } = {}
	): Promise<boolean> => {
		const row = dtxFiles[rowIndex];
		const rowLevel = normalizeLevel(row.level);
		const rowStemKey = excludeRowStem
			? uniqueEligibleStemKeyByStem.get(row.label.toLowerCase())
			: undefined;
		for (const key of dtxObjectKeys) {
			if (
				key === excludedKey ||
				key === rejectedExactStemKey ||
				key === rowStemKey ||
				usedDtxKeys.has(key) ||
				keyIsAssignedToRow(key) ||
				!isCatalogEligibleKey(key) ||
				sameStemAlternativeKeys.has(key) ||
				keyHasUnclaimedRawOwner(key, rowIndex)
			)
				continue;
			const stemOwnerIndex = uniqueUnclaimedStemOwnerIndex(key);
			if (stemOwnerIndex !== -1 && stemOwnerIndex !== rowIndex) continue;
			let level = fileLevelByKey.get(key) ?? probedLevelByKey.get(key);
			if (level === undefined) {
				if (!probeUnreferencedKeys && !referencedKeys.has(key)) continue;
				if (!exactFallbackProbeLevelByKey.has(key)) {
					exactFallbackProbeLevelByKey.set(key, await probeChartLevel(key));
				}
				const probed = exactFallbackProbeLevelByKey.get(key);
				level = probed === null ? 0 : probed;
			}
			if (level === rowLevel) return true;
		}
		return false;
	};

	const rowHasOwnStemFallback = (rowIndex: number): boolean => {
		const key = uniqueEligibleStemKeyByStem.get(dtxFiles[rowIndex].label.toLowerCase());
		if (
			!key ||
			usedDtxKeys.has(key) ||
			keyIsAssignedToRow(key) ||
			!catalogEligibleKeySet.has(key) ||
			uniqueUnclaimedStemOwnerIndex(key) !== rowIndex
		)
			return false;
		const level = probedLevelByKey.get(key) ?? fileLevelByKey.get(key);
		const rowLevel = normalizeLevel(dtxFiles[rowIndex].level);
		if (level === 0 && rowLevel !== 0) return false;
		if (level === undefined || level === rowLevel) return true;
		return !(rowIndexesByNormalizedLevel.get(level) ?? []).some(
			(index) => index !== rowIndex && !rowsClaimedBySetDef.has(index)
		);
	};

	// A row's own stem chart with a confirmed matching rating is a real
	// alternative outside its SET.def references — capacity protection can
	// still trade this claim against it. Mismatched or unprobed stem charts
	// are too weak: the explicit reference is the stronger evidence.
	const rowHasExactRatedStemFallback = async (
		rowIndex: number,
		excludedKey?: string
	): Promise<boolean> => {
		const key = uniqueEligibleStemKeyByStem.get(dtxFiles[rowIndex].label.toLowerCase());
		if (
			!key ||
			key === excludedKey ||
			usedDtxKeys.has(key) ||
			keyIsAssignedToRow(key) ||
			keyHasUnclaimedRawOwner(key, rowIndex) ||
			uniqueUnclaimedStemOwnerIndex(key) !== rowIndex
		)
			return false;
		let level = probedLevelByKey.get(key) ?? fileLevelByKey.get(key);
		if (level === undefined) {
			const probed = await probeChartLevel(key);
			level = probed === null ? 0 : probed;
			// Only a definitive read counts — an inconclusive probe proves
			// nothing about the chart's rating.
			if (level !== undefined) probedLevelByKey.set(key, level);
		}
		return level === normalizeLevel(dtxFiles[rowIndex].level);
	};

	// Yielding a shared reference is only safe when this row's alternative
	// stays available. If another unclaimed row's sole usable reference is
	// that alternative, taking it strands the other row instead.
	const keyIsSoleReferenceForAnotherRow = async (
		key: string,
		claimingRowIndex: number
	): Promise<boolean> => {
		const keyLabels = labelsByResolvedKey.get(key);
		if (!keyLabels || keyLabels.size < 2) return false;
		const claimingLabel = dtxFiles[claimingRowIndex].label.toLowerCase();
		for (const [otherIndex, otherFile] of dtxFiles.entries()) {
			if (otherIndex === claimingRowIndex || rowsClaimedBySetDef.has(otherIndex)) continue;
			const otherLabel = otherFile.label.toLowerCase();
			if (otherLabel === claimingLabel || !keyLabels.has(otherLabel)) continue;
			const otherRefs = filesByLabel.get(otherLabel);
			if (!otherRefs?.length) continue;
			const otherLevel = normalizeLevel(otherFile.level);
			const otherUsableKeys = new Set<string>();
			for (const otherRef of otherRefs) {
				const otherObject = isSetDefRefUsableForRow(
					otherRef,
					otherIndex,
					otherLabel,
					otherLevel,
					claimingRowIndex,
					claimingRowIndex
				);
				if (!otherObject) continue;
				otherUsableKeys.add(otherObject.key);
			}
			if (
				otherUsableKeys.size === 1 &&
				otherUsableKeys.has(key) &&
				!(await hasAvailableExactRatedFallback(
					otherIndex,
					key,
					exactStemKeyByRowIndex.get(otherIndex)
				))
			)
				return true;
		}
		return false;
	};

	const claimSetDefRows = async (
		exactOnly: boolean,
		deferBlockedClaims = false,
		onlyPendingClaims = false,
		settledRatingConflicts?: ReadonlySet<number>,
		allowIneligibleAliasFallback = false
	): Promise<void> => {
		const isRefUnassigned = (ref: SetDefFileRef): boolean => {
			const object = resolveSetDefObject(ref);
			return !object || !keyIsAssignedToRow(object.key);
		};
		const hasUnassignedBlockedRef = (rowIndex: number): boolean => {
			for (const blockedRef of blockedRefsByRowIndex.get(rowIndex) ?? []) {
				if (isRefUnassigned(blockedRef) && resolveSetDefObject(blockedRef)) return true;
			}
			return false;
		};
		const commitClaim = (rowIndex: number, refs: SetDefFileRef[], refIndex: number): void => {
			rowsClaimedBySetDef.add(rowIndex);
			const [setDefRef] = refs.splice(refIndex, 1);
			const matchedObject = resolveSetDefObject(setDefRef);
			if (matchedObject && !keyIsAssignedToRow(matchedObject.key)) {
				setMatchedKey(rowIndex, matchedObject.key);
				usedDtxKeys.add(matchedObject.key);
			}
		};
		if (exactOnly) {
			// Exact aliases form a bipartite assignment problem. Greedy claiming can
			// strand a row after an earlier row takes a shared alias; augmenting paths
			// move a prior exact claim only to another exact candidate it owns.
			const keyHasUniqueUnclaimedStemOwner = (
				key: string,
				rowLevel: number,
				claimingRowIndex: number
			): boolean => {
				const ownerIndex = uniqueUnclaimedStemOwnerIndex(key);
				return (
					ownerIndex !== -1 &&
					ownerIndex !== claimingRowIndex &&
					normalizeLevel(dtxFiles[ownerIndex].level) === rowLevel
				);
			};
			const candidatesByRow = new Map<number, { refs: SetDefFileRef[]; indexes: number[] }>();
			for (const { file, index } of claimOrder) {
				if (rowsClaimedBySetDef.has(index)) continue;
				const refs = filesByLabel.get(file.label.toLowerCase());
				if (!refs?.length) continue;
				const rowLevel = normalizeLevel(file.level);
				const indexes: number[] = [];
				for (let i = 0; i < refs.length; i++) {
					if (!isRefUnassigned(refs[i]) || fileLevelByRef.get(refs[i]) !== rowLevel)
						continue;
					const object = resolveSetDefObject(refs[i]);
					if (
						object &&
						!isDirectRawRef(refs[i], object.key) &&
						keyHasUniqueUnclaimedStemOwner(object.key, rowLevel, index)
					) {
						keysDeferredForExactMatch.add(object.key);
						continue;
					}
					indexes.push(i);
				}
				if (indexes.length > 0) candidatesByRow.set(index, { refs, indexes });
			}
			for (const candidate of candidatesByRow.values()) {
				candidate.indexes.sort((a, b) => {
					const keyA = resolveSetDefObject(candidate.refs[a])?.key ?? '';
					const keyB = resolveSetDefObject(candidate.refs[b])?.key ?? '';
					return (
						Number(isDirectRawRef(candidate.refs[b], keyB)) -
							Number(isDirectRawRef(candidate.refs[a], keyA)) ||
						Number(refsResolvedViaIdFallback.has(candidate.refs[a])) -
							Number(refsResolvedViaIdFallback.has(candidate.refs[b])) ||
						(dtxKeyOrder.get(keyA) ?? Number.MAX_SAFE_INTEGER) -
							(dtxKeyOrder.get(keyB) ?? Number.MAX_SAFE_INTEGER) ||
						a - b
					);
				});
			}
			const keyOwner = new Map<string, number>();
			const assignment = new Map<number, { refs: SetDefFileRef[]; ref: SetDefFileRef }>();
			// A row holding a raw-filename claim (the uploader labelled it from
			// that very file) may only be moved onto another raw-filename
			// candidate, never onto an alias. Direct claims settle first; alias
			// claims then augment around them.
			const directRows = new Set<number>();
			const tryAssign = (
				rowIndex: number,
				seenRows: Set<number>,
				seenKeys: Set<string>,
				directOnly: boolean
			): boolean => {
				if (seenRows.has(rowIndex)) return false;
				seenRows.add(rowIndex);
				const candidate = candidatesByRow.get(rowIndex);
				if (!candidate) return false;
				for (const refIndex of candidate.indexes) {
					const ref = candidate.refs[refIndex];
					const key = resolveSetDefObject(ref)?.key;
					if (!key || seenKeys.has(key)) continue;
					const isDirect = isDirectRawRef(ref, key);
					if (directOnly && !isDirect) continue;
					seenKeys.add(key);
					const owner = keyOwner.get(key);
					if (
						owner === undefined ||
						tryAssign(owner, seenRows, seenKeys, directRows.has(owner))
					) {
						keyOwner.set(key, rowIndex);
						assignment.set(rowIndex, { refs: candidate.refs, ref });
						if (isDirect) directRows.add(rowIndex);
						else directRows.delete(rowIndex);
						return true;
					}
				}
				return false;
			};
			for (const rowIndex of candidatesByRow.keys())
				tryAssign(rowIndex, new Set(), new Set(), true);
			for (const rowIndex of candidatesByRow.keys())
				if (!assignment.has(rowIndex)) tryAssign(rowIndex, new Set(), new Set(), false);

			// Rows sharing the identical exact candidate set are indistinguishable.
			// Pair those rows to their matched keys in uploader order rather than in
			// augmenting-path order, which is an implementation artifact.
			const reorderAssignedRows = (groupRows: number[]): void => {
				if (groupRows.length < 2) return;
				const keys = groupRows
					.map(
						(row) =>
							resolveSetDefObject(assignment.get(row)?.ref as SetDefFileRef)?.key ??
							''
					)
					.sort(
						(a, b) =>
							(dtxKeyOrder.get(a) ?? Number.MAX_SAFE_INTEGER) -
							(dtxKeyOrder.get(b) ?? Number.MAX_SAFE_INTEGER)
					);
				groupRows.sort((a, b) => a - b);
				for (const [position, rowIndex] of groupRows.entries()) {
					const candidate = candidatesByRow.get(rowIndex);
					const ref = candidate?.refs.find(
						(r) => resolveSetDefObject(r)?.key === keys[position]
					);
					if (candidate && ref) assignment.set(rowIndex, { refs: candidate.refs, ref });
				}
			};
			const rowsBySignature = new Map<string, number[]>();
			for (const [rowIndex, candidate] of candidatesByRow) {
				if (!assignment.has(rowIndex)) continue;
				const signature = candidate.indexes
					.map((i) => resolveSetDefObject(candidate.refs[i])?.key ?? '')
					.sort()
					.join('\0');
				const rows = rowsBySignature.get(signature);
				if (rows) rows.push(rowIndex);
				else rowsBySignature.set(signature, [rowIndex]);
			}
			for (const rows of rowsBySignature.values()) {
				if (rows.length < 2) continue;
				const labels = new Set(rows.map((row) => dtxFiles[row].label.toLowerCase()));
				const hasDirectClaim = rows.some((row) => {
					const assignedRef = assignment.get(row)?.ref;
					const assignedKey = assignedRef
						? resolveSetDefObject(assignedRef)?.key
						: undefined;
					return Boolean(
						assignedRef && assignedKey && isDirectRawRef(assignedRef, assignedKey)
					);
				});
				// Raw-filename ownership is a cross-label constraint: reordering
				// indistinguishable duplicate rows is fine, but it must not move a
				// directly owned file to another label's alias-only row. Direct
				// claims pin each label's key set, so reorder only within a label.
				if (hasDirectClaim && labels.size > 1) {
					const rowsByLabel = new Map<string, number[]>();
					for (const row of rows) {
						const label = dtxFiles[row].label.toLowerCase();
						const labelRows = rowsByLabel.get(label);
						if (labelRows) labelRows.push(row);
						else rowsByLabel.set(label, [row]);
					}
					for (const labelRows of rowsByLabel.values()) reorderAssignedRows(labelRows);
					continue;
				}
				reorderAssignedRows(rows);
			}
			for (const [rowIndex, claim] of assignment) {
				const object = resolveSetDefObject(claim.ref);
				if (
					object &&
					(await fallbackBackedDirectClaimWouldStrandRow(
						rowIndex,
						object.key,
						undefined,
						true
					))
				) {
					keysDeferredForExactMatch.add(object.key);
					continue;
				}
				const refIndex = claim.refs.indexOf(claim.ref);
				if (refIndex >= 0) commitClaim(rowIndex, claim.refs, refIndex);
			}
			return;
		}
		for (const { file, index } of claimOrder) {
			if (rowsClaimedBySetDef.has(index)) continue;
			if (onlyPendingClaims && !pendingSetDefClaims.has(index)) continue;
			const label = file.label.toLowerCase();
			const refs = filesByLabel.get(label);
			if (!refs?.length) continue;
			const rowLevel = normalizeLevel(file.level);
			let refIndex = -1;
			let firstIneligibleAliasIndex = -1;
			let deferClaim = false;
			let stemOwnerBlockedClaim = false;
			let exactStemPreferenceBlockedClaim = false;
			let sharedRefBlockedClaim = false;
			let priorBlockedRefClaim = false;
			let rawOwnerBlockedClaim = false;
			let firstCapacityRejectedRef: { candidateIndex: number; key: string } | undefined;
			for (const [candidateIndex, ref] of refs.entries()) {
				if (!isRefUnassigned(ref)) {
					if (blockedRefsByRowIndex.get(index)?.has(ref)) {
						priorBlockedRefClaim = true;
					}
					continue;
				}
				const sharedObject = resolveSetDefObject(ref);
				// A missing reference is stronger than no fallback, but it must not
				// hide a resolved candidate the row can actually load — even when
				// that usable alias comes later in slot order — or exact-rated
				// catalog evidence that can still recover the row.
				if (
					!sharedObject &&
					(hasUsableIneligibleAlias(index) ||
						hasReleasableStemOwnedRef(index) ||
						hasUsableResolvedRefAfter(index, candidateIndex) ||
						hasUnassignedBlockedRef(index) ||
						hasAvailableExactStemMatch(index) ||
						rowHasOwnStemFallback(index) ||
						stemOwnerBlockedClaim ||
						sharedRefBlockedClaim ||
						priorBlockedRefClaim ||
						(await hasAvailableExactRatedFallback(index)))
				)
					continue;
				// A later stem pass can learn a definitive rating by object key
				// after the short per-ref probe proved inconclusive. Retries must
				// honor that object-level evidence — especially a confirmed zero —
				// rather than treating the reference as still unprobed.
				const probed =
					fileLevelByRef.get(ref) ??
					(sharedObject ? probedLevelByKey.get(sharedObject.key) : undefined);
				// A probed level of zero names a chart the uploader never
				// catalogued — parse_dtx_folder skips unrated charts
				// (#DLEVEL 0 or absent) — so no row can own it. Left in
				// refs it stays reserved; a non-exact claim must not let
				// it displace an unlisted file that is a row's real chart.
				if (probed === 0) continue;
				const namesAnotherRowInLabel = dtxFiles.some(
					(other, otherIndex) =>
						otherIndex !== index &&
						other.label.toLowerCase() === label &&
						!rowsClaimedBySetDef.has(otherIndex) &&
						normalizeLevel(other.level) === probed &&
						probed !== rowLevel
				);
				if (namesAnotherRowInLabel) continue;
				const ratingNamesAnotherRow =
					typeof probed === 'number' &&
					probed !== rowLevel &&
					dtxFiles.some(
						(other, otherIndex) =>
							otherIndex !== index && normalizeLevel(other.level) === probed
					);
				const ratingNamesUnclaimedRow =
					ratingNamesAnotherRow &&
					dtxFiles.some(
						(other, otherIndex) =>
							otherIndex !== index &&
							!rowsClaimedBySetDef.has(otherIndex) &&
							normalizeLevel(other.level) === probed
					);
				// A row already yielding to another label's raw owner stays
				// pending on shared objects too: they belong to the other
				// label's exact/raw claims and leftover reservations would
				// consume them before a retry — only an unshared chart can
				// still settle this row. A row without any stem settlement is
				// the exception: its own raw-owned reference is the only claim
				// that can settle it, so it still undergoes the normal checks —
				// unless another row stem-owns that object, where taking it
				// would just move the stranding onto the stem owner.
				if (
					sharedObject &&
					rawOwnerBlockedClaim &&
					(labelsByResolvedKey.get(sharedObject.key)?.size ?? 0) > 1 &&
					!(
						isDirectRawRef(ref, sharedObject.key) &&
						!hasAvailableExactStemMatch(index) &&
						!rowHasOwnStemFallback(index) &&
						uniqueUnclaimedStemOwnerIndex(sharedObject.key, index) === -1
					)
				) {
					recordBlockedRef(index, ref);
					continue;
				}
				// The resolved object can be shared with another label's
				// ref: its probed rating may name a row in THAT label,
				// whose own ref will exact-claim the shared key. A
				// non-exact claim here would consume the object first
				// (each key is claimed once) and leave the exact row to
				// the positional fallback — the alias steals its chart.
				// Exact claims have already settled by this pass, so only
				// a still-unclaimed row can need the shared object.
				if (
					sharedObject &&
					!isDirectRawRef(ref, sharedObject.key) &&
					keyHasUnclaimedRawOwner(sharedObject.key)
				) {
					// Raw ownership is meaningful only across labels. When this
					// label also names the same key bare, the alias would defer
					// behind the row's own later reference forever; skip the alias
					// so that reference can be evaluated on its own.
					const labelHasDirectRawRef = refs.some(
						(candidateRef) =>
							resolveSetDefObject(candidateRef)?.key === sharedObject.key &&
							isDirectRawRef(candidateRef, sharedObject.key)
					);
					if (labelHasDirectRawRef) continue;
					recordBlockedRef(index, ref);
					if (deferBlockedClaims) {
						pendingSetDefClaimDeferrals.set(index, { ref, reason: 'rawOwner' });
						deferClaim = true;
						rawOwnerBlockedClaim = true;
					}
					continue;
				}
				// A bare filename in a single-row label is the uploader's direct
				// ownership evidence. Rating conflicts still matter for aliases and
				// for repeated labels, where one shared ref list cannot show which
				// row owns which file, but they must not swap explicit cross-label
				// mappings after both charts are re-rated.
				const directClaimIsUnambiguous =
					sharedObject !== undefined &&
					isDirectRawRef(ref, sharedObject.key) &&
					(rowCountByLabel.get(label) ?? 0) === 1;
				if (
					sharedObject &&
					typeof probed === 'number' &&
					probed !== 0 &&
					isCatalogEligibleKey(sharedObject.key) &&
					!directClaimIsUnambiguous &&
					(ratingNamesUnclaimedRow ||
						(!exactRatingFallbackComplete &&
							ratingNamesAnotherRow &&
							!settledRatingConflicts?.has(index)))
				) {
					keysDeferredForExactMatch.add(sharedObject.key);
					recordBlockedRef(index, ref);
					if (deferBlockedClaims) {
						pendingSetDefClaimDeferrals.set(index, { ref, reason: 'rating' });
						deferClaim = true;
						break;
					}
					continue;
				}
				const sharedLabels = sharedObject
					? labelsByResolvedKey.get(sharedObject.key)
					: undefined;
				if (sharedLabels && sharedLabels.size > 1) {
					let stillNeededElsewhere = false;
					for (const otherLabel of sharedLabels) {
						if (otherLabel === label) continue;
						const stillNeedsKey = dtxFiles.some(
							(other, otherIndex) =>
								!rowsClaimedBySetDef.has(otherIndex) &&
								other.label.toLowerCase() === otherLabel &&
								normalizeLevel(other.level) === probed
						);
						if (stillNeedsKey) {
							stillNeededElsewhere = true;
							break;
						}
					}
					if (stillNeededElsewhere) {
						// The other row can still settle elsewhere after its exact
						// claim yields; keep this alias retryable instead of
						// dropping the row out of every later pending pass.
						sharedRefBlockedClaim = true;
						recordBlockedRef(index, ref);
						continue;
					}
				}
				// A ./ alias does not transfer the uploader's filename-stem
				// ownership to this label. Leave a unique stem owner's chart
				// available unless its rating names a different row.
				if (
					sharedObject &&
					!isDirectRawRef(ref, sharedObject.key) &&
					keyHasStemOwnerWithoutRatingConflict(sharedObject.key, probed, index)
				) {
					stemOwnerBlockedClaim = true;
					recordBlockedRef(index, ref);
					continue;
				}
				// A verified exact stem match is stronger than dependence on a
				// shared non-exact reference. Leave the shared object available
				// so the stem pass can settle the row's own chart first. Keep the
				// row pending in case capacity protection makes that stem claim yield.
				const exactStemKey = exactStemKeyByRowIndex.get(index);
				if (
					sharedObject &&
					sharedLabels &&
					sharedLabels.size > 1 &&
					exactStemKey &&
					exactStemKey !== sharedObject.key &&
					hasAvailableExactStemMatch(index) &&
					probed !== rowLevel &&
					!(await fallbackBackedDirectClaimWouldStrandRow(
						index,
						exactStemKey,
						sharedObject.key
					))
				) {
					// Keep the shared object out of the leftover reservations so
					// the row can retry it when capacity protection makes the
					// exact stem claim yield.
					keysDeferredForExactMatch.add(sharedObject.key);
					exactStemPreferenceBlockedClaim = true;
					continue;
				}
				// Do not consume a shared reference when this row has another
				// usable candidate (including a deferred nested alias) and
				// another unclaimed row has only this reference left.
				if (sharedObject && sharedLabels && sharedLabels.size > 1) {
					let rowHasOtherReferenceCandidate = false;
					if (firstIneligibleAliasIndex !== -1) {
						const aliasObject = resolveSetDefObject(refs[firstIneligibleAliasIndex]);
						rowHasOtherReferenceCandidate =
							!aliasObject ||
							!(await keyIsSoleReferenceForAnotherRow(aliasObject.key, index));
					}
					if (!rowHasOtherReferenceCandidate) {
						for (const [otherRefIndex, otherRef] of refs.entries()) {
							if (otherRefIndex === candidateIndex) continue;
							const otherObject = isSetDefRefUsableForRow(
								otherRef,
								index,
								label,
								rowLevel
							);
							if (!otherObject || otherObject.key === sharedObject.key) continue;
							const otherProbed =
								fileLevelByRef.get(otherRef) ??
								probedLevelByKey.get(otherObject.key);
							if (
								stemOnlyFallbackOwnerIndex(otherObject.key, otherProbed, index) !==
								-1
							)
								continue;
							if (await keyIsSoleReferenceForAnotherRow(otherObject.key, index))
								continue;
							rowHasOtherReferenceCandidate = true;
							break;
						}
					}
					let soleRefNeededElsewhere = false;
					for (const [otherIndex, otherFile] of dtxFiles.entries()) {
						if (otherIndex === index || rowsClaimedBySetDef.has(otherIndex)) continue;
						const otherLabel = otherFile.label.toLowerCase();
						if (otherLabel === label || !sharedLabels.has(otherLabel)) continue;
						const otherRefs = filesByLabel.get(otherLabel);
						if (!otherRefs?.length) continue;
						const otherLevel = normalizeLevel(otherFile.level);
						const otherUsableKeys = new Set<string>();
						let sharedKeyClaimable = false;
						for (const otherRef of otherRefs) {
							// This row's stem reservation is releasable while measuring
							// the other row's demand for the shared reference.
							const otherObject = isSetDefRefUsableForRow(
								otherRef,
								otherIndex,
								otherLabel,
								otherLevel,
								index
							);
							if (!otherObject) continue;
							otherUsableKeys.add(otherObject.key);
							if (otherObject.key === sharedObject.key) {
								const blockedByRawOwner =
									!isDirectRawRef(otherRef, otherObject.key) &&
									keyHasUnclaimedRawOwner(otherObject.key) &&
									!otherRefs.some(
										(candidateRef) =>
											resolveSetDefObject(candidateRef)?.key ===
												otherObject.key &&
											isDirectRawRef(candidateRef, otherObject.key)
									);
								if (!blockedByRawOwner) sharedKeyClaimable = true;
							}
						}
						if (
							sharedKeyClaimable &&
							otherUsableKeys.size === 1 &&
							otherUsableKeys.has(sharedObject.key) &&
							// Reciprocal yielding is only safe when the other
							// claimant has nowhere else to go; otherwise both
							// rows can defer until the leftover pass reserves
							// a chart neither of them took.
							!(await hasAvailableExactRatedFallback(
								otherIndex,
								sharedObject.key,
								exactStemKeyByRowIndex.get(otherIndex)
							))
						) {
							soleRefNeededElsewhere = true;
							break;
						}
					}
					const rowHasOtherUsableCandidate =
						rowHasOtherReferenceCandidate ||
						(soleRefNeededElsewhere &&
							(await hasAvailableExactRatedFallback(
								index,
								sharedObject.key,
								exactStemKey
							)));
					if (rowHasOtherUsableCandidate && soleRefNeededElsewhere) {
						// The skipped ref is usable and reserved for another
						// row, so a later missing ref must not claim this row
						// before its remaining resolved candidates are scanned.
						sharedRefBlockedClaim = true;
						recordBlockedRef(index, ref);
						if (
							!isCatalogEligibleKey(sharedObject.key) &&
							!isDirectRawRef(ref, sharedObject.key) &&
							firstIneligibleAliasIndex === -1
						) {
							firstIneligibleAliasIndex = candidateIndex;
						}
						continue;
					}
				}
				// Shared-reference demand settles first; after that, direct ownership
				// and eligible aliases still yield when taking this ordinary chart
				// strands other rows.
				if (
					sharedObject &&
					typeof probed === 'number' &&
					probed !== 0 &&
					isCatalogEligibleKey(sharedObject.key) &&
					(await fallbackBackedDirectClaimWouldStrandRow(index, sharedObject.key))
				) {
					if (!firstCapacityRejectedRef)
						firstCapacityRejectedRef = { candidateIndex, key: sharedObject.key };
					keysDeferredForExactMatch.add(sharedObject.key);
					if (deferBlockedClaims) {
						pendingSetDefClaimDeferrals.set(index, { ref, reason: 'rating' });
						deferClaim = true;
						// A deferred nested alias is this row's last resort; later
						// ordinary refs would pre-empt it before the stem pass.
						if (firstIneligibleAliasIndex !== -1) break;
					}
					continue;
				}
				// A stem-only row has no usable SET.def reference to retry. When this
				// row has another usable candidate, do not let a later raw
				// reference consume the stem-only row's filenamesake chart.
				if (sharedObject) {
					const stemOwnerIndex = stemOnlyFallbackOwnerIndex(
						sharedObject.key,
						probed,
						index
					);
					if (stemOwnerIndex !== -1) {
						const rowHasOtherUsableCandidate =
							firstIneligibleAliasIndex !== -1 ||
							refs.some((otherRef, otherRefIndex) => {
								if (otherRefIndex === candidateIndex) return false;
								const otherObject = isSetDefRefUsableWithReleasableStemOwner(
									otherRef,
									index,
									label,
									rowLevel
								);
								return Boolean(otherObject && otherObject.key !== sharedObject.key);
							});
						if (rowHasOtherUsableCandidate) {
							preservedStemKeyByRowIndex.set(stemOwnerIndex, sharedObject.key);
							// The row must stay pending like any other stem-owner
							// block, or a later missing reference claims it with no
							// key before its usable fallback is considered.
							stemOwnerBlockedClaim = true;
							recordBlockedRef(index, ref);
							continue;
						}
					}
				}
				// A nested copy can still serve a row with no better SET.def
				// candidate, but catalog-eligible/raw references later in slot
				// order are the uploader's ownership evidence. Look past the
				// alias first instead of letting it displace that chart.
				if (
					sharedObject &&
					!isCatalogEligibleKey(sharedObject.key) &&
					!isDirectRawRef(ref, sharedObject.key)
				) {
					if (firstIneligibleAliasIndex === -1)
						firstIneligibleAliasIndex = candidateIndex;
					continue;
				}
				deferClaim = false;
				refIndex = candidateIndex;
				break;
			}
			if (refIndex === -1 && allowIneligibleAliasFallback && firstCapacityRejectedRef) {
				refIndex = firstCapacityRejectedRef.candidateIndex;
				deferClaim = false;
				keysDeferredForExactMatch.delete(firstCapacityRejectedRef.key);
				pendingSetDefClaimDeferrals.delete(index);
			}
			let deferIneligibleAlias = false;
			if (refIndex === -1 && firstIneligibleAliasIndex !== -1) {
				// A nested alias is only a last resort; let eligible stem and
				// exact-rating candidates settle before claiming the copy.
				if (allowIneligibleAliasFallback) {
					refIndex = firstIneligibleAliasIndex;
				} else {
					deferIneligibleAlias = true;
					// A later rating/raw-owner block is what stopped the scan;
					// keep that stronger deferral rather than replacing it.
					if (!deferClaim) {
						pendingSetDefClaimDeferrals.set(index, {
							ref: refs[firstIneligibleAliasIndex],
							reason: 'ineligibleAlias'
						});
					}
				}
			}
			if (
				deferClaim ||
				deferIneligibleAlias ||
				(refIndex === -1 &&
					(stemOwnerBlockedClaim ||
						exactStemPreferenceBlockedClaim ||
						sharedRefBlockedClaim ||
						priorBlockedRefClaim))
			) {
				pendingSetDefClaims.add(index);
				if (!deferClaim && !deferIneligibleAlias) pendingSetDefClaimDeferrals.delete(index);
				continue;
			}
			pendingSetDefClaimDeferrals.delete(index);
			// Every remaining ref is provably another row's chart — leave
			// them for their true rows and let this row fall through to
			// the sorted fallback.
			if (refIndex === -1) continue;
			pendingSetDefClaims.delete(index);
			commitClaim(index, refs, refIndex);
		}
	};
	await claimSetDefRows(true);
	// Shared non-exact references are weaker evidence than a filename stem
	// whose probed rating exactly matches the row. Verify those stem matches
	// before the non-exact pass decides that a row depends on the shared file.
	const unclaimedRowCountByLabel = new Map<string, number>();
	dtxFiles.forEach((file, index) => {
		if (rowsClaimedBySetDef.has(index)) return;
		const label = file.label.toLowerCase();
		unclaimedRowCountByLabel.set(label, (unclaimedRowCountByLabel.get(label) ?? 0) + 1);
	});
	await Promise.all(
		dtxFiles.map(async (file, rowIndex) => {
			if (rowsClaimedBySetDef.has(rowIndex)) return;
			const label = file.label.toLowerCase();
			if (unclaimedRowCountByLabel.get(label) !== 1) return;
			const refs = filesByLabel.get(label);
			const hasSharedRef = refs?.some((ref) => {
				const object = resolveSetDefObject(ref);
				return Boolean(object && (labelsByResolvedKey.get(object.key)?.size ?? 0) > 1);
			});
			// An unresolved reference is weaker than a verified stem fallback,
			// even when no other label shares a ref: the claim loop needs the
			// exact stem match to keep the row pending past its missing file.
			const hasUnresolvedRef = refs?.some((ref) => !resolveSetDefObject(ref));
			if (!hasSharedRef && !hasUnresolvedRef) return;
			const stemKeys = (eligibleKeysByStem.get(label) ?? []).filter(
				(key) => !usedDtxKeys.has(key) && !keyIsAssignedToRow(key)
			);
			const stemKey = selectUniqueStemKey(stemKeys);
			if (!stemKey) return;
			const cachedProbed = probedLevelByKey.get(stemKey) ?? fileLevelByKey.get(stemKey);
			const probed =
				cachedProbed !== undefined
					? cachedProbed
					: await probeChartLevel(stemKey, CHART_LEVEL_DEEP_PROBE_BYTES);
			const effectiveProbed = probed === null ? 0 : probed;
			// A definitive probe result is evidence by object key even when it
			// does not match this row — a confirmed zero must stop later guards
			// treating the stem as an unprobed, still-viable fallback.
			if (effectiveProbed !== undefined) probedLevelByKey.set(stemKey, effectiveProbed);
			if (effectiveProbed === normalizeLevel(file.level)) {
				exactStemKeyByRowIndex.set(rowIndex, stemKey);
			}
		})
	);
	await claimSetDefRows(false, true);
	await claimSetDefRows(false, true, true);
	const keysLeftForExactMatch = new Set<string>();
	const retainedLevelZeroRootKeys = new Set<string>();
	const exactLevelHasRowWithoutAliasCoverage = (level: number): boolean => {
		const rowIndexes = dtxFiles.flatMap((file, index) =>
			!rowsClaimedBySetDef.has(index) && normalizeLevel(file.level) === level ? [index] : []
		);
		const unclaimedRowIndexes = dtxFiles.flatMap((_, index) =>
			rowsClaimedBySetDef.has(index) ? [] : [index]
		);
		// Exact-level rows are matched last so shared-alias contention strands
		// them, not other rows: an exact row that still finds an alias after all
		// other demand is covered does not need its exact chart preserved.
		const exactRowIndexSet = new Set(rowIndexes);
		const prioritizedRowIndexes = [
			...unclaimedRowIndexes.filter((index) => !exactRowIndexSet.has(index)),
			...unclaimedRowIndexes.filter((index) => exactRowIndexSet.has(index))
		];
		const aliasCoveredRows = new Set(
			maximumKeyCoverage(prioritizedRowIndexes, usableIneligibleAliasKeysFor).values()
		);
		return rowIndexes.some((index) => !aliasCoveredRows.has(index));
	};
	// Unclaimed refs (surplus files, or provably another row's chart that
	// was never claimed) still name charts under a set.def label —
	// reserve their objects so the sorted fallback cannot bind them to
	// an unrelated row. One exception: a leftover object can be an
	// unclaimed row's own file. The desktop keys its SET.def label lookup
	// by the raw #LxFILE value, so a `./` or subdirectory prefix misses
	// and the row stores the filename stem instead (fallback_level_label:
	// SOLO for solo.dtx). A unique unclaimed row whose label equals the
	// resolved file's stem takes the object; ambiguity keeps the file
	// reserved. The stem claim is limited to objects directly at the
	// simfile root or beside the selected set.def — a deeper nested file
	// sharing the basename (extras/solo.dtx next to solo.dtx) is never a
	// row's chart — and a zero-probed file only claims a legacy/manual
	// level-zero row, since ordinary uploads never produce a row for an
	// unrated chart. When the resolved object sits
	// beside a nested set.def but an unused root chart carries the same
	// stem, the root file wins the row: stem labels catalog the
	// uploader's song-folder file, not a stray copy that merely borrowed
	// the leftover ref's filename. That preference holds only when the
	// root copy probes as a rated chart — an unrated (#DLEVEL 0 or
	// absent) same-stem file can never be a row's source, so it must not
	// displace the set.def sibling.
	for (const refs of filesByLabel.values()) {
		for (const ref of refs) {
			const object = resolveSetDefObject(ref);
			if (!object || usedDtxKeys.has(object.key)) continue;
			let isUnratedLeftover = false;
			let deferForStemRow = false;
			if (isCatalogEligibleKey(object.key)) {
				let leftoverLevel: number | null | undefined = fileLevelByRef.get(ref);
				if (leftoverLevel === undefined) {
					leftoverLevel = await probeChartLevel(object.key);
					if (leftoverLevel !== undefined) {
						fileLevelByRef.set(ref, leftoverLevel ?? 0);
					}
				}
				isUnratedLeftover = leftoverLevel === 0 || leftoverLevel === null;
				if (isUnratedLeftover && !hasUnclaimedLevelZeroRow()) {
					usedDtxKeys.add(object.key);
					continue;
				}
				const stem = r2FileName(object.key)
					.replace(/\.dtx$/i, '')
					.toLowerCase();
				const stemRowIndexes: number[] = [];
				dtxFiles.forEach((file, index) => {
					if (
						!rowsClaimedBySetDef.has(index) &&
						file.label.toLowerCase() === stem &&
						(!isUnratedLeftover || normalizeLevel(file.level) === 0)
					) {
						stemRowIndexes.push(index);
					}
				});
				const stemRowIndex = stemRowIndexes.length === 1 ? stemRowIndexes[0] : -1;
				// A shared rating is not evidence that the leftover belongs to a
				// different row: every equal-rated row would make a same-stem ref
				// look like a stranger's chart, and the exact-rating fallback could
				// then hand this row the nested copy instead of its own root file.
				// Only a rating that differs from the stem row's own level names
				// another row.
				const stemRowLevel =
					stemRowIndex >= 0 ? normalizeLevel(dtxFiles[stemRowIndex].level) : undefined;
				const exactOwnerStillNeedsKey =
					typeof leftoverLevel === 'number' &&
					dtxFiles.some(
						(file, index) =>
							!rowsClaimedBySetDef.has(index) &&
							normalizeLevel(file.level) === leftoverLevel
					) &&
					(isDirectRawRef(ref, object.key) ||
						exactLevelHasRowWithoutAliasCoverage(leftoverLevel));
				const leftoverNamesAnotherRow =
					typeof leftoverLevel === 'number' &&
					leftoverLevel !== 0 &&
					leftoverLevel !== stemRowLevel &&
					exactOwnerStillNeedsKey &&
					dtxFiles.some(
						(file, index) =>
							index !== stemRowIndex &&
							!rowsClaimedBySetDef.has(index) &&
							normalizeLevel(file.level) === leftoverLevel
					);
				if (leftoverNamesAnotherRow && typeof leftoverLevel === 'number') {
					keysLeftForExactMatch.add(object.key);
					probedLevelByKey.set(object.key, leftoverLevel);
				}
				if (
					keysDeferredForExactMatch.has(object.key) &&
					typeof leftoverLevel === 'number' &&
					exactOwnerStillNeedsKey
				) {
					keysLeftForExactMatch.add(object.key);
					probedLevelByKey.set(object.key, leftoverLevel);
				}
				const leftoverRatingAgrees =
					typeof leftoverLevel === 'number' && leftoverLevel === stemRowLevel;
				// A stem row that can still fall back to its own unused alias must
				// not take the only ordinary chart another unclaimed row needs.
				const leftoverWouldStrandAliasRow =
					stemRowIndexes.length === 1 &&
					!leftoverNamesAnotherRow &&
					leftoverRatingAgrees &&
					(await fallbackBackedDirectClaimWouldStrandRow(stemRowIndexes[0], object.key));
				if (leftoverWouldStrandAliasRow) {
					keysLeftForExactMatch.add(object.key);
					if (typeof leftoverLevel === 'number') {
						probedLevelByKey.set(object.key, leftoverLevel);
					}
				}
				deferForStemRow =
					stemRowIndexes.length === 1 &&
					!leftoverNamesAnotherRow &&
					!leftoverRatingAgrees;
				if (
					stemRowIndexes.length === 1 &&
					!leftoverNamesAnotherRow &&
					leftoverRatingAgrees &&
					!leftoverWouldStrandAliasRow
				) {
					let claimObject = object;
					if (!isTopLevelR2Key(object.key, prefix)) {
						const rootCandidate = dtxObjects.find(
							(candidate) =>
								isTopLevelR2Key(candidate.key, prefix) &&
								!usedDtxKeys.has(candidate.key) &&
								r2FileName(candidate.key)
									.replace(/\.dtx$/i, '')
									.toLowerCase() === stem
						);
						if (rootCandidate) {
							// Read deeper than the pairing window: a
							// #DLEVEL behind a long header is still a
							// valid rating. A file outgrowing the window
							// reports unprobed — nothing is proven — so
							// the sibling keeps the row.
							const rootLevel = await probeChartLevel(
								rootCandidate.key,
								CHART_LEVEL_DEEP_PROBE_BYTES
							);
							if (typeof rootLevel === 'number') {
								probedLevelByKey.set(rootCandidate.key, rootLevel);
							} else if (rootLevel === null) {
								// A complete read with no #DLEVEL is confirmed unrated,
								// which the exact-level fallback represents as zero.
								probedLevelByKey.set(rootCandidate.key, 0);
							}
							const rootNamesAnotherRow =
								typeof rootLevel === 'number' &&
								rootLevel !== 0 &&
								rootLevel !== stemRowLevel &&
								dtxFiles.some(
									(file, index) =>
										index !== stemRowIndexes[0] &&
										normalizeLevel(file.level) === rootLevel
								);
							const rootIsUnrated = rootLevel === 0 || rootLevel === null;
							const anotherLevelZeroRowNeedsChart =
								rootIsUnrated &&
								dtxFiles.some(
									(file, index) =>
										index !== stemRowIndexes[0] &&
										!rowsClaimedBySetDef.has(index) &&
										normalizeLevel(file.level) === 0
								);
							if (
								typeof rootLevel === 'number' &&
								rootLevel !== 0 &&
								!rootNamesAnotherRow
							) {
								claimObject = rootCandidate;
							} else if (!rootNamesAnotherRow) {
								// Unrated or unprobed: the sibling keeps this row. Keep a
								// confirmed-unrated root available for another level-zero
								// row, but rank it after ordinary zero-level candidates —
								// it is still a copy of the stem row's chart. Without such
								// a row, reserve it from positional fallback.
								if (anotherLevelZeroRowNeedsChart) {
									retainedLevelZeroRootKeys.add(rootCandidate.key);
								} else {
									usedDtxKeys.add(rootCandidate.key);
								}
							}
							// A positive rating naming another row is stronger ownership
							// evidence than the stem: leave the root unused so the exact-
							// rating fallback can bind it to that row.
						}
					}
					if (claimObject !== object) {
						sameStemAlternativeKeys.add(object.key);
						if (typeof leftoverLevel === 'number') {
							probedLevelByKey.set(object.key, leftoverLevel);
						}
					}
					rowsClaimedBySetDef.add(stemRowIndexes[0]);
					setMatchedKey(stemRowIndexes[0], claimObject.key);
					usedDtxKeys.add(claimObject.key);
				}
			}
			// Preserve unrated objects while a level-zero row stays unclaimed
			// so zero-level exact/positional matching can still bind them.
			if (
				!keysLeftForExactMatch.has(object.key) &&
				!keysDeferredForExactMatch.has(object.key) &&
				!sameStemAlternativeKeys.has(object.key) &&
				!deferForStemRow &&
				(!isUnratedLeftover || !hasUnclaimedLevelZeroRow())
			) {
				usedDtxKeys.add(object.key);
			}
		}
	}

	// Bind still-unclaimed rows to a unique unused chart whose filename
	// stem equals the row label — parse_dtx_folder catalogs unlisted
	// charts under their stem, so a one-to-one stem match is likely the
	// row's own file, not a positional guess. Likely, not provably: the
	// stem match claims the row when the candidate's probed #DLEVEL
	// equals the row's level on the normalized scale — the same identity
	// check the set.def claim loop applies to named refs — OR when its
	// rating names no catalog row at all: the uploader replaces charts
	// in place, so a re-rated file keeps its filename while its stored
	// row level stays stale, and only a rating identifying a DIFFERENT
	// row disproves the name match. A confirmed unrated candidate
	// (explicit #DLEVEL 0 or a complete-read miss) never produced a row,
	// so it is reserved rather than left for the positional fallback to
	// bind to an unrelated row. The same root-or-set.def-sibling scope
	// as the leftover-ref stem claim applies: deeper nested files are
	// never a row's chart. Stems or labels shared by more than one
	// candidate stay ambiguous and fall through to the sorted fallback,
	// whose level/filename pairing can otherwise swap difficulties when
	// the two orders disagree.
	//
	// The pass runs twice. Before the sorted fallback it claims only
	// name-and-rating agreements: a mismatched-rating stem match is a
	// weaker signal than another file's exact rating (a re-rated
	// Basic.dtx whose probe names no row is not the Basic row's chart
	// when 01.dtx probes the Basic level), so those claims defer until
	// exact-rating claims have settled and the stem heuristic applies
	// only to leftover rows and files.

	// A direct SET.def reference deferred only because an already claimed
	// row shares its probed rating is stronger evidence than a mismatched
	// filename-stem claim; let the pending-claim retry run first.
	const hasPendingDirectRefDeferredByClaimedRating = (rowIndex: number): boolean => {
		if (!pendingSetDefClaims.has(rowIndex)) return false;
		const deferral = pendingSetDefClaimDeferrals.get(rowIndex);
		if (!deferral || deferral.reason !== 'rating') return false;
		const object = resolveSetDefObject(deferral.ref);
		if (!object || keyIsAssignedToRow(object.key)) return false;
		if (!isDirectRawRef(deferral.ref, object.key) || !isCatalogEligibleKey(object.key))
			return false;
		const row = dtxFiles[rowIndex];
		const refs = filesByLabel.get(row.label.toLowerCase());
		if (!refs) return false;
		const remainingDirectRefKeys = new Set<string>();
		for (const ref of refs) {
			const refObject = resolveSetDefObject(ref);
			if (
				!refObject ||
				keyIsAssignedToRow(refObject.key) ||
				!isDirectRawRef(ref, refObject.key) ||
				!isCatalogEligibleKey(refObject.key)
			)
				continue;
			const probed = fileLevelByRef.get(ref) ?? probedLevelByKey.get(refObject.key);
			if (probed === 0) continue;
			remainingDirectRefKeys.add(refObject.key);
		}
		if (remainingDirectRefKeys.size !== 1 || !remainingDirectRefKeys.has(object.key))
			return false;
		const rowLevel = normalizeLevel(row.level);
		const probed = fileLevelByRef.get(deferral.ref) ?? probedLevelByKey.get(object.key);
		if (typeof probed !== 'number' || probed === 0 || probed === rowLevel) return false;
		const namesUnclaimedRow = dtxFiles.some(
			(other, otherIndex) =>
				otherIndex !== rowIndex &&
				!rowsClaimedBySetDef.has(otherIndex) &&
				normalizeLevel(other.level) === probed
		);
		const namesClaimedRow = dtxFiles.some(
			(other, otherIndex) =>
				otherIndex !== rowIndex &&
				rowsClaimedBySetDef.has(otherIndex) &&
				normalizeLevel(other.level) === probed
		);
		return !namesUnclaimedRow && namesClaimedRow;
	};
	const stemDeepProbedKeys = new Set<string>();
	const claimStemMatchedRows = async (
		exactOnly: boolean,
		skipRowsWithOrdinaryExactMatches = false
	): Promise<void> => {
		const unusedKeysByStem = new Map<string, string[]>();
		for (const key of dtxObjectKeys) {
			if (usedDtxKeys.has(key)) continue;
			if (!isCatalogEligibleKey(key)) continue;
			const stem = stemByKey.get(key) ?? '';
			const keys = unusedKeysByStem.get(stem);
			if (keys) keys.push(key);
			else unusedKeysByStem.set(stem, [key]);
		}
		const unclaimedRowsByLabel = new Map<string, number[]>();
		dtxFiles.forEach((file, index) => {
			if (rowsClaimedBySetDef.has(index)) return;
			const label = file.label.toLowerCase();
			const rows = unclaimedRowsByLabel.get(label);
			if (rows) rows.push(index);
			else unclaimedRowsByLabel.set(label, [index]);
		});
		// A probed rating equal to a DIFFERENT unclaimed row's level names that
		// row's chart — the same disqualification the set.def claim loop applies —
		// so the file must not claim this row on its stem alone.
		for (const [stem, keys] of unusedKeysByStem) {
			const rows = unclaimedRowsByLabel.get(stem);
			// A root chart and a set.def-sibling copy sharing the stem are not
			// interchangeable: parse_dtx_folder catalogs the root file, so the
			// lone root key is the row's candidate and the nested copy stays
			// out of the positional fallback's reach.
			const rootKeys =
				keys.length > 1 ? keys.filter((k) => isTopLevelR2Key(k, prefix)) : keys;
			const stemKeys = rootKeys.length === 1 ? rootKeys : keys;
			if (stemKeys.length !== 1 || rows?.length !== 1) continue;
			const stemKey = stemKeys[0];
			// Read deeper than the pairing window like the root stem-claim
			// path — a #DLEVEL behind a long header is still a valid rating.
			let probed: number | null | undefined = probedLevelByKey.get(stemKey);
			if (probed === undefined && !stemDeepProbedKeys.has(stemKey)) {
				stemDeepProbedKeys.add(stemKey);
				probed = await probeChartLevel(stemKey, CHART_LEVEL_DEEP_PROBE_BYTES);
				if (typeof probed === 'number') probedLevelByKey.set(stemKey, probed);
				else if (probed === null) probedLevelByKey.set(stemKey, 0);
			}
			const rowLevel = normalizeLevel(dtxFiles[rows[0]].level);
			const effectiveProbed = probed === null ? 0 : probed;
			const namesDifferentRow =
				typeof effectiveProbed === 'number' &&
				effectiveProbed !== rowLevel &&
				dtxFiles.some(
					(file, index) =>
						!rowsClaimedBySetDef.has(index) &&
						normalizeLevel(file.level) === effectiveProbed
				);
			const hasOrdinaryExactMatch =
				skipRowsWithOrdinaryExactMatches &&
				dtxObjectKeys.some(
					(key) =>
						key !== stemKey &&
						!usedDtxKeys.has(key) &&
						!sameStemAlternativeKeys.has(key) &&
						!(rowLevel === 0 && retainedLevelZeroRootKeys.has(key)) &&
						isCatalogEligibleKey(key) &&
						probedLevelByKey.get(key) === rowLevel
				);
			const defersForPendingDirectRef =
				!exactOnly &&
				effectiveProbed !== rowLevel &&
				hasPendingDirectRefDeferredByClaimedRating(rows[0]);
			if (defersForPendingDirectRef) pendingDirectRefRows.add(rows[0]);
			const otherUnclaimedRowIndexes = dtxFiles.flatMap((_, index) =>
				index !== rows[0] && !rowsClaimedBySetDef.has(index) ? [index] : []
			);
			const aliasCoveredRows = new Set(
				maximumKeyCoverage(otherUnclaimedRowIndexes, usableIneligibleAliasKeysFor).values()
			);
			const ordinaryDemandRowIndexes = otherUnclaimedRowIndexes.filter(
				(index) => !aliasCoveredRows.has(index)
			);
			const outsideOrdinaryDemand = ordinaryDemandRowIndexes.length;
			const rowHasUsableFallback = hasUsableSetDefFallback(rows[0], stemKey);
			const levelZeroRowsRemainAfterClaim = hasUnclaimedLevelZeroRow(new Set([rows[0]]));
			const releasableReservedReferenceKeys = await collectReleasableReservedReferenceKeys(
				ordinaryDemandRowIndexes,
				rows[0],
				stemKey
			);
			let ordinaryKeyCount = 0;
			if (rowHasUsableFallback && outsideOrdinaryDemand > 0) {
				const uncertainOrdinaryKeys: string[] = [];
				for (const key of dtxObjectKeys) {
					if (key === stemKey) continue;
					if (releasableReservedReferenceKeys.has(key)) {
						ordinaryKeyCount += 1;
						continue;
					}
					if (!countsAsOrdinaryFallbackCapacity(key, levelZeroRowsRemainAfterClaim)) {
						continue;
					}
					if (levelZeroRowsRemainAfterClaim) {
						ordinaryKeyCount += 1;
						continue;
					}
					const knownLevel = fileLevelByKey.get(key) ?? probedLevelByKey.get(key);
					if (knownLevel === 0) continue;
					if (typeof knownLevel === 'number') {
						ordinaryKeyCount += 1;
					} else {
						uncertainOrdinaryKeys.push(key);
					}
				}
				let probeCursor = 0;
				while (
					ordinaryKeyCount < outsideOrdinaryDemand &&
					ordinaryKeyCount + (uncertainOrdinaryKeys.length - probeCursor) >=
						outsideOrdinaryDemand &&
					probeCursor < uncertainOrdinaryKeys.length
				) {
					const needed = outsideOrdinaryDemand - ordinaryKeyCount;
					const batch = uncertainOrdinaryKeys.slice(probeCursor, probeCursor + needed);
					probeCursor += batch.length;
					const probedLevels = await Promise.all(
						batch.map((key) => probeChartLevel(key))
					);
					for (const level of probedLevels) {
						if (level !== 0 && level !== null) {
							ordinaryKeyCount += 1;
						}
					}
				}
			}
			const equalLevelRowsWithoutAlias = otherUnclaimedRowIndexes.filter(
				(index) =>
					normalizeLevel(dtxFiles[index].level) === rowLevel &&
					!hasUsableIneligibleAlias(index)
			).length;
			const exactOrdinaryKeyCount = dtxObjectKeys.filter(
				(key) =>
					((!usedDtxKeys.has(key) &&
						isCatalogEligibleKey(key) &&
						!sameStemAlternativeKeys.has(key)) ||
						releasableReservedReferenceKeys.has(key)) &&
					probedLevelByKey.get(key) === rowLevel
			).length;
			const aliasRowMustYieldExactStem =
				rowHasUsableFallback &&
				((effectiveProbed === rowLevel &&
					equalLevelRowsWithoutAlias > 0 &&
					exactOrdinaryKeyCount <= equalLevelRowsWithoutAlias) ||
					(outsideOrdinaryDemand > 0 && ordinaryKeyCount < outsideOrdinaryDemand));
			if (aliasRowMustYieldExactStem) {
				// The SET.def reference is this row's plan now; drop the stem
				// preference so the pending retry can claim it instead of
				// deferring the reference again.
				exactStemKeyByRowIndex.delete(rows[0]);
			}
			if (
				typeof effectiveProbed === 'number' &&
				!namesDifferentRow &&
				!hasOrdinaryExactMatch &&
				!defersForPendingDirectRef &&
				!aliasRowMustYieldExactStem &&
				(exactOnly ? effectiveProbed === rowLevel : effectiveProbed !== 0 || rowLevel === 0)
			) {
				rowsClaimedBySetDef.add(rows[0]);
				setMatchedKey(rows[0], stemKey);
				usedDtxKeys.add(stemKey);
				// When a root chart wins a stem shared with a set.def-sibling copy,
				// the copy is the same filename in another directory — a duplicate,
				// not a positional candidate for a different row. A copy the
				// leftover-ref pass reserved for another row's exact rating keeps
				// that claim; positional pairing excludes it.
				if (rootKeys.length === 1) {
					for (const duplicateKey of keys) {
						if (duplicateKey === stemKey) continue;
						sameStemAlternativeKeys.add(duplicateKey);
					}
				}
			} else if (
				(probed === 0 || probed === null) &&
				rowLevel !== 0 &&
				!hasUnclaimedLevelZeroRow()
			) {
				usedDtxKeys.add(stemKey);
			}
			// An unprobed read or a rating that names a different chart proves
			// nothing either way — leave the row and the key to the fallback.
		}
	};
	await claimStemMatchedRows(true);
	await claimSetDefRows(false, true, true);

	// Content-verify the remaining charts before pairing positionally:
	// filename order is not a difficulty signal (numbered exports like
	// 01.dtx/02.dtx can rate 6.00 then 4.50 on the normalized scale), so
	// pairing sorted rows with sorted keys swaps charts whenever the two
	// orders disagree. Probe each remaining object's #DLEVEL like the
	// set.def claim loop does: each row takes the first unused key whose
	// probed level equals its own — identical metadata means that file
	// IS the row's chart. A proven-unrated object (explicit #DLEVEL 0 or
	// a complete-read miss) is reserved — parse_dtx_folder never
	// cataloged it. A probed key still unused after exact matching only
	// disagrees with the upload metadata — like the set.def claim loop,
	// a level disqualifies a file only when it names a DIFFERENT row's
	// chart — so it stays positional rather than being reserved.
	// Unprobed keys stay positional too.
	const fallbackRows = dtxFiles
		.map((file, index) => ({ file, index }))
		.filter(({ index }) => !rowsClaimedBySetDef.has(index))
		.sort(
			(a, b) =>
				normalizeLevel(a.file.level) - normalizeLevel(b.file.level) || a.index - b.index
		);
	if (fallbackRows.length > 0) {
		await Promise.all(
			dtxObjectKeys.map(async (key) => {
				// Stem-claim candidates already carry a deeper probe result —
				// re-reading the shorter window could only downgrade a found
				// #DLEVEL to "unprobed".
				if (usedDtxKeys.has(key) || probedLevelByKey.has(key)) {
					if (
						!usedDtxKeys.has(key) &&
						probedLevelByKey.get(key) === 0 &&
						!hasUnclaimedLevelZeroRow()
					) {
						usedDtxKeys.add(key);
					}
					return;
				}
				// Below both catalog dirs a chart can never claim a row, so
				// probing its header spends an R2 read no pass consumes.
				if (!isCatalogEligibleKey(key)) return;
				const level = await probeChartLevel(key);
				if (level === undefined) return;
				if (level === null || level === 0) {
					if (hasUnclaimedLevelZeroRow()) probedLevelByKey.set(key, 0);
					else usedDtxKeys.add(key);
					return;
				}
				probedLevelByKey.set(key, level);
			})
		);
		await claimStemMatchedRows(false, true);
		// A pending row with no filename-stem candidate still needs its
		// direct reference retried before retained copies reach the fallback.
		for (const rowIndex of pendingSetDefClaims) {
			if (hasPendingDirectRefDeferredByClaimedRating(rowIndex)) {
				pendingDirectRefRows.add(rowIndex);
			}
		}
		const exactFallbackRows = fallbackRows.filter(
			({ index }) => !rowsClaimedBySetDef.has(index)
		);
		// Rows sharing a normalized level are indistinguishable by rating
		// alone, so within an equal-rated group an unprobed key is as
		// plausible a match as a probed one — but only on a shortage.
		// When the group has enough exact-rated candidates, an earlier
		// unprobed key belongs to another row's positional claim and
		// consuming it displaces the whole tail. Each group's candidate
		// set therefore reserves probed matches first, fills only the
		// shortage with unprobed keys, and pairs the selected keys to
		// its rows in uploader filename order — otherwise the first row
		// consumes a probed key that positionally belongs to a later row
		// and the skipped unprobed key binds the wrong row. A uniquely-
		// rated row still requires an exact probed match; unprobed keys
		// stay positional there.
		const levelGroups: (typeof fallbackRows)[] = [];
		for (let groupStart = 0; groupStart < exactFallbackRows.length;) {
			const groupLevel = normalizeLevel(exactFallbackRows[groupStart].file.level);
			let groupEnd = groupStart + 1;
			while (
				groupEnd < exactFallbackRows.length &&
				normalizeLevel(exactFallbackRows[groupEnd].file.level) === groupLevel
			) {
				groupEnd += 1;
			}
			levelGroups.push(exactFallbackRows.slice(groupStart, groupEnd));
			groupStart = groupEnd;
		}
		// Retained same-stem copies are duplicates; try ordinary charts first and
		// use a copy only to fill a shortage.
		const isRetainedCopyKey = (key: string, groupLevel: number): boolean =>
			sameStemAlternativeKeys.has(key) ||
			(groupLevel === 0 && retainedLevelZeroRootKeys.has(key));
		const orderExactCandidates = (groupLevel: number, keys: string[]): string[] => {
			const isCopy = (key: string): boolean => isRetainedCopyKey(key, groupLevel);
			return [...keys.filter((key) => !isCopy(key)), ...keys.filter(isCopy)];
		};
		// Pass 1: claim groups whose full row count can be satisfied by exact
		// probed matches before any shortage fill runs, so a later exact match
		// (e.g. Expert/80) clears its slot and key before equal-rated shortage
		// fills run.
		const deferredGroups: (typeof fallbackRows)[] = [];
		const usableAliasKeyFor = (rowIndex: number): string | undefined =>
			usableIneligibleAliasKeysFor(rowIndex)[0];
		const usableAliasKeysFor = usableIneligibleAliasKeysFor;
		const ordinaryDemandCountExcluding = (excludedRowIndexes: ReadonlySet<number>): number => {
			const demandRows = fallbackRows.filter(
				(row) => !rowsClaimedBySetDef.has(row.index) && !excludedRowIndexes.has(row.index)
			);
			return demandRows.length - maximumAliasCoverage(demandRows.map((row) => row.index));
		};
		const keyIsOnlyFilenameMatchForOtherRow = (
			key: string,
			groupRowIndexes: ReadonlySet<number>
		): boolean => {
			const ownerIndex = uniqueUnclaimedStemOwnerIndex(key);
			if (ownerIndex === -1 || groupRowIndexes.has(ownerIndex)) return false;
			if (hasUsableIneligibleAlias(ownerIndex)) return false;
			const deferral = pendingSetDefClaimDeferrals.get(ownerIndex);
			if (deferral?.reason === 'rating') {
				const object = resolveSetDefObject(deferral.ref);
				if (
					object &&
					object.key !== key &&
					!keyIsAssignedToRow(object.key) &&
					isDirectRawRef(deferral.ref, object.key) &&
					isCatalogEligibleKey(object.key)
				)
					return false;
			}
			return true;
		};
		const keyHasDifferentlyRatedStemOwner = (key: string, targetLevel: number): boolean => {
			const ownerIndex = uniqueUnclaimedStemOwnerIndex(key);
			return ownerIndex !== -1 && normalizeLevel(dtxFiles[ownerIndex].level) !== targetLevel;
		};
		for (const groupRows of levelGroups) {
			const groupLevel = normalizeLevel(groupRows[0].file.level);
			const groupSize = groupRows.length;
			const groupHasUsableAlias = groupRows.some((row) => usableAliasKeyFor(row.index));
			// Alias-covered rows must not consume the ordinary charts that
			// rows without aliases still need just to stay linked.
			const groupRowIndexes = new Set(groupRows.map((row) => row.index));
			const groupAliasKeys = new Set(
				groupRows.flatMap((row) => usableAliasKeysFor(row.index))
			);
			const levelZeroRowsRemainAfterClaim = hasUnclaimedLevelZeroRow(groupRowIndexes);
			const ordinaryKeyCount = dtxObjectKeys.filter((key) =>
				countsAsOrdinaryFallbackCapacity(key, levelZeroRowsRemainAfterClaim)
			).length;
			const outsideOrdinaryDemand = ordinaryDemandCountExcluding(groupRowIndexes);
			const exactOrdinaryKeyCount = dtxObjectKeys.filter(
				(key) =>
					!usedDtxKeys.has(key) &&
					isCatalogEligibleKey(key) &&
					!sameStemAlternativeKeys.has(key) &&
					probedLevelByKey.get(key) === groupLevel
			).length;
			const allUsableAliasKeys = new Set(
				fallbackRows.flatMap((row) => usableAliasKeysFor(row.index))
			);
			// Aliases on rows this exact assignment claims are abandoned. They
			// cannot satisfy ordinary demand themselves, but they still join the
			// final deep-only positional pool and can break its one-to-one count.
			const usableAliasKeysOutsideGroup = new Set(
				fallbackRows.flatMap((row) =>
					groupRowIndexes.has(row.index) || rowsClaimedBySetDef.has(row.index)
						? []
						: usableAliasKeysFor(row.index)
				)
			);
			const abandonedAliasKeyCount = dtxObjectKeys.filter(
				(key) =>
					allUsableAliasKeys.has(key) &&
					!usableAliasKeysOutsideGroup.has(key) &&
					!usedDtxKeys.has(key) &&
					!sameStemAlternativeKeys.has(key)
			).length;
			const nestedFallbackKeyCount = dtxObjectKeys.filter(
				(key) =>
					!usedDtxKeys.has(key) &&
					!isCatalogEligibleKey(key) &&
					!sameStemAlternativeKeys.has(key) &&
					!allUsableAliasKeys.has(key)
			).length;
			const exactMatchExhaustsEligiblePool =
				ordinaryKeyCount === groupSize &&
				exactOrdinaryKeyCount >= groupSize &&
				nestedFallbackKeyCount === outsideOrdinaryDemand &&
				abandonedAliasKeyCount === 0;
			const aliasGroupNeedsDeferredAssignment =
				groupAliasKeys.size > 0 &&
				ordinaryKeyCount - groupSize < outsideOrdinaryDemand &&
				!exactMatchExhaustsEligiblePool;
			if (aliasGroupNeedsDeferredAssignment) {
				deferredGroups.push(groupRows);
				continue;
			}
			const selectedKeys = new Set<string>();
			for (const key of orderExactCandidates(groupLevel, dtxObjectKeys)) {
				if (selectedKeys.size === groupSize) break;
				if (usedDtxKeys.has(key) || !isCatalogEligibleKey(key)) continue;
				if (keyIsOnlyFilenameMatchForOtherRow(key, groupRowIndexes)) continue;
				if (probedLevelByKey.get(key) === groupLevel) selectedKeys.add(key);
			}
			// An exact rating is stronger than a mismatched stem heuristic when
			// the claimant has no unowned exact chart, alias, or stem fallback.
			if (
				selectedKeys.size === 0 &&
				groupSize === 1 &&
				!groupHasUsableAlias &&
				!rowHasOwnStemFallback(groupRows[0].index)
			) {
				for (const key of orderExactCandidates(groupLevel, dtxObjectKeys)) {
					if (usedDtxKeys.has(key) || !isCatalogEligibleKey(key)) continue;
					if (probedLevelByKey.get(key) !== groupLevel) continue;
					if (!keyHasDifferentlyRatedStemOwner(key, groupLevel)) continue;
					selectedKeys.add(key);
					break;
				}
			}
			if (selectedKeys.size < groupSize && groupSize > 1) {
				deferredGroups.push(groupRows);
				continue;
			}
			if (
				groupSize === 1 &&
				groupHasUsableAlias &&
				[...selectedKeys].some((key) =>
					keyIsOnlyFilenameMatchForOtherRow(key, groupRowIndexes)
				)
			)
				continue;
			const candidates = orderExactCandidates(
				groupLevel,
				dtxObjectKeys.filter((key) => selectedKeys.has(key))
			);
			for (const [candidateIndex, row] of groupRows.entries()) {
				const key = candidates[candidateIndex];
				if (!key) break;
				// A row waiting on its direct SET.def reference may take an
				// ordinary exact match, but not a retained copy; the pending
				// retry below gets that reference back first.
				if (pendingDirectRefRows.has(row.index) && isRetainedCopyKey(key, groupLevel))
					continue;
				rowsClaimedBySetDef.add(row.index);
				setMatchedKey(row.index, key);
				usedDtxKeys.add(key);
			}
		}
		if (pendingDirectRefRows.size > 0) {
			const deferredGroupRowIndexes = new Set(
				deferredGroups.flatMap((group) => group.map((row) => row.index))
			);
			const remainingRowsByPos = fallbackRows
				.filter((row) => !rowsClaimedBySetDef.has(row.index))
				.sort((a, b) => a.index - b.index);
			const positionalKeys = dtxObjectKeys
				.filter((key) => !usedDtxKeys.has(key) && isCatalogEligibleKey(key))
				.sort(
					(a, b) =>
						Number(sameStemAlternativeKeys.has(a)) -
						Number(sameStemAlternativeKeys.has(b))
				);
			// Sorted rank proves a slot owner only when the remaining key and
			// row counts match; with a surplus file it needs a catalog stem
			// owner so an uncataloged chart cannot suppress a listed retry.
			const hasOneToOneSlots = positionalKeys.length === remainingRowsByPos.length;
			const retryRows = new Set<number>();
			for (const rowIndex of pendingDirectRefRows) {
				if (!deferredGroupRowIndexes.has(rowIndex)) {
					retryRows.add(rowIndex);
					continue;
				}
				const row = dtxFiles[rowIndex];
				const rowLevel = normalizeLevel(row.level);
				const pos = remainingRowsByPos.findIndex((entry) => entry.index === rowIndex);
				const slotKey = pos >= 0 ? positionalKeys[pos] : undefined;
				// An ordinary exact match in this row's uploader slot settles
				// first; retrying the re-rated direct reference here would give
				// the slot file to the other row.
				const slotHasStemOwner =
					slotKey !== undefined &&
					dtxFiles.some(
						(file, index) =>
							!rowsClaimedBySetDef.has(index) &&
							file.label.toLowerCase() ===
								r2FileName(slotKey)
									.replace(/\.dtx$/i, '')
									.toLowerCase()
					);
				if (
					slotKey !== undefined &&
					!isRetainedCopyKey(slotKey, rowLevel) &&
					probedLevelByKey.get(slotKey) === rowLevel &&
					(hasOneToOneSlots || slotHasStemOwner)
				)
					continue;
				retryRows.add(rowIndex);
			}
			if (retryRows.size > 0) {
				await claimSetDefRows(false, true, true, retryRows);
			}
		}
		const aliasKeyCounts = new Map<string, number>();
		for (const rowIndex of pendingSetDefClaims) {
			if (rowsClaimedBySetDef.has(rowIndex)) continue;
			// A row's latest deferral may be a later rating-blocked reference,
			// but its earlier nested aliases are still usable fallbacks.
			for (const key of usableIneligibleAliasKeysFor(rowIndex)) {
				aliasKeyCounts.set(key, (aliasKeyCounts.get(key) ?? 0) + 1);
			}
		}
		// Pass 2: for equal-rated groups with an exact-match shortage, only fill
		// from unprobed keys whose remaining uploader-position slot belongs to
		// a row inside the group — never steal an unprobed key whose position
		// maps to an unclaimed row outside the group.
		for (const [deferredIndex, groupRows] of deferredGroups.entries()) {
			// The pending retry can fill part of a deferred group. Size the
			// shortage against the rows that still need a chart, or an
			// unprobed filler can displace the remaining row's exact match.
			const unclaimedGroupRows = groupRows.filter(
				(row) => !rowsClaimedBySetDef.has(row.index)
			);
			if (unclaimedGroupRows.length === 0) continue;
			{
				const aliasCountsForRow = (rowIndex: number): number[] =>
					usableAliasKeysFor(rowIndex).map((key) => aliasKeyCounts.get(key) ?? 0);
				const hasAnyFallback = unclaimedGroupRows.some((row) => {
					if (aliasCountsForRow(row.index).length > 0) return true;
					const deferral = pendingSetDefClaimDeferrals.get(row.index);
					if (deferral?.reason === 'rating') {
						const object = resolveSetDefObject(deferral.ref);
						if (
							object &&
							!keyIsAssignedToRow(object.key) &&
							isDirectRawRef(deferral.ref, object.key)
						)
							return true;
					}
					const stemKeyForRow = uniqueEligibleStemKeyByStem.get(
						row.file.label.toLowerCase()
					);
					return Boolean(
						stemKeyForRow &&
						!usedDtxKeys.has(stemKeyForRow) &&
						catalogEligibleKeySet.has(stemKeyForRow) &&
						uniqueUnclaimedStemOwnerIndex(stemKeyForRow) === row.index
					);
				});
				if (hasAnyFallback) {
					const groupLevel = normalizeLevel(unclaimedGroupRows[0].file.level);
					const groupRowIndexes = new Set(unclaimedGroupRows.map((row) => row.index));
					const remainingRowsByPos = fallbackRows
						.filter((row) => !rowsClaimedBySetDef.has(row.index))
						.sort((a, b) => a.index - b.index);
					const remainingEligibleKeys = dtxObjectKeys.filter(
						(key) => !usedDtxKeys.has(key) && isCatalogEligibleKey(key)
					);
					const levelZeroRowsRemainAfterClaim = hasUnclaimedLevelZeroRow(groupRowIndexes);
					const ordinaryKeyCount = remainingEligibleKeys.filter((key) =>
						countsAsOrdinaryFallbackCapacity(key, levelZeroRowsRemainAfterClaim)
					).length;
					// Alias capacity is global, not per rating group. Give earlier
					// fallback rows priority in the same maximum assignment used for
					// ordinary demand so a shared alias cannot justify exact slots in
					// two groups at once.
					const crossGroupAliasAssignment = maximumKeyCoverage(
						fallbackRows.flatMap((row) =>
							rowsClaimedBySetDef.has(row.index) ? [] : [row.index]
						),
						usableIneligibleAliasKeysFor
					);
					const crossGroupAliasCoveredRows = new Set(crossGroupAliasAssignment.values());
					const outsideOrdinaryDemand = fallbackRows.filter(
						(row) =>
							!rowsClaimedBySetDef.has(row.index) &&
							!groupRowIndexes.has(row.index) &&
							!crossGroupAliasCoveredRows.has(row.index)
					).length;
					const ordinaryConsumptionCap =
						outsideOrdinaryDemand > 0
							? Math.max(0, ordinaryKeyCount - outsideOrdinaryDemand)
							: Number.MAX_SAFE_INTEGER;
					const positionalKeys = [...remainingEligibleKeys].sort(
						(a, b) =>
							Number(sameStemAlternativeKeys.has(a)) -
							Number(sameStemAlternativeKeys.has(b))
					);
					const posByKey = new Map(positionalKeys.map((key, pos) => [key, pos]));
					const isOnSlot = (key: string): boolean => {
						const pos = posByKey.get(key);
						const positionalRow =
							pos !== undefined ? remainingRowsByPos[pos] : undefined;
						return Boolean(positionalRow && groupRowIndexes.has(positionalRow.index));
					};
					const slotKeyFor = (rowIndex: number): string | undefined => {
						const pos = remainingRowsByPos.findIndex((row) => row.index === rowIndex);
						return pos >= 0 ? positionalKeys[pos] : undefined;
					};
					const hasFutureGroupRowAtLevel = (level: number): boolean => {
						for (let i = deferredIndex + 1; i < deferredGroups.length; i++) {
							for (const row of deferredGroups[i]) {
								if (
									!rowsClaimedBySetDef.has(row.index) &&
									normalizeLevel(row.file.level) === level
								)
									return true;
							}
						}
						return false;
					};
					const hasViableDeferredDirectRef = (rowIndex: number): boolean => {
						if (rowsClaimedBySetDef.has(rowIndex)) return false;
						const deferral = pendingSetDefClaimDeferrals.get(rowIndex);
						if (!deferral || deferral.reason !== 'rating') return false;
						const object = resolveSetDefObject(deferral.ref);
						if (!object || !isDirectRawRef(deferral.ref, object.key)) return false;
						const probed =
							fileLevelByRef.get(deferral.ref) ?? probedLevelByKey.get(object.key);
						if (typeof probed !== 'number' || probed === 0) return false;
						if (hasFutureGroupRowAtLevel(probed)) return false;
						return !keyIsAssignedToRow(object.key) && isCatalogEligibleKey(object.key);
					};
					const rowsWithAliasCount = unclaimedGroupRows.filter(
						(row) => usableAliasKeysFor(row.index).length > 0
					).length;
					const aliasesCanCoverEveryAliasedRow =
						rowsWithAliasCount > 0 &&
						maximumAliasCoverage(unclaimedGroupRows.map((row) => row.index)) >=
							rowsWithAliasCount;
					const hasUniqueAlias = (rowIndex: number): boolean => {
						if (!crossGroupAliasCoveredRows.has(rowIndex)) return false;
						return aliasesCanCoverEveryAliasedRow
							? usableAliasKeysFor(rowIndex).length > 0
							: aliasCountsForRow(rowIndex).some((count) => count === 1);
					};
					const sharedAliasKeyFor = (rowIndex: number): string | undefined => {
						if (aliasesCanCoverEveryAliasedRow) return undefined;
						const deferral = pendingSetDefClaimDeferrals.get(rowIndex);
						if (!deferral || deferral.reason !== 'ineligibleAlias') return undefined;
						const object = resolveSetDefObject(deferral.ref);
						if (!object || keyIsAssignedToRow(object.key)) return undefined;
						return (aliasKeyCounts.get(object.key) ?? 0) > 1 ? object.key : undefined;
					};
					const sharedAliasOwners = new Map<string, number>();
					for (const row of [...unclaimedGroupRows].sort((a, b) => a.index - b.index)) {
						const key = sharedAliasKeyFor(row.index);
						if (key && !sharedAliasOwners.has(key))
							sharedAliasOwners.set(key, row.index);
					}
					const hasSharedAliasFallback = (rowIndex: number): boolean => {
						const key = sharedAliasKeyFor(rowIndex);
						return key !== undefined && sharedAliasOwners.get(key) === rowIndex;
					};
					const stemFallbackCache = new Map<number, boolean>();
					const hasStemFallback = (rowIndex: number): boolean => {
						const cached = stemFallbackCache.get(rowIndex);
						if (cached !== undefined) return cached;
						let result = false;
						if (hasViableDeferredDirectRef(rowIndex)) {
							result = true;
						} else {
							const key = uniqueEligibleStemKeyByStem.get(
								dtxFiles[rowIndex].label.toLowerCase()
							);
							if (
								key &&
								!usedDtxKeys.has(key) &&
								!keyIsAssignedToRow(key) &&
								catalogEligibleKeySet.has(key) &&
								uniqueUnclaimedStemOwnerIndex(key) === rowIndex
							) {
								const probed = probedLevelByKey.get(key);
								const rowLevel = normalizeLevel(dtxFiles[rowIndex].level);
								if (
									typeof probed !== 'number' ||
									probed === 0 ||
									probed === rowLevel
								) {
									result = true;
								} else {
									result = !(rowIndexesByNormalizedLevel.get(probed) ?? []).some(
										(index) =>
											index !== rowIndex && !rowsClaimedBySetDef.has(index)
									);
								}
							}
						}
						stemFallbackCache.set(rowIndex, result);
						return result;
					};
					const needScore = (rowIndex: number): number => {
						const unique = hasUniqueAlias(rowIndex);
						const shared = hasSharedAliasFallback(rowIndex);
						const stem = hasStemFallback(rowIndex);
						if (!unique && !shared && !stem) return 0;
						if (!unique && !stem && shared) return 1;
						return 2;
					};
					// Nested aliases do not consume the ordinary catalog pool; stem
					// and direct-reference fallbacks do. When that pool is scarce,
					// rows without an alias must be satisfied before alias-backed rows.
					const hasCapacityFreeFallback = (rowIndex: number): boolean =>
						hasUniqueAlias(rowIndex) || hasSharedAliasFallback(rowIndex);
					const consumesOtherRowsFilename = (key: string): boolean => {
						const ownerIndex = uniqueUnclaimedStemOwnerIndex(key);
						if (ownerIndex === -1 || groupRowIndexes.has(ownerIndex)) return false;
						return !hasStemFallback(ownerIndex);
					};
					const deferredDirectRefKeysOfOtherRows = new Set<string>();
					for (const [rowIndex, deferral] of pendingSetDefClaimDeferrals) {
						if (groupRowIndexes.has(rowIndex) || rowsClaimedBySetDef.has(rowIndex))
							continue;
						if (deferral.reason !== 'rating') continue;
						const object = resolveSetDefObject(deferral.ref);
						if (!object || !isDirectRawRef(deferral.ref, object.key)) continue;
						if (
							keyIsAssignedToRow(object.key) ||
							!catalogEligibleKeySet.has(object.key)
						)
							continue;
						deferredDirectRefKeysOfOtherRows.add(object.key);
					}
					const candidateRank = (key: string): number => {
						if (deferredDirectRefKeysOfOtherRows.has(key)) return 2;
						if (consumesOtherRowsFilename(key)) return 1;
						return 0;
					};
					const exactCandidateList = positionalKeys.filter(
						(key) => probedLevelByKey.get(key) === groupLevel
					);
					const rankByExactCandidate = new Map<string, number>();
					for (const key of exactCandidateList) {
						rankByExactCandidate.set(key, candidateRank(key));
					}
					const exactCandidates = exactCandidateList.sort(
						(a, b) =>
							(rankByExactCandidate.get(a) ?? 0) -
								(rankByExactCandidate.get(b) ?? 0) ||
							Number(isRetainedCopyKey(a, groupLevel)) -
								Number(isRetainedCopyKey(b, groupLevel)) ||
							Number(!isOnSlot(a)) - Number(!isOnSlot(b)) ||
							(dtxKeyOrder.get(a) ?? Number.MAX_SAFE_INTEGER) -
								(dtxKeyOrder.get(b) ?? Number.MAX_SAFE_INTEGER)
					);
					const assignedKeys = new Set<string>();
					const rowsByIndex = [...unclaimedGroupRows].sort((a, b) => a.index - b.index);
					const ordinaryOnlyRowCount = unclaimedGroupRows.filter(
						(row) => !hasCapacityFreeFallback(row.index)
					).length;
					const fallbackSlotAllowance =
						outsideOrdinaryDemand > 0
							? Math.max(0, ordinaryConsumptionCap - ordinaryOnlyRowCount)
							: Number.MAX_SAFE_INTEGER;
					const capacityFreeRowCount = unclaimedGroupRows.length - ordinaryOnlyRowCount;
					const capacityConstrained =
						outsideOrdinaryDemand > 0 && fallbackSlotAllowance < capacityFreeRowCount;
					const exactAllocationScore = (rowIndex: number): number => {
						if (!capacityConstrained) return needScore(rowIndex);
						if (!hasCapacityFreeFallback(rowIndex)) {
							return hasStemFallback(rowIndex) ? 1 : 0;
						}
						if (!hasUniqueAlias(rowIndex) && hasSharedAliasFallback(rowIndex)) return 2;
						return 3;
					};
					let fallbackSlotClaims = 0;
					// On-slot exacts settle first; a no-fallback row can still
					// reclaim one later if its slot owner has an alternative.
					for (const row of rowsByIndex) {
						if (rowsClaimedBySetDef.has(row.index)) continue;
						if (
							outsideOrdinaryDemand > 0 &&
							hasCapacityFreeFallback(row.index) &&
							fallbackSlotClaims >= fallbackSlotAllowance
						)
							continue;
						const slotKey = slotKeyFor(row.index);
						if (
							slotKey === undefined ||
							assignedKeys.has(slotKey) ||
							probedLevelByKey.get(slotKey) !== groupLevel ||
							candidateRank(slotKey) > 0
						)
							continue;
						assignedKeys.add(slotKey);
						rowsClaimedBySetDef.add(row.index);
						setMatchedKey(row.index, slotKey);
						usedDtxKeys.add(slotKey);
						if (
							!isRetainedCopyKey(slotKey, groupLevel) &&
							hasCapacityFreeFallback(row.index)
						) {
							fallbackSlotClaims += 1;
						}
					}
					const allocationScoreByRow = new Map<number, number>();
					for (const row of unclaimedGroupRows) {
						allocationScoreByRow.set(row.index, exactAllocationScore(row.index));
					}
					const rowsByNeed = [...unclaimedGroupRows].sort(
						(a, b) =>
							(allocationScoreByRow.get(a.index) ?? 0) -
								(allocationScoreByRow.get(b.index) ?? 0) || a.index - b.index
					);
					for (const row of rowsByNeed) {
						if (rowsClaimedBySetDef.has(row.index)) continue;
						const key = exactCandidates.find(
							(candidate) =>
								!assignedKeys.has(candidate) &&
								(rankByExactCandidate.get(candidate) ?? 0) === 0 &&
								(!hasCapacityFreeFallback(row.index) ||
									isRetainedCopyKey(candidate, groupLevel) ||
									fallbackSlotClaims < fallbackSlotAllowance)
						);
						if (!key) break;
						assignedKeys.add(key);
						rowsClaimedBySetDef.add(row.index);
						setMatchedKey(row.index, key);
						usedDtxKeys.add(key);
						if (
							!isRetainedCopyKey(key, groupLevel) &&
							hasCapacityFreeFallback(row.index)
						) {
							fallbackSlotClaims += 1;
						}
					}
					// Move an exact file from a fallback row to a row with no
					// fallback, so the fallback row can use its own chart.
					for (const row of rowsByIndex) {
						if (rowsClaimedBySetDef.has(row.index)) continue;
						if (needScore(row.index) !== 0) continue;
						for (const [ownerIndex, key] of matchedKeysByRowIndex) {
							if (!groupRowIndexes.has(ownerIndex)) continue;
							if (ownerIndex === row.index) continue;
							if (needScore(ownerIndex) === 0) continue;
							if (!exactCandidates.includes(key)) continue;
							deleteMatchedKey(ownerIndex);
							rowsClaimedBySetDef.delete(ownerIndex);
							setMatchedKey(row.index, key);
							rowsClaimedBySetDef.add(row.index);
							break;
						}
					}
					const unprobedKeys = positionalKeys.filter(
						(key) => !probedLevelByKey.has(key) && !assignedKeys.has(key)
					);
					for (const row of rowsByNeed) {
						if (rowsClaimedBySetDef.has(row.index)) continue;
						if (needScore(row.index) !== 0) continue;
						const key = unprobedKeys.find((candidate) => {
							const pos = posByKey.get(candidate);
							const positionalRow =
								pos !== undefined ? remainingRowsByPos[pos] : undefined;
							return positionalRow?.index === row.index;
						});
						if (!key) continue;
						unprobedKeys.splice(unprobedKeys.indexOf(key), 1);
						rowsClaimedBySetDef.add(row.index);
						setMatchedKey(row.index, key);
						usedDtxKeys.add(key);
					}
					continue;
				}
			}
			const aliasCountForRow = (rowIndex: number): number => {
				const deferral = pendingSetDefClaimDeferrals.get(rowIndex);
				if (!deferral || deferral.reason !== 'ineligibleAlias') return 0;
				const object = resolveSetDefObject(deferral.ref);
				if (!object || keyIsAssignedToRow(object.key)) return 0;
				return aliasKeyCounts.get(object.key) ?? 0;
			};
			const hasUsableDeferredAlias = (rowIndex: number): boolean =>
				aliasCountForRow(rowIndex) === 1;
			const hasSharedAlias = (rowIndex: number): boolean => aliasCountForRow(rowIndex) > 1;
			const hasStemFallback = (rowIndex: number): boolean => {
				const key = uniqueEligibleStemKeyByStem.get(dtxFiles[rowIndex].label.toLowerCase());
				if (
					!key ||
					usedDtxKeys.has(key) ||
					keyIsAssignedToRow(key) ||
					!catalogEligibleKeySet.has(key) ||
					uniqueUnclaimedStemOwnerIndex(key) !== rowIndex
				)
					return false;
				const probed = probedLevelByKey.get(key);
				if (typeof probed !== 'number' || probed === 0) return true;
				const rowLevel = normalizeLevel(dtxFiles[rowIndex].level);
				if (probed === rowLevel) return true;
				return !(rowIndexesByNormalizedLevel.get(probed) ?? []).some(
					(index) => index !== rowIndex && !rowsClaimedBySetDef.has(index)
				);
			};
			// A row with a uniquely usable alias yields a scarce exact file to
			// a row with no alternative; the alias row retries at the end.
			const rowsWithAlias = unclaimedGroupRows.filter((row) =>
				hasUsableDeferredAlias(row.index)
			);
			const rowsWithoutAlias = unclaimedGroupRows.filter(
				(row) => !hasUsableDeferredAlias(row.index)
			);
			const nonAliasRowsNeedExact =
				rowsWithoutAlias.length > 0 &&
				rowsWithoutAlias.every((row) => !hasStemFallback(row.index));
			const effectiveGroupRows =
				rowsWithAlias.length > 0 && nonAliasRowsNeedExact
					? rowsWithoutAlias
					: unclaimedGroupRows;
			const sharedAliasRows = unclaimedGroupRows.filter((row) => hasSharedAlias(row.index));
			const nonSharedAliasRows = unclaimedGroupRows.filter(
				(row) => !hasSharedAlias(row.index)
			);
			const orderedGroupRows =
				sharedAliasRows.length > 0
					? [...effectiveGroupRows].sort(
							(a, b) =>
								Number(hasSharedAlias(a.index)) - Number(hasSharedAlias(b.index))
						)
					: effectiveGroupRows;
			const groupLevel = normalizeLevel(effectiveGroupRows[0].file.level);
			const groupSize = effectiveGroupRows.length;
			const groupRowIndexes = new Set(effectiveGroupRows.map((row) => row.index));
			const remainingRowsByPos = fallbackRows
				.filter((row) => !rowsClaimedBySetDef.has(row.index))
				.sort((a, b) => a.index - b.index);
			const remainingEligibleKeys = dtxObjectKeys.filter(
				(key) => !usedDtxKeys.has(key) && isCatalogEligibleKey(key)
			);
			// A retained nested copy is not an uploader file, so it must not
			// occupy a positional slot: rank copies after ordinary keys exactly
			// like the final fallback before mapping key positions to rows.
			const positionalKeys = [...remainingEligibleKeys].sort(
				(a, b) =>
					Number(sameStemAlternativeKeys.has(a)) - Number(sameStemAlternativeKeys.has(b))
			);
			const posByKey = new Map(positionalKeys.map((key, pos) => [key, pos]));
			// Within each priority tier, an exact file in a remaining row's
			// uploader slot outranks an off-slot exact file, or the cap can
			// discard the slot owner before positional matching.
			const isOnSlot = (key: string): boolean => {
				const pos = posByKey.get(key);
				const positionalRow = pos !== undefined ? remainingRowsByPos[pos] : undefined;
				return Boolean(positionalRow && groupRowIndexes.has(positionalRow.index));
			};
			const hasFutureGroupRowAtLevel = (level: number): boolean => {
				for (let i = deferredIndex + 1; i < deferredGroups.length; i++) {
					for (const row of deferredGroups[i]) {
						if (
							!rowsClaimedBySetDef.has(row.index) &&
							normalizeLevel(row.file.level) === level
						)
							return true;
					}
				}
				return false;
			};
			const hasViableDeferredDirectRef = (
				rowIndex: number,
				excludingKey: string
			): boolean => {
				if (groupRowIndexes.has(rowIndex) || rowsClaimedBySetDef.has(rowIndex))
					return false;
				const deferral = pendingSetDefClaimDeferrals.get(rowIndex);
				if (!deferral || deferral.reason !== 'rating') return false;
				const object = resolveSetDefObject(deferral.ref);
				if (!object || object.key === excludingKey) return false;
				if (!isDirectRawRef(deferral.ref, object.key)) return false;
				const probed = fileLevelByRef.get(deferral.ref) ?? probedLevelByKey.get(object.key);
				if (typeof probed !== 'number' || probed === 0) return false;
				// A later rating group can still take this reference before
				// the owner's retry; keep the filename match protected then.
				if (hasFutureGroupRowAtLevel(probed)) return false;
				return !keyIsAssignedToRow(object.key) && isCatalogEligibleKey(object.key);
			};
			const consumesOtherRowsFilename = (key: string): boolean => {
				const ownerIndex = uniqueUnclaimedStemOwnerIndex(key);
				if (ownerIndex === -1 || groupRowIndexes.has(ownerIndex)) return false;
				// If the owner can still retry its own deferred SET.def
				// reference, this stem match is not its only claim.
				return !hasViableDeferredDirectRef(ownerIndex, key);
			};
			const deferredDirectRefKeysOfOtherRows = new Set<string>();
			for (const [rowIndex, deferral] of pendingSetDefClaimDeferrals) {
				if (groupRowIndexes.has(rowIndex) || rowsClaimedBySetDef.has(rowIndex)) continue;
				if (deferral.reason !== 'rating') continue;
				const object = resolveSetDefObject(deferral.ref);
				if (!object || !isDirectRawRef(deferral.ref, object.key)) continue;
				if (keyIsAssignedToRow(object.key) || !catalogEligibleKeySet.has(object.key))
					continue;
				deferredDirectRefKeysOfOtherRows.add(object.key);
			}
			const candidateRank = (key: string): number => {
				if (deferredDirectRefKeysOfOtherRows.has(key)) return 2;
				if (consumesOtherRowsFilename(key)) return 1;
				return 0;
			};
			const rankByDeferredCandidate = new Map<string, number>();
			for (const key of remainingEligibleKeys) {
				rankByDeferredCandidate.set(key, candidateRank(key));
			}
			const orderDeferredCandidates = (keys: string[]): string[] => {
				const ordered = orderExactCandidates(groupLevel, keys);
				const bySlot = (tier: string[]): string[] =>
					[0, 1, 2].flatMap((rank) => {
						const ranked = tier.filter(
							(key) => (rankByDeferredCandidate.get(key) ?? 0) === rank
						);
						return [
							...ranked.filter(isOnSlot),
							...ranked.filter((key) => !isOnSlot(key))
						];
					});
				return [
					...bySlot(ordered.filter((key) => !isRetainedCopyKey(key, groupLevel))),
					...bySlot(ordered.filter((key) => isRetainedCopyKey(key, groupLevel)))
				];
			};
			const selectedKeys = new Set<string>();
			for (const key of orderDeferredCandidates(remainingEligibleKeys)) {
				if (selectedKeys.size === groupSize) break;
				if (probedLevelByKey.get(key) === groupLevel) selectedKeys.add(key);
			}
			if (selectedKeys.size < groupSize) {
				for (const [pos, key] of positionalKeys.entries()) {
					if (selectedKeys.size === groupSize) break;
					if (selectedKeys.has(key) || probedLevelByKey.has(key)) continue;
					const positionalRow = remainingRowsByPos[pos];
					if (positionalRow && groupRowIndexes.has(positionalRow.index)) {
						selectedKeys.add(key);
					}
				}
			}
			const candidates = orderDeferredCandidates(
				remainingEligibleKeys.filter((key) => selectedKeys.has(key))
			);
			const unassignedCandidates: string[] = [];
			// Keep candidates whose uploader position belongs to a row in this
			// group with that positional owner first, so a short candidate list
			// does not shift later candidates onto earlier rows.
			for (const key of candidates) {
				const pos = posByKey.get(key);
				const positionalRow = pos !== undefined ? remainingRowsByPos[pos] : undefined;
				if (
					positionalRow &&
					groupRowIndexes.has(positionalRow.index) &&
					!rowsClaimedBySetDef.has(positionalRow.index)
				) {
					if (hasSharedAlias(positionalRow.index) && nonSharedAliasRows.length > 0) {
						unassignedCandidates.push(key);
					} else {
						rowsClaimedBySetDef.add(positionalRow.index);
						setMatchedKey(positionalRow.index, key);
						usedDtxKeys.add(key);
					}
				} else {
					unassignedCandidates.push(key);
				}
			}
			let unassignedIndex = 0;
			for (const row of orderedGroupRows) {
				if (rowsClaimedBySetDef.has(row.index)) continue;
				const key = unassignedCandidates[unassignedIndex++];
				if (!key) break;
				rowsClaimedBySetDef.add(row.index);
				setMatchedKey(row.index, key);
				usedDtxKeys.add(key);
			}
		}
	}
	exactRatingFallbackComplete = true;

	await claimSetDefRows(false, true, true);

	const canUseLateExactKeyForRow = (
		key: string,
		rowIndex: number,
		ignoreStemOwner = false
	): boolean => {
		if (ignoreStemOwner) return true;
		const ownerIndex = uniqueUnclaimedStemOwnerIndex(key);
		if (ownerIndex === -1 || ownerIndex === rowIndex || rowsClaimedBySetDef.has(ownerIndex))
			return true;
		const rowLevel = normalizeLevel(dtxFiles[rowIndex].level);
		if (
			normalizeLevel(dtxFiles[ownerIndex].level) !== rowLevel &&
			!hasUsableIneligibleAlias(rowIndex) &&
			!rowHasOwnStemFallback(rowIndex)
		) {
			const hasUnownedExactAlternative = dtxObjectKeys.some((candidate) => {
				if (
					candidate === key ||
					usedDtxKeys.has(candidate) ||
					!isCatalogEligibleKey(candidate) ||
					probedLevelByKey.get(candidate) !== rowLevel
				) {
					return false;
				}
				const candidateOwner = uniqueUnclaimedStemOwnerIndex(candidate);
				return (
					candidateOwner === -1 ||
					candidateOwner === rowIndex ||
					rowsClaimedBySetDef.has(candidateOwner)
				);
			});
			if (!hasUnownedExactAlternative) return true;
		}
		return false;
	};
	const claimLateExactSlotMatches = (ignoreStemOwner: boolean): void => {
		const rows = fallbackRows
			.filter(({ index }) => !rowsClaimedBySetDef.has(index))
			.sort((a, b) => a.index - b.index);
		const keys = dtxObjectKeys.filter(
			(key) =>
				!usedDtxKeys.has(key) &&
				isCatalogEligibleKey(key) &&
				!sameStemAlternativeKeys.has(key)
		);
		if (rows.length !== keys.length) return;
		for (const [slotIndex, row] of rows.entries()) {
			const key = keys[slotIndex];
			if (!key || probedLevelByKey.get(key) !== normalizeLevel(row.file.level)) continue;
			const mayIgnoreStemOwner = ignoreStemOwner && !hasUsableIneligibleAlias(row.index);
			if (!canUseLateExactKeyForRow(key, row.index, mayIgnoreStemOwner)) continue;
			rowsClaimedBySetDef.add(row.index);
			setMatchedKey(row.index, key);
			usedDtxKeys.add(key);
		}
	};
	const claimLateExactSlotMatchesUntilStable = (ignoreStemOwner: boolean): void => {
		for (;;) {
			const claimedBefore = rowsClaimedBySetDef.size;
			claimLateExactSlotMatches(ignoreStemOwner);
			if (rowsClaimedBySetDef.size === claimedBefore) return;
		}
	};
	claimLateExactSlotMatchesUntilStable(true);

	// Re-rated leftovers: with exact-rating claims settled, a unique stem
	// match whose probed rating names no catalog row is still likely the
	// row's own re-rated file — the uploader replaces charts in place, so
	// the filename survives while the stored row level stays stale.
	// Claiming it earlier would let the weaker name match displace another
	// file's exact rating.
	await claimStemMatchedRows(false);
	await claimSetDefRows(false, true, true);
	{
		const aliasCandidatesByRow = new Map<
			number,
			{ refs: SetDefFileRef[]; candidateRefs: SetDefFileRef[] }
		>();
		for (const { file, index } of claimOrder) {
			if (rowsClaimedBySetDef.has(index) || !pendingSetDefClaims.has(index)) continue;
			const refs = filesByLabel.get(file.label.toLowerCase());
			if (!refs?.length) continue;
			const candidateRefs = usableIneligibleAliasRefsFor(index);
			if (candidateRefs.length > 0) {
				aliasCandidatesByRow.set(index, { refs, candidateRefs });
			}
		}
		const aliasKeyOwner = new Map<string, number>();
		const aliasAssignment = new Map<number, { refs: SetDefFileRef[]; ref: SetDefFileRef }>();
		const tryAssignAlias = (
			rowIndex: number,
			seenKeys: Set<string>,
			allowAugment: boolean
		): boolean => {
			const entry = aliasCandidatesByRow.get(rowIndex);
			if (!entry) return false;
			for (const candidateRef of entry.candidateRefs) {
				const key = resolveSetDefObject(candidateRef)?.key;
				if (!key || seenKeys.has(key)) continue;
				seenKeys.add(key);
				const owner = aliasKeyOwner.get(key);
				if (
					owner === undefined ||
					(allowAugment && tryAssignAlias(owner, seenKeys, true))
				) {
					aliasKeyOwner.set(key, rowIndex);
					aliasAssignment.set(rowIndex, { refs: entry.refs, ref: candidateRef });
					return true;
				}
			}
			return false;
		};
		for (const rowIndex of aliasCandidatesByRow.keys()) {
			tryAssignAlias(rowIndex, new Set(), false);
		}
		for (const rowIndex of aliasCandidatesByRow.keys()) {
			if (!aliasAssignment.has(rowIndex)) tryAssignAlias(rowIndex, new Set(), true);
		}
		for (const [rowIndex, claim] of aliasAssignment) {
			const refIndex = claim.refs.indexOf(claim.ref);
			if (refIndex < 0) continue;
			pendingSetDefClaims.delete(rowIndex);
			pendingSetDefClaimDeferrals.delete(rowIndex);
			rowsClaimedBySetDef.add(rowIndex);
			const [setDefRef] = claim.refs.splice(refIndex, 1);
			const matchedObject = resolveSetDefObject(setDefRef);
			if (matchedObject && !keyIsAssignedToRow(matchedObject.key)) {
				setMatchedKey(rowIndex, matchedObject.key);
				usedDtxKeys.add(matchedObject.key);
			}
		}
	}
	await claimSetDefRows(false, true, true, undefined, true);
	// Assigning a shared alias can clear the capacity check that made a
	// row's stem claim yield earlier — retry it before positional pairing.
	await claimStemMatchedRows(false);
	if (!hasUnclaimedLevelZeroRow()) {
		for (const key of dtxObjectKeys) {
			if (!usedDtxKeys.has(key) && probedLevelByKey.get(key) === 0) usedDtxKeys.add(key);
		}
	}

	claimLateExactSlotMatchesUntilStable(false);

	for (;;) {
		const claimedBeforeExactMatches = rowsClaimedBySetDef.size;
		for (const row of fallbackRows) {
			if (rowsClaimedBySetDef.has(row.index)) continue;
			const rowLevel = normalizeLevel(row.file.level);
			const isRetainedCopy = (key: string): boolean =>
				sameStemAlternativeKeys.has(key) ||
				(rowLevel === 0 && retainedLevelZeroRootKeys.has(key));
			const key = dtxObjectKeys
				.filter(
					(candidate) =>
						!usedDtxKeys.has(candidate) &&
						isCatalogEligibleKey(candidate) &&
						probedLevelByKey.get(candidate) === rowLevel
				)
				.sort(
					(a, b) =>
						Number(isRetainedCopy(a)) - Number(isRetainedCopy(b)) ||
						(dtxKeyOrder.get(a) ?? Number.MAX_SAFE_INTEGER) -
							(dtxKeyOrder.get(b) ?? Number.MAX_SAFE_INTEGER)
				)
				.find((candidate) => canUseLateExactKeyForRow(candidate, row.index));
			if (key) {
				rowsClaimedBySetDef.add(row.index);
				setMatchedKey(row.index, key);
				usedDtxKeys.add(key);
			}
		}
		if (rowsClaimedBySetDef.size === claimedBeforeExactMatches) break;
	}
	// A late exact assignment can clear the conflict that deferred a pending
	// SET.def reference. Retry those references before positional pairing
	// treats the referenced chart as reserved.
	await claimSetDefRows(false, true, true, undefined, true);
	// Exact-evidence keys whose owner has since claimed another chart are
	// not positional capacity when the deep-only fallback can cover the
	// remaining rows without them. Reserve them only in that case: otherwise
	// an otherwise usable root chart is the last positional link for a row.
	const stemClaimedExactKeys = new Set<string>();
	for (const key of keysLeftForExactMatch) {
		if (usedDtxKeys.has(key)) continue;
		const stem = r2FileName(key)
			.replace(/\.dtx$/i, '')
			.toLowerCase();
		const stemOwnerClaimedElsewhere = dtxFiles.some(
			(file, index) =>
				file.label.toLowerCase() === stem &&
				rowsClaimedBySetDef.has(index) &&
				matchedKeysByRowIndex.get(index) !== key
		);
		if (stemOwnerClaimedElsewhere) stemClaimedExactKeys.add(key);
	}
	if (stemClaimedExactKeys.size > 0) {
		const positionalRowCount = fallbackRows.filter(
			({ index }) => !rowsClaimedBySetDef.has(index)
		).length;
		const unusedKeysAfterReservation = dtxObjectKeys.filter(
			(key) => !usedDtxKeys.has(key) && !stemClaimedExactKeys.has(key)
		);
		const ordinaryUnusedKeysAfterReservation = unusedKeysAfterReservation.filter(
			(key) => !sameStemAlternativeKeys.has(key)
		);
		const eligibleUnusedKeyCount =
			ordinaryUnusedKeysAfterReservation.filter(isCatalogEligibleKey).length;
		if (
			eligibleUnusedKeyCount === 0 &&
			ordinaryUnusedKeysAfterReservation.length === positionalRowCount
		) {
			for (const key of stemClaimedExactKeys) usedDtxKeys.add(key);
		}
	}

	// Once every row in a referencing label has settled, that label's unused
	// alternatives are surplus evidence rather than claims. Keep them reserved
	// while positional rows already have enough ordinary charts, but release
	// them one-to-one when they are the only way to complete the remaining
	// row/file pairing.
	const positionalShortageRows = fallbackRows.filter(
		({ index }) => !rowsClaimedBySetDef.has(index)
	).length;
	let availablePositionalKeyCount = dtxObjectKeys.filter(
		(key) =>
			!usedDtxKeys.has(key) && isCatalogEligibleKey(key) && !sameStemAlternativeKeys.has(key)
	).length;
	if (availablePositionalKeyCount < positionalShortageRows) {
		for (const key of dtxObjectKeys) {
			if (availablePositionalKeyCount >= positionalShortageRows) break;
			if (!usedDtxKeys.has(key) || keyIsAssignedToRow(key)) continue;
			if (!referencedKeys.has(key) || !isCatalogEligibleKey(key)) continue;
			if (sameStemAlternativeKeys.has(key) || keysLeftForExactMatch.has(key)) continue;
			const probedLevel = probedLevelByKey.get(key) ?? fileLevelByKey.get(key);
			if (probedLevel === 0) continue;
			// Exact-rated evidence makes the surplus reference a real chart in
			// the catalog assignment. Ordinary surplus refs stay reserved; they
			// otherwise displace deeper unreferenced positional files.
			if (
				typeof probedLevel !== 'number' ||
				!dtxFiles.some((file) => normalizeLevel(file.level) === probedLevel)
			)
				continue;
			if (uniqueUnclaimedStemOwnerIndex(key) !== -1) continue;
			const labels = labelsByResolvedKey.get(key);
			if (!labels?.size) continue;
			const allReferencingRowsSettled = [...labels].every((label) => {
				const rowIndexes = rowIndexesByLabel.get(label) ?? [];
				return (
					rowIndexes.length > 0 &&
					rowIndexes.every((index) => rowsClaimedBySetDef.has(index))
				);
			});
			if (!allReferencingRowsSettled) continue;
			usedDtxKeys.delete(key);
			availablePositionalKeyCount += 1;
		}
	}

	// What remains is genuinely positional: rows arrive in id order —
	// the uploader's filename order (parse_dtx_folder emits rows in
	// files.sort() order) — so pair remaining rows in row order with
	// remaining keys in key order, reproducing the uploader's own
	// row↔file correspondence instead of assuming filenames sort by
	// difficulty. The pool prefers the catalog scope: an uncataloged
	// nested file is never a row's chart and must not take a positional
	// slot while an eligible candidate remains. When NO eligible
	// candidate is left and the leftover objects match the remaining
	// rows one-to-one — a legacy simfile whose charts all sit below the
	// catalog dirs — there is nothing to displace and nothing to guess
	// between, so the full leftover pool pairs as it did before the
	// scope.
	const positionalRows = fallbackRows
		.filter(({ index }) => !rowsClaimedBySetDef.has(index))
		.sort((a, b) => a.index - b.index);
	const unusedKeys = dtxObjectKeys.filter((key) => !usedDtxKeys.has(key));
	const ordinaryUnusedKeys = unusedKeys.filter((key) => !sameStemAlternativeKeys.has(key));
	const fallbackKeys = ordinaryUnusedKeys.filter(isCatalogEligibleKey);
	if (fallbackKeys.length === 0 && ordinaryUnusedKeys.length === positionalRows.length) {
		fallbackKeys.push(...ordinaryUnusedKeys);
	}
	for (const [fallbackIndex, row] of positionalRows.entries()) {
		const key = fallbackKeys[fallbackIndex];
		if (key) {
			setMatchedKey(row.index, key);
		}
	}

	const charts = dtxFiles.map((file, index): CatalogChartFile => {
		const key = matchedKeysByRowIndex.get(index);
		const object = key ? objectsByKey.get(key) : undefined;
		if (!object) {
			return { ...file, fileUrl: null, fileSizeBytes: null, fileEncoding: 'SHIFT_JIS' };
		}
		return {
			...file,
			fileUrl: toPublicR2Url(publicBaseUrl, object.key),
			fileSizeBytes: object.size,
			fileEncoding: 'SHIFT_JIS'
		};
	});

	return { previewUrl, downloadUrl, charts, chartsPopulated: dtxFiles.length > 0 };
};

export const batchDiscoverCatalogFiles = async (
	bucket: R2Bucket,
	options: CatalogDiscoveryOptions[],
	logger: WorkerLogger
): Promise<Map<number, CatalogFileDiscovery>> => {
	const results = new Map<number, CatalogFileDiscovery>();
	if (options.length === 0) return results;

	let nextIndex = 0;
	const worker: () => Promise<void> = async () => {
		while (nextIndex < options.length) {
			const option = options[nextIndex++];
			results.set(option.simfileId, await discoverCatalogFiles(bucket, option, logger));
		}
	};

	await Promise.all(
		Array.from({ length: Math.min(MAX_CONCURRENT_R2_LIST, options.length) }, () => worker())
	);
	return results;
};

export const enrichFiles = async (bucket: R2Bucket, simfileId: number): Promise<R2FileEntry[]> => {
	const prefix = `${simfileId}/`;
	const objects = await listAllR2Objects(bucket, prefix);
	return objects
		.filter((obj: R2ObjectMeta) => obj.key.length > prefix.length)
		.map((obj: R2ObjectMeta) => ({
			key: obj.key,
			size: obj.size,
			uploaded:
				obj.uploaded instanceof Date ? obj.uploaded.toISOString() : String(obj.uploaded)
		}));
};

/**
 * Batch-enrich `files` for multiple simfiles with bounded concurrency.
 * Returns a Map of simfileId → R2FileEntry[].
 *
 * Mirrors batchEnrichHasUploadedFiles to avoid unbounded R2 fan-out
 * when GraphQL resolves `files` for a list of simfiles.
 */
export const batchEnrichFiles = async (
	bucket: R2Bucket,
	simfileIds: number[]
): Promise<Map<number, R2FileEntry[]>> => {
	const results = new Map<number, R2FileEntry[]>();
	if (simfileIds.length === 0) return results;

	let nextIndex = 0;
	const worker: () => Promise<void> = async () => {
		while (nextIndex < simfileIds.length) {
			const idx = nextIndex++;
			const id = simfileIds[idx];
			results.set(id, await enrichFiles(bucket, id));
		}
	};

	await Promise.all(
		Array.from({ length: Math.min(MAX_CONCURRENT_R2_LIST, simfileIds.length) }, () => worker())
	);
	return results;
};

export const enrichHasUploadedFiles = async (
	bucket: R2Bucket,
	simfileId: number
): Promise<boolean> => {
	const prefix = `${simfileId}/`;
	for await (const page of listR2ObjectPages(bucket, prefix)) {
		if (page.some((obj) => obj.key.length > prefix.length && !isPreviewKey(obj.key))) {
			return true;
		}
	}
	return false;
};

/**
 * Batch-enrich `hasUploadedFiles` for multiple simfiles with bounded
 * concurrency. Returns a Map of simfileId → boolean.
 *
 * This should be used by GraphQL resolvers that resolve `hasUploadedFiles`
 * for a list of simfiles, to avoid unbounded R2 list fan-out.
 */
export const batchEnrichHasUploadedFiles = async (
	bucket: R2Bucket,
	simfileIds: number[]
): Promise<Map<number, boolean>> => {
	const results = new Map<number, boolean>();
	if (simfileIds.length === 0) return results;

	let nextIndex = 0;
	const worker: () => Promise<void> = async () => {
		while (nextIndex < simfileIds.length) {
			const idx = nextIndex++;
			const id = simfileIds[idx];
			results.set(id, await enrichHasUploadedFiles(bucket, id));
		}
	};

	await Promise.all(
		Array.from({ length: Math.min(MAX_CONCURRENT_R2_LIST, simfileIds.length) }, () => worker())
	);
	return results;
};
