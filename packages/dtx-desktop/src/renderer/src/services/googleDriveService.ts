import {
	desktopHost,
	type GoogleDriveConnectionState,
	type GoogleDriveUploadInput,
	type GoogleDriveUploadProgress,
	type GoogleDriveUploadResult
} from './desktopHost';
import { get } from 'svelte/store';
import { authStore } from '../stores/authStore';
import { googleDriveStore } from '../stores/googleDriveStore';

export type SongSaveOutcome = {
	simfileSave: { success: boolean; error?: string };
	driveUpload: {
		status: 'success' | 'failed' | 'skipped';
		fileId?: string;
		downloadUrl?: string;
		errorCode?: string;
		error?: string;
	};
};

export type GoogleDriveUploadRequest = {
	simfileId: string;
	workspacePath: string;
	songPath: string;
	forceCreateReplacement?: boolean;
	// Currency predicate re-evaluated AFTER the progress-listener await and
	// immediately BEFORE the native upload invoke (no intervening await):
	// a scope switch during listener setup skips the upload instead of
	// pushing bytes for a record the user no longer owns here.
	isCurrent?: () => boolean;
};

export type SimfileSaveResult = {
	success: boolean;
	simfileId?: string;
	error?: string;
};

export type SaveAndUploadRequest = {
	save: () => Promise<SimfileSaveResult>;
	workspacePath: string;
	songPath: string;
	driveConnected?: boolean;
	// Optional currency predicate evaluated AFTER save() resolves and
	// BEFORE the Drive ZIP upload starts: a stale scope skips the upload
	// instead of pushing bytes for a record the user no longer owns here.
	isCurrent?: () => boolean;
};

const rendererSafeConnectionErrorCodes = new Set([
	'CANCELED',
	'INVALID_RESPONSE',
	'NETWORK',
	'RECONNECT_REQUIRED',
	'NOT_CONNECTED',
	'CREDENTIAL_STORE',
	'LOCAL_STATE',
	'UPLOAD_IN_PROGRESS',
	'FOLDER_UNAVAILABLE',
	'DOWNLOAD_NOT_PUBLIC',
	'SHARING_CHECK_UNAVAILABLE',
	'FILE_NOT_FOUND',
	'FILE_PERMISSION_DENIED'
]);

const connectionErrorCode = (error: unknown): string => {
	const candidate =
		typeof error === 'string' ? error : error instanceof Error ? error.message : null;
	return candidate && rendererSafeConnectionErrorCodes.has(candidate) ? candidate : 'UNKNOWN';
};

const normalizeRelativeSongPath = (workspacePath: string, songPath: string): string | null => {
	const normalize = (value: string): string =>
		value.trim().replace(/\\/g, '/').replace(/\/+$/, '');
	const workspace = normalize(workspacePath);
	const song = normalize(songPath);
	if (!workspace || !song || !song.startsWith(`${workspace}/`)) return null;

	const relative = song.slice(workspace.length + 1);
	const parts = relative.split('/');
	if (parts.length === 0 || parts.some((part) => !part || part === '.' || part === '..'))
		return null;
	return parts.join('/');
};

const outcomeFromNativeResult = (result: GoogleDriveUploadResult): SongSaveOutcome => ({
	simfileSave: { success: true },
	driveUpload: result.success
		? {
				status: 'success',
				fileId: result.fileId,
				downloadUrl: result.downloadUrl
			}
		: {
				status: 'failed',
				errorCode: result.errorCode,
				error: result.error
			}
});

const invalidPathOutcome = (): SongSaveOutcome => ({
	simfileSave: { success: true },
	driveUpload: { status: 'failed', errorCode: 'INVALID_RESPONSE' }
});

