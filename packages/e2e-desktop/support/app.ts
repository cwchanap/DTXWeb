import { execFile } from 'node:child_process';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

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

// Resolves only once the app PROCESS is gone. The spec runs in Node on the
// same machine as the app, so it polls the process table for the Tauri
// binary (the same path the WDIO config launches, including the
// DTX_DESKTOP_BINARY override): WebDriver errors alone never prove an exit,
// because a wedged embedded endpoint also rejects commands while the app is
// still running. Used by the window-close exit specs, which must not issue
// a browser command afterwards.
const execFileAsync = promisify(execFile);

const appBinaryPath = (): string =>
	process.env.DTX_DESKTOP_BINARY ??
	resolve(
		dirname(fileURLToPath(import.meta.url)),
		'../../dtx-desktop/src-tauri/target-e2e/debug',
		process.platform === 'win32' ? 'dtx-desktop.exe' : 'dtx-desktop'
	);

// pgrep -f matches the pattern as an extended regular expression; the
// binary path's dots would otherwise match any character. Escape every
// metacharacter so the pattern matches the launched path literally.
const escapePgrepPattern = (path: string): string => path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const waitForSessionGone = async (timeout = 30_000): Promise<void> => {
	const binaryPath = appBinaryPath();
	const deadline = Date.now() + timeout;
	while (Date.now() < deadline) {
		if (process.platform === 'win32') {
			// No pgrep on Windows: tasklist with an image-name filter lists
			// nothing but a header once the process is gone. The filter uses
			// the CONFIGURED binary's file name — the same binary the suite
			// launches, override included — never a hard-coded one. A failing
			// tasklist (including a missing executable) proves nothing, so its
			// rejection propagates and fails the test instead of being
			// mistaken for an exit.
			const imageName = basename(binaryPath);
			const { stdout } = await execFileAsync('tasklist', [
				'/FI',
				`IMAGENAME eq ${imageName}`,
				'/FO',
				'CSV'
			]);
			if (!stdout.includes(imageName)) return;
		} else {
			try {
				await execFileAsync('pgrep', ['-f', escapePgrepPattern(binaryPath)]);
			} catch (error) {
				// Only pgrep's "no processes matched" (exit status 1) proves the
				// app exited. Any other failure — missing executable, invalid
				// pattern, permissions — is not evidence of an exit and fails
				// the test with the real cause instead of ending the poll.
				const code = (error as { code?: number | string }).code;
				if (code === 1) return;
				throw new Error(
					code === 'ENOENT'
						? 'Could not verify the app process exited: pgrep is not available on this machine'
						: `Could not verify the app process exited (pgrep failed with code ${code})`,
					{ cause: error }
				);
			}
		}
		await new Promise((resolveSleep) => setTimeout(resolveSleep, 500));
	}
	throw new Error(`Expected the app process (${binaryPath}) to exit within ${timeout}ms`);
};

// Positive evidence that the app is still alive: a real WebDriver command
// must succeed. Pair with a visible element (e.g. the still-open prompt)
// wherever a spec asserts the app stayed open.
export const assertAppResponsive = async (): Promise<string> => await browser.getTitle();
