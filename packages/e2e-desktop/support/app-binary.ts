// Single source of the Tauri binary the suite launches: wdio.conf.ts hands
// it to the tauri service and the capability, and support/app.ts's exit
// check polls the process table for it — one computation, shared, so the
// match can never drift from the launch. Kept side-effect free on purpose:
// importing wdio.conf.ts would run the config's setup (data-dir allocation,
// sentinel writes), which support code and scripts must not trigger.
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// e2e builds use a dedicated cargo target dir (`target-e2e`, set via
// CARGO_TARGET_DIR in the `e2e:build` script) so they don't clobber or
// invalidate `tauri dev` artifacts in `target/debug`.
const executableName = process.platform === 'win32' ? 'dtx-desktop.exe' : 'dtx-desktop';

export const appBinaryPath =
	process.env.DTX_DESKTOP_BINARY ??
	resolve(
		dirname(fileURLToPath(import.meta.url)),
		'../../dtx-desktop/src-tauri/target-e2e/debug',
		executableName
	);

// pgrep -f matches the pattern as an extended regular expression; escape
// every metacharacter so the binary path matches literally.
export const escapeForPgrep = (path: string): string => path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const imageNameOf = (binaryPath: string): string => basename(binaryPath);

// Windows image names are case-insensitive: compare whole names, never
// substrings (dtx-desktop-other.exe must not match dtx-desktop.exe).
export const matchesImage = (configured: string, listed: string): boolean =>
	configured.toLowerCase() === listed.toLowerCase();
