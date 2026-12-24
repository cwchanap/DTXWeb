import { describe, expect, it } from 'vitest';
import {
	buildSongManifest,
	MAX_CHART_TEXT_BYTES,
	MAX_SONG_MANIFEST_FILES,
	type CatalogChartRow,
	type SongManifestInput
} from './songManifest';
import type { DriveTreeEntry } from './driveBackup';

const FOLDER = 'application/vnd.google-apps.folder';
const SHORTCUT = 'application/vnd.google-apps.shortcut';
const MiB = 1024 * 1024;

const entry = (path: string[], extra: Partial<DriveTreeEntry> = {}): DriveTreeEntry => ({
	id: `id-${path.join('/')}`,
	name: path[path.length - 1],
	mimeType: 'application/octet-stream',
	parentId: 'root',
	path,
	size: 100,
	md5: `md5-${path.join('/')}`,
	version: '1',
	modifiedTime: '2026-12-01T00:00:00.000Z',
	...extra
});

const folder = (path: string[], id = `folder-${path.join('/')}`): DriveTreeEntry =>
	entry(path, { id, mimeType: FOLDER, size: null, md5: null, version: null });

const utf8 = (text: string): ArrayBuffer => new TextEncoder().encode(text).buffer;

/** Shift_JIS bytes for the few non-ASCII characters these fixtures use (checked against Python's codec). */
const SJIS_CHARS: Record<string, number[]> = {
	曲: [0x8b, 0xc8],
	日: [0x93, 0xfa],
	本: [0x96, 0x7b]
};
const shiftJis = (text: string): ArrayBuffer => {
	const bytes = [...text].flatMap((char) => {
		if (SJIS_CHARS[char]) return SJIS_CHARS[char];
		const code = char.charCodeAt(0);
		if (code >= 0x80) throw new Error(`fixture has no Shift_JIS bytes for ${char}`);
		return [code];
	});
	return new Uint8Array(bytes).buffer;
};

const utf16leWithBom = (text: string): ArrayBuffer => {
	const bytes = [0xff, 0xfe];
	for (const char of text) {
		const code = char.charCodeAt(0);
		bytes.push(code & 0xff, code >> 8);
	}
	return new Uint8Array(bytes).buffer;
};

/** Serves SET.def and chart bytes by relative path; every other file is never read. */
const readFrom =
	(contents: Record<string, () => ArrayBuffer>): SongManifestInput['readBytes'] =>
	async (file) => {
		const read = contents[file.path.join('/')];
		if (!read) return { kind: 'unavailable' };
		return { kind: 'ok', value: read() };
	};

const SET_DEF = '#TITLE: Song\n#L1LABEL BASIC\n#L1FILE bas.dtx\n';
const CHART = '#TITLE: Song\n#DLEVEL: 5\n#WAV01: kick.wav\n';

const DEFAULT_ENTRIES = (): DriveTreeEntry[] => [
	entry(['SET.def']),
	entry(['bas.dtx']),
	entry(['kick.wav'])
];
const DEFAULT_CONTENTS = (): Record<string, () => ArrayBuffer> => ({
	'SET.def': () => utf8(SET_DEF),
	'bas.dtx': () => utf8(CHART)
});
const DEFAULT_CATALOG: CatalogChartRow[] = [{ level: 5, label: 'BASIC', r2Key: '1/bas.dtx' }];

const build = (overrides: Partial<SongManifestInput> = {}) =>
	buildSongManifest({
		entries: DEFAULT_ENTRIES(),
		catalog: DEFAULT_CATALOG,
		readBytes: readFrom(DEFAULT_CONTENTS()),
		...overrides
	});

const expectFailure = (result: Awaited<ReturnType<typeof build>>, code: string) => {
	expect(result).toMatchObject({ kind: 'failed', code });
	return result;
};

const pathsOf = (result: Awaited<ReturnType<typeof build>>): string[] => {
	if (result.kind !== 'failed') throw new Error(`expected a failure, got ${result.kind}`);
	return result.paths;
};

const includedPaths = (result: Awaited<ReturnType<typeof build>>): string[] => {
	if (result.kind !== 'ok') throw new Error(`expected a manifest, got ${result.kind}`);
	return result.manifest.files.map((file) => file.path);
};

