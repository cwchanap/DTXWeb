import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/svelte';
import type { Snippet } from 'svelte';

vi.mock('../app.css', () => ({}));

vi.mock('@skeletonlabs/skeleton-svelte', () => ({
	Toaster: vi.fn().mockReturnValue(null)
}));

vi.mock('@/lib/toaster', () => ({
	default: {}
}));

vi.mock('@dtx/common/services/fileProvider', () => ({
	setFileProvider: vi.fn()
}));

vi.mock('$lib/services/webFileProvider', () => ({
	WebFileProvider: vi.fn().mockImplementation(function (this: object) {
		// ponytail: vitest 4+ constructable-mock rule — `new WebFileProvider()`
		Object.assign(this, {});
	})
}));

import { PUBLIC_SIMFILE_BUCKET_URL } from '$env/static/public';
import { setFileProvider } from '@dtx/common/services/fileProvider';
import { WebFileProvider } from '$lib/services/webFileProvider';
import RootLayout from './+layout.svelte';

const noopChildren = (() => null) as unknown as Snippet;
const mockSetFileProvider = vi.mocked(setFileProvider);
const MockWebFileProvider = vi.mocked(WebFileProvider);

describe('+layout.svelte', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	});

	it('marks the document as hydrated for e2e runs and renders its children', async () => {
		vi.stubEnv('DEV', false);
		vi.stubEnv('VITE_E2E', 'true');

		render(RootLayout, { props: { children: noopChildren } });

		await vi.waitFor(() => {
			expect(document.documentElement.dataset.e2eHydrated).toBe('true');
		});
	});

	it('installs the file provider synchronously before children can use it', () => {
		// Deliberately no await: with the previous dynamic-import init the
		// provider was not registered yet at this point, so SoundTab's
		// getFileProvider() could reject before the missing-file toast.
		render(RootLayout, { props: { children: noopChildren } });

		expect(MockWebFileProvider).toHaveBeenCalledWith(PUBLIC_SIMFILE_BUCKET_URL);
		expect(mockSetFileProvider).toHaveBeenCalledTimes(1);
		expect(mockSetFileProvider).toHaveBeenCalledWith(MockWebFileProvider.mock.instances[0]);
	});
});
