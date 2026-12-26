import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { browser, $ } from '@wdio/globals';

import { appBinaryPath, escapeForPgrep, imageNameOf, matchesImage } from './app-binary';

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
		// I6: a hash-driven departure from an unsaved editor is exactly what the
		// editor's leave guard exists to refuse (it restores the editor hash, so
		// the reload below would boot back into the editor). replaceState drops
		// the fragment without firing hashchange, so the reset is not a
		// "departure" the guard could refuse.
		history.replaceState(null, '', window.location.pathname + window.location.search);
	});
	await browser.refresh();
	await $('#app').waitForDisplayed();
};

export const openWorkspace = async (): Promise<void> => {
	await resetApp();
	await waitForUiDisplayed('input[placeholder="Search songs and folders..."]', {
		// The native workspace rescan after many saves can exceed 30s on a
		// software-rendered host (the same budget the New Song specs use).
		timeout: 60_000,
		timeoutMsg: 'Expected the restored workspace library to become ready'
	});
};

// Resolves only once the app PROCESS is gone. The spec runs in Node on the
// same machine as the app, so it polls the process table for the Tauri
// binary. The match targets the binary WDIO ACTUALLY launched: prefer the
// launched capability the tauri service resolved ('tauri:options'
// .application — the key @wdio/tauri-service sets from the shared constant)
// and fall back to that same exported constant. requestedCapabilities is a
// local property of the session object, so reading it after the app died
// issues no WebDriver command. WebDriver errors alone never prove an exit,
// because a wedged embedded endpoint also rejects commands while the app is
// still running. Used by the window-close exit specs, which must not issue
// a browser command afterwards.
const execFileAsync = promisify(execFile);

const launchedBinaryPath = (): string => {
	const tauriOptions = (
		browser.requestedCapabilities as { 'tauri:options'?: { application?: unknown } } | undefined
	)?.['tauri:options'];
	const application = tauriOptions?.application;
	return typeof application === 'string' && application.length > 0 ? application : appBinaryPath;
};

export const waitForSessionGone = async (timeout = 30_000): Promise<void> => {
	const binaryPath = launchedBinaryPath();
	const deadline = Date.now() + timeout;
	while (Date.now() < deadline) {
		if (process.platform === 'win32') {
			// No pgrep on Windows: tasklist with an image-name filter lists
			// nothing but a header once the process is gone. The filter uses
			// the launched binary's file name, and rows compare against it
			// case-insensitively (Windows image names are). A failing tasklist
			// (including a missing executable) proves nothing, so its
			// rejection propagates and fails the test instead of being
			// mistaken for an exit.
			const imageName = imageNameOf(binaryPath);
			const { stdout } = await execFileAsync('tasklist', [
				'/FI',
				`IMAGENAME eq ${imageName}`,
				'/FO',
				'CSV'
			]);
			const stillRunning = stdout.split(/\r?\n/).some((row) => {
				const listed = /^"([^"]*)"/.exec(row)?.[1];
				return listed !== undefined && matchesImage(imageName, listed);
			});
			if (!stillRunning) return;
		} else {
			try {
				await execFileAsync('pgrep', ['-f', escapeForPgrep(binaryPath)]);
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
