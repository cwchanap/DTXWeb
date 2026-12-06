import { describe, it, expect } from 'vitest';
import { escapeLikePattern } from './escapeLikePattern';

describe('escapeLikePattern', () => {
	it('leaves plain strings unchanged', () => {
		expect(escapeLikePattern('hello world')).toBe('hello world');
	});

	it('escapes percent signs', () => {
		expect(escapeLikePattern('100%')).toBe('100\\%');
	});

	it('escapes underscores', () => {
		expect(escapeLikePattern('some_thing')).toBe('some\\_thing');
	});

	it('escapes backslashes first to avoid double-escaping', () => {
		expect(escapeLikePattern('a\\b')).toBe('a\\\\b');
	});

	it('escapes all metacharacters in a combined string', () => {
		expect(escapeLikePattern('100%_\\mix')).toBe('100\\%\\_\\\\mix');
	});

	it('returns empty string unchanged', () => {
		expect(escapeLikePattern('')).toBe('');
	});
});
