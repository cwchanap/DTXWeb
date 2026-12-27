import { describe, it, expect } from 'vitest';
import {
	containedPathWavDirectory,
	effectiveSoundControl,
	indexSoundControls,
	parseDtxDirective,
	parseDtxFileReferences,
	parseDtxPathWav
} from './dtxReferences';

describe('parseDtxDirective', () => {
	it('returns the comment text after the semicolon', () => {
		expect(parseDtxDirective('#WAV01: bd.ogg ;Bass drum')).toEqual({
			command: 'WAV01',
			value: 'bd.ogg',
			comment: 'Bass drum'
		});
	});

	it('returns an empty comment when the line has none', () => {
		expect(parseDtxDirective('#TITLE: Song')).toEqual({
			command: 'TITLE',
			value: 'Song',
			comment: ''
		});
	});
});

describe('indexSoundControls', () => {
	// Duplicates, legacy-before-modern, an empty modern line, a bare command,
	// mixed case and ids with no control lines at all (unknown-id fallback).
	const CHART_LINES = [
		'#TITLE: t',
		'#WAV01: a.wav',
		'#WAVVOL01: 30',
		'#volume01: 40',
		'#PAN01: -30',
		'#VOLUME02: 50',
		'#VOLUME02: 99',
		'#VOLUME03:',
		'#WAVVOL03: 60',
		'#VOLUME04',
		'#VOLUME05: abc',
		'#WAVPANA1: -5',
		'#wavvola1: 70'
	];

	it('indexes the first occurrence per spelling, with the reader rule and the R32 carrier', () => {
		const { lookup } = indexSoundControls(CHART_LINES);
		const volume = (id: string) => lookup(id, 'VOLUME', 'WAVVOL', 100);
		// The first modern line (any case) is the value and the carrier.
		expect(volume('01')).toEqual({ value: 40, carrier: 3 });
		expect(volume('02')).toEqual({ value: 50, carrier: 5 });
		// An empty modern line stays the carrier; the value falls back to legacy.
		expect(volume('03')).toEqual({ value: 60, carrier: 7 });
		// A bare command or an unparseable value yields the fallback, carrier kept.
		expect(volume('04')).toEqual({ value: 100, carrier: 9 });
		expect(volume('05')).toEqual({ value: 100, carrier: 10 });
		// No modern line: the legacy line is both value and carrier.
		expect(lookup('A1', 'PAN', 'WAVPAN', 0)).toEqual({ value: -5, carrier: 11 });
		expect(volume('A1')).toEqual({ value: 70, carrier: 12 });
		expect(volume('ZZ')).toEqual({ value: 100, carrier: null });
		// The one-shot wrapper reads the same index.
		expect(effectiveSoundControl(CHART_LINES, '03', 'VOLUME', 'WAVVOL', 100)).toEqual({
			value: 60,
			carrier: 7
		});
	});
});

describe('parseDtxPathWav', () => {
	it.each([
		['#PATH_WAV: drums', 'drums'],
		['#PATH_WAV drums', 'drums']
	])('reads "%s"', (line, expected) => {
		expect(parseDtxPathWav([line])).toBe(expected);
	});

	it.each([['#PATH_WAV: drums ;samples', 'drums']])(
		'ends the value at a comment in "%s"',
		(line, expected) => {
			expect(parseDtxPathWav([line])).toBe(expected);
		}
	);

	it('matches the command in any case, as DTXMania does', () => {
		expect(parseDtxFileReferences(['#path_wav: drums', '#WAV01: kick.wav'])).toEqual([
			'drums/kick.wav'
		]);
	});

	it('ignores longer directives that share the prefix', () => {
		expect(parseDtxPathWav(['#PATH_WAV_EXTRA: other', '#PATH_WAV2: other'])).toBeUndefined();
	});
});

describe('containedPathWavDirectory', () => {
	it.each([
		[undefined, undefined],
		['', undefined],
		['.\\wav\\', 'wav'],
		['Audio\\', 'Audio'],
		['wav/../drums', 'drums'],
		['/home/author/wav', undefined],
		['C:\\Users\\author\\wav', undefined],
		['../wav', undefined],
		['..', undefined]
	])('maps %j to %j', (pathWav, expected) => {
		expect(containedPathWavDirectory(pathWav)).toBe(expected);
	});
});

