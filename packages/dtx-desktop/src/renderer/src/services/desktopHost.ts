import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { listen as tauriListen } from '@tauri-apps/api/event';
import { getVersion, getTauriVersion } from '@tauri-apps/api/app';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type {
	CreateLinkedDraftInput,
	CreateLinkedDraftResult,
	CreateSimfileRecordInput,
	CreateSimfileRecordResult,
	DesktopAuthSession,
	DeviceAuthorizationAttempt,
	DeviceAuthorizationPoll,
	DriveBackupDiscoveryResult,
	DriveBackupStatusInfo,
	DtxParseResult,
	FetchCloudSongResult,
	FetchUserSimfilesResult,
	LinkBackupFolderResult,
	SimfileDriveBackupInfo,
	UpdateSimfileRecordInput,
	UpdateSimfileRecordResult,
	WriteFileResult
} from '$lib/lib/generated/native-api-contracts';

export type { DeviceAuthorizationPoll };

export type DesktopHostVersions = {
	app: string | null;
	tauri: string | null;
};

export type GoogleDriveConnectionState = {
	connected: boolean;
	folder?: { id: string; name: string };
	requiresReconnect?: boolean;
	requiresPublicSharing?: boolean;
	sharingCheckUnavailable?: boolean;
	credentialStoreUnavailable?: boolean;
};

export type GoogleDriveDisconnectResult = {
	connection: GoogleDriveConnectionState;
	revocationUnconfirmed: boolean;
	// True only when a captured refresh token was actually submitted to
	// Google and revocation succeeded. Paired with revocationUnconfirmed so
	// a cleanup retry that finds nothing left to revoke preserves an
	// earlier warning instead of erasing it without evidence.
	revocationConfirmed: boolean;
	// Stable error code for a partial local-cleanup failure that did not
	// prevent the disconnect result (credential-store/local-state). Absent
	// on full success; surfaced through the same connectionError.* copy.
	localErrorCode?: string;
};

export type GoogleDriveUploadInput = {
	operationId: string;
	simfileId: string;
	songRelativePath: string;
	// The workspace root that initiated the upload. Native captures the
	// trusted root once at command entry and refuses the upload when it no
	// longer matches, so a stale invocation cannot read files under a
	// switched workspace.
	workspacePath: string;
	forceCreateReplacement?: boolean;
};

export type GoogleDriveUploadResult = {
	success: boolean;
	fileId?: string;
	downloadUrl?: string;
	fileName?: string;
	replacedExistingFile?: boolean;
	errorCode?: string;
	error?: string;
};

export type GoogleDriveUploadProgress = {
	operationId: string;
	simfileId: string;
	stage:
		| 'waiting-for-upload-slot'
		| 'preparing-zip'
		| 'connecting-to-google-drive'
		| 'uploading'
		| 'finalizing'
		| 'synchronizing-download-metadata'
		| 'upload-complete'
		| 'upload-failed-save-succeeded';
	bytesUploaded?: number;
	totalBytes?: number;
	percentage?: number;
	errorCode?: string;
};

/**
 * Shape returned by the Rust `check_for_update` command (`updater.rs`).
 * - `success: true, available: true`  -> `version`/`body`/`date` populated
 * - `success: true, available: false` -> no update
 * - `success: false`                  -> `error` populated, `available: false`
 */
export type UpdateCheckResult = {
	success: boolean;
	available: boolean;
	version?: string | null;
	body?: string | null;
	date?: string | null;
	error?: string | null;
};

export type DesktopHostRuntime = {
	kind: 'tauri';
	invoke: <T = unknown>(command: string, ...args: unknown[]) => Promise<T>;
	send: (command: string, ...args: unknown[]) => void | Promise<void>;
	listen: <T = unknown>(event: string, callback: (payload: T) => void) => Promise<() => void>;
	removeAllListeners: (event?: string) => void | Promise<void>;
	getPlatform: () => string;
	getDefaultDownloadsDir: () => Promise<string | null>;
	getVersions: () => Promise<DesktopHostVersions>;
	/** The verdict decides whether the close may proceed; false keeps the
	 * window open (the renderer then shows the save prompt). */
	onWindowCloseRequested: (shouldClose: () => Promise<boolean>) => Promise<() => void>;
	destroyWindow: () => Promise<void>;
};

