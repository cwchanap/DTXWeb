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

		// I10: the specs create with a non-recursive mkdir — it fails on a
		// pre-existing folder (EEXIST), and only a successful create may be
		// tracked — so a folder that merely collides with the target name
		// survives cleanup with its data intact.
		const preExisting = join(fixture.workspaceRoot, 'E2E Created Song');
		mkdirSync(preExisting);
		writeFileSync(join(preExisting, 'user-data.txt'), 'pre-existing');
		assert.throws(() => mkdirSync(preExisting), /EEXIST/);
		cleanup.removeAll();
		assert.ok(existsSync(join(preExisting, 'user-data.txt')));

		// A folder this run created is tracked only after existence is proven
		// and is removed by cleanup.
		const created = join(fixture.workspaceRoot, 'E2E Created Song 2');
		mkdirSync(created);
		cleanup.track(created);
		cleanup.removeAll();
		assert.equal(existsSync(created), false);

		// Outside the workspace root is refused even when it exists.
		const outside = join(fixture.outsideRoot, 'song');
		mkdirSync(outside, { recursive: true });
		assert.throws(() => cleanup.track(outside), /workspace/);
	});

	// N5: callers build paths with node:path.join, so the ownership check
	// must not depend on a hard-coded '/' separator. A join-built child of
	// the workspace root is owned on this platform; a sibling folder whose
	// NAME extends the root's name is not a child.
	it('tracks a join-built child of the workspace root but not a same-prefix sibling', () => {
		const parent = mkdtempSync(join(tmpdir(), 'dtx-e2e-fixture-'));
		tempRoots.push(parent);
		const fixture = createWorkspaceFixture({ parentPath: parent });
		const cleanup = createTrackedSongCleanup(fixture.workspaceRoot);

		const created = join(fixture.workspaceRoot, 'E2E Created Song');
		mkdirSync(created);
		assert.doesNotThrow(() => cleanup.track(created));

		const siblingRoot = `${fixture.workspaceRoot}-suffix`;
		const sibling = join(siblingRoot, 'E2E Created Song');
		mkdirSync(sibling, { recursive: true });
		assert.throws(() => cleanup.track(sibling), /workspace/);
	});

	it('tracks a child whose name starts with two dots', () => {
		const parent = mkdtempSync(join(tmpdir(), 'dtx-e2e-fixture-'));
		tempRoots.push(parent);
		const fixture = createWorkspaceFixture({ parentPath: parent });
		const cleanup = createTrackedSongCleanup(fixture.workspaceRoot);

		const dottedChild = join(fixture.workspaceRoot, '..song');
		mkdirSync(dottedChild);
		assert.doesNotThrow(() => cleanup.track(dottedChild));
	});
});