describe('buildSongManifest: inclusion', () => {
	it('includes allowlisted files with nested paths, Drive IDs, sizes, MD5s and versions', async () => {
		const result = await build({
			entries: [
				entry(['SET.def'], { id: 'set', size: 90, md5: 'set-md5', version: '3' }),
				entry(['bas.dtx'], { id: 'chart', size: 80, md5: 'chart-md5', version: '4' }),
				folder(['sounds']),
				entry(['sounds', 'kick.wav'], {
					id: 'kick',
					size: 1234,
					md5: 'kick-md5',
					version: '9'
				}),
				entry(['sounds', 'art.PNG'], { id: 'art', size: 55, md5: 'art-md5', version: '2' })
			],
			readBytes: readFrom({
				'SET.def': () => utf8('#TITLE: Song\n#L1LABEL BASIC\n#L1FILE bas.dtx\n'),
				'bas.dtx': () =>
					utf8('#DLEVEL: 5\n#WAV01: sounds/kick.wav\n#BMP01: sounds/art.PNG\n')
			})
		});

		expect(result).toEqual({
			kind: 'ok',
			manifest: {
				files: [
					{ driveFileId: 'set', path: 'SET.def', size: 90, md5: 'set-md5', version: '3' },
					{
						driveFileId: 'chart',
						path: 'bas.dtx',
						size: 80,
						md5: 'chart-md5',
						version: '4'
					},
					{
						driveFileId: 'art',
						path: 'sounds/art.PNG',
						size: 55,
						md5: 'art-md5',
						version: '2'
					},
					{
						driveFileId: 'kick',
						path: 'sounds/kick.wav',
						size: 1234,
						md5: 'kick-md5',
						version: '9'
					}
				],
				fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/)
			}
		});
	});

	it('includes unreferenced allowlisted files but excludes unreferenced videos', async () => {
		const result = await build({
			entries: [
				...DEFAULT_ENTRIES(),
				entry(['spare.ogg']),
				entry(['old-clip.mp4']),
				entry(['referenced.webm'])
			],
			readBytes: readFrom({
				'SET.def': () => utf8(SET_DEF),
				'bas.dtx': () => utf8('#DLEVEL: 5\n#AVI01: referenced.webm\n')
			})
		});

		expect(includedPaths(result)).toEqual([
			'SET.def',
			'bas.dtx',
			'kick.wav',
			'referenced.webm',
			'spare.ogg'
		]);
	});

	it('excludes hidden names, hidden folders, system files, ZIPs, DAW projects and Google-native files', async () => {
		const result = await build({
			entries: [
				...DEFAULT_ENTRIES(),
				entry(['._kick.wav']),
				entry(['.DS_Store']),
				folder(['.hidden']),
				entry(['.hidden', 'secret.wav']),
				entry(['desktop.ini']),
				entry(['Thumbs.db']),
				entry(['old.zip']),
				entry(['project.cpr']),
				entry(['Notes.wav'], {
					mimeType: 'application/vnd.google-apps.document',
					md5: null,
					size: null,
					version: null
				})
			]
		});

		expect(includedPaths(result)).toEqual(['SET.def', 'bas.dtx', 'kick.wav']);
	});

	it('never follows a shortcut, so a reference that only a shortcut satisfies is missing', async () => {
		const result = await build({
			entries: [
				...DEFAULT_ENTRIES().filter((file) => file.path[0] !== 'kick.wav'),
				entry(['kick.wav'], { mimeType: SHORTCUT, size: null, md5: null, version: null })
			]
		});

		expectFailure(result, 'INVALID_REFERENCE');
		expect(pathsOf(result)).toEqual(['kick.wav']);
	});
});

