import { describe, it, expect } from 'vitest';
import { mapWithConcurrency } from './concurrency';

describe('mapWithConcurrency', () => {
	it('preserves result order while bounding in-flight calls', async () => {
		const items = Array.from({ length: 12 }, (_, i) => i);
		let inFlight = 0;
		let maxInFlight = 0;
		const results = await mapWithConcurrency(items, 3, async (item) => {
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			// Variable delay so completions interleave out of order.
			await new Promise((resolve) => setTimeout(resolve, (items.length - item) % 4));
			inFlight -= 1;
			return item * 2;
		});
		expect(results).toEqual(items.map((i) => i * 2));
		expect(maxInFlight).toBe(3);
	});

	it('propagates fn rejections', async () => {
		await expect(
			mapWithConcurrency([1, 2, 3], 2, async (item) => {
				if (item === 2) throw new Error('boom');
				return item;
			})
		).rejects.toThrow('boom');
	});

	it('handles empty input and a limit larger than the input', async () => {
		expect(await mapWithConcurrency([], 4, async (x: number) => x)).toEqual([]);
		expect(await mapWithConcurrency([1, 2], 10, async (x) => x * 2)).toEqual([2, 4]);
	});

	it('falls back to one worker for a non-finite limit instead of producing holes', async () => {
		expect(await mapWithConcurrency([1, 2, 3], Number.NaN, async (x) => x * 2)).toEqual([
			2, 4, 6
		]);
		expect(
			await mapWithConcurrency([1, 2], Number.POSITIVE_INFINITY, async (x) => x * 2)
		).toEqual([2, 4]);
	});
});
