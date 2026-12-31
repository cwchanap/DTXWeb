import { existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

import { encodeChartText } from '@dtx/common/encoding';

export const fixtureFolderName = 'FixtureSong';
/** Written into every folder the fixture seeds; a recursive delete refuses
 * any folder that does not carry this independently verifiable marker, so an
 * externally supplied workspace root with a colliding folder name is never
 * destroyed by cleanup. */
const fixtureMarkerFile = '.dtx-e2e-owned';
const writeFixtureMarker = (folder: string): void => {
	writeFileSync(join(folder, fixtureMarkerFile), 'owned by this dtx e2e run\n');
};

/** The only recursive delete the fixture and specs may use: a folder that
 * does not exist has nothing to delete; an existing folder must carry the
 * run-owned marker, so an unowned folder with a colliding name refuses. */
export const removeRunOwnedFolder = (folder: string): void => {
	if (!existsSync(folder)) return;
	if (!existsSync(join(folder, fixtureMarkerFile))) {
		throw new Error(`Refusing to delete unowned folder: ${folder}`);
	}
	rmSync(folder, { recursive: true, force: true });
};

/** Platform-aware containment: `target` is a child of `root` when the
 * relative path is neither empty, nor an escape (`..`), nor absolute.
 * Callers build paths with node:path.join, so a hard-coded '/' prefix check
 * would reject legitimate children on Windows. */
const isContained = (root: string, target: string): boolean => {
	const rel = relative(root, target);
	return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

/** Tracks the song folders a test observed the app CREATE in this run; only
 * tracked folders are removed, so a failed test never deletes a pre-existing
 * folder that merely collides with the name it was going to use. */
export const createTrackedSongCleanup = (workspaceRoot: string) => {
	const tracked = new Set<string>();
	return {
		track(folderPath: string): void {
			if (!isContained(workspaceRoot, folderPath)) {
				throw new Error(`Refusing to track a folder outside the workspace: ${folderPath}`);
			}
			if (!existsSync(folderPath)) {
				throw new Error(`Refusing to track a folder that does not exist: ${folderPath}`);
			}
			tracked.add(folderPath);
		},
		removeAll(): void {
			for (const folder of tracked) {
				rmSync(folder, { recursive: true, force: true });
			}
			tracked.clear();
		}
	};
};
export const fixtureSongTitle = 'Critical Workspace Song';
export const losslessFolderName = 'LosslessSong';
export const losslessSongTitle = 'ロストソング';
const fixtureEscapeLinkName = 'outside-link';

export type WorkspaceFixture = {
	workspaceRoot: string;
	outsideRoot: string;
	songFolder: string;
	uploadsRoot: string;
	losslessSongFolder: string;
	losslessChartPath: string;
	losslessBasicPath: string;
	losslessDamagedPath: string;
	losslessKickPath: string;
	escapeLinkPath: string | null;
	escapeLinkUnavailableReason?: string;
};

/**
 * Canonical form of a fixture path as the Rust backend reports it.
 *
 * Rust strips Windows verbatim (`\\?\`) prefixes before returning canonical
 * paths over IPC, while still expanding symlinks and 8.3 short names such as
 * the GitHub runner's temp root (`C:\Users\RUNNER~1\...`). Node's
 * `realpathSync.native` resolves the same symlinks and short names without
 * adding a verbatim prefix.
 */
const canonicalExpectedPath = (path: string): string => realpathSync.native(path);

const encodeUtf16Le = (value: string): Uint8Array => {
	const bytes = new Uint8Array(2 + value.length * 2);
	bytes[0] = 0xff;
	bytes[1] = 0xfe;

	for (let index = 0; index < value.length; index += 1) {
		const codeUnit = value.charCodeAt(index);
		bytes[2 + index * 2] = codeUnit & 0xff;
		bytes[3 + index * 2] = codeUnit >> 8;
	}

	return bytes;
};

/** A minimal but real 16-bit PCM WAV: 44-byte header plus one second of
 * mono samples at 44.1 kHz by default (sampleCount shortens the clip, so
 * fixture sounds can be distinct in size), so audio decoding treats it as a
 * playable file and a played clip's currentTime stays observable between
 * samples. */
export const makeWavBytes = (sampleValue = 0, sampleCount = 44100): Uint8Array => {
	const dataSize = sampleCount * 2;
	const bytes = new Uint8Array(44 + dataSize);
	const view = new DataView(bytes.buffer);
	const ascii = (offset: number, text: string) => {
		for (let i = 0; i < text.length; i += 1) bytes[offset + i] = text.charCodeAt(i);
	};
	ascii(0, 'RIFF');
	view.setUint32(4, 36 + dataSize, true);
	ascii(8, 'WAVE');
	ascii(12, 'fmt ');
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, 1, true);
	view.setUint32(24, 44100, true);
	view.setUint32(28, 44100 * 2, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	ascii(36, 'data');
	view.setUint32(40, dataSize, true);
	for (let i = 0; i < sampleCount; i += 1) view.setInt16(44 + i * 2, sampleValue, true);
	return bytes;
};

const losslessChartLines = [
	'#TITLE:' + losslessSongTitle,
	'#ARTIST:テスター',
	'#BPM:120',
	'#DLEVEL:70',
	'#COMMENT:これは保存テスト用の譜面です',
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

/** The lossless fixture song: a Shift-JIS chart with a Japanese title,
 * comments, DTXC_* settings, a #PATH_WAV folder holding a labelled and
 * panned sound, and one note to move. `damaged.dtx` carries a byte no strict
 * encoding reads, so the chart opens tolerantly but Save must refuse.
 * Returned as relative path -> bytes so tests can rebuild the folder
 * pristine between cases. */
export const buildLosslessSongFiles = (): Record<string, Uint8Array> => {
	const files: Record<string, Uint8Array> = {
		'SET.def': encodeUtf16Le(
			[
				`#TITLE ${losslessSongTitle}`,
				'#L1LABEL BASIC',
				'#L1FILE bas.dtx',
				'#L2LABEL EXT',
				'#L2FILE ext.dtx'
			].join('\n')
		),
		'bas.dtx': Buffer.from('#TITLE:Lost Song\n#BPM:120\n#DLEVEL:10\n', 'ascii'),
		'ext.dtx': encodeChartText(losslessChartLines.join('\r\n')) as Uint8Array,
		// Trailing 0x81 0x7F is a Shift-JIS lead byte with an invalid trail, and
		// 0x81 alone is an invalid UTF-8 continuation: no strict encoding reads
		// the file, so the tolerant Shift-JIS read reports it as damaged.
		'damaged.dtx': Buffer.concat([
			encodeChartText('#TITLE:壊れた譜面\n#BPM:120\n#DLEVEL:5\n') as Uint8Array,
			Uint8Array.from([0x81, 0x7f])
		]),
		'#PATH_WAV/kick.wav': makeWavBytes(400)
	};
	return files;
};

const writeLosslessSong = (songFolder: string): void => {
	mkdirSync(join(songFolder, '#PATH_WAV'), { recursive: true });
	for (const [relativePath, bytes] of Object.entries(buildLosslessSongFiles())) {
		writeFileSync(join(songFolder, relativePath), bytes);
	}
	writeFixtureMarker(songFolder);
};

/** Rebuilds the lossless fixture song pristine: the folder is DELETED first
 * so files added by earlier tests (added.wav, kick_2.wav, renamed sounds)
 * cannot leak into later byte comparisons or directory listings, and a
 * deleted folder comes back. Only a run-owned folder is ever deleted. */
export const resetLosslessSong = (fixture: WorkspaceFixture): void => {
	removeRunOwnedFolder(fixture.losslessSongFolder);
	writeLosslessSong(fixture.losslessSongFolder);
};

export const createWorkspaceFixture = ({
	parentPath
}: {
	parentPath: string;
}): WorkspaceFixture => {
	mkdirSync(parentPath, { recursive: true });
	const fixtureParent = canonicalExpectedPath(parentPath);
	const workspaceRoot = join(fixtureParent, 'workspace');
	const outsideRoot = join(fixtureParent, 'outside');
	mkdirSync(workspaceRoot, { recursive: true });
	mkdirSync(outsideRoot, { recursive: true });
	const canonicalWorkspaceRoot = canonicalExpectedPath(workspaceRoot);
	const canonicalOutsideRoot = canonicalExpectedPath(outsideRoot);
	const songFolder = join(canonicalWorkspaceRoot, fixtureFolderName);
	const uploadsRoot = join(canonicalWorkspaceRoot, 'uploads');
	const losslessSongFolder = join(canonicalWorkspaceRoot, losslessFolderName);
	const escapeLinkPath = join(canonicalWorkspaceRoot, fixtureEscapeLinkName);
	let resolvedEscapeLinkPath: string | null = escapeLinkPath;
	let escapeLinkUnavailableReason: string | undefined;
	mkdirSync(uploadsRoot, { recursive: true });

	mkdirSync(songFolder);
	writeFileSync(
		join(songFolder, 'SET.def'),
		encodeUtf16Le(
			[`#TITLE ${fixtureSongTitle}`, '#L1LABEL BASIC', '#L1FILE basic.dtx'].join('\n')
		)
	);
	writeFileSync(
		join(songFolder, 'basic.dtx'),
		[`#TITLE:${fixtureSongTitle}`, '#ARTIST:Integration Test', '#BPM:120', '#DLEVEL:50'].join(
			'\n'
		)
	);
	// #TITLE/#ARTIST/#BPM match basic.dtx so the Rust scan's first-file-wins
	// metadata does not depend on directory read order. The #COMMENT bytes are
	// Shift-JIS for テスト, proving the native-text → provider → DTXFile path.
	writeFileSync(
		join(songFolder, 'ext.dtx'),
		Buffer.concat([
			Buffer.from(
				'#TITLE:' +
					fixtureSongTitle +
					'\n#ARTIST:Integration Test\n#BPM:120\n#DLEVEL:70\n#COMMENT:'
			),
			Buffer.from([0x83, 0x65, 0x83, 0x58, 0x83, 0x67]),
			Buffer.from('\n')
		])
	);
	writeFileSync(join(songFolder, 'preview.wav'), new Uint8Array([0, 1, 2, 127, 255]));
	writeFixtureMarker(songFolder);

	writeLosslessSong(losslessSongFolder);

	writeFileSync(join(canonicalOutsideRoot, 'private.dtx'), '#TITLE:Outside Workspace');
	try {
		symlinkSync(
			canonicalOutsideRoot,
			escapeLinkPath,
			process.platform === 'win32' ? 'junction' : 'dir'
		);
	} catch (error) {
		const code = error instanceof Error && 'code' in error ? String(error.code) : 'unknown';
		if (!['EPERM', 'EOPNOTSUPP', 'ENOTSUP'].includes(code)) {
			throw error;
		}
		resolvedEscapeLinkPath = null;
		escapeLinkUnavailableReason = code;
	}

	return {
		workspaceRoot: canonicalWorkspaceRoot,
		outsideRoot: canonicalOutsideRoot,
		songFolder,
		uploadsRoot,
		losslessSongFolder,
		losslessChartPath: join(losslessSongFolder, 'ext.dtx'),
		losslessBasicPath: join(losslessSongFolder, 'bas.dtx'),
		losslessDamagedPath: join(losslessSongFolder, 'damaged.dtx'),
		losslessKickPath: join(losslessSongFolder, '#PATH_WAV', 'kick.wav'),
		escapeLinkPath: resolvedEscapeLinkPath,
		escapeLinkUnavailableReason
	};
};

const requiredEnvironmentPath = (
	name: 'DTX_E2E_WORKSPACE_ROOT' | 'DTX_E2E_OUTSIDE_ROOT'
): string => {
	const value = process.env[name];
	if (!value) {
		throw new Error(`${name} must be set by the WDIO configuration`);
	}
	return value;
};

export const getPreseededWorkspaceFixture = (): WorkspaceFixture => {
	const rawWorkspaceRoot = requiredEnvironmentPath('DTX_E2E_WORKSPACE_ROOT');
	const rawOutsideRoot = requiredEnvironmentPath('DTX_E2E_OUTSIDE_ROOT');
	const canonicalWorkspaceRoot = existsSync(rawWorkspaceRoot)
		? canonicalExpectedPath(rawWorkspaceRoot)
		: rawWorkspaceRoot;
	const canonicalOutsideRoot = existsSync(rawOutsideRoot)
		? canonicalExpectedPath(rawOutsideRoot)
		: rawOutsideRoot;
	const escapeLinkPath = process.env.DTX_E2E_ESCAPE_LINK_PATH || null;
	const escapeLinkUnavailableReason =
		process.env.DTX_E2E_ESCAPE_LINK_UNAVAILABLE_REASON || undefined;

	return {
		workspaceRoot: canonicalWorkspaceRoot,
		outsideRoot: canonicalOutsideRoot,
		songFolder: join(canonicalWorkspaceRoot, fixtureFolderName),
		uploadsRoot: join(canonicalWorkspaceRoot, 'uploads'),
		losslessSongFolder: join(canonicalWorkspaceRoot, losslessFolderName),
		losslessChartPath: join(canonicalWorkspaceRoot, losslessFolderName, 'ext.dtx'),
		losslessBasicPath: join(canonicalWorkspaceRoot, losslessFolderName, 'bas.dtx'),
		losslessDamagedPath: join(canonicalWorkspaceRoot, losslessFolderName, 'damaged.dtx'),
		losslessKickPath: join(canonicalWorkspaceRoot, losslessFolderName, '#PATH_WAV', 'kick.wav'),
		escapeLinkPath,
		escapeLinkUnavailableReason
	};
};

export const getOrCreatePreseededWorkspaceFixture = ({
	parentPath
}: {
	parentPath: string;
}): WorkspaceFixture => {
	if (process.env.DTX_E2E_WORKSPACE_ROOT || process.env.DTX_E2E_OUTSIDE_ROOT) {
		return getPreseededWorkspaceFixture();
	}

	const fixture = createWorkspaceFixture({ parentPath });
	process.env.DTX_E2E_WORKSPACE_ROOT = fixture.workspaceRoot;
	process.env.DTX_E2E_OUTSIDE_ROOT = fixture.outsideRoot;
	process.env.DTX_E2E_ESCAPE_LINK_PATH = fixture.escapeLinkPath ?? '';
	process.env.DTX_E2E_ESCAPE_LINK_UNAVAILABLE_REASON = fixture.escapeLinkUnavailableReason ?? '';
	return fixture;
};