describe('buildSongManifest: references', () => {
	it('resolves a contained #PATH_WAV and ignores one that escapes the song folder', async () => {
		const contained = await build({
			entries: [
				...DEFAULT_ENTRIES().filter((file) => file.path[0] !== 'kick.wav'),
				entry(['drums', 'kick.wav'])
			],
			readBytes: readFrom({
				'SET.def': () => utf8(SET_DEF),
				'bas.dtx': () => utf8('#DLEVEL: 5\n#PATH_WAV: drums\n#WAV01: kick.wav\n')
			})
		});
		expect(includedPaths(contained)).toEqual(['SET.def', 'bas.dtx', 'drums/kick.wav']);

		const escaping = await build({
			readBytes: readFrom({
				'SET.def': () => utf8(SET_DEF),
				'bas.dtx': () => utf8('#DLEVEL: 5\n#PATH_WAV: ../elsewhere\n#WAV01: kick.wav\n')
			})
		});
		expect(includedPaths(escaping)).toEqual(['SET.def', 'bas.dtx', 'kick.wav']);
	});

	it.each([
		['#WAV01', 'gone.wav'],
		['#BMP01', 'back.png'],
		['#AVI01', 'clip.mp4'],
		['#PREVIEW', 'preview.ogg'],
		['#PREIMAGE', 'jacket.png'],
		['#BACKGROUND', 'bg.png'],
		['#PREMOVIE', 'preview.avi']
	])('checks the %s directive and reports a missing %s', async (directive, file) => {
		const result = await build({
			readBytes: readFrom({
				'SET.def': () => utf8(SET_DEF),
				'bas.dtx': () => utf8(`#DLEVEL: 5\n${directive}: ${file}\n`)
			})
		});

		expectFailure(result, 'INVALID_REFERENCE');
		expect(pathsOf(result)).toEqual([file]);
	});

	it('matches a decomposed (NFD) Drive name and a case-different reference', async () => {
		const result = await build({
			entries: [entry(['SET.def']), entry(['Bas.DTX']), entry(['caf\u0065\u0301.wav'])],
			readBytes: readFrom({
				'SET.def': () => utf8('#TITLE: Song\n#L1LABEL BASIC\n#L1FILE bas.dtx\n'),
				'Bas.DTX': () => utf8('#DLEVEL: 5\n#WAV01: CAFÉ.WAV\n')
			}),
			catalog: [{ level: 5, label: 'BASIC', r2Key: '1/Bas.DTX' }]
		});

		expect(includedPaths(result)).toEqual(['Bas.DTX', 'SET.def', 'caf\u0065\u0301.wav']);
	});

	it.each([
		['#WAV01: bd.ogg\t;Bass drum', 'bd.ogg'],
		['#WAV01 bd.ogg', 'bd.ogg'],
		['#AVI01 movie.mp4', 'movie.mp4'],
		['#PREIMAGE jacket.png ;cover', 'jacket.png']
	])('reads the reference in %j as %s', async (line, file) => {
		const result = await build({
			entries: [...DEFAULT_ENTRIES(), entry([file])],
			readBytes: readFrom({
				'SET.def': () => utf8(SET_DEF),
				'bas.dtx': () => utf8(`#DLEVEL: 5\n${line}\n`)
			})
		});

		expect(includedPaths(result)).toContain(file);
	});

	it.each([
		['#WAV01', 'gone.wav'],
		['#BMP01', 'back.png'],
		['#AVI01', 'clip.mp4'],
		['#VIDEO02', 'alt.webm'],
		['#PREVIEW', 'preview.ogg'],
		['#PREIMAGE', 'jacket.png'],
		['#BACKGROUND', 'bg.png']
	])('checks the space form of %s and reports a missing %s', async (directive, file) => {
		const result = await build({
			readBytes: readFrom({
				'SET.def': () => utf8(SET_DEF),
				'bas.dtx': () => utf8(`#DLEVEL: 5\n${directive} ${file}\n`)
			})
		});

		expectFailure(result, 'INVALID_REFERENCE');
		expect(pathsOf(result)).toEqual([file]);
	});

	it('includes a #PREMOVIE movie that is present in the manifest', async () => {
		const result = await build({
			entries: [...DEFAULT_ENTRIES(), entry(['preview.avi'])],
			readBytes: readFrom({
				'SET.def': () => utf8(SET_DEF),
				'bas.dtx': () => utf8('#DLEVEL: 5\n#PREMOVIE: preview.avi\n')
			})
		});

		expect(includedPaths(result)).toEqual(['SET.def', 'bas.dtx', 'kick.wav', 'preview.avi']);
	});

	it('reports a missing file by its name, without the comment after it', async () => {
		const result = await build({
			readBytes: readFrom({
				'SET.def': () => utf8(SET_DEF),
				'bas.dtx': () => utf8('#DLEVEL: 5\n#WAV01: gone.wav\t;Bass drum\n')
			})
		});

		expectFailure(result, 'INVALID_REFERENCE');
		expect(pathsOf(result)).toEqual(['gone.wav']);
	});

	it('reports missing and unsupported references together', async () => {
		const result = await build({
			entries: [...DEFAULT_ENTRIES(), entry(['odd.aiff'])],
			readBytes: readFrom({
				'SET.def': () => utf8(SET_DEF),
				'bas.dtx': () =>
					utf8('#DLEVEL: 5\n#WAV01: kick.wav\n#WAV02: odd.aiff\n#WAV03: gone.wav\n')
			})
		});

		expectFailure(result, 'INVALID_REFERENCE');
		expect(pathsOf(result)).toEqual(['gone.wav', 'odd.aiff']);
	});

	it('rejects a reference that escapes the song folder or names a rooted path', async () => {
		const result = await build({
			readBytes: readFrom({
				'SET.def': () => utf8(SET_DEF),
				'bas.dtx': () =>
					utf8(
						'#DLEVEL: 5\n#WAV01: ../outside.wav\n#WAV02: /abs/kick.wav\n#WAV03: C:\\kick.wav\n'
					)
			})
		});

		expectFailure(result, 'INVALID_REFERENCE');
		expect(pathsOf(result)).toEqual(['../outside.wav', '/abs/kick.wav', 'C:/kick.wav']);
	});

	it('reports a chart that the allowlist does not cover as an unsupported reference', async () => {
		const result = await build({
			readBytes: readFrom({
				'SET.def': () => utf8('#TITLE: Song\n#L1LABEL BASIC\n#L1FILE bas.bms\n'),
				'bas.dtx': () => utf8(CHART)
			}),
			entries: [entry(['SET.def']), entry(['bas.bms']), entry(['kick.wav'])]
		});

		expectFailure(result, 'INVALID_REFERENCE');
		expect(pathsOf(result)).toEqual(['bas.bms']);
	});

	it('checks the file of a repeated level in every #TITLE section, not only the folded one', async () => {
		const setDef =
			'#TITLE: First\n#L1LABEL A\n#L1FILE first.dtx\n#TITLE: Second\n#L1LABEL B\n#L1FILE second.dtx\n';
		const result = await build({
			entries: [entry(['SET.def']), entry(['second.dtx'])],
			readBytes: readFrom({
				'SET.def': () => utf8(setDef),
				'second.dtx': () => utf8('#DLEVEL: 5\n')
			}),
			catalog: [{ level: 5, label: 'B', r2Key: '1/second.dtx' }]
		});

		expectFailure(result, 'INVALID_REFERENCE');
		expect(pathsOf(result)).toEqual(['first.dtx']);
	});

	it('requires a file entry without a label and still checks its sounds', async () => {
		const setDef = '#L1FILE bas.dtx\n#L2LABEL ADV\n#L2FILE adv.dtx\n';
		const passing = await build({
			entries: [entry(['SET.def']), entry(['bas.dtx']), entry(['adv.dtx'])],
			readBytes: readFrom({
				'SET.def': () => utf8(setDef),
				'bas.dtx': () => utf8('#DLEVEL: 1\n'),
				'adv.dtx': () => utf8('#DLEVEL: 5\n')
			}),
			catalog: [
				{ level: 1, label: 'BAS', r2Key: '1/bas.dtx' },
				{ level: 5, label: 'ADV', r2Key: '1/adv.dtx' }
			]
		});
		expect(includedPaths(passing)).toEqual(['SET.def', 'adv.dtx', 'bas.dtx']);

		const missingSound = await build({
			entries: [entry(['SET.def']), entry(['bas.dtx'])],
			readBytes: readFrom({
				'SET.def': () => utf8('#L1FILE bas.dtx\n'),
				'bas.dtx': () => utf8('#DLEVEL: 1\n#WAV01: gone.wav\n')
			}),
			catalog: []
		});
		expectFailure(missingSound, 'INVALID_REFERENCE');
		expect(pathsOf(missingSound)).toEqual(['gone.wav']);
	});
});

