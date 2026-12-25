import { join, sep } from 'node:path';
import { lstat } from 'node:fs/promises';

import { browser, expect } from '@wdio/globals';

import {
	createSong,
	exportSongToZip,
	getWorkspaceRoot,
	listFiles,
	loadTree,
	parseDtxFiles,
	pathExists,
	readFile
} from '../support/native';
import {
	fixtureFolderName,
	fixtureSongTitle,
	losslessFolderName,
	getPreseededWorkspaceFixture,
	type WorkspaceFixture
} from '../support/workspace-fixture';

const outsideWorkspaceError = 'Path is outside the workspace';
const rejectedCreateFolderName = 'Must Not Create Outside Workspace';

const expectOutsideWorkspaceRead = async (filePath: string): Promise<void> => {
	expect(await readFile(filePath)).toEqual({
		kind: 'error',
		content: '',
		error: outsideWorkspaceError
	});
};

const expectOutsideWorkspaceRejection = async (operation: Promise<unknown>): Promise<void> => {
	try {
		await operation;
	} catch (error) {
		if (!(error instanceof Error)) {
			throw new Error(`Expected native IPC to reject with Error, received: ${String(error)}`);
		}

		expect(error.message).toBe(outsideWorkspaceError);
		return;
	}

	throw new Error(`Expected native IPC to reject with: ${outsideWorkspaceError}`);
};

const pathDoesNotExist = async (path: string): Promise<boolean> => {
	try {
		await lstat(path);
		return false;
	} catch (error) {
		const code = error instanceof Error && 'code' in error ? String(error.code) : 'unknown';
		if (code === 'ENOENT') return true;
		throw error;
	}
};

