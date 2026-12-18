import { vi } from 'vitest';

// Real moved components so desktop interaction tests exercise their behavior.
export { default as Button } from '../../../packages/common/src/lib/components/Button.svelte';
export { default as Modal } from '../../../packages/common/src/lib/components/Modal.svelte';

// Svelte 5 invokes components as functions; the mock returns the imperative API.
export const UploadedAssetFiles = vi.fn().mockImplementation(() => ({
	uploadSelectedFiles: vi.fn().mockResolvedValue(undefined)
}));

export const ChartDetail = vi.fn();
export const MainTab = vi.fn();
export const SoundTab = vi.fn();
export const PreviewTab = vi.fn();