describe('buildSongManifest: paths', () => {
	it('excludes hidden folder contents from reference resolution', async () => {
		const result = await build({
			entries: [
				...DEFAULT_ENTRIES().filter((file) => file.path[0] !== 'kick.wav'),
				folder(['.hidden']),
				entry(['.hidden', 'kick.wav'])
			]
		});

		expectFailure(result, 'INVALID_REFERENCE');
		expect(pathsOf(result)).toEqual(['kick.wav']);
	});

	it.each([
		['a control character', ['bad\u0001name.wav'], 'badname.wav'],
		['a backslash', ['back\\slash.wav'], 'back\\slash.wav'],
		['a slash', ['a/b.wav'], 'a/b.wav'],
		['a dot segment', ['..', 'kick.wav'], '../kick.wav'],
		['a drive-letter segment', ['C:', 'kick.wav'], 'C:/kick.wav']
	])('rejects a Drive name with %s', async (_, path, displayed) => {
		const result = await build({
			entries: [...DEFAULT_ENTRIES(), entry(path)]
		});

		expectFailure(result, 'UNSAFE_PATH');
		expect(pathsOf(result)).toEqual([displayed]);
	});

	it('strips control characters from the paths it reports', async () => {
		const result = await build({ entries: [...DEFAULT_ENTRIES(), entry(['bad\u0007.wav'])] });

		expect(pathsOf(result)).toEqual(['bad.wav']);
	});

	it('rejects names that collide after case folding and report both', async () => {
		const result = await build({
			entries: [...DEFAULT_ENTRIES(), entry(['Snare.wav']), entry(['snare.wav'])]
		});

		expectFailure(result, 'DUPLICATE_PATH');
		expect(pathsOf(result)).toEqual(['Snare.wav', 'snare.wav']);
	});

	it('rejects a decomposed name that collides with a composed one', async () => {
		const result = await build({
			entries: [
				...DEFAULT_ENTRIES(),
				entry(['caf\u00e9.wav']),
				entry(['caf\u0065\u0301.wav'])
			]
		});

		expectFailure(result, 'DUPLICATE_PATH');
	});

	it('rejects a file and a folder that share a name, and reports both paths', async () => {
		const result = await build({
			entries: [
				entry(['SET.def']),
				entry(['bas.dtx']),
				entry(['kit.wav']),
				folder(['kit.wav']),
				entry(['kit.wav', 'kick.wav'])
			],
			readBytes: readFrom({
				'SET.def': () => utf8(SET_DEF),
				'bas.dtx': () => utf8('#DLEVEL: 5\n#WAV01: kit.wav\n#WAV02: kit.wav/kick.wav\n')
			})
		});

		expectFailure(result, 'DUPLICATE_PATH');
		expect(pathsOf(result)).toEqual(['kit.wav', 'kit.wav/kick.wav']);
	});

	it('rejects a file and a folder whose names differ only by case, and reports both paths', async () => {
		const result = await build({
			entries: [
				entry(['SET.def']),
				entry(['bas.dtx']),
				entry(['Kit.wav']),
				folder(['kit.wav']),
				entry(['kit.wav', 'kick.wav'])
			],
			readBytes: readFrom({
				'SET.def': () => utf8(SET_DEF),
				'bas.dtx': () => utf8('#DLEVEL: 5\n#WAV01: Kit.wav\n#WAV02: kit.wav/kick.wav\n')
			})
		});

		expectFailure(result, 'DUPLICATE_PATH');
		expect(pathsOf(result)).toEqual(['Kit.wav', 'kit.wav/kick.wav']);
	});

	it('rejects a file whose name is a parent folder of a deeper file', async () => {
		const result = await build({
			entries: [
				entry(['SET.def']),
				entry(['bas.dtx']),
				entry(['kit.wav']),
				folder(['kit.wav']),
				folder(['kit.wav', 'hits']),
				entry(['kit.wav', 'hits', 'kick.wav'])
			],
			readBytes: readFrom({
				'SET.def': () => utf8(SET_DEF),
				'bas.dtx': () =>
					utf8('#DLEVEL: 5\n#WAV01: kit.wav\n#WAV02: kit.wav/hits/kick.wav\n')
			})
		});

		expectFailure(result, 'DUPLICATE_PATH');
		expect(pathsOf(result)).toEqual(['kit.wav', 'kit.wav/hits/kick.wav']);
	});

	it('rejects two SET.def files at the root, even with different case', async () => {
		const result = await build({ entries: [...DEFAULT_ENTRIES(), entry(['set.def'])] });

		expectFailure(result, 'DUPLICATE_PATH');
	});
});