type SelectFolderResult = {
	canceled: boolean;
	filePaths: string[];
};

type DialogResult = {
	canceled: boolean;
	filePaths: string[];
};

/**
 * A native-owned workspace bookmark. The `id` is an opaque native identifier
 * and is the only value the renderer may send back to switch to or remove a
 * bookmarked root; `path` is a display-only canonical path and must never be
 * used to establish trust.
 */
export type WorkspaceBookmarkRef = {
	id: string;
	path: string;
	name: string;
};

/**
 * Structured outcome of `switchTrustedWorkspace`. Only `notAccessible` carries
 * a path (so the renderer can offer to remove a confirmed-stale bookmark).
 * `unknownId` carries no path. Transient native failures (persistence, IPC)
 * reject the promise with a generic error and no path, so the UI never offers
 * "Remove bookmark" for a transient failure.
 */
export type SwitchTrustedWorkspaceOutcome =
	| { outcome: 'ok'; path: string }
	| { outcome: 'unknownId' }
	| { outcome: 'notAccessible'; path: string };

type ReadFileContent = string | ArrayBuffer | Uint8Array;
type TauriReadFileContent = ReadFileContent | number[];

type ReadFileResult = {
	kind: 'error' | 'text' | 'binary';
	error: string | null;
	content: ReadFileContent;
};

type HostReadFileResult = {
	kind: 'error' | 'text' | 'binary';
	error: string | null;
	content: TauriReadFileContent;
};

type PathExistsResult = {
	exists: boolean;
	error: string | null;
};

type OpenFolderResult = {
	success: boolean;
	error?: string;
};

type HostUnlisten = () => void;

let runtimeForTests: DesktopHostRuntime | null = null;

const tauriListeners = new Map<string, Set<HostUnlisten>>();

const getBrowserPlatform = (): string => {
	if (typeof navigator === 'undefined') return 'unknown';

	const platform = navigator.platform.toLowerCase();
	if (platform.includes('mac')) return 'darwin';
	if (platform.includes('win')) return 'win32';
	if (platform.includes('linux')) return 'linux';

	return platform || 'unknown';
};

const createTauriRuntime = (): DesktopHostRuntime => ({
	kind: 'tauri',
	invoke: async <T = unknown>(command: string, ...args: unknown[]): Promise<T> => {
		if (args.length === 0) {
			return await tauriInvoke<T>(command);
		}

		return await tauriInvoke<T>(command, args[0] as Record<string, unknown>);
	},
	send: async (command: string, ...args: unknown[]): Promise<void> => {
		await tauriInvoke(command, args[0] as Record<string, unknown>);
	},
	listen: async <T = unknown>(
		event: string,
		callback: (payload: T) => void
	): Promise<HostUnlisten> => {
		const unlisten = await tauriListen<T>(event, (event) => {
			callback(event.payload);
		});

		const listeners = tauriListeners.get(event) ?? new Set<HostUnlisten>();
		const trackedUnlisten = () => {
			unlisten();
			listeners.delete(trackedUnlisten);
		};
		listeners.add(trackedUnlisten);
		tauriListeners.set(event, listeners);

		return trackedUnlisten;
	},
	removeAllListeners: (event?: string): void => {
		const events = event ? [event] : [...tauriListeners.keys()];

		for (const eventName of events) {
			const listeners = tauriListeners.get(eventName);
			if (!listeners) continue;

			for (const unlisten of [...listeners]) {
				unlisten();
			}
			tauriListeners.delete(eventName);
		}
	},
	getPlatform: getBrowserPlatform,
	// Invoke the registered `get_default_downloads_dir` Rust command so the
	// native OS Downloads path is returned in a real Tauri window. Fall back
	// to null if the IPC layer is unavailable (e.g. headless/CI without the
	// command wired up) rather than throwing.
	getDefaultDownloadsDir: async (): Promise<string | null> => {
		try {
			return await tauriInvoke<string | null>('get_default_downloads_dir');
		} catch {
			return null;
		}
	},
	getVersions: async () => ({
		app: await getVersion().catch(() => null),
		tauri: await getTauriVersion().catch(() => null)
	}),
	onWindowCloseRequested: async (shouldClose): Promise<HostUnlisten> => {
		const unlisten = await getCurrentWindow().onCloseRequested(async (event) => {
			if (!(await shouldClose())) {
				event.preventDefault();
			}
		});
		return unlisten;
	},
	destroyWindow: async (): Promise<void> => {
		await getCurrentWindow().destroy();
	}
});

