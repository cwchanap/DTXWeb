import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import type { SoundChip } from '@dtx/common';

const getPreviewSimfileMock = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());

vi.mock('svelte-i18n');
vi.mock('$lib/api', () => ({ getPreviewSimfile: getPreviewSimfileMock }));
vi.mock('$env/static/public', () => ({ PUBLIC_SIMFILE_BUCKET_URL: 'https://bucket.test' }));
vi.mock('$app/stores', () => ({
	page: {
		subscribe: (run: (v: unknown) => void) => {
			run({ url: new URL('https://app.test/preview/5'), params: { id: '5' } });
			return () => {};
		}
	}
}));
vi.mock('$lib/components/preview/NotationView.svelte', async () => {
	const Stub = (await import('$lib/components/preview/__stubs__/NotationViewStub.svelte'))
		.default;
	return { default: Stub };
});
vi.mock('$lib/toaster', () => ({ default: { error: toastError, success: vi.fn() } }));

// Minimal AudioContext for the REAL engine. XAAudioContext extends the global
// AudioContext at module evaluation, and the engine's native decode for
// non-XA files calls `AudioContext.prototype.decodeAudioData` — so the fake
// answers through its prototype and the XA wasm decoder is never touched.
class FakeAudioContext {
	currentTime = 0;
	state = 'running';
	destination = {};
	async close(): Promise<void> {}
	async resume(): Promise<void> {}
	async decodeAudioData(): Promise<AudioBuffer> {
		return { duration: 1 } as unknown as AudioBuffer;
	}
}

// Loaded dynamically in beforeAll, AFTER `vi.doUnmock('@dtx/common')`, so the
// page runs the real parse and the real engine instead of the suite-wide mock
// from src/tests/setup.ts.
let tl: typeof import('@testing-library/svelte');
let PreviewPage: typeof import('./+page.svelte').default;
let DTXFile: typeof import('@dtx/common').DTXFile;
let PreviewAudioEngine: typeof import('@dtx/common/audio').PreviewAudioEngine;

describe('/preview page — real engine lookup of a capital-letter sample', () => {
	beforeAll(async () => {
		// The global test setup module-mocks @dtx/common for every dtx-web test;
		// this file is the exception: the page's own loading code must run the
		// real DTXFile parse, the real parseSoundChips and the REAL audio
		// engine. Only browser surfaces are stubbed: global fetch per test and
		// the AudioContext above.
		vi.doUnmock('@dtx/common');
		vi.stubGlobal('AudioContext', FakeAudioContext);
		tl = await import('@testing-library/svelte');
		PreviewPage = (await import('./+page.svelte')).default;
		({ DTXFile } = await import('@dtx/common'));
		({ PreviewAudioEngine } = await import('@dtx/common/audio'));
	});

	beforeEach(() => {
		vi.stubGlobal('AudioContext', FakeAudioContext);
		getPreviewSimfileMock.mockReset();
		toastError.mockClear();
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('requests the lowercase path through the real engine and exports the authored spelling', async () => {
		const chartText = '#TITLE: Caps\r\n#WAV01: Kick.WAV\r\n#00112: 01\r\n';
		const fetchMock = vi.fn(async (url: RequestInfo | URL) =>
			`${url}`.endsWith('.dtx')
				? new Response(chartText, { status: 200 })
				: new Response(new ArrayBuffer(4), { status: 200 })
		);
		vi.stubGlobal('fetch', fetchMock);
		// Capture-only spies: the real implementations still run; they record
		// the chips the page handed the engine and the DTXFile the page parsed.
		const chipsSpy = vi.spyOn(DTXFile.prototype, 'parseSoundChips');
		const loadSpy = vi.spyOn(PreviewAudioEngine.prototype, 'load');
		getPreviewSimfileMock.mockResolvedValue({
			id: 5,
			title: 'Song',
			artist: 'Artist',
			levels: [{ level: 4, label: 'MASTER', fileUrl: 'https://bucket.test/5/master.dtx' }]
		});

		tl.render(PreviewPage);
		await tl.waitFor(() => expect(tl.screen.getByTestId('notation-stub')).toBeTruthy());

		// The chart fetch went to the level's fileUrl.
		expect(fetchMock.mock.calls[0][0]).toBe('https://bucket.test/5/master.dtx');
		// The sample URL is the one the REAL engine built from the parsed
		// chip's lookup path — lowercased — not a URL this test assembles.
		await tl.waitFor(() =>
			expect(fetchMock.mock.calls.map(([url]) => `${url}`)).toContain(
				'https://bucket.test/5/kick.wav'
			)
		);
		const chips = loadSpy.mock.calls[0][0].soundChips;
		expect(chips[0].path).toBe('kick.wav');
		expect(chips[0].fileName).toBe('Kick.WAV');
		// The sample resolved, so the real engine loaded it without failures.
		const loadResult = await loadSpy.mock.results[0].value;
		expect(loadResult.failedFiles).toEqual([]);
		expect(toastError).not.toHaveBeenCalled();

		// Export writes the authored spelling back: the page's own parsed
		// chart, written through the real writer with its real chips.
		const dtx = chipsSpy.mock.instances[0] as InstanceType<typeof DTXFile>;
		expect(dtx.toDtxText(undefined, { sounds: chips as SoundChip[] })).toContain(
			'#WAV01: Kick.WAV'
		);
	});
});
