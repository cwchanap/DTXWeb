// Revoking the object URL synchronously after a.click() can lose the download
// in Safari and some Firefox versions — the browser hasn't opened the blob yet.
// Defer the revoke so the download has time to start.
const REVOKE_DELAY_MS = 1000;

export const triggerBrowserDownload = (blob: Blob, filename: string) => {
	const url = URL.createObjectURL(blob);
	const a = document.createElement('a');
	a.href = url;
	a.download = filename;
	document.body.appendChild(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(url), REVOKE_DELAY_MS);
};