describe('buildSongManifest: SET.def and text', () => {
	it('builds without a root SET.def, labels each chart with its stem and archives a nested SET.def', async () => {
		const result = await build({
			entries: [
				folder(['nested']),
				entry(['nested', 'SET.def']),
				entry(['bas.dtx']),
				entry(['kick.wav'])
			],
			catalog: [{ level: 5, label: 'BAS', r2Key: '1/bas.dtx' }]
		});

		expect(includedPaths(result)).toEqual(['bas.dtx', 'kick.wav', 'nested/SET.def']);
	});

	it.each([
		['a SET.def label', '#TITLE: 日本\r\n#L1LABEL BASIC\r\n#L1FILE 曲.dtx\r\n', 'BASIC'],
		['the fallback label', '#TITLE: 日本\r\n#L1FILE 曲.dtx\r\n', '曲']
	])(
		'decodes Shift_JIS SET.def and chart names and matches them with %s',
		async (_, setDef, label) => {
			const result = await build({
				entries: [entry(['SET.def']), entry(['曲.dtx']), entry(['kick.wav'])],
				readBytes: readFrom({
					'SET.def': () => shiftJis(setDef),
					'曲.dtx': () => shiftJis('#DLEVEL: 5\r\n#WAV01: kick.wav\r\n')
				}),
				catalog: [{ level: 5, label, r2Key: '1/曲.dtx' }]
			});

			expect(includedPaths(result)).toEqual(['SET.def', 'kick.wav', '曲.dtx']);
		}
	);

	it('decodes UTF-16LE SET.def with a BOM and matches its names', async () => {
		const result = await build({
			readBytes: readFrom({
				'SET.def': () =>
					utf16leWithBom('#TITLE: Song\r\n#L1LABEL BASIC\r\n#L1FILE bas.dtx\r\n'),
				'bas.dtx': () => utf8(CHART)
			})
		});

		expect(includedPaths(result)).toEqual(['SET.def', 'bas.dtx', 'kick.wav']);
	});

	it('fails with CHART_ENCODING_UNSUPPORTED when SET.def is neither UTF-8 nor Shift_JIS', async () => {
		const result = await build({
			readBytes: readFrom({
				'SET.def': () => new Uint8Array([0x41, 0x81]).buffer,
				'bas.dtx': () => utf8(CHART)
			})
		});

		expectFailure(result, 'CHART_ENCODING_UNSUPPORTED');
		expect(pathsOf(result)).toEqual(['SET.def']);
	});

	it('passes a Drive read failure through instead of reporting a manifest error', async () => {
		const result = await build({
			readBytes: async () => ({ kind: 'unauthorized' })
		});

		expect(result).toEqual({ kind: 'unauthorized' });
	});

	it('rejects a SET.def over 5 MiB before reading it', async () => {
		let reads = 0;
		const result = await build({
			entries: [entry(['SET.def'], { size: MAX_CHART_TEXT_BYTES + 1 }), entry(['bas.dtx'])],
			readBytes: async () => {
				reads += 1;
				return { kind: 'ok', value: utf8(SET_DEF) };
			}
		});

		expectFailure(result, 'CHART_TEXT_TOO_LARGE');
		expect(pathsOf(result)).toEqual(['SET.def']);
		expect(reads).toBe(0);
	});

	it('stops reading charts once their total would exceed 32 MiB', async () => {
		const levels = Array.from({ length: 7 }, (_, index) => index + 1);
		const setDef = levels
			.map((level) => `#L${level}LABEL L${level}\n#L${level}FILE c${level}.dtx\n`)
			.join('');
		const reads: string[] = [];
		const result = await build({
			entries: [
				entry(['SET.def']),
				...levels.map((level) => entry([`c${level}.dtx`], { size: 5 * MiB }))
			],
			readBytes: async (file) => {
				reads.push(file.path.join('/'));
				if (file.path[0] === 'SET.def') return { kind: 'ok', value: utf8(setDef) };
				return { kind: 'ok', value: utf8('#DLEVEL: 1\n') };
			},
			catalog: []
		});

		expectFailure(result, 'CHART_TEXT_TOO_LARGE');
		expect(pathsOf(result)).toEqual(['c7.dtx']);
		expect(reads).toEqual([
			'SET.def',
			'c1.dtx',
			'c2.dtx',
			'c3.dtx',
			'c4.dtx',
			'c5.dtx',
			'c6.dtx'
		]);
	});
});