const uploadSongZip = async (
	request: GoogleDriveUploadRequest,
	onProgress?: (progress: GoogleDriveUploadProgress) => void
): Promise<SongSaveOutcome> => {
	const songRelativePath = normalizeRelativeSongPath(request.workspacePath, request.songPath);
	if (!songRelativePath) return invalidPathOutcome();

	const operationId = crypto.randomUUID();
	let unlisten: (() => void) | undefined;
	try {
		unlisten = await desktopHost.onGoogleDriveUploadProgress((progress) => {
			if (progress.operationId === operationId && progress.simfileId === request.simfileId) {
				googleDriveStore.applyProgress(progress);
				onProgress?.(progress);
			}
		});

		// Last currency gate before the native invoke: the listener await
		// above is the only suspension point, so re-evaluate here with NO
		// further await before uploadSongZipToGoogleDrive. A stale scope
		// reports an honest skip — never bytes pushed for a switched-away
		// record — and NO operation is created: the skip is renderer-local
		// (the native upload is never invoked), so it must not render as a
		// failed upload.
		if (request.isCurrent && !request.isCurrent()) {
			return {
				simfileSave: { success: true },
				driveUpload: { status: 'skipped' }
			};
		}

		// The visible operation begins only once the upload is actually
		// going to be invoked.
		googleDriveStore.beginOperation(operationId, request.simfileId);
		const input: GoogleDriveUploadInput = {
			operationId,
			simfileId: request.simfileId,
			songRelativePath,
			workspacePath: request.workspacePath,
			...(request.forceCreateReplacement === undefined
				? {}
				: { forceCreateReplacement: request.forceCreateReplacement })
		};
		const result = await desktopHost.uploadSongZipToGoogleDrive(input);
		googleDriveStore.applyProgress({
			operationId,
			simfileId: request.simfileId,
			stage: result.success ? 'upload-complete' : 'upload-failed-save-succeeded',
			...(result.errorCode === undefined ? {} : { errorCode: result.errorCode })
		});
		return outcomeFromNativeResult(result);
	} catch {
		googleDriveStore.applyProgress({
			operationId,
			simfileId: request.simfileId,
			stage: 'upload-failed-save-succeeded',
			errorCode: 'UNKNOWN'
		});
		return {
			simfileSave: { success: true },
			driveUpload: { status: 'failed', errorCode: 'UNKNOWN' }
		};
	} finally {
		unlisten?.();
	}
};

const saveAndUpload = async (request: SaveAndUploadRequest): Promise<SongSaveOutcome> => {
	let saveResult: SimfileSaveResult;
	try {
		saveResult = await request.save();
	} catch (error) {
		return {
			simfileSave: {
				success: false,
				error: error instanceof Error ? error.message : 'Failed to save song'
			},
			driveUpload: { status: 'skipped' }
		};
	}

	if (!saveResult.success) {
		return {
			simfileSave: { success: false, error: saveResult.error },
			driveUpload: { status: 'skipped' }
		};
	}

	if (!(request.driveConnected ?? get(googleDriveStore).connection?.connected)) {
		return {
			simfileSave: { success: true },
			driveUpload: { status: 'skipped' }
		};
	}

	if (!saveResult.simfileId) {
		return {
			simfileSave: { success: true },
			driveUpload: { status: 'failed', errorCode: 'INVALID_RESPONSE' }
		};
	}

	// Last currency gate before the long upload: the simfile save already
	// succeeded, so a stale scope reports an honest skip — never a failed
	// upload and never bytes pushed for a switched-away record.
	if (request.isCurrent && !request.isCurrent()) {
		return {
			simfileSave: { success: true },
			driveUpload: { status: 'skipped' }
		};
	}

	return await uploadSongZip({
		simfileId: saveResult.simfileId,
		workspacePath: request.workspacePath,
		songPath: request.songPath,
		...(request.isCurrent === undefined ? {} : { isCurrent: request.isCurrent })
	});
};

// Connection MUTATIONS (connect, change-folder, recheck-sharing,
// disconnect) claim a store generation and count as pending for their
// SESSION SCOPE — auth owner + store reset epoch — while their native
// call is in flight. Epoch scoping means a mutation orphaned by a reset
// can never block the next session's reads, even for the same owner.
// refreshConnection is a READ: it never claims a mutation generation —
// it declines while a same-scope mutation is pending and otherwise takes
// a read token, so any mutation or reset that begins mid-read makes its
// result inert, and only the newest concurrent read can apply.
// Pending scopes and in-flight disconnects are tracked PER OWNER so
// different accounts can never overwrite or block each other's entries.
const currentAuthOwnerId = (): string => String(get(authStore).user?.id ?? '');

