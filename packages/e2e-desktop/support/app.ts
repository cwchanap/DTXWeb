import { browser, $ } from '@wdio/globals';

export const waitForUiDisplayed = async (
	selector: string,
	{
		text,
		timeout,
		timeoutMsg = `Expected "${selector}" to be displayed`
	}: { text?: string; timeout?: number; timeoutMsg?: string } = {}
): Promise<void> => {
	await browser.waitUntil(
		async () =>
			await browser.execute(
				({ selector: requestedSelector, text: expectedText }) => {
					const matches = Array.from(document.querySelectorAll(requestedSelector));
					const element = expectedText
						? matches.find(
								(candidate) => candidate.textContent?.trim() === expectedText
							)
						: matches[0];
					if (!element) return false;

					const style = getComputedStyle(element);
					const rect = element.getBoundingClientRect();
					return (
						style.display !== 'none' &&
						style.visibility !== 'hidden' &&
						Number.parseFloat(style.opacity) > 0 &&
						rect.width > 0 &&
						rect.height > 0
					);
				},
				{ selector, text }
			),
		// WDIO's 10s default is too tight for macOS CI workspace restore after refresh.
		{ timeout: timeout ?? 30_000, timeoutMsg }
	);
};

export const resetApp = async (): Promise<void> => {
	await browser.execute(() => {
		localStorage.clear();
		window.location.hash = '';
	});
	await browser.refresh();
	await $('#app').waitForDisplayed();
};

export const openWorkspace = async (): Promise<void> => {
	await resetApp();
	await waitForUiDisplayed('input[placeholder="Search songs and folders..."]', {
		timeoutMsg: 'Expected the restored workspace library to become ready'
	});
};

// Resolves only once WebDriver commands consistently fail — the window was
// destroyed and the Tauri process with it. Used by the window-close exit
// specs, which must not issue a browser command afterwards.
export const waitForSessionGone = async (timeout = 30_000): Promise<void> => {
	const deadline = Date.now() + timeout;
	let consecutiveFailures = 0;
	while (Date.now() < deadline) {
		try {
			await browser.getTitle();
			consecutiveFailures = 0;
		} catch {
			consecutiveFailures += 1;
			// One rejection could be transient; three in a row mean the
			// session's webview is really gone.
			if (consecutiveFailures >= 3) return;
		}
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	throw new Error('Expected the app window to be destroyed and the session to end');
};
