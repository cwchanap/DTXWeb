/**
 * Strict integer-literal parse for editor number fields: only an optional
 * sign followed by digits is an integer. `parseInt` would silently truncate
 * (`7.5` → 7, `1e2` → 1) and store a value the field never showed; here both
 * are rejected so the caller can ignore the keystroke and restore the
 * committed value on blur. Null when the text is not an integer.
 */
export const parseIntegerField = (value: string): number | null => {
	const text = value.trim();
	if (!/^[+-]?\d+$/.test(text)) return null;
	const parsed = Number(text);
	return Number.isSafeInteger(parsed) ? parsed : null;
};
