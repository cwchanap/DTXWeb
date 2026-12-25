// Node-level check of the exit helper's pure parts (support/app-binary):
// run with `bun run scripts/exit-helper-check.ts` — no app, no driver.
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { appBinaryPath, escapeForPgrep, imageNameOf, matchesImage } from '../support/app-binary';

// The pgrep pattern must match the binary path literally: every dot of the
// real path escaped, hyphens left literal (ERE metacharacters only).
assert.equal(
	escapeForPgrep('/repo/x/y.debug/dtx-desktop'),
	'/repo/x/y\\.debug/dtx-desktop',
	'escapeForPgrep must escape every literal dot of the path'
);
assert.equal(
	escapeForPgrep('a+b(c)d$e{f}g|h^i\\j[k]'),
	'a\\+b\\(c\\)d\\$e\\{f\\}g\\|h\\^i\\\\j\\[k\\]',
	'escapeForPgrep must escape every ERE metacharacter'
);

// Windows image names compare case-insensitively and as WHOLE names.
assert.equal(imageNameOf('/repo/target-e2e/debug/dtx-desktop.exe'), 'dtx-desktop.exe');
assert.ok(
	matchesImage('DTX-DESKTOP.EXE', 'dtx-desktop.exe'),
	'a differently-cased tasklist image name must match the configured binary'
);
assert.ok(
	!matchesImage('dtx-desktop.exe', 'dtx-desktop-other.exe'),
	'a different image name must never match'
);

// The shared constant is the exact path the WDIO config launches (override
// included) — recomputed here from the package root as the assertion.
const expectedBinaryPath =
	process.env.DTX_DESKTOP_BINARY ??
	resolve(
		dirname(fileURLToPath(import.meta.url)),
		'../../dtx-desktop/src-tauri/target-e2e/debug',
		process.platform === 'win32' ? 'dtx-desktop.exe' : 'dtx-desktop'
	);
assert.equal(appBinaryPath, expectedBinaryPath, 'appBinaryPath must be the launched binary');

console.info('exit-helper-check: all assertions passed');
console.info(`  appBinaryPath: ${appBinaryPath}`);