describe('buildSongManifest: limits', () => {
	it('fails with TOO_MANY_FILES above 2,000 included files', async () => {
		const extra = Array.from({ length: MAX_SONG_MANIFEST_FILES - 1 }, (_, index) =>
			entry([`f${index}.wav`], { size: 1 })
		);
		const result = await build({ entries: [...DEFAULT_ENTRIES(), ...extra] });

		expectFailure(result, 'TOO_MANY_FILES');
	});

	it('accepts exactly 2,000 included files', async () => {
		const extra = Array.from({ length: MAX_SONG_MANIFEST_FILES - 3 }, (_, index) =>
			entry([`f${index}.wav`], { size: 1 })
		);
		const result = await build({ entries: [...DEFAULT_ENTRIES(), ...extra] });

		expect(result.kind).toBe('ok');
	});

	it('fails with SOURCE_TOO_LARGE above 1 GiB of included source data', async () => {
		const result = await build({
			entries: [
				...DEFAULT_ENTRIES(),
				entry(['big-1.wav'], { size: 600 * MiB }),
				entry(['big-2.wav'], { size: 600 * MiB })
			]
		});

		expectFailure(result, 'SOURCE_TOO_LARGE');
	});
});

describe('buildSongManifest: catalog', () => {
	it('matches keyed rows by file name, level and label', async () => {
		const result = await build({
			catalog: [{ level: 5, label: 'BASIC', r2Key: '42/bas.dtx' }]
		});

		expect(result.kind).toBe('ok');
	});

	it('matches a row whose stored label was garbled by U+FFFD by file name and level only', async () => {
		const result = await build({
			catalog: [{ level: 5, label: 'BA\uFFFDIC', r2Key: '42/bas.dtx' }]
		});

		expect(result.kind).toBe('ok');
	});

	it('matches a row without a key by unique label and level', async () => {
		const result = await build({
			catalog: [{ level: 5, label: 'BASIC', r2Key: null }]
		});

		expect(result.kind).toBe('ok');
	});

	it.each([
		['a different label', [{ level: 5, label: 'ADVANCED', r2Key: '1/bas.dtx' }]],
		['a different level', [{ level: 6, label: 'BASIC', r2Key: '1/bas.dtx' }]],
		['a different file', [{ level: 5, label: 'BASIC', r2Key: '1/other.dtx' }]],
		[
			'an extra row',
			[...DEFAULT_CATALOG, { level: 7, label: 'MASTER', r2Key: '1/master.dtx' }]
		],
		['no rows', []]
	])('reports CATALOG_MISMATCH for %s', async (_, catalog) => {
		const result = await build({ catalog });

		expectFailure(result, 'CATALOG_MISMATCH');
	});

	it('reports CATALOG_MISMATCH when a keyless row matches two charts', async () => {
		const setDef = '#L1LABEL BASIC\n#L1FILE a.dtx\n#L2LABEL BASIC\n#L2FILE b.dtx\n';
		const result = await build({
			entries: [entry(['SET.def']), entry(['a.dtx']), entry(['b.dtx'])],
			readBytes: readFrom({
				'SET.def': () => utf8(setDef),
				'a.dtx': () => utf8('#DLEVEL: 5\n'),
				'b.dtx': () => utf8('#DLEVEL: 5\n')
			}),
			catalog: [{ level: 5, label: 'BASIC', r2Key: null }]
		});

		expectFailure(result, 'CATALOG_MISMATCH');
	});

	it('does not match a garbled label on a keyless row', async () => {
		const result = await build({
			catalog: [{ level: 5, label: 'BA\uFFFDIC', r2Key: null }]
		});

		expectFailure(result, 'CATALOG_MISMATCH');
	});
});

