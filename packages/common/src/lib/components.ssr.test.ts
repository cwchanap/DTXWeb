import { describe, it, expect, vi, afterEach } from 'vitest';

const throwIfPhaserLoads = () => {
	vi.doMock('phaser', () => {
		throw new Error('phaser must not load from SSR-safe entry points');
	});
};

const mockSvelteWidgetDependencies = () => {
	const component = function Component() {};
	vi.doMock('@skeletonlabs/skeleton-svelte', () => ({
		Accordion: component,
		Switch: component
	}));
	vi.doMock('@lucide/svelte', () => ({ DownloadCloud: component }));
	vi.doMock('@lucide/svelte/icons', () => ({ Play: component, CirclePause: component }));
	vi.doMock('@lucide/svelte/icons/x', () => ({ default: component }));
	vi.doMock('@lucide/svelte/icons/check', () => ({ default: component }));
};

describe('SSR-safe component and EventBus entry points', () => {
	afterEach(() => {
		for (const moduleId of [
			'phaser',
			'@skeletonlabs/skeleton-svelte',
			'@lucide/svelte',
			'@lucide/svelte/icons',
			'@lucide/svelte/icons/x',
			'@lucide/svelte/icons/check'
		]) {
			vi.doUnmock(moduleId);
		}
		vi.unstubAllGlobals();
		vi.resetModules();
	});

	it('rejects when phaser is imported, proving the guard is active', async () => {
		vi.resetModules();
		throwIfPhaserLoads();

		await expect(import('phaser')).rejects.toThrow();
	});

	it('imports the shared components barrel without evaluating phaser or AudioContext', async () => {
		vi.resetModules();
		throwIfPhaserLoads();
		mockSvelteWidgetDependencies();
		vi.stubGlobal('AudioContext', undefined);

		await expect(import('./components')).resolves.toBeTypeOf('object');
	});

	it('imports EventBus without evaluating phaser', async () => {
		vi.resetModules();
		throwIfPhaserLoads();

		const mod = await import('./game/EventBus');
		expect(mod.EventBus).toBeDefined();
	});
});
