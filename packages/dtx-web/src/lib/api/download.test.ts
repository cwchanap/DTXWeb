import { describe, it, expect, vi } from 'vitest';

import { triggerBrowserDownload } from './download';

describe('triggerBrowserDownload', () => {
	it('defers revoking the object URL so the download can start', () => {
		// Safari and some Firefox versions lose the file when the object URL is
		// revoked synchronously after a.click() — the revoke must be deferred.
		vi.useFakeTimers();
		const createSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fake-url');
		const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
		const clickSpy = vi
			.spyOn(HTMLAnchorElement.prototype, 'click')
			.mockImplementation(() => {});
		try {
			triggerBrowserDownload(new Blob(['x']), 'a.zip');
			expect(clickSpy).toHaveBeenCalledTimes(1);
			expect(revokeSpy).not.toHaveBeenCalled();
			vi.runAllTimers();
			expect(revokeSpy).toHaveBeenCalledWith('blob:fake-url');
		} finally {
			vi.useRealTimers();
			createSpy.mockRestore();
			revokeSpy.mockRestore();
			clickSpy.mockRestore();
		}
	});
});
