import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockHost = vi.hoisted(() => ({
	uploadSongZipToGoogleDrive: vi.fn(),
	cancelGoogleDriveUpload: vi.fn(),
	onGoogleDriveUploadProgress: vi.fn(),
	getGoogleDriveConnectionState: vi.fn(),
	connectGoogleDriveAndChooseFolder: vi.fn(),
	changeGoogleDriveFolder: vi.fn(),
	recheckGoogleDriveSharing: vi.fn(),
	disconnectGoogleDrive: vi.fn()
}));

vi.mock('./desktopHost', () => ({ desktopHost: mockHost }));

import { googleDriveService } from './googleDriveService';
import { get } from 'svelte/store';
import { authStore } from '../stores/authStore';
import {
	getActiveGoogleDriveOperationForSimfile,
	googleDriveStore
} from '../stores/googleDriveStore';

describe('googleDriveService', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.stubGlobal('crypto', {
			randomUUID: vi.fn(() => 'f5ca4b7c-c7bb-4f01-a9f4-e42b6b3043a8')
		});
		googleDriveStore.reset();
		authStore.reset();
		mockHost.onGoogleDriveUploadProgress.mockResolvedValue(vi.fn());
		mockHost.uploadSongZipToGoogleDrive.mockResolvedValue({ success: true });
	});

	afterEach(() => vi.unstubAllGlobals());

	it('creates an operation before subscribing and uploads only a normalized relative song path', async () => {
		const outcome = await googleDriveService.uploadSongZip({
			simfileId: 'simfile-42',
			workspacePath: '/Users/test/DTX',
			songPath: '/Users/test/DTX/songs/alpha'
		});

		expect(outcome).toEqual({
			simfileSave: { success: true },
			driveUpload: { status: 'success' }
		});
		expect(mockHost.onGoogleDriveUploadProgress).toHaveBeenCalledWith(expect.any(Function));
		expect(mockHost.uploadSongZipToGoogleDrive).toHaveBeenCalledWith({
			operationId: 'f5ca4b7c-c7bb-4f01-a9f4-e42b6b3043a8',
			simfileId: 'simfile-42',
			songRelativePath: 'songs/alpha',
			workspacePath: '/Users/test/DTX'
		});
		expect(mockHost.onGoogleDriveUploadProgress.mock.invocationCallOrder[0]).toBeLessThan(
			mockHost.uploadSongZipToGoogleDrive.mock.invocationCallOrder[0]
		);
	});

	it('rejects a song path outside the native-hydrated workspace without invoking native upload', async () => {
		await expect(
			googleDriveService.uploadSongZip({
				simfileId: 'simfile-42',
				workspacePath: '/Users/test/DTX',
				songPath: '/Users/test/Elsewhere/song'
			})
		).resolves.toEqual({
			simfileSave: { success: true },
			driveUpload: { status: 'failed', errorCode: 'INVALID_RESPONSE' }
		});
		expect(mockHost.uploadSongZipToGoogleDrive).not.toHaveBeenCalled();
	});

	it('stores only matching progress and cleans the operation listener after the native transaction', async () => {
		const unlisten = vi.fn();
		let progressListener: (progress: {
			operationId: string;
			simfileId: string;
			stage: 'uploading';
			percentage: number;
		}) => void = () => {};
		mockHost.onGoogleDriveUploadProgress.mockImplementation(
			async (listener: typeof progressListener) => {
				progressListener = listener;
				return unlisten;
			}
		);
		mockHost.uploadSongZipToGoogleDrive.mockImplementation(async () => {
			progressListener({
				operationId: 'f5ca4b7c-c7bb-4f01-a9f4-e42b6b3043a8',
				simfileId: 'simfile-42',
				stage: 'uploading',
				percentage: 42
			});
			return { success: true };
		});

		await googleDriveService.uploadSongZip({
			simfileId: 'simfile-42',
			workspacePath: '/Users/test/DTX',
			songPath: '/Users/test/DTX/songs/alpha'
		});

		expect(get(googleDriveStore).operations).toMatchObject({
			'f5ca4b7c-c7bb-4f01-a9f4-e42b6b3043a8': {
				operationId: 'f5ca4b7c-c7bb-4f01-a9f4-e42b6b3043a8',
				simfileId: 'simfile-42',
				stage: 'upload-complete'
			}
		});
		expect(
			getActiveGoogleDriveOperationForSimfile(get(googleDriveStore), 'simfile-42')
		).toBeUndefined();
		expect(unlisten).toHaveBeenCalledOnce();
	});

	it('cleans the operation listener when the native transaction rejects', async () => {
		const unlisten = vi.fn();
		mockHost.onGoogleDriveUploadProgress.mockResolvedValue(unlisten);
		mockHost.uploadSongZipToGoogleDrive.mockRejectedValue(new Error('native failed'));

		await expect(
			googleDriveService.uploadSongZip({
				simfileId: 'simfile-42',
				workspacePath: '/Users/test/DTX',
				songPath: '/Users/test/DTX/songs/alpha'
			})
		).resolves.toEqual({
			simfileSave: { success: true },
			driveUpload: { status: 'failed', errorCode: 'UNKNOWN' }
		});
		expect(unlisten).toHaveBeenCalledOnce();
	});

	it('preserves renderer-safe native connection error codes', async () => {
		mockHost.connectGoogleDriveAndChooseFolder.mockRejectedValue('CREDENTIAL_STORE');

		await googleDriveService.connectAndChooseFolder();

		expect(get(googleDriveStore).error).toBe('CREDENTIAL_STORE');
	});

	it('does not expose arbitrary native connection error details', async () => {
		mockHost.connectGoogleDriveAndChooseFolder.mockRejectedValue('sensitive provider detail');

		await googleDriveService.connectAndChooseFolder();

		expect(get(googleDriveStore).error).toBe('UNKNOWN');
	});

	it.each([
		['refreshConnection', 'getGoogleDriveConnectionState'],
		['connectAndChooseFolder', 'connectGoogleDriveAndChooseFolder'],
		['changeFolder', 'changeGoogleDriveFolder'],
		['recheckSharing', 'recheckGoogleDriveSharing']
	] as const)(
		'does not apply a late %s connection result after reset',
		async (serviceMethod, hostMethod) => {
			let resolve!: (connection: { connected: boolean }) => void;
			mockHost[hostMethod].mockReturnValue(
				new Promise((promiseResolve) => {
					resolve = promiseResolve;
				})
			);

			const pending = googleDriveService[serviceMethod]();
			googleDriveStore.reset();
			resolve({ connected: true });
			await pending;

			expect(get(googleDriveStore).connection).toBeNull();
		}
	);

	it('does not apply a late disconnect result after reset', async () => {
		let resolve!: (result: {
			connection: { connected: boolean };
			revocationUnconfirmed: boolean;
			revocationConfirmed: boolean;
		}) => void;
		mockHost.disconnectGoogleDrive.mockReturnValue(
			new Promise((promiseResolve) => {
				resolve = promiseResolve;
			})
		);

		const pending = googleDriveService.disconnect();
		googleDriveStore.reset();
		resolve({
			connection: { connected: false },
			revocationUnconfirmed: true,
			revocationConfirmed: false
		});
		await pending;

		expect(get(googleDriveStore).revocationUnconfirmed).toBe(false);
	});

	it('keeps ordinary refresh results unverified but records a successful sharing recheck as verified', async () => {
		const connection = { connected: true, folder: { id: 'folder-id', name: 'Exports' } };
		mockHost.getGoogleDriveConnectionState.mockResolvedValue(connection);
		mockHost.recheckGoogleDriveSharing.mockResolvedValue(connection);

		await googleDriveService.refreshConnection();
		expect(get(googleDriveStore).publicDownloadVerified).toBe(false);

		await googleDriveService.recheckSharing();
		expect(get(googleDriveStore).publicDownloadVerified).toBe(true);
	});

	it('does not attempt Drive when the primary save fails', async () => {
		googleDriveStore.setConnection({
			connected: true,
			folder: { id: 'folder-id', name: 'Exports' }
		});

		await expect(
			googleDriveService.saveAndUpload({
				save: async () => ({ success: false, error: 'Database error' }),
				workspacePath: '/Users/test/DTX',
				songPath: '/Users/test/DTX/songs/alpha'
			})
		).resolves.toEqual({
			simfileSave: { success: false, error: 'Database error' },
			driveUpload: { status: 'skipped' }
		});
		expect(mockHost.uploadSongZipToGoogleDrive).not.toHaveBeenCalled();
	});

	it('keeps a successful save and skips Drive when it is disconnected', async () => {
		const save = vi.fn(async () => ({ success: true, simfileId: 'created-73' }));

		await expect(
			googleDriveService.saveAndUpload({
				save,
				workspacePath: '/Users/test/DTX',
				songPath: '/Users/test/DTX/songs/alpha'
			})
		).resolves.toEqual({
			simfileSave: { success: true },
			driveUpload: { status: 'skipped' }
		});
		expect(save).toHaveBeenCalledOnce();
		expect(mockHost.uploadSongZipToGoogleDrive).not.toHaveBeenCalled();
	});

	it('uploads only after save and uses the ID returned by a successful create', async () => {
		const order: string[] = [];
		googleDriveStore.setConnection({
			connected: true,
			folder: { id: 'folder-id', name: 'Exports' }
		});
		mockHost.uploadSongZipToGoogleDrive.mockImplementation(async (input) => {
			order.push(`drive:${input.simfileId}`);
			return {
				success: true,
				fileId: 'drive-new',
				downloadUrl: 'https://drive.google.com/uc?id=drive-new'
			};
		});

		const outcome = await googleDriveService.saveAndUpload({
			save: async () => {
				order.push('save');
				return { success: true, simfileId: 'created-73' };
			},
			workspacePath: '/Users/test/DTX',
			songPath: '/Users/test/DTX/songs/alpha'
		});

		expect(order).toEqual(['save', 'drive:created-73']);
		expect(outcome).toEqual({
			simfileSave: { success: true },
			driveUpload: {
				status: 'success',
				fileId: 'drive-new',
				downloadUrl: 'https://drive.google.com/uc?id=drive-new'
			}
		});
		expect(mockHost.uploadSongZipToGoogleDrive).toHaveBeenCalledWith({
			operationId: 'f5ca4b7c-c7bb-4f01-a9f4-e42b6b3043a8',
			simfileId: 'created-73',
			songRelativePath: 'songs/alpha',
			workspacePath: '/Users/test/DTX'
		});
	});

	it('preserves primary success when Drive fails and sends no renderer title authority', async () => {
		googleDriveStore.setConnection({
			connected: true,
			folder: { id: 'folder-id', name: 'Exports' }
		});
		mockHost.uploadSongZipToGoogleDrive.mockResolvedValue({
			success: false,
			errorCode: 'NETWORK'
		});

		const outcome = await googleDriveService.saveAndUpload({
			save: async () => ({ success: true, simfileId: 'existing-42' }),
			workspacePath: '/Users/test/DTX',
			songPath: '/Users/test/DTX/songs/unsaved-renderer-title'
		});

		expect(outcome).toEqual({
			simfileSave: { success: true },
			driveUpload: { status: 'failed', errorCode: 'NETWORK' }
		});
		expect(mockHost.uploadSongZipToGoogleDrive).toHaveBeenCalledWith({
			operationId: 'f5ca4b7c-c7bb-4f01-a9f4-e42b6b3043a8',
			simfileId: 'existing-42',
			songRelativePath: 'songs/unsaved-renderer-title',
			workspacePath: '/Users/test/DTX'
		});
	});

	it('explicit replacement differs from a normal upload only by forceCreateReplacement', async () => {
		await googleDriveService.uploadSongZip({
			simfileId: 'simfile-42',
			workspacePath: '/Users/test/DTX',
			songPath: '/Users/test/DTX/songs/alpha',
			forceCreateReplacement: true
		});

		expect(mockHost.uploadSongZipToGoogleDrive).toHaveBeenCalledWith({
			operationId: 'f5ca4b7c-c7bb-4f01-a9f4-e42b6b3043a8',
			simfileId: 'simfile-42',
			songRelativePath: 'songs/alpha',
			workspacePath: '/Users/test/DTX',
			forceCreateReplacement: true
		});
	});

	it('releases save orchestration after native cancellation is accepted without rolling back save', async () => {
		googleDriveStore.setConnection({
			connected: true,
			folder: { id: 'folder-id', name: 'Exports' }
		});
		let resolveUpload!: (result: { success: boolean; errorCode: string }) => void;
		mockHost.uploadSongZipToGoogleDrive.mockReturnValue(
			new Promise((resolve) => {
				resolveUpload = resolve;
			})
		);
		mockHost.cancelGoogleDriveUpload.mockImplementation(async () => {
			resolveUpload({ success: false, errorCode: 'CANCELED' });
			return true;
		});

		const pending = googleDriveService.saveAndUpload({
			save: async () => ({ success: true, simfileId: 'existing-42' }),
			workspacePath: '/Users/test/DTX',
			songPath: '/Users/test/DTX/songs/alpha'
		});
		await vi.waitFor(() => expect(mockHost.uploadSongZipToGoogleDrive).toHaveBeenCalledOnce());

		await googleDriveService.cancelUpload('f5ca4b7c-c7bb-4f01-a9f4-e42b6b3043a8');

		await expect(pending).resolves.toEqual({
			simfileSave: { success: true },
			driveUpload: { status: 'failed', errorCode: 'CANCELED' }
		});
	});

	it('skips the native upload when the scope goes stale during listener setup', async () => {
		let current = true;
		mockHost.onGoogleDriveUploadProgress.mockImplementation(async () => {
			// The account/workspace switched while the progress listener was
			// being registered — the only suspension point before the invoke.
			current = false;
			return vi.fn();
		});

		const outcome = await googleDriveService.uploadSongZip({
			simfileId: 'simfile-42',
			workspacePath: '/Users/test/DTX',
			songPath: '/Users/test/DTX/songs/alpha',
			isCurrent: () => current
		});

		expect(outcome).toEqual({
			simfileSave: { success: true },
			driveUpload: { status: 'skipped' }
		});
		expect(mockHost.uploadSongZipToGoogleDrive).not.toHaveBeenCalled();
		// The skip is renderer-local — the native upload never ran — so NO
		// operation may exist at all: a stale skip must not render as a
		// failed upload.
		expect(get(googleDriveStore).operations).toEqual({});
		expect(
			getActiveGoogleDriveOperationForSimfile(get(googleDriveStore), 'simfile-42')
		).toBeUndefined();
	});

	it('still uploads when the scope predicate stays current through listener setup', async () => {
		await googleDriveService.uploadSongZip({
			simfileId: 'simfile-42',
			workspacePath: '/Users/test/DTX',
			songPath: '/Users/test/DTX/songs/alpha',
			isCurrent: () => true
		});

		expect(mockHost.uploadSongZipToGoogleDrive).toHaveBeenCalledOnce();
	});

	it('saveAndUpload skips Drive when the scope goes stale after a successful save', async () => {
		googleDriveStore.setConnection({
			connected: true,
			folder: { id: 'folder-id', name: 'Exports' }
		});
		let current = true;

		const outcome = await googleDriveService.saveAndUpload({
			save: async () => {
				current = false;
				return { success: true, simfileId: 'created-73' };
			},
			workspacePath: '/Users/test/DTX',
			songPath: '/Users/test/DTX/songs/alpha',
			isCurrent: () => current
		});

		expect(outcome).toEqual({
			simfileSave: { success: true },
			driveUpload: { status: 'skipped' }
		});
		expect(mockHost.uploadSongZipToGoogleDrive).not.toHaveBeenCalled();
		// The pre-upload skip happens before uploadSongZip: no operation
		// may be visible for it either.
		expect(get(googleDriveStore).operations).toEqual({});
	});

	it('retains a partial disconnect error across refreshes until a clean disconnect or connect', async () => {
		mockHost.disconnectGoogleDrive.mockResolvedValue({
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: true,
			localErrorCode: 'CREDENTIAL_STORE'
		});
		mockHost.getGoogleDriveConnectionState.mockResolvedValue({ connected: false });

		await googleDriveService.disconnect();
		expect(get(googleDriveStore).partialDisconnectError).toBe('CREDENTIAL_STORE');
		expect(get(googleDriveStore).error).toBe('CREDENTIAL_STORE');

		// A refresh applies a fresh connection summary and clears `error`,
		// but the partial-cleanup warning must survive for the retry button.
		await googleDriveService.refreshConnection();
		expect(get(googleDriveStore).error).toBeNull();
		expect(get(googleDriveStore).partialDisconnectError).toBe('CREDENTIAL_STORE');

		// A fully clean disconnect clears it.
		mockHost.disconnectGoogleDrive.mockResolvedValue({
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: true
		});
		await googleDriveService.disconnect();
		expect(get(googleDriveStore).partialDisconnectError).toBeNull();
	});

	it('clears a partial disconnect error after a successful connect', async () => {
		googleDriveStore.setDisconnectIfCurrent(googleDriveStore.beginConnectionRequest(), {
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: true,
			localErrorCode: 'LOCAL_STATE'
		});
		expect(get(googleDriveStore).partialDisconnectError).toBe('LOCAL_STATE');

		mockHost.connectGoogleDriveAndChooseFolder.mockResolvedValue({
			connected: true,
			folder: { id: 'folder-id', name: 'Exports' }
		});
		await googleDriveService.connectAndChooseFolder();

		expect(get(googleDriveStore).partialDisconnectError).toBeNull();
	});

	it('treats refresh as a read: inert while a same-owner disconnect is pending, and the disconnect outcome survives', async () => {
		// disconnect → refresh: the refresh must NOT claim a generation,
		// queue behind the mutation, or hit the native read — the pending
		// mutation owns state/error reporting. The disconnect's own
		// result then applies in full.
		authStore.setUser({ id: 'user-1', email: 'u1@example.com' });
		let resolveDisconnect!: (result: {
			connection: { connected: boolean };
			revocationUnconfirmed: boolean;
			revocationConfirmed: boolean;
			localErrorCode?: string;
		}) => void;
		mockHost.disconnectGoogleDrive.mockReturnValue(
			new Promise((resolve) => {
				resolveDisconnect = resolve;
			})
		);
		mockHost.getGoogleDriveConnectionState.mockResolvedValue({ connected: false });

		const disconnecting = googleDriveService.disconnect();
		const refreshing = googleDriveService.refreshConnection();

		await expect(refreshing).resolves.toBeNull();
		expect(mockHost.getGoogleDriveConnectionState).not.toHaveBeenCalled();

		resolveDisconnect({
			connection: { connected: false },
			revocationUnconfirmed: true,
			revocationConfirmed: false,
			localErrorCode: 'LOCAL_STATE'
		});
		await disconnecting;

		// The disconnect outcome — including its partial-cleanup warning —
		// is what the store holds; nothing was discarded or superseded.
		expect(get(googleDriveStore).connection).toEqual({ connected: false });
		expect(get(googleDriveStore).revocationUnconfirmed).toBe(true);
		expect(get(googleDriveStore).partialDisconnectError).toBe('LOCAL_STATE');

		// Once no mutation is pending, refresh reads normally again.
		await expect(googleDriveService.refreshConnection()).resolves.toEqual({
			connected: false
		});
		expect(mockHost.getGoogleDriveConnectionState).toHaveBeenCalledOnce();
	});

	it('lets a successful reconnect own the result over a pending disconnect and an inert refresh', async () => {
		// disconnect → reconnect → refresh: the refresh is inert while
		// mutations are pending, the reconnect's newer generation wins the
		// connection state, and the late disconnect result is discarded —
		// including its warning evidence (a successful connect postdates
		// it).
		authStore.setUser({ id: 'user-1', email: 'u1@example.com' });
		let resolveDisconnect!: (result: {
			connection: { connected: boolean };
			revocationUnconfirmed: boolean;
			revocationConfirmed: boolean;
			localErrorCode?: string;
		}) => void;
		mockHost.disconnectGoogleDrive.mockReturnValue(
			new Promise((resolve) => {
				resolveDisconnect = resolve;
			})
		);
		const connected = {
			connected: true,
			folder: { id: 'folder-1', name: 'Exports' }
		};
		mockHost.connectGoogleDriveAndChooseFolder.mockResolvedValue(connected);
		mockHost.getGoogleDriveConnectionState.mockResolvedValue({ connected: false });

		const disconnecting = googleDriveService.disconnect();
		const connecting = googleDriveService.connectAndChooseFolder();
		const refreshing = googleDriveService.refreshConnection();

		await expect(refreshing).resolves.toBeNull();
		expect(mockHost.getGoogleDriveConnectionState).not.toHaveBeenCalled();
		await connecting;

		// The disconnect resolves AFTER the reconnect applied: stale
		// generation AND suppressed evidence — the reconnect owns state.
		resolveDisconnect({
			connection: { connected: false },
			revocationUnconfirmed: true,
			revocationConfirmed: false,
			localErrorCode: 'LOCAL_STATE'
		});
		await disconnecting;

		expect(get(googleDriveStore).connection).toEqual(connected);
		expect(get(googleDriveStore).revocationUnconfirmed).toBe(false);
		expect(get(googleDriveStore).partialDisconnectError).toBeNull();
	});

	it('preserves unresolved revocation evidence across a failed reconnect and a tokenless disconnect retry', async () => {
		// disconnect → FAILED reconnect → disconnect: the first
		// disconnect's generation loses to the reconnect, but no
		// successful reconnect postdates it — so its unresolved revocation
		// and partial-cleanup warnings are recorded as evidence anyway.
		// The later tokenless retry finds nothing to revoke and must not
		// erase that evidence. And because the NEWEST mutation (the
		// reconnect) failed natively, draining the scope schedules one
		// guarded reconciliation read that converges the store on native
		// truth — the discarded disconnect's disconnected state is
		// recovered.
		authStore.setUser({ id: 'user-1', email: 'u1@example.com' });
		const resolvers: Array<
			(result: {
				connection: { connected: boolean };
				revocationUnconfirmed: boolean;
				revocationConfirmed: boolean;
				localErrorCode?: string;
			}) => void
		> = [];
		mockHost.disconnectGoogleDrive.mockImplementation(
			() =>
				new Promise((resolve) => {
					resolvers.push(resolve);
				})
		);
		mockHost.connectGoogleDriveAndChooseFolder.mockRejectedValue('CANCELED');
		mockHost.getGoogleDriveConnectionState.mockResolvedValue({ connected: false });

		const first = googleDriveService.disconnect();
		const reconnecting = googleDriveService.connectAndChooseFolder();
		await reconnecting;

		// The first disconnect resolves stale (the failed reconnect owns
		// the newer generation) — evidence is the only path its warnings
		// can take.
		resolvers[0]({
			connection: { connected: false },
			revocationUnconfirmed: true,
			revocationConfirmed: false,
			localErrorCode: 'LOCAL_STATE'
		});
		await first;

		// Both mutations have now settled and the scope drained with the
		// newest one FAILED: exactly one guarded reconciliation refresh
		// runs, reads native truth, and applies it — connection reflects
		// the real disconnected state and the stale CANCELED error is
		// replaced by the fresh read. Warning evidence survives the read.
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(mockHost.getGoogleDriveConnectionState).toHaveBeenCalledOnce();
		expect(get(googleDriveStore).connection).toEqual({ connected: false });
		expect(get(googleDriveStore).error).toBeNull();
		expect(get(googleDriveStore).revocationUnconfirmed).toBe(true);
		expect(get(googleDriveStore).partialDisconnectError).toBe('LOCAL_STATE');

		// The retry finds no token and reports a clean local result.
		const retry = googleDriveService.disconnect();
		resolvers[1]({
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: false
		});
		await retry;

		// Revocation evidence survives — there is still no proof Google
		// revoked the token. The clean retry's own winning result clears
		// the local-error slot honestly (local cleanup did succeed).
		expect(get(googleDriveStore).revocationUnconfirmed).toBe(true);
		expect(get(googleDriveStore).partialDisconnectError).toBeNull();
	});

	it('does not resurrect disconnect warnings after a successful reconnect', async () => {
		// Seed an existing unresolved warning, then run
		// disconnect → successful reconnect → late disconnect result:
		// the reconnect clears the warning and the stale disconnect must
		// not put it back — neither via generation nor via evidence.
		authStore.setUser({ id: 'user-1', email: 'u1@example.com' });
		googleDriveStore.setDisconnectIfCurrent(googleDriveStore.beginConnectionRequest(), {
			connection: { connected: false },
			revocationUnconfirmed: true,
			revocationConfirmed: false,
			localErrorCode: 'OLD_STATE'
		});
		expect(get(googleDriveStore).revocationUnconfirmed).toBe(true);

		let resolveDisconnect!: (result: {
			connection: { connected: boolean };
			revocationUnconfirmed: boolean;
			revocationConfirmed: boolean;
			localErrorCode?: string;
		}) => void;
		mockHost.disconnectGoogleDrive.mockReturnValue(
			new Promise((resolve) => {
				resolveDisconnect = resolve;
			})
		);
		const connected = {
			connected: true,
			folder: { id: 'folder-1', name: 'Exports' }
		};
		mockHost.connectGoogleDriveAndChooseFolder.mockResolvedValue(connected);

		const disconnecting = googleDriveService.disconnect();
		const connecting = googleDriveService.connectAndChooseFolder();
		await connecting;
		expect(get(googleDriveStore).revocationUnconfirmed).toBe(false);
		expect(get(googleDriveStore).partialDisconnectError).toBeNull();

		resolveDisconnect({
			connection: { connected: false },
			revocationUnconfirmed: true,
			revocationConfirmed: false,
			localErrorCode: 'LOCAL_STATE'
		});
		await disconnecting;

		expect(get(googleDriveStore).connection).toEqual(connected);
		expect(get(googleDriveStore).revocationUnconfirmed).toBe(false);
		expect(get(googleDriveStore).partialDisconnectError).toBeNull();
	});

	it('does not record disconnect evidence after a store reset', async () => {
		// disconnect → reset → late result: the reset epoch changed, so
		// the stale disconnect contributes neither connection state nor
		// warning evidence to the fresh session.
		authStore.setUser({ id: 'user-1', email: 'u1@example.com' });
		let resolveDisconnect!: (result: {
			connection: { connected: boolean };
			revocationUnconfirmed: boolean;
			revocationConfirmed: boolean;
			localErrorCode?: string;
		}) => void;
		mockHost.disconnectGoogleDrive.mockReturnValue(
			new Promise((resolve) => {
				resolveDisconnect = resolve;
			})
		);

		const disconnecting = googleDriveService.disconnect();
		googleDriveStore.reset();
		resolveDisconnect({
			connection: { connected: false },
			revocationUnconfirmed: true,
			revocationConfirmed: false,
			localErrorCode: 'LOCAL_STATE'
		});
		await disconnecting;

		expect(get(googleDriveStore).connection).toBeNull();
		expect(get(googleDriveStore).revocationUnconfirmed).toBe(false);
		expect(get(googleDriveStore).partialDisconnectError).toBeNull();
	});

	it('does not record disconnect evidence after an owner change', async () => {
		// disconnect under user-1 → account switches to user-2 → late
		// result: the epoch is deliberately left unchanged (a bare
		// generation bump, no reset) so ONLY the owner guard can block the
		// evidence — proving the owner condition independently.
		authStore.setUser({ id: 'user-1', email: 'u1@example.com' });
		let resolveDisconnect!: (result: {
			connection: { connected: boolean };
			revocationUnconfirmed: boolean;
			revocationConfirmed: boolean;
			localErrorCode?: string;
		}) => void;
		mockHost.disconnectGoogleDrive.mockReturnValue(
			new Promise((resolve) => {
				resolveDisconnect = resolve;
			})
		);

		const disconnecting = googleDriveService.disconnect();
		authStore.setUser({ id: 'user-2', email: 'u2@example.com' });
		googleDriveStore.beginConnectionRequest();
		resolveDisconnect({
			connection: { connected: false },
			revocationUnconfirmed: true,
			revocationConfirmed: false,
			localErrorCode: 'LOCAL_STATE'
		});
		await disconnecting;

		expect(get(googleDriveStore).revocationUnconfirmed).toBe(false);
		expect(get(googleDriveStore).partialDisconnectError).toBeNull();
	});

	it('keeps cross-owner disconnects and refreshes independent under the per-owner model', async () => {
		// A user-1 disconnect in flight does not block a user-2 refresh
		// (pending mutations are per owner), and a cross-owner second
		// disconnect is not coalesced — it claims its own generation and
		// applies its own partial result.
		authStore.setUser({ id: 'user-1', email: 'u1@example.com' });
		const deferred = () => {
			let resolve!: (result: {
				connection: { connected: boolean };
				revocationUnconfirmed: boolean;
				revocationConfirmed: boolean;
				localErrorCode?: string;
			}) => void;
			const promise = new Promise<{
				connection: { connected: boolean };
				revocationUnconfirmed: boolean;
				revocationConfirmed: boolean;
				localErrorCode?: string;
			}>((promiseResolve) => {
				resolve = promiseResolve;
			});
			return { promise, resolve };
		};
		const first = deferred();
		const second = deferred();
		mockHost.disconnectGoogleDrive
			.mockReturnValueOnce(first.promise)
			.mockReturnValueOnce(second.promise);
		mockHost.getGoogleDriveConnectionState.mockResolvedValue({ connected: false });

		const disconnecting1 = googleDriveService.disconnect();
		const refreshing = googleDriveService.refreshConnection();
		// The cleanup retry begins while the refresh is inert — under a
		// different owner so it is not coalesced onto the first disconnect.
		authStore.setUser({ id: 'user-2', email: 'u2@example.com' });
		const disconnecting2 = googleDriveService.disconnect();

		first.resolve({
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: true
		});
		await disconnecting1;
		second.resolve({
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: false,
			localErrorCode: 'LOCAL_STATE'
		});
		await disconnecting2;

		await expect(refreshing).resolves.toBeNull();
		expect(mockHost.getGoogleDriveConnectionState).not.toHaveBeenCalled();
		// The SECOND disconnect's partial result is what the store holds.
		expect(get(googleDriveStore).partialDisconnectError).toBe('LOCAL_STATE');
	});

	it('does not block a different owner’s refresh behind a pending disconnect', async () => {
		// Pending mutations are tracked per owner: a user-2 refresh is a
		// read unimpeded by user-1's in-flight disconnect.
		authStore.setUser({ id: 'user-1', email: 'u1@example.com' });
		let resolveDisconnect!: (result: {
			connection: { connected: boolean };
			revocationUnconfirmed: boolean;
			revocationConfirmed: boolean;
		}) => void;
		mockHost.disconnectGoogleDrive.mockReturnValue(
			new Promise((resolve) => {
				resolveDisconnect = resolve;
			})
		);
		mockHost.getGoogleDriveConnectionState.mockResolvedValue({ connected: false });

		const disconnecting = googleDriveService.disconnect();
		authStore.setUser({ id: 'user-2', email: 'u2@example.com' });
		const refreshing = googleDriveService.refreshConnection();

		expect(mockHost.getGoogleDriveConnectionState).toHaveBeenCalledOnce();
		await expect(refreshing).resolves.toEqual({ connected: false });

		resolveDisconnect({
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: true
		});
		await disconnecting;
	});

	it('does not let mutations orphaned by reset block the next session’s refresh', async () => {
		// Pending mutations are scoped by owner AND reset epoch. Mutations
		// left pending under epoch E must not block the SAME owner's read
		// after reset() advances the epoch — and when the orphaned scope
		// finally drains, its reconciliation candidate is voided by the
		// epoch guard.
		authStore.setUser({ id: 'user-1', email: 'u1@example.com' });
		let resolveConnect!: (connection: {
			connected: boolean;
			folder: { id: string; name: string };
		}) => void;
		let rejectFolder!: (error: unknown) => void;
		mockHost.connectGoogleDriveAndChooseFolder.mockReturnValue(
			new Promise((resolve) => {
				resolveConnect = resolve;
			})
		);
		mockHost.changeGoogleDriveFolder.mockReturnValue(
			new Promise((_, reject) => {
				rejectFolder = reject;
			})
		);
		mockHost.getGoogleDriveConnectionState.mockResolvedValue({ connected: false });

		// Two overlapping mutations under the pre-reset epoch: one will
		// succeed, the higher-generation one will fail — the combination
		// that schedules a reconciliation in a live session.
		const orphanedConnect = googleDriveService.connectAndChooseFolder();
		const orphanedFolder = googleDriveService.changeFolder();
		googleDriveStore.reset();

		// Same owner, new epoch: the read proceeds — the orphans' scope
		// is keyed to the old epoch and cannot block it.
		await expect(googleDriveService.refreshConnection()).resolves.toEqual({
			connected: false
		});
		expect(mockHost.getGoogleDriveConnectionState).toHaveBeenCalledOnce();

		// The orphaned scope now drains: the connect succeeds and the
		// change-folder (newest generation) fails — which WOULD schedule a
		// reconciliation — but the epoch guard sees the reset and makes it
		// a no-op, so no second native read ever happens.
		resolveConnect({ connected: true, folder: { id: 'f', name: 'F' } });
		rejectFolder('CANCELED');
		await orphanedConnect;
		await orphanedFolder;
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(mockHost.getGoogleDriveConnectionState).toHaveBeenCalledOnce();
		expect(get(googleDriveStore).connection).toEqual({ connected: false });
		expect(get(googleDriveStore).error).toBeNull();
	});

	it('applies only the newest concurrent refresh — data and error', async () => {
		// Read sequencing, independent of mutation generations, decides
		// which concurrent read applies. An older read resolving last —
		// with data OR an error — must be completely inert.
		const deferred = <T>() => {
			let resolve!: (value: T) => void;
			let reject!: (error?: unknown) => void;
			const promise = new Promise<T>((res, rej) => {
				resolve = res;
				reject = rej;
			});
			return { promise, resolve, reject };
		};
		const first = deferred<{ connected: boolean }>();
		const second = deferred<{ connected: boolean }>();
		mockHost.getGoogleDriveConnectionState
			.mockReturnValueOnce(first.promise)
			.mockReturnValueOnce(second.promise);

		const older = googleDriveService.refreshConnection();
		const newer = googleDriveService.refreshConnection();

		// The newer read resolves first and applies.
		second.resolve({ connected: true, folder: { id: 'f', name: 'F' } });
		await newer;
		expect(get(googleDriveStore).connection).toEqual({
			connected: true,
			folder: { id: 'f', name: 'F' }
		});

		// The older read resolves later — inert: it cannot overwrite the
		// newer read's data.
		first.resolve({ connected: false });
		await older;
		expect(get(googleDriveStore).connection).toEqual({
			connected: true,
			folder: { id: 'f', name: 'F' }
		});

		// Errors order identically: an older read's failure cannot write
		// over the newer read's applied result.
		const third = deferred<{ connected: boolean }>();
		const fourth = deferred<{ connected: boolean }>();
		mockHost.getGoogleDriveConnectionState
			.mockReturnValueOnce(third.promise)
			.mockReturnValueOnce(fourth.promise);
		const olderError = googleDriveService.refreshConnection();
		const newerOk = googleDriveService.refreshConnection();
		fourth.resolve({ connected: false });
		await newerOk;
		expect(get(googleDriveStore).connection).toEqual({ connected: false });
		third.reject('NETWORK');
		await olderError;
		expect(get(googleDriveStore).error).toBeNull();
		expect(get(googleDriveStore).connection).toEqual({ connected: false });
	});

	it('ignores disconnect evidence from an older operation after a newer confirmed cleanup', async () => {
		// Two disconnect GENERATIONS in flight (the second is not
		// coalesced because a generation bump superseded the first): the
		// newer resolves first with a confirmed cleanup; the older resolves
		// late carrying warnings — generation-ordered evidence must not
		// resurrect them.
		authStore.setUser({ id: 'user-1', email: 'u1@example.com' });
		googleDriveStore.setDisconnectIfCurrent(googleDriveStore.beginConnectionRequest(), {
			connection: { connected: false },
			revocationUnconfirmed: true,
			revocationConfirmed: false,
			localErrorCode: 'OLD_STATE'
		});
		const resolvers: Array<
			(result: {
				connection: { connected: boolean };
				revocationUnconfirmed: boolean;
				revocationConfirmed: boolean;
				localErrorCode?: string;
			}) => void
		> = [];
		mockHost.disconnectGoogleDrive.mockImplementation(
			() =>
				new Promise((resolve) => {
					resolvers.push(resolve);
				})
		);

		const first = googleDriveService.disconnect();
		googleDriveStore.beginConnectionRequest();
		const second = googleDriveService.disconnect();
		expect(mockHost.disconnectGoogleDrive).toHaveBeenCalledTimes(2);

		// The NEWER disconnect resolves first — a confirmed cleanup that
		// clears the seeded warnings.
		resolvers[1]({
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: true
		});
		await second;
		expect(get(googleDriveStore).revocationUnconfirmed).toBe(false);
		expect(get(googleDriveStore).partialDisconnectError).toBeNull();

		// The OLDER disconnect resolves late with warnings: its evidence is
		// ignored by generation ordering and its connection result is
		// discarded as stale — nothing is resurrected.
		resolvers[0]({
			connection: { connected: false },
			revocationUnconfirmed: true,
			revocationConfirmed: false,
			localErrorCode: 'LOCAL_STATE'
		});
		mockHost.getGoogleDriveConnectionState.mockResolvedValue({ connected: false });
		await first;
		expect(get(googleDriveStore).revocationUnconfirmed).toBe(false);
		expect(get(googleDriveStore).partialDisconnectError).toBeNull();
		expect(get(googleDriveStore).connection).toEqual({ connected: false });
		// The older successful disconnect completed after the newest result:
		// even though both operations are disconnects, native-completion order
		// is no longer certain, so one current read reconciles the outcome.
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(mockHost.getGoogleDriveConnectionState).toHaveBeenCalledOnce();
	});

	it('reconciles native state when an older successful mutation completes after the newest result', async () => {
		// connect (older) and change-folder (newer) overlap. The newer result
		// applies first, but the older native write finishes afterwards and may
		// own native state even though its renderer response is generation-stale.
		authStore.setUser({ id: 'user-1', email: 'u1@example.com' });
		const deferred = <T>() => {
			let resolve!: (value: T) => void;
			const promise = new Promise<T>((res) => {
				resolve = res;
			});
			return { promise, resolve };
		};
		const connect = deferred<{ connected: boolean; folder: { id: string; name: string } }>();
		const change = deferred<{ connected: boolean; folder: { id: string; name: string } }>();
		mockHost.connectGoogleDriveAndChooseFolder.mockReturnValue(connect.promise);
		mockHost.changeGoogleDriveFolder.mockReturnValue(change.promise);
		const newerFolder = { connected: true, folder: { id: 'new', name: 'New' } };
		const olderFolder = { connected: true, folder: { id: 'old', name: 'Old' } };
		mockHost.getGoogleDriveConnectionState.mockResolvedValue(olderFolder);

		const connecting = googleDriveService.connectAndChooseFolder();
		const changing = googleDriveService.changeFolder();
		change.resolve(newerFolder);
		await changing;
		expect(get(googleDriveStore).connection).toEqual(newerFolder);

		connect.resolve(olderFolder);
		await connecting;
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(mockHost.getGoogleDriveConnectionState).toHaveBeenCalledOnce();
		expect(get(googleDriveStore).connection).toEqual(olderFolder);
	});

	it('reconciles when a newer recheck succeeds before an older disconnect finishes', async () => {
		// Exact native-completion inversion: recheck owns the newer renderer
		// generation and applies Connected first, but the older disconnect is
		// the later native mutation and must be recovered by a current read.
		authStore.setUser({ id: 'user-1', email: 'u1@example.com' });
		const deferred = <T>() => {
			let resolve!: (value: T) => void;
			const promise = new Promise<T>((res) => {
				resolve = res;
			});
			return { promise, resolve };
		};
		const disconnect = deferred<{
			connection: { connected: boolean };
			revocationUnconfirmed: boolean;
			revocationConfirmed: boolean;
		}>();
		const recheck = deferred<{ connected: boolean; folder: { id: string; name: string } }>();
		mockHost.disconnectGoogleDrive.mockReturnValue(disconnect.promise);
		mockHost.recheckGoogleDriveSharing.mockReturnValue(recheck.promise);
		mockHost.getGoogleDriveConnectionState.mockResolvedValue({ connected: false });
		const connected = { connected: true, folder: { id: 'folder', name: 'Exports' } };

		const disconnecting = googleDriveService.disconnect();
		const rechecking = googleDriveService.recheckSharing();
		recheck.resolve(connected);
		await rechecking;
		expect(get(googleDriveStore).connection).toEqual(connected);

		disconnect.resolve({
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: true
		});
		await disconnecting;
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(mockHost.getGoogleDriveConnectionState).toHaveBeenCalledOnce();
		expect(get(googleDriveStore).connection).toEqual({ connected: false });
	});

	it('keeps a reconciliation obligation across a failed action and applies reconnect evidence', async () => {
		// A successful reconnect hidden by a newer failure creates an obligation.
		// The first read is made inert by a later disconnect; when that disconnect
		// also fails, the obligation must survive and retry instead of vanishing.
		authStore.setUser({ id: 'user-1', email: 'u1@example.com' });
		googleDriveStore.setDisconnectIfCurrent(googleDriveStore.beginConnectionRequest(), {
			connection: { connected: false },
			revocationUnconfirmed: true,
			revocationConfirmed: false,
			localErrorCode: 'LOCAL_STATE'
		});
		const deferred = <T>() => {
			let resolve!: (value: T) => void;
			let reject!: (error?: unknown) => void;
			const promise = new Promise<T>((res, rej) => {
				resolve = res;
				reject = rej;
			});
			return { promise, resolve, reject };
		};
		const connect = deferred<{ connected: boolean; folder: { id: string; name: string } }>();
		const change = deferred<{ connected: boolean }>();
		const disconnect = deferred<{
			connection: { connected: boolean };
			revocationUnconfirmed: boolean;
			revocationConfirmed: boolean;
		}>();
		const reads: Array<ReturnType<typeof deferred<{ connected: boolean }>>> = [];
		mockHost.connectGoogleDriveAndChooseFolder.mockReturnValue(connect.promise);
		mockHost.changeGoogleDriveFolder.mockReturnValue(change.promise);
		mockHost.disconnectGoogleDrive.mockReturnValue(disconnect.promise);
		mockHost.getGoogleDriveConnectionState.mockImplementation(() => {
			const read = deferred<{ connected: boolean }>();
			reads.push(read);
			return read.promise;
		});
		const connected = { connected: true, folder: { id: 'reconnected', name: 'Exports' } };

		const connecting = googleDriveService.connectAndChooseFolder();
		const changing = googleDriveService.changeFolder();
		change.reject('CANCELED');
		connect.resolve(connected);
		await changing;
		await connecting;
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(reads).toHaveLength(1);

		// The first read is in flight when the disconnect starts, so its result is
		// generation-inert and cannot satisfy the obligation.
		const disconnecting = googleDriveService.disconnect();
		reads[0].resolve({ connected: true });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(reads).toHaveLength(1);
		expect(get(googleDriveStore).revocationUnconfirmed).toBe(true);

		disconnect.reject('CANCELED');
		await disconnecting;
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(reads).toHaveLength(2);

		reads[1].resolve({ connected: true });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(get(googleDriveStore).connection).toEqual({ connected: true });
		expect(get(googleDriveStore).revocationUnconfirmed).toBe(false);
		expect(get(googleDriveStore).partialDisconnectError).toBeNull();
	});

	it('replays a reconciliation retry queued while the in-flight read is still pending', async () => {
		// A reconciliation read is in flight when a new mutation starts and
		// fails before the read returns. The read is inert, and the failed
		// mutation's queued retry hits readInFlight — it must replay after the
		// read finishes rather than strand the obligation.
		authStore.setUser({ id: 'user-1', email: 'u1@example.com' });
		googleDriveStore.setDisconnectIfCurrent(googleDriveStore.beginConnectionRequest(), {
			connection: { connected: false },
			revocationUnconfirmed: true,
			revocationConfirmed: false,
			localErrorCode: 'LOCAL_STATE'
		});
		const deferred = <T>() => {
			let resolve!: (value: T) => void;
			let reject!: (error?: unknown) => void;
			const promise = new Promise<T>((res, rej) => {
				resolve = res;
				reject = rej;
			});
			return { promise, resolve, reject };
		};
		const connect = deferred<{ connected: boolean; folder: { id: string; name: string } }>();
		const change = deferred<{ connected: boolean }>();
		const disconnect = deferred<{
			connection: { connected: boolean };
			revocationUnconfirmed: boolean;
			revocationConfirmed: boolean;
		}>();
		const reads: Array<ReturnType<typeof deferred<{ connected: boolean }>>> = [];
		mockHost.connectGoogleDriveAndChooseFolder.mockReturnValue(connect.promise);
		mockHost.changeGoogleDriveFolder.mockReturnValue(change.promise);
		mockHost.disconnectGoogleDrive.mockReturnValue(disconnect.promise);
		mockHost.getGoogleDriveConnectionState.mockImplementation(() => {
			const read = deferred<{ connected: boolean }>();
			reads.push(read);
			return read.promise;
		});
		const connected = { connected: true, folder: { id: 'reconnected', name: 'Exports' } };

		const connecting = googleDriveService.connectAndChooseFolder();
		const changing = googleDriveService.changeFolder();
		change.reject('CANCELED');
		connect.resolve(connected);
		await changing;
		await connecting;
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(reads).toHaveLength(1);

		// The read is in flight when a disconnect starts; the disconnect fails
		// before the read returns, so its queued retry hits readInFlight.
		const disconnecting = googleDriveService.disconnect();
		disconnect.reject('CANCELED');
		await disconnecting;
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(reads).toHaveLength(1);

		// The first read resolves inert (the mutation bumped the generation);
		// the missed retry must run now.
		reads[0].resolve({ connected: true });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(reads).toHaveLength(2);

		reads[1].resolve({ connected: true });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(get(googleDriveStore).connection).toEqual({ connected: true });
		expect(get(googleDriveStore).revocationUnconfirmed).toBe(false);
		expect(get(googleDriveStore).partialDisconnectError).toBeNull();
		expect(get(googleDriveStore).publicDownloadVerified).toBe(true);
		expect(reads).toHaveLength(2);
	});

	it('keeps reconnect evidence when a concurrent normal refresh wins the read race', async () => {
		// The scheduled reconciliation read carries reconnect evidence, but a
		// normal refresh started after it wins the read sequence. The winning
		// read must still apply the reconnect evidence instead of clearing the
		// obligation as a plain refresh and leaving stale warnings behind.
		authStore.setUser({ id: 'user-1', email: 'u1@example.com' });
		googleDriveStore.setDisconnectIfCurrent(googleDriveStore.beginConnectionRequest(), {
			connection: { connected: false },
			revocationUnconfirmed: true,
			revocationConfirmed: false,
			localErrorCode: 'LOCAL_STATE'
		});
		const deferred = <T>() => {
			let resolve!: (value: T) => void;
			let reject!: (error?: unknown) => void;
			const promise = new Promise<T>((res, rej) => {
				resolve = res;
				reject = rej;
			});
			return { promise, resolve, reject };
		};
		const connect = deferred<{ connected: boolean; folder: { id: string; name: string } }>();
		const change = deferred<{ connected: boolean }>();
		const reads: Array<ReturnType<typeof deferred<{ connected: boolean }>>> = [];
		mockHost.connectGoogleDriveAndChooseFolder.mockReturnValue(connect.promise);
		mockHost.changeGoogleDriveFolder.mockReturnValue(change.promise);
		mockHost.getGoogleDriveConnectionState.mockImplementation(() => {
			const read = deferred<{ connected: boolean }>();
			reads.push(read);
			return read.promise;
		});
		const connected = { connected: true, folder: { id: 'reconnected', name: 'Exports' } };

		const connecting = googleDriveService.connectAndChooseFolder();
		const changing = googleDriveService.changeFolder();
		change.reject('CANCELED');
		connect.resolve(connected);
		await changing;
		await connecting;
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(reads).toHaveLength(1);

		// A normal refresh starts after the reconciliation read and claims the
		// newer read token, making the reconciliation read stale.
		const refreshing = googleDriveService.refreshConnection();
		expect(reads).toHaveLength(2);
		reads[0].resolve({ connected: true });
		await new Promise((resolve) => setTimeout(resolve, 0));
		reads[1].resolve({ connected: true });
		await refreshing;

		expect(get(googleDriveStore).connection).toEqual({ connected: true });
		expect(get(googleDriveStore).revocationUnconfirmed).toBe(false);
		expect(get(googleDriveStore).partialDisconnectError).toBeNull();
		expect(get(googleDriveStore).publicDownloadVerified).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(reads).toHaveLength(2);
	});

	it('treats a successful change-folder as the reconnect: clears warnings and suppresses older disconnect evidence', async () => {
		// change_google_drive_folder runs the identical OAuth+picker flow
		// as connect — a successful applied result resolves disconnect
		// warnings and suppresses evidence from an older disconnect
		// exactly like a connect would.
		authStore.setUser({ id: 'user-1', email: 'u1@example.com' });
		googleDriveStore.setDisconnectIfCurrent(googleDriveStore.beginConnectionRequest(), {
			connection: { connected: false },
			revocationUnconfirmed: true,
			revocationConfirmed: false,
			localErrorCode: 'OLD_STATE'
		});
		let resolveDisconnect!: (result: {
			connection: { connected: boolean };
			revocationUnconfirmed: boolean;
			revocationConfirmed: boolean;
			localErrorCode?: string;
		}) => void;
		mockHost.disconnectGoogleDrive.mockReturnValue(
			new Promise((resolve) => {
				resolveDisconnect = resolve;
			})
		);
		const folder = { connected: true, folder: { id: 'folder-2', name: 'Exports' } };
		mockHost.changeGoogleDriveFolder.mockResolvedValue(folder);

		const disconnecting = googleDriveService.disconnect();
		const changing = googleDriveService.changeFolder();
		await changing;

		// The applied change-folder already cleared the seeded warnings —
		// it IS the session reconnect.
		expect(get(googleDriveStore).connection).toEqual(folder);
		expect(get(googleDriveStore).revocationUnconfirmed).toBe(false);
		expect(get(googleDriveStore).partialDisconnectError).toBeNull();
		expect(get(googleDriveStore).publicDownloadVerified).toBe(true);

		resolveDisconnect({
			connection: { connected: false },
			revocationUnconfirmed: true,
			revocationConfirmed: false,
			localErrorCode: 'LOCAL_STATE'
		});
		await disconnecting;

		// The late disconnect is stale by generation AND its evidence is
		// suppressed — a successful reconnect postdates it.
		expect(get(googleDriveStore).connection).toEqual(folder);
		expect(get(googleDriveStore).revocationUnconfirmed).toBe(false);
		expect(get(googleDriveStore).partialDisconnectError).toBeNull();
	});

	it('does not reconcile after a scope whose newest mutation succeeded — the applied result is authoritative', async () => {
		// A lower-generation mutation fails while a newer one succeeds:
		// draining the scope must NOT schedule a refresh — the successful
		// result already is the latest user intent, and a read would only
		// wipe renderer-only facts like publicDownloadVerified.
		authStore.setUser({ id: 'user-1', email: 'u1@example.com' });
		let rejectConnect!: (error: unknown) => void;
		let resolveFolder!: (connection: {
			connected: boolean;
			folder: { id: string; name: string };
		}) => void;
		mockHost.connectGoogleDriveAndChooseFolder.mockReturnValue(
			new Promise((_, reject) => {
				rejectConnect = reject;
			})
		);
		mockHost.changeGoogleDriveFolder.mockReturnValue(
			new Promise((resolve) => {
				resolveFolder = resolve;
			})
		);
		mockHost.getGoogleDriveConnectionState.mockResolvedValue({ connected: true });

		const connecting = googleDriveService.connectAndChooseFolder();
		const changing = googleDriveService.changeFolder();

		// The older connect fails first — its error is stale and its
		// settle only records the outcome; the scope stays open.
		rejectConnect('CANCELED');
		await connecting;

		// The newer change-folder succeeds and applies — verified public
		// download included.
		const folder = { connected: true, folder: { id: 'f', name: 'F' } };
		resolveFolder(folder);
		await changing;

		// Scope drained with the HIGHEST-generation mutation succeeded:
		// no reconciliation read is scheduled, so nothing can wipe the
		// verified flag the mutation just established.
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(mockHost.getGoogleDriveConnectionState).not.toHaveBeenCalled();
		expect(get(googleDriveStore).connection).toEqual(folder);
		expect(get(googleDriveStore).publicDownloadVerified).toBe(true);
		expect(get(googleDriveStore).error).toBeNull();
	});

	it('does not reconcile when every overlapping mutation fails — error and verification remain', async () => {
		// Starting from a verified connection, an ALL-FAILURE group drains:
		// change-folder and recheck-sharing both reject. No mutation in the
		// scope succeeded natively, so no reconciliation read may fire — a
		// refresh would only clear the visible error and public
		// verification the user is looking at.
		authStore.setUser({ id: 'user-1', email: 'u1@example.com' });
		googleDriveStore.setConnection(
			{ connected: true, folder: { id: 'f', name: 'F' } },
			'connect'
		);
		expect(get(googleDriveStore).publicDownloadVerified).toBe(true);
		mockHost.changeGoogleDriveFolder.mockRejectedValue('CANCELED');
		mockHost.recheckGoogleDriveSharing.mockRejectedValue('NETWORK');

		const changing = googleDriveService.changeFolder();
		const rechecking = googleDriveService.recheckSharing();
		await changing;
		await rechecking;
		// Drain any queued reconciliation work — there must be none.
		await new Promise((resolve) => setTimeout(resolve, 0));

		// The NEWEST mutation's error is what the store holds; the older
		// failure's error lost by generation. Verification and connection
		// are untouched, and no native read was ever issued.
		expect(get(googleDriveStore).error).toBe('NETWORK');
		expect(get(googleDriveStore).publicDownloadVerified).toBe(true);
		expect(get(googleDriveStore).connection).toEqual({
			connected: true,
			folder: { id: 'f', name: 'F' }
		});
		expect(mockHost.getGoogleDriveConnectionState).not.toHaveBeenCalled();
	});

	it('coalesces a same-owner disconnect onto the in-flight one and applies its result', async () => {
		// Reviewer interleaving: two disconnect calls for the same owner
		// while the first native disconnect is still in flight. The second
		// must NOT claim another generation or invoke native disconnect —
		// doing so would discard the first run's partial/revocation
		// outcome. Exactly one invoke; both callers settle; the first
		// result is what the store holds.
		authStore.setUser({ id: 'user-1', email: 'u1@example.com' });
		const resolvers: Array<
			(result: {
				connection: { connected: boolean };
				revocationUnconfirmed: boolean;
				revocationConfirmed: boolean;
				localErrorCode?: string;
			}) => void
		> = [];
		mockHost.disconnectGoogleDrive.mockImplementation(
			() =>
				new Promise((resolve) => {
					resolvers.push(resolve);
				})
		);

		const first = googleDriveService.disconnect();
		const second = googleDriveService.disconnect();

		// Only ONE native invoke despite two disconnect calls.
		expect(mockHost.disconnectGoogleDrive).toHaveBeenCalledTimes(1);
		expect(resolvers).toHaveLength(1);

		resolvers[0]({
			connection: { connected: false },
			revocationUnconfirmed: true,
			revocationConfirmed: false,
			localErrorCode: 'LOCAL_STATE'
		});
		await first;
		await second;

		// The in-flight run's partial outcome is applied — not discarded
		// by a second generation.
		expect(get(googleDriveStore).connection).toEqual({ connected: false });
		expect(get(googleDriveStore).revocationUnconfirmed).toBe(true);
		expect(get(googleDriveStore).partialDisconnectError).toBe('LOCAL_STATE');
		expect(get(googleDriveStore).error).toBe('LOCAL_STATE');

		// After it settles, a later retry starts a FRESH native disconnect.
		const retry = googleDriveService.disconnect();
		expect(mockHost.disconnectGoogleDrive).toHaveBeenCalledTimes(2);
		expect(resolvers).toHaveLength(2);
		resolvers[1]({
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: true
		});
		await retry;
		expect(get(googleDriveStore).revocationUnconfirmed).toBe(false);
		expect(get(googleDriveStore).partialDisconnectError).toBeNull();
		expect(get(googleDriveStore).error).toBeNull();
	});

	it('replays a refresh skipped behind a pending mutation when that mutation fails', async () => {
		authStore.setUser({ id: 'user-1', email: 'u1@example.com' });
		googleDriveStore.setConnection(
			{ connected: true, folder: { id: 'folder-1', name: 'Exports' } },
			'recheck-sharing'
		);
		expect(get(googleDriveStore).publicDownloadVerified).toBe(true);
		let rejectRecheck!: (error: unknown) => void;
		mockHost.recheckGoogleDriveSharing.mockReturnValue(
			new Promise((_, reject) => {
				rejectRecheck = reject;
			})
		);
		mockHost.getGoogleDriveConnectionState.mockResolvedValue({
			connected: false,
			requiresReconnect: true
		});

		const rechecking = googleDriveService.recheckSharing();
		await expect(googleDriveService.refreshConnection()).resolves.toBeNull();
		expect(mockHost.getGoogleDriveConnectionState).not.toHaveBeenCalled();

		rejectRecheck('RECONNECT_REQUIRED');
		await rechecking;
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(mockHost.getGoogleDriveConnectionState).toHaveBeenCalledOnce();
		expect(get(googleDriveStore).connection).toEqual({
			connected: false,
			requiresReconnect: true
		});
		expect(get(googleDriveStore).publicDownloadVerified).toBe(false);
	});

	it('clears a partial disconnect warning when a superseded cleanup retry succeeds', async () => {
		authStore.setUser({ id: 'user-1', email: 'u1@example.com' });
		googleDriveStore.setDisconnectIfCurrent(googleDriveStore.beginConnectionRequest(), {
			connection: { connected: false },
			revocationUnconfirmed: true,
			revocationConfirmed: false,
			localErrorCode: 'LOCAL_STATE'
		});
		let resolveRetry!: (result: {
			connection: { connected: boolean };
			revocationUnconfirmed: boolean;
			revocationConfirmed: boolean;
		}) => void;
		mockHost.disconnectGoogleDrive.mockReturnValue(
			new Promise((resolve) => {
				resolveRetry = resolve;
			})
		);
		mockHost.connectGoogleDriveAndChooseFolder.mockRejectedValue('CANCELED');
		mockHost.getGoogleDriveConnectionState.mockResolvedValue({ connected: false });

		const retrying = googleDriveService.disconnect();
		const reconnecting = googleDriveService.connectAndChooseFolder();
		await reconnecting;
		resolveRetry({
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: false
		});
		await retrying;
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(get(googleDriveStore).connection).toEqual({ connected: false });
		expect(get(googleDriveStore).partialDisconnectError).toBeNull();
		expect(get(googleDriveStore).revocationUnconfirmed).toBe(true);
	});

	it('does not coalesce a disconnect onto one superseded by a reconnect', async () => {
		// disconnect → reconnect → disconnect: the reconnect claimed a
		// newer generation, so the pending disconnect's result would be
		// discarded anyway. The second disconnect must issue a FRESH
		// native invoke — joining the stale run would silently drop the
		// user's disconnect intent.
		authStore.setUser({ id: 'user-1', email: 'u1@example.com' });
		const resolvers: Array<
			(result: {
				connection: { connected: boolean };
				revocationUnconfirmed: boolean;
				revocationConfirmed: boolean;
				localErrorCode?: string;
			}) => void
		> = [];
		mockHost.disconnectGoogleDrive.mockImplementation(
			() =>
				new Promise((resolve) => {
					resolvers.push(resolve);
				})
		);
		mockHost.connectGoogleDriveAndChooseFolder.mockResolvedValue({
			connected: true,
			folder: { id: 'folder-1', name: 'Exports' }
		});

		const first = googleDriveService.disconnect();
		const connecting = googleDriveService.connectAndChooseFolder();
		const second = googleDriveService.disconnect();

		// The reconnect superseded the first disconnect's generation, so
		// the second disconnect started fresh: two native invokes total.
		expect(mockHost.disconnectGoogleDrive).toHaveBeenCalledTimes(2);
		expect(resolvers).toHaveLength(2);

		resolvers[0]({
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: true
		});
		resolvers[1]({
			connection: { connected: false },
			revocationUnconfirmed: true,
			revocationConfirmed: false,
			localErrorCode: 'LOCAL_STATE'
		});
		await first;
		await second;
		await connecting;

		// The SECOND disconnect's result is what the store holds — the
		// stale first disconnect and the superseded connect were both
		// discarded by generation.
		expect(get(googleDriveStore).connection).toEqual({ connected: false });
		expect(get(googleDriveStore).revocationUnconfirmed).toBe(true);
		expect(get(googleDriveStore).partialDisconnectError).toBe('LOCAL_STATE');
	});

	it('does not coalesce a disconnect onto one invalidated by a store reset', async () => {
		// disconnect → reset → disconnect: reset bumps the store
		// generation, so the pending run can never apply its result. The
		// second disconnect must start fresh.
		authStore.setUser({ id: 'user-1', email: 'u1@example.com' });
		const resolvers: Array<
			(result: {
				connection: { connected: boolean };
				revocationUnconfirmed: boolean;
				revocationConfirmed: boolean;
				localErrorCode?: string;
			}) => void
		> = [];
		mockHost.disconnectGoogleDrive.mockImplementation(
			() =>
				new Promise((resolve) => {
					resolvers.push(resolve);
				})
		);

		const first = googleDriveService.disconnect();
		googleDriveStore.reset();
		const second = googleDriveService.disconnect();

		expect(mockHost.disconnectGoogleDrive).toHaveBeenCalledTimes(2);
		expect(resolvers).toHaveLength(2);

		resolvers[0]({
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: true
		});
		resolvers[1]({
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: false,
			localErrorCode: 'LOCAL_STATE'
		});
		await first;
		await second;

		expect(get(googleDriveStore).partialDisconnectError).toBe('LOCAL_STATE');
	});

	it('does not coalesce a disconnect onto a different owner’s in-flight disconnect', async () => {
		// Same interleaving across an account switch: user-2's disconnect
		// must run its own native invoke rather than queue behind
		// user-1's.
		authStore.setUser({ id: 'user-1', email: 'u1@example.com' });
		const resolvers: Array<
			(result: {
				connection: { connected: boolean };
				revocationUnconfirmed: boolean;
				revocationConfirmed: boolean;
			}) => void
		> = [];
		mockHost.disconnectGoogleDrive.mockImplementation(
			() =>
				new Promise((resolve) => {
					resolvers.push(resolve);
				})
		);

		const first = googleDriveService.disconnect();
		authStore.setUser({ id: 'user-2', email: 'u2@example.com' });
		const second = googleDriveService.disconnect();

		// Different owner → NOT coalesced: a second native invoke runs.
		expect(mockHost.disconnectGoogleDrive).toHaveBeenCalledTimes(2);
		expect(resolvers).toHaveLength(2);

		resolvers[0]({
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: true
		});
		resolvers[1]({
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: true
		});
		await first;
		await second;
	});
});
