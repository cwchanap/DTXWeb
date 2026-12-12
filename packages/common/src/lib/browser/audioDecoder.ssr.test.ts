import { describe, it, expect, vi, afterEach } from 'vitest';
vi.mock('@lucide/svelte');

// Reproduces the SSR crash: when this module is evaluated on a server (Vite SSR
// / Cloudflare Worker) there is no global `AudioContext`, so a top-level
// `class XAAudioContext extends AudioContext` throws at module-evaluation time
// ("Class extends value undefined") and 500s any page importing
// `@dtx/common/audio` (e.g. /preview, which pulls it in via PreviewAudioEngine).
describe('audioDecoder SSR safety', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.resetModules();
	});

	it('evaluates without a global AudioContext (server-side)', async () => {
		vi.resetModules();
		vi.stubGlobal('AudioContext', undefined);
		// Must not throw during evaluation.
		const mod = await import('./audioDecoder');
		expect(mod.XAAudioContext).toBeTypeOf('function');
		expect(mod.XAaudioContext).toBeDefined();
	});

	it('does not construct an AudioContext for promise assimilation checks', async () => {
		vi.resetModules();
		const audioContextConstructor = vi.fn(function (this: object) {
			Object.assign(this, { destination: {} });
		});
		vi.stubGlobal('AudioContext', audioContextConstructor);

		const mod = await import('./audioDecoder');

		expect(Reflect.get(mod.XAaudioContext, 'then')).toBeUndefined();
		expect(audioContextConstructor).not.toHaveBeenCalled();
	});

	it('does not construct an AudioContext when SoundTab is imported', async () => {
		vi.resetModules();
		const destination = {};
		const audioContextConstructor = vi.fn(function (this: object) {
			Object.assign(this, { destination });
		});
		vi.stubGlobal('AudioContext', audioContextConstructor);

		const mod = await import('./audioDecoder');
		await import('../components/editor/SoundTab.svelte');

		expect(audioContextConstructor).not.toHaveBeenCalled();
		expect(mod.XAaudioContext.destination).toBe(destination);
		expect(audioContextConstructor).toHaveBeenCalledTimes(1);
		expect(mod.XAaudioContext.destination).toBe(destination);
		expect(audioContextConstructor).toHaveBeenCalledTimes(1);
	});
});