describe('parseDtxFileReferences', () => {
	it('returns sound, image, video and header file values in document order', () => {
		const references = parseDtxFileReferences([
			'#TITLE: Song',
			'#WAV01: kick.wav',
			'#BMP01: back.png',
			'#AVI01: clip.mp4',
			'#VIDEO02: alt.webm',
			'#PREVIEW: preview.ogg',
			'#PREIMAGE: jacket.jpg',
			'#BACKGROUND: bg.png',
			'#WALL: wall.png',
			'#STAGEFILE: stage.png'
		]);

		expect(references).toEqual([
			'kick.wav',
			'back.png',
			'clip.mp4',
			'alt.webm',
			'preview.ogg',
			'jacket.jpg',
			'bg.png',
			'wall.png',
			'stage.png'
		]);
	});

	it('applies a contained #PATH_WAV to WAV values only', () => {
		const references = parseDtxFileReferences([
			'#WAV01: kick.wav',
			'#PREVIEW: preview.ogg',
			'#PATH_WAV: drums'
		]);

		expect(references).toEqual(['drums/kick.wav', 'preview.ogg']);
	});

	it('ignores an escaping #PATH_WAV so WAV values stay next to the chart', () => {
		expect(parseDtxFileReferences(['#PATH_WAV: ../outside', '#WAV01: kick.wav'])).toEqual([
			'kick.wav'
		]);
	});

	it.each([
		['.\\kick.wav', 'drums/kick.wav'],
		['./kick.wav', 'drums/kick.wav'],
		['./.\\kick.wav', 'drums/kick.wav'],
		['/abs/kick.wav', '/abs/kick.wav'],
		['\\kick.wav', '\\kick.wav'],
		['C:\\kick.wav', 'C:\\kick.wav']
	])('joins the WAV value %j under #PATH_WAV as %j', (value, expected) => {
		expect(parseDtxFileReferences(['#PATH_WAV: drums', `#WAV01: ${value}`])).toEqual([
			expected
		]);
	});

	it('keeps a leading ./ in a WAV value when there is no #PATH_WAV', () => {
		expect(parseDtxFileReferences(['#WAV01: ./kick.wav'])).toEqual(['./kick.wav']);
	});

	it('skips directives with empty values', () => {
		expect(parseDtxFileReferences(['#WAV01:', '#PREIMAGE:   ', '#BMP01'])).toEqual([]);
	});

	it('ends a value at a semicolon comment, as DTXMania does', () => {
		expect(
			parseDtxFileReferences(['#WAV01: bd.ogg\t;Bass drum', '#WAV02: ;only a comment'])
		).toEqual(['bd.ogg']);
	});

	it('reads a space where the colon usually goes', () => {
		expect(parseDtxFileReferences(['#WAV01 kick.wav', '#AVI01 movie.mp4'])).toEqual([
			'kick.wav',
			'movie.mp4'
		]);
	});

	it.each([
		['#BMP01 back.png', 'back.png'],
		['#VIDEO02 alt.webm', 'alt.webm'],
		['#PREVIEW preview.ogg ;cue', 'preview.ogg'],
		['#PREIMAGE jacket.jpg', 'jacket.jpg'],
		['#BACKGROUND bg.png', 'bg.png'],
		['#WALL wall.png', 'wall.png'],
		['#STAGEFILE stage.png', 'stage.png']
	])('reads the space form in "%s"', (line, expected) => {
		expect(parseDtxFileReferences([line])).toEqual([expected]);
	});

	it('applies a contained #PATH_WAV written with a space and a comment', () => {
		expect(parseDtxFileReferences(['#PATH_WAV drums ;samples', '#WAV01: kick.wav'])).toEqual([
			'drums/kick.wav'
		]);
	});

	it.each([
		['#PREMOVIE: preview.avi', 'preview.avi'],
		['#premovie: preview.avi', 'preview.avi'],
		['#BACKGROUND_GR: grass.png', 'grass.png'],
		['#BMPTEX0A: texture.png', 'texture.png'],
		['#BMPTEXZZ texture.png', 'texture.png']
	])('reads the file in "%s" as a reference', (line, expected) => {
		expect(parseDtxFileReferences([line])).toEqual([expected]);
	});

	it.each(['', '_SS', '_S', '_A', '_B', '_C', '_D', '_E'])(
		'reads RESULTIMAGE and RESULTMOVIE with the rank suffix %j',
		(suffix) => {
			expect(
				parseDtxFileReferences([
					`#RESULTIMAGE${suffix}: rank.png`,
					`#RESULTMOVIE${suffix}: rank.mp4`
				])
			).toEqual(['rank.png', 'rank.mp4']);
		}
	);

	it('does not treat other directives as references', () => {
		expect(
			parseDtxFileReferences([
				'#TITLE: kick.wav',
				'#BPM: 120',
				'#VOLUME01: 80',
				'#POSITION01: 50',
				'#WAVE: nope.wav',
				'#AVIPAN01: 10',
				'#001011: 0011'
			])
		).toEqual([]);
	});

	it('ignores near misses of the new headers, sound headers and MIDIFILE', () => {
		expect(
			parseDtxFileReferences([
				'#BMPTEX: nope.png',
				'#BMPTEX1: nope.png',
				'#BMPTEX001: nope.png',
				'#PREMOVIE2: nope.avi',
				'#BACKGROUND_GR2: nope.png',
				'#RESULTIMAGE_F: nope.png',
				'#RESULTIMAGE_: nope.png',
				'#RESULTMOVIE_SSS: nope.mp4',
				'#RESULTSOUND_SS: nope.ogg',
				'#MIDIFILE: nope.mid',
				'#AVIPAN01: clip.avi'
			])
		).toEqual([]);
	});
});
