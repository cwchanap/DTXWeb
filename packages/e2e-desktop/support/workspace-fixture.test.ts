import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	createTrackedSongCleanup,
	createWorkspaceFixture,
	removeRunOwnedFolder,
	resetLosslessSong,
	type WorkspaceFixture
} from './workspace-fixture';

const tempRoots: string[] = [];

afterEach(() => {
	for (const root of tempRoots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

// I10: destructive cleanup must never trust externally supplied paths. A
// recursive delete goes through the run-owned marker (or explicit run-time
// tracking); an unowned workspace root with a colliding folder name refuses.
describe('run-owned fixture cleanup', () => {
	it('resetLosslessSong rebuilds a seeded folder', () => {
		const parent = mkdtempSync(join(tmpdir(), 'dtx-e2e-fixture-'));
		tempRoots.push(parent);
		const fixture = createWorkspaceFixture({ parentPath: parent });

		resetLosslessSong(fixture);

		assert.ok(readFileSync(fixture.losslessChartPath));
	});

	it('reset refuses an unowned folder with the colliding fixture name', () => {
		const parent = mkdtempSync(join(tmpdir(), 'dtx-e2e-fixture-'));
		tempRoots.push(parent);
		const fixture: WorkspaceFixture = createWorkspaceFixture({ parentPath: parent });

		// Replace the seeded folder with an unowned one of the same name —
		// the shape of an externally supplied root with a colliding folder.
		rmSync(fixture.losslessSongFolder, { recursive: true, force: true });
		mkdirSync(fixture.losslessSongFolder, { recursive: true });
		writeFileSync(join(fixture.losslessSongFolder, 'precious.txt'), 'not ours');

		assert.throws(() => resetLosslessSong(fixture), /unowned/);
		assert.ok(existsSync(join(fixture.losslessSongFolder, 'precious.txt')));
	});

	it('removeRunOwnedFolder ignores a folder that does not exist', () => {
		const parent = mkdtempSync(join(tmpdir(), 'dtx-e2e-fixture-'));
		tempRoots.push(parent);
		const fixture = createWorkspaceFixture({ parentPath: parent });

		// The song-folder-gone scenario deletes the folder first; the rebuild
		// must treat a missing folder as nothing to delete.
		rmSync(fixture.losslessSongFolder, { recursive: true, force: true });
		assert.doesNotThrow(() => removeRunOwnedFolder(fixture.losslessSongFolder));
		resetLosslessSong(fixture);
		assert.ok(readFileSync(fixture.losslessChartPath));
	});

	it('removeRunOwnedFolder deletes the marked folder and refuses an unmarked one', () => {
		const parent = mkdtempSync(join(tmpdir(), 'dtx-e2e-fixture-'));
		tempRoots.push(parent);
		const fixture = createWorkspaceFixture({ parentPath: parent });

		removeRunOwnedFolder(fixture.songFolder);
		assert.equal(existsSync(fixture.songFolder), false);

		const unowned = join(fixture.workspaceRoot, 'colliding-name');
		mkdirSync(unowned, { recursive: true });
		writeFileSync(join(unowned, 'precious.txt'), 'not ours');
		assert.throws(() => removeRunOwnedFolder(unowned), /unowned/);
		assert.ok(existsSync(join(unowned, 'precious.txt')));
	});

	it('tracked cleanup removes only folders the run created', () => {
		const parent = mkdtempSync(join(tmpdir(), 'dtx-e2e-fixture-'));
		tempRoots.push(parent);
		const fixture = createWorkspaceFixture({ parentPath: parent });
		const cleanup = createTrackedSongCleanup(fixture.workspaceRoot);

		const colliding = join(fixture.workspaceRoot, 'E2E Created Song');
		mkdirSync(colliding, { recursive: true });
		writeFileSync(join(colliding, 'user-data.txt'), 'pre-existing');

		// Nothing tracked yet: the pre-existing folder must survive cleanup.
		cleanup.removeAll();
		assert.ok(existsSync(join(colliding, 'user-data.txt')));

		// Track only after existence is proven, like the specs do.
		cleanup.track(colliding);
		cleanup.removeAll();
		assert.equal(existsSync(colliding), false);

		// Outside the workspace root is refused even when it exists.
		const outside = join(fixture.outsideRoot, 'song');
		mkdirSync(outside, { recursive: true });
		assert.throws(() => cleanup.track(outside), /workspace/);
	});
});
