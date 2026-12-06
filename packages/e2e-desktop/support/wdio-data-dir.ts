import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

const ownedDataDirectoryPrefix = 'dtx-e2e-data-';

export type WdioDataDirectory = {
	path: string;
	owned: boolean;
};

export const allocateWdioDataDirectory = (): WdioDataDirectory => {
	const externalDataDirectory = process.env.DTX_E2E_DATA_DIR;
	if (externalDataDirectory) {
		return { path: externalDataDirectory, owned: false };
	}

	return {
		path: mkdtempSync(join(tmpdir(), ownedDataDirectoryPrefix)),
		owned: true
	};
};

export const cleanupWdioDataDirectory = (allocation: WdioDataDirectory): void => {
	if (!allocation.owned) return;

	const path = resolve(allocation.path);
	if (
		dirname(path) !== resolve(tmpdir()) ||
		!basename(path).startsWith(ownedDataDirectoryPrefix)
	) {
		return;
	}

	try {
		rmSync(path, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 200
		});
	} catch {
		// CI runners are ephemeral; a local abandoned run-owned directory is harmless.
	}
};
