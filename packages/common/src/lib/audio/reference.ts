// Normalize Windows-style backslashes to forward slashes for the
// fetch URL. R2 stores sample paths with forward slashes (the
// upload sanitizer at dtx-api/sanitizeFilename.ts and the set.def
// normalizer both replace `\` with `/`), so a #WAV reference like
// `sound\kick.wav` must be fetched as `sound/kick.wav`. Without
// this, the backslash survives segment splitting and is
// percent-encoded to %5C, producing a URL R2 does not have.
// Current-directory segments are harmless relative references and resolve
// away in browser URLs, so drop them before validation. Interior empty
// segments are significant object-key characters and survive browser URL
// normalization, so preserve them; still reject `..`, absolute paths
// (leading `/`), and directory-like trailing slashes. The fileName originates
// from untrusted DTX `#WAV` lines, and encodeURIComponent does NOT encode
// `.` — so `../foo.wav` would survive encoding and let the browser normalize
// the URL out of the chart directory.
export const normalizeAudioReference = (reference: string): string | null => {
	const slashNormalized = reference.replaceAll('\\', '/');
	const segments = slashNormalized.split('/').filter((segment) => segment !== '.');
	const normalized = segments.join('/');
	if (
		normalized === '' ||
		segments.some((s) => s === '..') ||
		normalized.startsWith('/') ||
		normalized.endsWith('/') ||
		slashNormalized.endsWith('/.')
	) {
		return null;
	}
	return normalized;
};
