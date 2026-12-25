import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Options } from '@wdio/types';

import { buildSongsDb, readSongFixtures } from './scripts/build-songs-db';
import { SENTINEL_PREFERENCES } from './support/sentinel-preferences';
import { allocateWdioDataDirectory, cleanupWdioDataDirectory } from './support/wdio-data-dir';
import { getOrCreatePreseededWorkspaceFixture } from './support/workspace-fixture';

const packageRoot = dirname(fileURLToPath(import.meta.url));
const executableName = process.platform === 'win32' ? 'dtx-desktop.exe' : 'dtx-desktop';
const e2eDrumeryUserId = 'dtx-e2e-user';
// e2e builds use a dedicated cargo target dir (`target-e2e`, set via
// CARGO_TARGET_DIR in the `e2e:build` script) so they don't clobber or
// invalidate `tauri dev` artifacts in `target/debug`.
const appBinaryPath =
	process.env.DTX_DESKTOP_BINARY ??
	resolve(packageRoot, '../dtx-desktop/src-tauri/target-e2e/debug', executableName);

// Isolate native preferences without redirecting HOME or platform data dirs.
// `DTX_E2E_DATA_DIR` is consumed directly by the Rust preferences layer (gated
// on the `e2e` Cargo feature — see `resolve_dirs()` in preferences.rs), so it
// works on all platforms while leaving WebKit/Mesa caches in their normal
// locations instead of inside the temporary preferences directory.
const dataDirectory = allocateWdioDataDirectory();
const isolatedDataDir = dataDirectory.path;
process.env.DTX_E2E_DATA_DIR = isolatedDataDir;
process.env.DTX_E2E_DRUMERY_USER_ID = e2eDrumeryUserId;
const fixture = getOrCreatePreseededWorkspaceFixture({ parentPath: isolatedDataDir });

// Seed distinctive layout preferences so the launch spec proves that the
// WDIO service forwards DTX_E2E_DATA_DIR and Rust reads the isolated path.
// Scoped song links stay internal to the native store and are not part of
// this command payload.
mkdirSync(join(isolatedDataDir, 'dtxweb'), { recursive: true });
writeFileSync(
	join(isolatedDataDir, 'dtxweb', 'preferences.json'),
	JSON.stringify(SENTINEL_PREFERENCES)
);
writeFileSync(
	join(isolatedDataDir, 'dtxweb', 'workspace.json'),
	JSON.stringify({ workspaceRoot: fixture.workspaceRoot })
);

// Where the app looks for the game's library when `DTX_E2E_DATA_DIR` is set.
buildSongsDb(
	readSongFixtures(join(packageRoot, 'fixtures/songs.json')),
	join(isolatedDataDir, 'DTXManiaCX')
);

const isolatedAppEnv: Record<string, string> = {
	DTX_E2E_DATA_DIR: isolatedDataDir,
	DTX_E2E_DRUMERY_USER_ID: e2eDrumeryUserId
};

export const config: Options.Testrunner = {
	runner: 'local',
	// Spec groups, each running in its own worker session: the main suite
	// first, then the window-close exit specs LAST — their Don't save / Save
	// flows destroy the window and the app process, which ends the driver
	// session, so no spec may share their app instance.
	specs: [
		['./specs/*.e2e.ts'],
		['./specs/exit/window-close-dont-save.e2e.ts'],
		['./specs/exit/window-close-save.e2e.ts']
	],
	maxInstances: 1,
	services: [
		[
			'@wdio/tauri-service',
			{
				appBinaryPath,
				driverProvider: 'embedded',
				embeddedPort: 4445,
				captureBackendLogs: true,
				captureFrontendLogs: true,
				startTimeout: 60_000,
				// Injected into the spawned Tauri app's environment (merged with
				// process.env by the tauri-service). See isolatedAppEnv above.
				env: isolatedAppEnv
			}
		]
	],
	// @ts-expect-error -- `capabilities` is a standard wdio config field but
	// @wdio/types@9.29.1 omits it from the Testrunner interface.
	capabilities: [
		{
			browserName: 'tauri',
			'tauri:options': {
				application: appBinaryPath
			}
		}
	],
	logLevel: 'warn',
	reporters: ['spec'],
	// Explicit log output directory. The tauri-service uses this (falling back
	// to cwd/logs) for captured backend/frontend logs; the desktop-e2e-test
	// workflow uploads this path as an artifact on failure.
	outputDir: resolve(packageRoot, 'logs'),
	waitforTimeout: 15_000,
	connectionRetryTimeout: 90_000,
	connectionRetryCount: 2,
	framework: 'mocha',
	mochaOpts: {
		ui: 'bdd',
		// 90s: a full save flow (open + edit + save + reopen + play) runs
		// past 60s late in a suite on a software-rendered host; all waits
		// inside the tests keep their own explicit budgets.
		timeout: 90_000
	},
	// Cleanup is best-effort: a browser/runtime process may still briefly hold
	// or recreate files while shutting down. Optional temp cleanup must never
	// turn an otherwise successful E2E run into a failure.
	onComplete: (): void => {
		cleanupWdioDataDirectory(dataDirectory);
	}
};