type PendingScope = {
	count: number;
	// Outcome of the highest-generation mutation that has settled in this
	// scope. When the scope drains, reconciliation is scheduled only when
	// that newest mutation failed natively AND at least one mutation in
	// the same overlapping scope succeeded — the success may have changed
	// native state without its renderer result surviving generation
	// ordering. Standalone failures and all-failure groups reconcile
	// nothing: their visible error/verification state is already honest.
	settledGeneration: number;
	settledSucceeded: boolean;
	// Whether ANY mutation in this scope resolved its native call
	// successfully — tracked independently of generation ordering.
	hadSuccessfulMutation: boolean;
};

const pendingScopes = new Map<string, PendingScope>();
const activeDisconnects = new Map<string, { generation: number; promise: Promise<void> }>();

const pendingScopeKey = (ownerId: string, epoch: number): string => `${ownerId}\0${epoch}`;

const beginPendingMutation = (ownerId: string, epoch: number): void => {
	const key = pendingScopeKey(ownerId, epoch);
	const scope = pendingScopes.get(key);
	if (scope) {
		scope.count += 1;
	} else {
		pendingScopes.set(key, {
			count: 1,
			settledGeneration: -1,
			settledSucceeded: true,
			hadSuccessfulMutation: false
		});
	}
};

const hasPendingMutation = (ownerId: string, epoch: number): boolean =>
	(pendingScopes.get(pendingScopeKey(ownerId, epoch))?.count ?? 0) > 0;

const settlePendingMutation = (
	ownerId: string,
	epoch: number,
	generation: number,
	nativeSucceeded: boolean
): void => {
	const key = pendingScopeKey(ownerId, epoch);
	const scope = pendingScopes.get(key);
	if (!scope) return;
	if (generation > scope.settledGeneration) {
		scope.settledGeneration = generation;
		scope.settledSucceeded = nativeSucceeded;
	}
	scope.hadSuccessfulMutation ||= nativeSucceeded;
	scope.count -= 1;
	if (scope.count > 0) return;
	pendingScopes.delete(key);
	if (scope.settledSucceeded || !scope.hadSuccessfulMutation) return;
	// The newest settled mutation failed natively while another
	// overlapping mutation succeeded: the success may have changed native
	// state without its renderer result surviving generation ordering, so
	// reconcile once against native truth. The microtask guard re-checks
	// owner and reset epoch so a session change between scheduling and
	// execution makes it a no-op; refreshConnection itself re-checks for
	// newly pending mutations, and the read sequence makes duplicate
	// scheduled reads harmless.
	queueMicrotask(() => {
		if (currentAuthOwnerId() !== ownerId) return;
		if (googleDriveStore.captureResetEpoch() !== epoch) return;
		void googleDriveService.refreshConnection();
	});
};

