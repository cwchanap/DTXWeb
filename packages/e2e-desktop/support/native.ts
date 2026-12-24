import { browser } from '@wdio/globals';

import type {
	ListFilesResult as GeneratedListFilesResult,
	ListedFile as GeneratedListedFile,
	PathExistsResult as GeneratedPathExistsResult,
	ReadFileResultWire,
	TreeNode as GeneratedTreeNode
} from './generated/native-types';

export type PathExistsResult = GeneratedPathExistsResult;
export type ReadFileResult = ReadFileResultWire;
export type TreeNode = GeneratedTreeNode;
export type ListedFile = GeneratedListedFile;
export type ListFilesResult = GeneratedListFilesResult;
export type { DtxParseResult } from 'dtx-desktop/generated/native-api-contracts';
import type { DtxParseResult } from 'dtx-desktop/generated/native-api-contracts';
export type CreateSongResult = {
	success: boolean;
	songFolderPath: string;
};

const waitForAppHydration = async (): Promise<void> => {
	await browser.waitUntil(
		async () =>
			await browser.execute(() => {
				const app = document.querySelector('#app');
				return (
					Boolean(app?.firstElementChild) &&
					app?.querySelector('[role="status"]') === null
				);
			}),
		{ timeoutMsg: 'Expected desktop app hydration to finish before native IPC' }
	);
};

export const pathExists = async (
	basePath: string,
	...pathParts: string[]
): Promise<PathExistsResult> =>
	await browser.tauri.execute<PathExistsResult, [string, string[]]>(
		({ core }, requestedBasePath: string, parts: string[]) =>
			core.invoke('path_exists', {
				basePath: requestedBasePath,
				pathParts: parts
			}) as unknown as PathExistsResult,
		basePath,
		pathParts
	);

export const getWorkspaceRoot = async (): Promise<string | null> => {
	await waitForAppHydration();
	return await browser.tauri.execute<string | null, []>(
		({ core }) => core.invoke('get_workspace_root') as unknown as string | null
	);
};

export const readFile = async (filePath: string): Promise<ReadFileResult> =>
	await browser.tauri.execute<ReadFileResult, [string]>(
		({ core }, requestedPath: string) =>
			core.invoke('read_file', {
				filePath: requestedPath
			}) as unknown as ReadFileResult,
		filePath
	);

export const loadTree = async (basePath: string): Promise<TreeNode[]> =>
	await browser.tauri.execute<TreeNode[], [string]>(
		({ core }, requestedBasePath: string) =>
			core.invoke('load_tree_structure', {
				basePath: requestedBasePath,
				pathParts: []
			}) as unknown as TreeNode[],
		basePath
	);

export const listFiles = async (folderPath: string): Promise<ListFilesResult> =>
	await browser.tauri.execute<ListFilesResult, [string]>(
		({ core }, requestedPath: string) =>
			core.invoke('list_files', {
				dirPath: requestedPath
			}) as unknown as ListFilesResult,
		folderPath
	);

export const parseDtxFiles = async (folderPath: string): Promise<DtxParseResult> =>
	await browser.tauri.execute<DtxParseResult, [string]>(
		({ core }, requestedPath: string) =>
			core.invoke('parse_dtx_files', {
				folderPath: requestedPath
			}) as unknown as DtxParseResult,
		folderPath
	);

// Removes a device-side song link through the real native preferences store.
export const removeWorkspaceSongLink = async (
	songPath: string,
	expectedOwnerId: string,
	expectedWorkspaceRoot: string
): Promise<void> => {
	await browser.tauri.execute<void, [string, string, string]>(
		({ core }, targetSongPath: string, targetOwnerId: string, targetWorkspaceRoot: string) =>
			core.invoke('remove_workspace_song_link', {
				songPath: targetSongPath,
				expectedSimfileId: null,
				expectedOwnerId: targetOwnerId,
				expectedWorkspaceRoot: targetWorkspaceRoot
			}) as unknown as void,
		songPath,
		expectedOwnerId,
		expectedWorkspaceRoot
	);
};

// Links a local song to a cloud record through the real native preferences store.
export const seedWorkspaceSongLink = async (
	songPath: string,
	simfileId: string,
	expectedOwnerId: string,
	expectedWorkspaceRoot: string
): Promise<void> => {
	await browser.tauri.execute<void, [string, string, string, string]>(
		(
			{ core },
			targetSongPath: string,
			targetSimfileId: string,
			targetExpectedOwnerId: string,
			targetExpectedWorkspaceRoot: string
		) =>
			core.invoke('set_workspace_song_link', {
				songPath: targetSongPath,
				simfileId: targetSimfileId,
				expectedOwnerId: targetExpectedOwnerId,
				expectedWorkspaceRoot: targetExpectedWorkspaceRoot
			}) as unknown as void,
		songPath,
		simfileId,
		expectedOwnerId,
		expectedWorkspaceRoot
	);
};

export const createSong = async ({
	selectedPath,
	sanitizedFolderName,
	sanitizedSongName,
	templateFolderPath
}: {
	selectedPath: string;
	sanitizedFolderName: string;
	sanitizedSongName: string;
	templateFolderPath?: string;
}): Promise<CreateSongResult> =>
	await browser.tauri.execute<
		CreateSongResult,
		[
			{
				selectedPath: string;
				sanitizedFolderName: string;
				sanitizedSongName: string;
				templateFolderPath?: string;
			}
		]
	>(
		({ core }, options) =>
			core.invoke('create_song', { options }) as unknown as CreateSongResult,
		{ selectedPath, sanitizedFolderName, sanitizedSongName, templateFolderPath }
	);
