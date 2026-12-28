/** For comparing titles and artists. Ignores width, case and spacing. */
export const normalizeText = (text: string): string =>
	text.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