export const googleDriveService = {
	refreshConnection: async (): Promise<GoogleDriveConnectionState | null> => {
		const ownerId = currentAuthOwnerId();
		const epoch = googleDriveStore.captureResetEpoch();
		// A same-scope mutation in flight owns state and error reporting —
		// a read must not queue behind it or race its result. The mutation
		// itself reports the outcome; returning null is the honest answer.
		if (hasPendingMutation(ownerId, epoch)) return null;
		// Reads take a token pinning the read sequence and the CURRENT
		// mutation generation — never claiming one. Any mutation or reset
		// that begins while this read is in flight bumps the generation and
		// makes the result inert; a newer concurrent read supersedes it on
		// the read sequence.
		const token = googleDriveStore.beginConnectionRead();
		try {
			const connection = await desktopHost.getGoogleDriveConnectionState();
			googleDriveStore.setConnectionIfReadCurrent(token, connection);
			return connection;
		} catch (error) {
			googleDriveStore.setErrorIfReadCurrent(token, connectionErrorCode(error));
			return null;
		}
	},
	connectAndChooseFolder: async (): Promise<GoogleDriveConnectionState | null> => {
		const generation = googleDriveStore.beginConnectionRequest();
		const ownerId = currentAuthOwnerId();
		const epoch = googleDriveStore.captureResetEpoch();
		beginPendingMutation(ownerId, epoch);
		let nativeSucceeded = false;
		try {
			const connection = await desktopHost.connectGoogleDriveAndChooseFolder();
			nativeSucceeded = true;
			googleDriveStore.setConnectionIfCurrent(generation, connection, 'connect');
			return connection;
		} catch (error) {
			googleDriveStore.setErrorIfCurrent(generation, connectionErrorCode(error));
			return null;
		} finally {
			settlePendingMutation(ownerId, epoch, generation, nativeSucceeded);
		}
	},
	changeFolder: async (): Promise<GoogleDriveConnectionState | null> => {
		const generation = googleDriveStore.beginConnectionRequest();
		const ownerId = currentAuthOwnerId();
		const epoch = googleDriveStore.captureResetEpoch();
		beginPendingMutation(ownerId, epoch);
		let nativeSucceeded = false;
		try {
			const connection = await desktopHost.changeGoogleDriveFolder();
			nativeSucceeded = true;
			googleDriveStore.setConnectionIfCurrent(generation, connection, 'change-folder');
			return connection;
		} catch (error) {
			googleDriveStore.setErrorIfCurrent(generation, connectionErrorCode(error));
			return null;
		} finally {
			settlePendingMutation(ownerId, epoch, generation, nativeSucceeded);
		}
	},
	recheckSharing: async (): Promise<GoogleDriveConnectionState | null> => {
		const generation = googleDriveStore.beginConnectionRequest();
		const ownerId = currentAuthOwnerId();
		const epoch = googleDriveStore.captureResetEpoch();
		beginPendingMutation(ownerId, epoch);
		let nativeSucceeded = false;
		try {
			const connection = await desktopHost.recheckGoogleDriveSharing();
			nativeSucceeded = true;
			googleDriveStore.setConnectionIfCurrent(generation, connection, 'recheck-sharing');
			return connection;
		} catch (error) {
			googleDriveStore.setErrorIfCurrent(generation, connectionErrorCode(error));
			return null;
		} finally {
			settlePendingMutation(ownerId, epoch, generation, nativeSucceeded);
		}
	},
	disconnect: async (): Promise<void> => {
		const ownerId = currentAuthOwnerId();
		const active = activeDisconnects.get(ownerId);
		// Coalesce onto this owner's in-flight disconnect ONLY while it
		// still owns the current generation: a reconnect, reset, or
		// another mutation superseded it, so its result would be
		// discarded anyway and the user's new disconnect must start
		// fresh rather than join a stale run. A coalesced call is not a
		// new mutation and does not count as pending. The check is
		// synchronous — no interleaving before we await or claim.
		if (active && googleDriveStore.captureGeneration() === active.generation) {
			await active.promise;
			return;
		}
		const generation = googleDriveStore.beginConnectionRequest();
		const epoch = googleDriveStore.captureResetEpoch();
		beginPendingMutation(ownerId, epoch);
		let nativeSucceeded = false;
		const run = (async () => {
			try {
				const result = await desktopHost.disconnectGoogleDrive();
				nativeSucceeded = true;
				// Warning evidence is recorded independently of whether this
				// disconnect's generation still wins the connection state:
				// a superseded disconnect (e.g. followed by a FAILED
				// reconnect) must not lose its unresolved revocation or
				// partial-cleanup warning. Suppressed only when the owner
				// changed, a reset intervened, or a successful reconnect
				// (connect or change-folder) postdates this disconnect —
				// those own the warning state. Within the store, evidence
				// from a strictly older disconnect generation is ignored so
				// a late failure cannot resurrect resolved warnings.
				if (
					currentAuthOwnerId() === ownerId &&
					googleDriveStore.captureResetEpoch() === epoch &&
					!googleDriveStore.hasSuccessfulReconnectAfter(generation)
				) {
					googleDriveStore.recordDisconnectEvidence(generation, result);
				}
				googleDriveStore.setDisconnectIfCurrent(generation, result);
			} catch (error) {
				googleDriveStore.setErrorIfCurrent(generation, connectionErrorCode(error));
			}
		})();
		activeDisconnects.set(ownerId, { generation, promise: run });
		try {
			await run;
		} finally {
			settlePendingMutation(ownerId, epoch, generation, nativeSucceeded);
			if (activeDisconnects.get(ownerId)?.promise === run) {
				activeDisconnects.delete(ownerId);
			}
		}
	},
	saveAndUpload,
	uploadSongZip,
	cancelUpload: (operationId: string): Promise<boolean> =>
		desktopHost.cancelGoogleDriveUpload(operationId)
};

export { normalizeRelativeSongPath };
