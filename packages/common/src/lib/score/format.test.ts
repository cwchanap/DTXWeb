import { describe, expect, it } from 'vitest';
import { formatRate } from './format';

describe('formatRate', () => {
	it.each([
		[83.87499999999999, '83.88'],
		[83.885, '83.89'],
		[83.8749, '83.87'],
		[100, '100.00']
	])('rounds %d as the game does', (rate, text) => {
		expect(formatRate(rate)).toBe(text);
	});
});