describe('buildSongManifest: catalog rules', () => {
	const UNLISTED_CHART = '#DLEVEL: 7\n#WAV01: kick.wav\n';
	const UNLISTED_ROW = { level: 7, label: 'EXT', r2Key: '1/ext.dtx' };

	it('matches a SET.def name that differs from the Drive name only by case', async () => {
		const result = await build({
			entries: [entry(['SET.def']), entry(['BAS.DTX']), entry(['kick.wav'])],
			readBytes: readFrom({
				'SET.def': () => utf8(SET_DEF),
				'BAS.DTX': () => utf8(CHART)
			}),
			catalog: [{ level: 5, label: 'BASIC', r2Key: '1/BAS.DTX' }]
		});

		expect(result.kind).toBe('ok');
	});

	it('matches a decomposed Drive name to a composed SET.def name by the fallback label', async () => {
		const result = await build({
			entries: [entry(['SET.def']), entry(['caf\u0065\u0301.dtx']), entry(['kick.wav'])],
			readBytes: readFrom({
				'SET.def': () => utf8('#TITLE: Song\n#L1LABEL BASIC\n#L1FILE caf\u00e9.dtx\n'),
				'caf\u0065\u0301.dtx': () => utf8(CHART)
			}),
			catalog: [{ level: 5, label: 'CAFE\u0301', r2Key: '1/cafe\u0301.dtx' }]
		});

		expect(result.kind).toBe('ok');
	});

	it('gives a label-less #LnFILE entry the fallback label', async () => {
		const result = await build({
			entries: [entry(['SET.def']), entry(['bas.dtx']), entry(['kick.wav'])],
			readBytes: readFrom({
				'SET.def': () => utf8('#L1FILE bas.dtx\n'),
				'bas.dtx': () => utf8(CHART)
			}),
			catalog: [{ level: 5, label: 'BAS', r2Key: '1/bas.dtx' }]
		});

		expect(result.kind).toBe('ok');
	});

	it('gives a chart that SET.def does not list the fallback label', async () => {
		const result = await build({
			entries: [...DEFAULT_ENTRIES(), entry(['ext.dtx'])],
			readBytes: readFrom({ ...DEFAULT_CONTENTS(), 'ext.dtx': () => utf8(UNLISTED_CHART) }),
			catalog: [...DEFAULT_CATALOG, UNLISTED_ROW]
		});

		expect(result.kind).toBe('ok');
	});

	it('requires a row for a chart with a level that SET.def does not list', async () => {
		const result = await build({
			entries: [...DEFAULT_ENTRIES(), entry(['ext.dtx'])],
			readBytes: readFrom({ ...DEFAULT_CONTENTS(), 'ext.dtx': () => utf8(UNLISTED_CHART) })
		});

		expectFailure(result, 'CATALOG_MISMATCH');
		expect(pathsOf(result)).toEqual(['ext.dtx']);
	});

	it('checks the sounds of a chart that SET.def does not list', async () => {
		const result = await build({
			entries: [...DEFAULT_ENTRIES(), entry(['ext.dtx'])],
			readBytes: readFrom({
				...DEFAULT_CONTENTS(),
				'ext.dtx': () => utf8('#DLEVEL: 7\n#WAV01: gone.wav\n')
			}),
			catalog: [...DEFAULT_CATALOG, UNLISTED_ROW]
		});

		expectFailure(result, 'INVALID_REFERENCE');
		expect(pathsOf(result)).toEqual(['gone.wav']);
	});

	it('includes a video that only a chart outside SET.def references', async () => {
		const result = await build({
			entries: [...DEFAULT_ENTRIES(), entry(['ext.dtx']), entry(['clip.mp4'])],
			readBytes: readFrom({
				...DEFAULT_CONTENTS(),
				'ext.dtx': () => utf8('#DLEVEL: 7\n#AVI01: clip.mp4\n')
			}),
			catalog: [...DEFAULT_CATALOG, UNLISTED_ROW]
		});

		expect(includedPaths(result)).toEqual([
			'SET.def',
			'bas.dtx',
			'clip.mp4',
			'ext.dtx',
			'kick.wav'
		]);
	});

	describe('two #TITLE sections that both use L1', () => {
		const SET_DEF_TWO_TITLES =
			'#TITLE: First\n#L1LABEL A\n#L1FILE first.dtx\n#TITLE: Second\n#L1LABEL B\n#L1FILE second.dtx\n';
		const TWO_CHARTS = (catalog: CatalogChartRow[]) =>
			build({
				entries: [entry(['SET.def']), entry(['first.dtx']), entry(['second.dtx'])],
				readBytes: readFrom({
					'SET.def': () => utf8(SET_DEF_TWO_TITLES),
					'first.dtx': () => utf8('#DLEVEL: 5\n'),
					'second.dtx': () => utf8('#DLEVEL: 5\n')
				}),
				catalog
			});

		it('gives the first chart the fallback label, since the last section wins the slot', async () => {
			const result = await TWO_CHARTS([
				{ level: 5, label: 'FIRST', r2Key: '1/first.dtx' },
				{ level: 5, label: 'B', r2Key: '1/second.dtx' }
			]);

			expect(result.kind).toBe('ok');
		});

		it('does not give the first chart the label of the first section', async () => {
			const result = await TWO_CHARTS([
				{ level: 5, label: 'A', r2Key: '1/first.dtx' },
				{ level: 5, label: 'B', r2Key: '1/second.dtx' }
			]);

			expectFailure(result, 'CATALOG_MISMATCH');
		});
	});

	it.each([
		['no #DLEVEL', '#WAV01: kick.wav\n'],
		['a zero #DLEVEL', '#DLEVEL: 0\n#WAV01: kick.wav\n'],
		['a #DLEVEL that is not a number', '#DLEVEL: high\n#WAV01: kick.wav\n']
	])('does not require a row for a labelled chart with %s', async (_, chartText) => {
		const result = await build({
			entries: [entry(['SET.def']), entry(['bas.dtx']), entry(['kick.wav'])],
			readBytes: readFrom({
				'SET.def': () => utf8(SET_DEF),
				'bas.dtx': () => utf8(chartText)
			}),
			catalog: []
		});

		expect(result.kind).toBe('ok');
	});
});