const getRuntime = (): DesktopHostRuntime => {
	if (runtimeForTests) return runtimeForTests;
	return createTauriRuntime();
};

const invokeHost = async <T>(
	tauriCommand: string,
	tauriArgs?: Record<string, unknown>
): Promise<T> => {
	const runtime = getRuntime();

	if (tauriArgs === undefined) {
		return await runtime.invoke<T>(tauriCommand);
	}

	return await runtime.invoke<T>(tauriCommand, tauriArgs);
};

const sendHost = async (
	tauriCommand: string,
	tauriArgs: Record<string, unknown>
): Promise<void> => {
	const runtime = getRuntime();
	await runtime.send(tauriCommand, tauriArgs);
};

const normalizeTauriReadFileResult = (result: HostReadFileResult): ReadFileResult => {
	// Tauri serializes Vec<u8> as a plain JSON array (number[]), not a
	// Uint8Array. Convert binary content back to Uint8Array for consumers.
	if (result.kind === 'binary' && Array.isArray(result.content)) {
		return {
			kind: 'binary',
			error: result.error,
			content: new Uint8Array(result.content)
		};
	}
	return result as ReadFileResult;
};

export const setDesktopHostRuntimeForTests = (runtime: DesktopHostRuntime | null): void => {
	runtimeForTests = runtime;
};

