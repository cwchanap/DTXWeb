import { describe, it, expect } from 'vitest';
import {
	containedPathWavDirectory,
	parseDtxFileReferences,
	parseDtxPathWav
} from './dtxReferences';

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
});