describe('buildSongManifest: fingerprint', () => {
	it('is the same for the same files in any listing order', async () => {
		const forward = await build({
			entries: [...DEFAULT_ENTRIES(), entry(['a.ogg']), entry(['b.png'])]
		});
		const reversed = await build({
			entries: [entry(['b.png']), entry(['a.ogg']), ...DEFAULT_ENTRIES().reverse()]
		});

		expect(forward.kind).toBe('ok');
		expect(reversed).toEqual(forward);
	});

	it.each([
		['Drive file ID', { id: 'new-id' }],
		['version', { version: '2' }],
		['MD5', { md5: 'new-md5' }],
		['size', { size: 101 }]
	])('changes when the %s of an included file changes', async (_, change) => {
		const before = await build({
			entries: [...DEFAULT_ENTRIES(), entry(['a.ogg'])]
		});
		const after = await build({
			entries: [...DEFAULT_ENTRIES(), entry(['a.ogg'], change)]
		});

		expect(before.kind).toBe('ok');
		expect(after.kind).toBe('ok');
		if (before.kind !== 'ok' || after.kind !== 'ok') return;
		expect(after.manifest.fingerprint).not.toBe(before.manifest.fingerprint);
	});

	it('ignores files that the manifest excludes', async () => {
		const before = await build();
		const after = await build({
			entries: [...DEFAULT_ENTRIES(), entry(['old.zip'], { version: '9' })]
		});

		expect(after).toEqual(before);
	});
});