export const desktopHost = {
	selectFolder: async (): Promise<SelectFolderResult> =>
		await invokeHost<SelectFolderResult>('select_folder'),

	selectWorkspaceFolder: async (): Promise<SelectFolderResult> =>
		await invokeHost<SelectFolderResult>('select_workspace_folder'),

	getWorkspaceRoot: async (): Promise<string | null> =>
		await invokeHost<string | null>('get_workspace_root'),

	// Returns the native bookmark id of the current trusted root, or null when
	// the current root has not been bookmarked. The renderer uses this to
	// render the "Bookmark this folder" / "Bookmarked as <name>" state without
	// ever sending a path back to native.
	getCurrentWorkspaceRootId: async (): Promise<string | null> =>
		await invokeHost<string | null>('get_current_workspace_root_id'),

	// Switches the trusted root to a previously-bookmarked root identified only
	// by its opaque native id. This is the only non-dialog operation that can
	// change the trusted root, and it never accepts a path from the renderer.
	switchTrustedWorkspace: async (id: string): Promise<SwitchTrustedWorkspaceOutcome> =>
		await invokeHost<SwitchTrustedWorkspaceOutcome>('switch_trusted_workspace', { id }),

	// Records the current trusted root as a bookmark. The native id is generated
	// and persisted natively; the renderer only receives the resulting ref.
	bookmarkCurrentRoot: async (name: string): Promise<WorkspaceBookmarkRef> =>
		await invokeHost<WorkspaceBookmarkRef>('bookmark_current_root', { name }),

	renameBookmark: async (id: string, name: string): Promise<void> =>
		await invokeHost<void>('rename_bookmark', { id, name }),

	removeBookmark: async (id: string): Promise<void> =>
		await invokeHost<void>('remove_bookmark', { id }),

	listBookmarks: async (): Promise<WorkspaceBookmarkRef[]> =>
		await invokeHost<WorkspaceBookmarkRef[]>('list_bookmarks'),

	clearWorkspaceRoot: async (): Promise<void> => await invokeHost<void>('clear_workspace_root'),

	// A false verdict prevents the close so the save prompt can be shown;
	// leaving after the prompt calls destroyWindow.
	onWindowCloseRequested: async (shouldClose: () => Promise<boolean>): Promise<() => void> =>
		await getRuntime().onWindowCloseRequested(shouldClose),

	destroyWindow: async (): Promise<void> => await getRuntime().destroyWindow(),

	pathExists: async (basePath: string, ...pathParts: string[]): Promise<PathExistsResult> =>
		await invokeHost<PathExistsResult>('path_exists', { basePath, pathParts }),

	openExternalUrl: async (url: string): Promise<void> =>
		await sendHost('open_external_url', { url }),

	// Opens the fixed web account page for Drive backup setup. Native builds
	// the URL from the configured web origin; no token travels in it.
	openAccountDriveSettings: async (): Promise<void> =>
		await invokeHost<void>('open_account_drive_settings'),

	getDriveBackupStatus: async (accountId?: string): Promise<DriveBackupStatusInfo> =>
		await invokeHost<DriveBackupStatusInfo>('drive_backup_status', {
			accountId: accountId ?? null
		}),

	// Native canonicalizes each local song path against the trusted workspace
	// root and sends POSIX relative paths only; outside paths return INVALID.
	discoverBackupFolders: async (songPaths: string[]): Promise<DriveBackupDiscoveryResult[]> =>
		await invokeHost<DriveBackupDiscoveryResult[]>('discover_backup_folders', { songPaths }),

	simfileDriveBackup: async (simfileId: string): Promise<SimfileDriveBackupInfo | null> =>
		await invokeHost<SimfileDriveBackupInfo | null>('simfile_drive_backup', { simfileId }),

	linkBackupFolder: async (params: {
		simfileId: string;
		folderId: string;
		replace: boolean;
	}): Promise<LinkBackupFolderResult> =>
		await invokeHost<LinkBackupFolderResult>('link_backup_folder', params),

	unlinkBackupFolder: async (simfileId: string): Promise<boolean> =>
		await invokeHost<boolean>('unlink_backup_folder', { simfileId }),

	// Metadata-only draft: no local previews are uploaded (unlike
	// createSimfileRecord), and the legacy publisher stays untouched.
	// `expectedOwnerId` is the owner captured before the invoke: native
	// verifies it against the same session snapshot the bearer comes from
	// and refuses on mismatch, so a mid-invoke account switch cannot
	// create under the new account while recovery stays bound to the old.
	createLinkedDraft: async (
		draft: CreateLinkedDraftInput,
		expectedOwnerId: string
	): Promise<CreateLinkedDraftResult> =>
		await invokeHost<CreateLinkedDraftResult>('create_linked_draft', {
			draft,
			expectedOwnerId
		}),

	openFolder: async (folderPath: string): Promise<OpenFolderResult> =>
		await invokeHost<OpenFolderResult>('open_folder', { folderPath }),

	listDirectories: async (dirPath: string): Promise<string[]> =>
		await invokeHost<string[]>('list_directories', { dirPath }),

	listDirectory: async <T = unknown>(dirPath: string): Promise<T> =>
		await invokeHost<T>('list_directory', { dirPath }),

	loadTreeStructure: async <T = unknown>(basePath: string, ...pathParts: string[]): Promise<T> =>
		await invokeHost<T>('load_tree_structure', { basePath, pathParts }),

	listFiles: async <T = unknown>(dirPath: string): Promise<T> =>
		await invokeHost<T>('list_files', { dirPath }),

	readFile: async (filePath: string): Promise<ReadFileResult> => {
		const runtime = getRuntime();
		const result = await runtime.invoke<HostReadFileResult>('read_file', { filePath });
		return normalizeTauriReadFileResult(result);
	},

	// Charts pass allowReplace=true (native replaces them atomically); sounds
	// pass false so a taken name comes back as its own result instead of
	// overwriting a different file.
	writeFile: async (
		filePath: string,
		content: number[],
		allowReplace: boolean
	): Promise<WriteFileResult> =>
		await invokeHost<WriteFileResult>('write_file', { filePath, content, allowReplace }),

	getSkinAsset: async <T = unknown>(assetPath: string): Promise<T> =>
		await invokeHost<T>('get_skin_asset', { assetPath }),

	parseDtxFiles: async (folderPath: string): Promise<DtxParseResult> =>
		await invokeHost<DtxParseResult>('parse_dtx_files', { folderPath }),

	beginDeviceAuthorization: async (): Promise<DeviceAuthorizationAttempt> =>
		await invokeHost<DeviceAuthorizationAttempt>('begin_device_authorization'),

	pollDeviceAuthorization: async (): Promise<DeviceAuthorizationPoll> =>
		await invokeHost<DeviceAuthorizationPoll>('poll_device_authorization'),

	cancelDeviceAuthorization: async (): Promise<boolean> =>
		await invokeHost<boolean>('cancel_device_authorization'),

	validateSession: async <T = unknown>(sessionData: DesktopAuthSession): Promise<T> =>
		await invokeHost<T>('validate_session', { sessionData }),

	getCurrentSession: async <T = DesktopAuthSession | null>(): Promise<T> =>
		await invokeHost<T>('get_current_session'),

	logoutSession: async <T = unknown>(): Promise<T> => await invokeHost<T>('logout_session'),

	fetchUserSimfiles: async (): Promise<FetchUserSimfilesResult> =>
		await invokeHost<FetchUserSimfilesResult>('fetch_user_simfiles'),

	getPreviewUrl: async (simfileId: number): Promise<string> =>
		await invokeHost<string>('get_preview_url', { simfileId }),

	getSoundPreviewUrl: async (simfileId: number): Promise<string> =>
		await invokeHost<string>('get_sound_preview_url', { simfileId }),

	loadAssetFiles: async <T = unknown>(simfileId: string): Promise<T> =>
		await invokeHost<T>('load_asset_files', { simfileId }),

	createSong: async <T = unknown>(options: unknown): Promise<T> =>
		await invokeHost<T>('create_song', { options }),

	createSimfileRecord: async (
		simfileData: CreateSimfileRecordInput
	): Promise<CreateSimfileRecordResult> =>
		await invokeHost<CreateSimfileRecordResult>('create_simfile_record', { simfileData }),

	getNextDisplayId: async (): Promise<number> => await invokeHost<number>('get_next_display_id'),

	searchCloudSongs: async <T = unknown>(params: {
		query: string;
		limit?: number;
		excludeLinkedSongIds?: Array<string | number>;
	}): Promise<T> => await invokeHost<T>('search_cloud_songs', params),

	defaultDtxmaniaDbPath: async (): Promise<string | null> =>
		await invokeHost<string | null>('default_dtxmania_db_path'),

	selectDtxmaniaDb: async (): Promise<DialogResult> =>
		await invokeHost<DialogResult>('select_dtxmania_db'),

	parseDtxmaniaScores: async <T = unknown>(dbPath: string): Promise<T> =>
		await invokeHost<T>('parse_dtxmania_scores', { dbPath }),

	fetchCloudSongCharts: async <T = unknown>(cloudSongId: string): Promise<T> =>
		await invokeHost<T>('fetch_cloud_song_charts', { cloudSongId }),

	uploadScores: async <T = unknown>(payload: unknown): Promise<T> =>
		await invokeHost<T>('upload_scores', { payload }),

	readScoreSongLinks: async (): Promise<Record<string, string>> =>
		await invokeHost<Record<string, string>>('read_score_song_links'),

	writeScoreSongLinks: async (links: Record<string, string>): Promise<void> =>
		await sendHost('write_score_song_links', { links }),

	// Scoped manual workspace song links: native derives the owner and
	// trusted root itself. On writes the renderer passes the owner/root it
	// captured before its awaited work as EXPECTED scope only — native
	// compares them against the currently derived scope and refuses the
	// write on mismatch, so renderer values are never identity.
	readWorkspaceSongLinks: async (songPaths: string[]): Promise<Record<string, string>> =>
		await invokeHost<Record<string, string>>('read_workspace_song_links', { songPaths }),

	setWorkspaceSongLink: async (
		songPath: string,
		simfileId: string,
		expectedOwnerId: string,
		expectedWorkspaceRoot: string
	): Promise<void> =>
		await invokeHost<void>('set_workspace_song_link', {
			songPath,
			simfileId,
			expectedOwnerId,
			expectedWorkspaceRoot
		}),

	// Conditional retain set: writes only when the entry is absent or
	// already points at simfileId. Resolves 'set', or 'changed' when a
	// newer association exists (which is preserved, never overwritten).
	setWorkspaceSongLinkIfCurrent: async (
		songPath: string,
		simfileId: string,
		expectedOwnerId: string,
		expectedWorkspaceRoot: string
	): Promise<string> =>
		await invokeHost<string>('set_workspace_song_link_if_current', {
			songPath,
			simfileId,
			expectedOwnerId,
			expectedWorkspaceRoot
		}),

	// Conditional confirm set: writes only when the current entry still
	// equals the association captured before the server write
	// (expectedCurrentSimfileId, null for absent). A newer association, or
	// an explicit unlink that removed the captured entry, resolves
	// 'changed' and is preserved — never overwritten or recreated.
	setWorkspaceSongLinkIfValue: async (
		songPath: string,
		simfileId: string,
		expectedCurrentSimfileId: string | null,
		expectedOwnerId: string,
		expectedWorkspaceRoot: string
	): Promise<string> =>
		await invokeHost<string>('set_workspace_song_link_if_value', {
			songPath,
			simfileId,
			expectedCurrentSimfileId,
			expectedOwnerId,
			expectedWorkspaceRoot
		}),

	// Conditional remove: only deletes the entry when it still points at
	// expectedSimfileId AND the natively derived scope still matches the
	// initiating expected owner/root (native refuses otherwise).
	// Resolves 'removed' | 'absent' | 'changed'.
	removeWorkspaceSongLink: async (
		songPath: string,
		expectedSimfileId: string | undefined,
		expectedOwnerId: string,
		expectedWorkspaceRoot: string
	): Promise<string> =>
		await invokeHost<string>('remove_workspace_song_link', {
			songPath,
			expectedSimfileId: expectedSimfileId ?? null,
			expectedOwnerId,
			expectedWorkspaceRoot
		}),

	fetchCloudSong: async (cloudSongId: string): Promise<FetchCloudSongResult> =>
		await invokeHost<FetchCloudSongResult>('fetch_cloud_song', { cloudSongId }),

	updateSimfileRecord: async (params: {
		simfileId: string;
		updateData: UpdateSimfileRecordInput;
	}): Promise<UpdateSimfileRecordResult> =>
		await invokeHost<UpdateSimfileRecordResult>('update_simfile_record', params),

	exportSongToZip: async <T = unknown>(params: {
		songPath: string;
		songTitle?: string;
		exportDirectory?: string;
	}): Promise<T> => await invokeHost<T>('export_song_to_zip', params),

	uploadFile: async <T = unknown>(
		fileName: string,
		songFolderPath: string,
		simfileId: string,
		targetFileName?: string
	): Promise<T> =>
		await invokeHost<T>('upload_file', {
			fileName,
			songFolderPath,
			simfileId,
			...(targetFileName ? { targetFileName } : {})
		}),

	checkForUpdate: async (): Promise<UpdateCheckResult> =>
		await invokeHost<UpdateCheckResult>('check_for_update'),

	getPlatform: (): string => getRuntime().getPlatform(),

	getDefaultDownloadsDir: (): Promise<string | null> => getRuntime().getDefaultDownloadsDir(),

	getVersions: (): Promise<DesktopHostVersions> => getRuntime().getVersions(),

	getGoogleDriveConnectionState: async (): Promise<GoogleDriveConnectionState> =>
		await invokeHost<GoogleDriveConnectionState>('get_google_drive_connection_state'),

	connectGoogleDriveAndChooseFolder: async (): Promise<GoogleDriveConnectionState> =>
		await invokeHost<GoogleDriveConnectionState>('connect_google_drive_and_choose_folder'),

	changeGoogleDriveFolder: async (): Promise<GoogleDriveConnectionState> =>
		await invokeHost<GoogleDriveConnectionState>('change_google_drive_folder'),

	recheckGoogleDriveSharing: async (): Promise<GoogleDriveConnectionState> =>
		await invokeHost<GoogleDriveConnectionState>('recheck_google_drive_sharing'),

	disconnectGoogleDrive: async (): Promise<GoogleDriveDisconnectResult> =>
		await invokeHost<GoogleDriveDisconnectResult>('disconnect_google_drive'),

	uploadSongZipToGoogleDrive: async (
		input: GoogleDriveUploadInput
	): Promise<GoogleDriveUploadResult> =>
		await invokeHost<GoogleDriveUploadResult>('upload_song_zip_to_google_drive', { input }),

	cancelGoogleDriveUpload: async (operationId: string): Promise<boolean> =>
		await invokeHost<boolean>('cancel_google_drive_upload', { operationId }),

	onGoogleDriveUploadProgress: async (
		callback: (progress: GoogleDriveUploadProgress) => void
	): Promise<HostUnlisten> =>
		await getRuntime().listen<GoogleDriveUploadProgress>(
			'google-drive-upload-progress',
			callback
		),

	removeAllListeners: (event?: string): void | Promise<void> =>
		getRuntime().removeAllListeners(event)
};