describe('Desktop native filesystem boundary', () => {
	let fixture: WorkspaceFixture;

	before(() => {
		fixture = getPreseededWorkspaceFixture();
	});

	it('discovers SET.def metadata and exposes stable file metadata', async () => {
		const tree = await loadTree(fixture.workspaceRoot);
		// The fixture songs must be present with their metadata; other songs
		// created by later specs may legitimately share the workspace, so the
		// tree is asserted as containing the fixtures, not equal to them.
		const treeNames = tree.map((node) => node.name);
		expect(treeNames).toContain(fixtureFolderName);
		expect(treeNames).toContain(losslessFolderName);
		const songNode = tree.find((node) => node.name === fixtureFolderName);
		expect(songNode).toMatchObject({
			path: fixture.songFolder,
			containsDtxFiles: true,
			songTitle: fixtureSongTitle
		});

		const result = await listFiles(fixture.songFolder);
		expect(result.error).toBeNull();
		expect(result.files.map((file) => file.fileName).sort()).toEqual([
			'.dtx-e2e-owned',
			'SET.def',
			'basic.dtx',
			'ext.dtx',
			'preview.wav'
		]);
		for (const file of result.files) {
			expect(file.lastModified).not.toBe('');
			expect(file.key).toBe(join(fixture.songFolder, file.fileName));
		}
	});

	it('returns text and binary files using the renderer wire contract', async () => {
		// .dtx files go back as raw bytes: the renderer decodes every chart
		// through the shared chart reader, so native decoding would only sit
		// in front of it and could disagree.
		const basicDtxText = `#TITLE:${fixtureSongTitle}\n#ARTIST:Integration Test\n#BPM:120\n#DLEVEL:50`;
		const dtx = await readFile(join(fixture.songFolder, 'basic.dtx'));
		expect(dtx).toMatchObject({ kind: 'binary', error: null });
		expect(Buffer.from(dtx.content).equals(Buffer.from(basicDtxText, 'ascii'))).toBe(true);

		// Verify forward-slash concatenation works across platforms (no \\?\ verbatim failure on Windows).
		const setDef = await readFile(`${fixture.songFolder}/SET.def`);
		expect(setDef).toMatchObject({ kind: 'text', error: null });
		expect(setDef.content).toContain(`#TITLE ${fixtureSongTitle}`);

		const wav = await readFile(join(fixture.songFolder, 'preview.wav'));
		expect(wav).toEqual({
			kind: 'binary',
			error: null,
			content: [0, 1, 2, 127, 255]
		});
	});

	it('parses and exports an in-root fixture through real IPC', async () => {
		const parsed = await parseDtxFiles(fixture.songFolder);
		expect(parsed).toMatchObject({ bpm: 120, artist: 'Integration Test' });
		// Generated DtxParseResult/DtxLevel carry the exact top-level basename
		// from the real Rust IPC response instead of a handwritten shape. ext.dtx
		// is absent from SET.def, so it takes the EXT fallback label; sorting by
		// fileName removes the dependence on directory read order.
		expect([...parsed.levels].sort((a, b) => a.fileName.localeCompare(b.fileName))).toEqual([
			{ label: 'BASIC', level: 50, fileName: 'basic.dtx' },
			{ label: 'EXT', level: 70, fileName: 'ext.dtx' }
		]);

		const exported = await exportSongToZip({
			songPath: fixture.songFolder,
			songTitle: 'Fixture Export',
			exportDirectory: fixture.exportRoot
		});
		expect(exported).toEqual({
			success: true,
			zipPath: join(fixture.exportRoot, 'Fixture Export.zip'),
			filesCount: 4
		});
		expect(await pathExists(fixture.exportRoot, 'Fixture Export.zip')).toEqual({
			exists: true,
			error: null
		});
	});

	it('keeps the Rust-owned workspace root after renderer storage is spoofed', async () => {
		expect(await getWorkspaceRoot()).toBe(fixture.workspaceRoot);

		await browser.execute(() => {
			localStorage.setItem('workspace_path', JSON.stringify('/'));
		});
		await browser.refresh();

		expect(await getWorkspaceRoot()).toBe(fixture.workspaceRoot);
	});

	it('rejects every native filesystem escape from the Rust-owned workspace root', async () => {
		const outsideFile = join(fixture.outsideRoot, 'private.dtx');
		const traversalFile = `${fixture.workspaceRoot}${sep}..${sep}outside${sep}private.dtx`;

		for (const filePath of [outsideFile, traversalFile]) {
			await expectOutsideWorkspaceRead(filePath);
		}

		expect(await pathExists(fixture.outsideRoot)).toEqual({
			exists: false,
			error: outsideWorkspaceError
		});

		expect(await listFiles(fixture.outsideRoot)).toEqual({
			files: [],
			error: outsideWorkspaceError
		});

		await expectOutsideWorkspaceRejection(loadTree(fixture.outsideRoot));
		await expectOutsideWorkspaceRejection(parseDtxFiles(fixture.outsideRoot));
		await expectOutsideWorkspaceRejection(
			exportSongToZip({ songPath: fixture.outsideRoot, songTitle: 'Outside Workspace Song' })
		);
	});

	it('rejects alternate-separator traversal on Windows', async function () {
		// The WDIO runner and the native Tauri process share an OS. Backslashes
		// become traversal separators only on Windows; elsewhere they are literal
		// filename characters and would exercise a missing-file path instead.
		if (process.platform !== 'win32') {
			return this.skip();
		}

		// The workspace root is the verbatim path Rust canonicalize returns;
		// Win32 disables `..` normalization inside verbatim (\\?\-prefixed) paths,
		// so rebuild a navigable path (drive letter or UNC share) to construct a
		// traversal input that genuinely starts inside the workspace while keeping
		// the assertion: backslash traversal from inside the workspace is rejected.
		await expectOutsideWorkspaceRead(
			`${fixture.workspaceRoot}\\FixtureSong\\..\\..\\outside\\private.dtx`
		);
	});

	it('rejects symlink escapes from every native filesystem command', async function () {
		if (!fixture.escapeLinkPath) {
			expect(fixture.escapeLinkUnavailableReason).toMatch(/^(EPERM|EOPNOTSUPP|ENOTSUP)$/);
			return this.skip();
		}

		const symlinkFile = join(fixture.escapeLinkPath, 'private.dtx');
		await expectOutsideWorkspaceRead(symlinkFile);
		expect(await pathExists(fixture.escapeLinkPath)).toEqual({
			exists: false,
			error: outsideWorkspaceError
		});
		expect(await listFiles(fixture.escapeLinkPath)).toEqual({
			files: [],
			error: outsideWorkspaceError
		});
		await expectOutsideWorkspaceRejection(loadTree(fixture.escapeLinkPath));
		await expectOutsideWorkspaceRejection(parseDtxFiles(fixture.escapeLinkPath));
		await expectOutsideWorkspaceRejection(
			exportSongToZip({ songPath: fixture.escapeLinkPath, songTitle: 'Symlink Escape' })
		);
	});

	it('does not let forged legacy workspaceRoot fields redirect native authority', async () => {
		const outsideFile = join(fixture.outsideRoot, 'private.dtx');
		const forgedRead = await browser.tauri.execute<
			Awaited<ReturnType<typeof readFile>>,
			[string, string]
		>(
			({ core }, filePath: string, forgedWorkspaceRoot: string) =>
				core.invoke('read_file', {
					filePath,
					workspaceRoot: forgedWorkspaceRoot
				}) as unknown as Awaited<ReturnType<typeof readFile>>,
			outsideFile,
			fixture.outsideRoot
		);
		expect(forgedRead).toEqual({
			kind: 'error',
			content: '',
			error: outsideWorkspaceError
		});

		const forgedExists = await browser.tauri.execute<
			Awaited<ReturnType<typeof pathExists>>,
			[string, string]
		>(
			({ core }, basePath: string, forgedWorkspaceRoot: string) =>
				core.invoke('path_exists', {
					basePath,
					pathParts: [],
					workspaceRoot: forgedWorkspaceRoot
				}) as unknown as Awaited<ReturnType<typeof pathExists>>,
			fixture.outsideRoot,
			fixture.outsideRoot
		);
		expect(forgedExists).toEqual({ exists: false, error: outsideWorkspaceError });
		expect(await getWorkspaceRoot()).toBe(fixture.workspaceRoot);
	});

	it('rejects out-of-root create targets without creating anything', async () => {
		const outsideCreateTarget = join(fixture.outsideRoot, rejectedCreateFolderName);
		const forgedCreateFolderName = `${rejectedCreateFolderName} Forged`;
		const forgedCreateTarget = join(fixture.outsideRoot, forgedCreateFolderName);
		await expectOutsideWorkspaceRejection(
			createSong({
				selectedPath: fixture.outsideRoot,
				sanitizedFolderName: rejectedCreateFolderName,
				sanitizedSongName: rejectedCreateFolderName
			})
		);

		expect(await pathDoesNotExist(outsideCreateTarget)).toBe(true);
		await expectOutsideWorkspaceRejection(
			browser.tauri.execute<
				unknown,
				[
					{
						selectedPath: string;
						sanitizedFolderName: string;
						sanitizedSongName: string;
					},
					string
				]
			>(
				({ core }, options, forgedWorkspaceRoot: string) =>
					core.invoke('create_song', {
						options,
						workspaceRoot: forgedWorkspaceRoot
					}) as unknown,
				{
					selectedPath: fixture.outsideRoot,
					sanitizedFolderName: forgedCreateFolderName,
					sanitizedSongName: forgedCreateFolderName
				},
				fixture.outsideRoot
			)
		);

		expect(await pathDoesNotExist(forgedCreateTarget)).toBe(true);
		expect(await getWorkspaceRoot()).toBe(fixture.workspaceRoot);
	});

	it('rejects symlink create targets without creating outside directories', async function () {
		if (!fixture.escapeLinkPath) {
			expect(fixture.escapeLinkUnavailableReason).toMatch(/^(EPERM|EOPNOTSUPP|ENOTSUP)$/);
			return this.skip();
		}

		const symlinkCreateFolderName = `${rejectedCreateFolderName} Symlink`;
		await expectOutsideWorkspaceRejection(
			createSong({
				selectedPath: fixture.escapeLinkPath,
				sanitizedFolderName: symlinkCreateFolderName,
				sanitizedSongName: symlinkCreateFolderName
			})
		);

		expect(await pathDoesNotExist(join(fixture.outsideRoot, symlinkCreateFolderName))).toBe(
			true
		);
		expect(await getWorkspaceRoot()).toBe(fixture.workspaceRoot);
	});
});
