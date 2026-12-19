import { describe, expect, it } from 'vitest';
import { get } from 'svelte/store';
import {
	createGoogleDriveStore,
	getActiveGoogleDriveOperationForSimfile
} from './googleDriveStore';

describe('googleDriveStore', () => {
	it('ignores unrelated, stale, and terminal progress without retaining sensitive native state', () => {
		const store = createGoogleDriveStore();
		store.setConnection({ connected: true, folder: { id: 'folder-id', name: 'Exports' } });
		store.beginOperation('op-current', 'simfile-current');
		store.applyProgress({
			operationId: 'op-other',
			simfileId: 'simfile-other',
			stage: 'uploading',
			percentage: 50
		});
		store.applyProgress({
			operationId: 'op-current',
			simfileId: 'simfile-current',
			stage: 'upload-complete'
		});
		store.applyProgress({
			operationId: 'op-current',
			simfileId: 'simfile-current',
			stage: 'uploading',
			percentage: 99
		});

		expect(get(store)).toEqual({
			connection: { connected: true, folder: { id: 'folder-id', name: 'Exports' } },
			publicDownloadVerified: false,
			revocationUnconfirmed: false,
			operations: {
				'op-current': {
					operationId: 'op-current',
					simfileId: 'simfile-current',
					stage: 'upload-complete'
				}
			},
			error: null,
			partialDisconnectError: null
		});
	});

	it('resets immediately when authentication changes', () => {
		const store = createGoogleDriveStore();
		store.setConnection({ connected: true, folder: { id: 'folder-id', name: 'Exports' } });
		store.beginOperation('op-current', 'simfile-current');
		store.reset();

		expect(get(store)).toEqual({
			connection: null,
			publicDownloadVerified: false,
			revocationUnconfirmed: false,
			operations: {},
			error: null,
			partialDisconnectError: null
		});
	});

	it('keeps two uploads independently addressable and rejects out-of-order stages', () => {
		const store = createGoogleDriveStore();
		store.beginOperation('op-a', 'simfile-a');
		store.beginOperation('op-b', 'simfile-b');
		store.applyProgress({
			operationId: 'op-a',
			simfileId: 'simfile-a',
			stage: 'uploading',
			percentage: 50
		});
		store.applyProgress({
			operationId: 'op-b',
			simfileId: 'simfile-b',
			stage: 'preparing-zip'
		});
		store.applyProgress({
			operationId: 'op-a',
			simfileId: 'simfile-a',
			stage: 'preparing-zip'
		});

		expect(get(store).operations).toEqual({
			'op-a': expect.objectContaining({ stage: 'uploading', percentage: 50 }),
			'op-b': expect.objectContaining({ stage: 'preparing-zip' })
		});
	});

	it('selects only a nonterminal operation for the requested simfile', () => {
		const store = createGoogleDriveStore();
		store.beginOperation('op-a', 'simfile-a');
		store.beginOperation('op-b', 'simfile-b');

		expect(getActiveGoogleDriveOperationForSimfile(get(store), 'simfile-a')?.operationId).toBe(
			'op-a'
		);
		expect(getActiveGoogleDriveOperationForSimfile(get(store), 'simfile-b')?.operationId).toBe(
			'op-b'
		);

		store.applyProgress({
			operationId: 'op-a',
			simfileId: 'simfile-a',
			stage: 'upload-complete'
		});

		expect(getActiveGoogleDriveOperationForSimfile(get(store), 'simfile-a')).toBeUndefined();
		expect(getActiveGoogleDriveOperationForSimfile(get(store), 'simfile-b')?.operationId).toBe(
			'op-b'
		);
	});

	it('drops an async connection result captured before an auth reset', () => {
		const store = createGoogleDriveStore();
		const generation = store.captureGeneration();
		store.reset();
		store.setConnectionIfCurrent(generation, {
			connected: true,
			folder: { id: 'folder-id', name: 'Exports' }
		});

		expect(get(store).connection).toBeNull();
	});

	it('keeps public-link verification unknown for refreshes and marks only successful validation actions', () => {
		const store = createGoogleDriveStore();
		const generation = store.captureGeneration();
		const connection = { connected: true, folder: { id: 'folder-id', name: 'Exports' } };

		store.setConnectionIfCurrent(generation, connection, 'refresh');
		expect(get(store).publicDownloadVerified).toBe(false);

		store.setConnectionIfCurrent(generation, connection, 'recheck-sharing');
		expect(get(store).publicDownloadVerified).toBe(true);
	});

	it('preserves revocation uncertainty through refresh and clears it only after reconnection', () => {
		const store = createGoogleDriveStore();
		const generation = store.captureGeneration();
		store.setConnectionIfCurrent(generation, { connected: true }, 'recheck-sharing');
		expect(get(store).publicDownloadVerified).toBe(true);
		store.setDisconnectIfCurrent(generation, {
			connection: { connected: false },
			revocationUnconfirmed: true,
			revocationConfirmed: false
		});
		expect(get(store).publicDownloadVerified).toBe(false);

		store.setConnectionIfCurrent(generation, { connected: false }, 'refresh');
		expect(get(store).revocationUnconfirmed).toBe(true);

		store.setConnectionIfCurrent(generation, { connected: true }, 'connect');
		expect(get(store).revocationUnconfirmed).toBe(false);
	});

	it('surfaces a partial disconnect cleanup failure as the store error alongside revocation uncertainty', () => {
		const store = createGoogleDriveStore();
		const generation = store.captureGeneration();
		store.setDisconnectIfCurrent(generation, {
			connection: { connected: false },
			revocationUnconfirmed: true,
			revocationConfirmed: false,
			localErrorCode: 'CREDENTIAL_STORE'
		});
		expect(get(store).error).toBe('CREDENTIAL_STORE');
		expect(get(store).partialDisconnectError).toBe('CREDENTIAL_STORE');
		expect(get(store).revocationUnconfirmed).toBe(true);
	});

	it('retains the partial disconnect code across refreshes and clears it on clean disconnect or connect', () => {
		const store = createGoogleDriveStore();
		const generation = store.captureGeneration();
		store.setDisconnectIfCurrent(generation, {
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: true,
			localErrorCode: 'LOCAL_STATE'
		});

		// A refresh clears the generic error slot but must not drop the
		// retryable partial-cleanup warning.
		store.setConnectionIfCurrent(generation, { connected: false }, 'refresh');
		expect(get(store).error).toBeNull();
		expect(get(store).partialDisconnectError).toBe('LOCAL_STATE');

		// A clean disconnect clears it.
		store.setDisconnectIfCurrent(generation, {
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: true
		});
		expect(get(store).partialDisconnectError).toBeNull();

		store.setDisconnectIfCurrent(generation, {
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: true,
			localErrorCode: 'CREDENTIAL_STORE'
		});
		// A fresh successful connect resolves the cleanup warning too.
		store.setConnectionIfCurrent(generation, { connected: true }, 'connect');
		expect(get(store).partialDisconnectError).toBeNull();
	});

	it('preserves revocation uncertainty on a tokenless retry and clears it only on confirmed revocation', () => {
		const store = createGoogleDriveStore();
		const generation = store.captureGeneration();
		// First disconnect: revocation was attempted and failed.
		store.setDisconnectIfCurrent(generation, {
			connection: { connected: false },
			revocationUnconfirmed: true,
			revocationConfirmed: false
		});
		expect(get(store).revocationUnconfirmed).toBe(true);

		// Cleanup retry finds NO token left to revoke: unconfirmed=false
		// but confirmed=false too — the earlier warning must survive
		// because there is no positive revocation evidence.
		store.setDisconnectIfCurrent(generation, {
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: false
		});
		expect(get(store).revocationUnconfirmed).toBe(true);

		// A retry that actually submits a still-present token and gets a
		// successful revocation clears the warning.
		store.setDisconnectIfCurrent(generation, {
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: true
		});
		expect(get(store).revocationUnconfirmed).toBe(false);
	});

	it('beginConnectionRequest gives each action its own generation so a stale refresh cannot overwrite a newer connect', (): void => {
		// Regression: when refresh and connect shared a single generation counter,
		// a slow refresh that resolved after a faster connect would overwrite the
		// connect's result because both actions compared equal to the current
		// generation. beginConnectionRequest bumps the generation up-front so
		// only the most recently begun action's result is applied.
		const store = createGoogleDriveStore();
		const refreshGeneration = store.beginConnectionRequest();
		const connectGeneration = store.beginConnectionRequest();

		expect(connectGeneration).toBeGreaterThan(refreshGeneration);

		// The connect resolves first.
		store.setConnectionIfCurrent(
			connectGeneration,
			{ connected: true, folder: { id: 'folder-1', name: 'Uploads' } },
			'connect'
		);
		expect(get(store).connection).toEqual({
			connected: true,
			folder: { id: 'folder-1', name: 'Uploads' }
		});

		// The stale refresh resolves later — it must NOT overwrite the connect.
		store.setConnectionIfCurrent(refreshGeneration, { connected: false }, 'refresh');
		expect(get(store).connection).toEqual({
			connected: true,
			folder: { id: 'folder-1', name: 'Uploads' }
		});
	});

	it('beginConnectionRequest still allows reset to invalidate in-flight actions', (): void => {
		const store = createGoogleDriveStore();
		const generation = store.beginConnectionRequest();
		store.reset();
		store.setConnectionIfCurrent(generation, {
			connected: true,
			folder: { id: 'folder-id', name: 'Exports' }
		});
		expect(get(store).connection).toBeNull();
	});

	it('recordDisconnectEvidence clears a succeeded local cleanup but keeps revocation uncertainty without positive evidence', (): void => {
		const store = createGoogleDriveStore();
		store.setConnection({ connected: true, folder: { id: 'f', name: 'F' } });
		store.setErrorIfCurrent(store.captureGeneration(), 'EXISTING');
		const first = store.beginConnectionRequest();
		const second = store.beginConnectionRequest();
		const third = store.beginConnectionRequest();
		const fourth = store.beginConnectionRequest();

		// A clean-looking result (no local error, no revocation flags)
		// must not touch connection, publicDownloadVerified, or error —
		// and must not erase warnings it does not own.
		store.recordDisconnectEvidence(first, {
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: false
		});
		expect(get(store).connection).toEqual({
			connected: true,
			folder: { id: 'f', name: 'F' }
		});
		expect(get(store).error).toBe('EXISTING');

		store.recordDisconnectEvidence(second, {
			connection: { connected: false },
			revocationUnconfirmed: true,
			revocationConfirmed: false,
			localErrorCode: 'LOCAL_STATE'
		});
		expect(get(store).revocationUnconfirmed).toBe(true);
		expect(get(store).partialDisconnectError).toBe('LOCAL_STATE');
		// Still no connection/error writes.
		expect(get(store).connection?.connected).toBe(true);
		expect(get(store).error).toBe('EXISTING');

		// A tokenless retry with no local error proves local cleanup
		// succeeded, so the partial-cleanup warning clears; revocation
		// stays unconfirmed without positive revocation evidence.
		store.recordDisconnectEvidence(third, {
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: false
		});
		expect(get(store).revocationUnconfirmed).toBe(true);
		expect(get(store).partialDisconnectError).toBeNull();

		// Confirmed revocation clears revocationUnconfirmed.
		store.recordDisconnectEvidence(fourth, {
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: true
		});
		expect(get(store).revocationUnconfirmed).toBe(false);
		expect(get(store).partialDisconnectError).toBeNull();
	});

	it('ignores disconnect evidence from a strictly older operation generation', (): void => {
		const store = createGoogleDriveStore();
		const older = store.beginConnectionRequest();
		const newer = store.beginConnectionRequest();

		// The newer disconnect resolves first with a confirmed cleanup.
		store.recordDisconnectEvidence(newer, {
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: true,
			localErrorCode: 'NEW_STATE'
		});
		store.setDisconnectIfCurrent(newer, {
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: true
		});

		// The older disconnect resolves LATE with warnings: its evidence
		// must be ignored entirely — it cannot resurrect what the newer
		// cleanup resolved.
		store.recordDisconnectEvidence(older, {
			connection: { connected: false },
			revocationUnconfirmed: true,
			revocationConfirmed: false,
			localErrorCode: 'LOCAL_STATE'
		});
		expect(get(store).revocationUnconfirmed).toBe(false);
		expect(get(store).partialDisconnectError).toBeNull();
	});

	it('hasSuccessfulReconnectAfter counts applied successful connects and change-folders only', (): void => {
		const store = createGoogleDriveStore();
		const first = store.beginConnectionRequest();
		const second = store.beginConnectionRequest();

		expect(store.hasSuccessfulReconnectAfter(first)).toBe(false);

		// A stale connect result never applies — it must not count.
		store.setConnectionIfCurrent(first, { connected: true }, 'connect');
		expect(store.hasSuccessfulReconnectAfter(first)).toBe(false);

		// An applied successful connect at `second` is newer than `first`.
		store.setConnectionIfCurrent(second, { connected: true }, 'connect');
		expect(store.hasSuccessfulReconnectAfter(first)).toBe(true);
		expect(store.hasSuccessfulReconnectAfter(second)).toBe(false);

		// A change-folder result is the same OAuth+picker reconnect: it
		// counts too. Recheck-sharing and a disconnected result do not.
		const third = store.beginConnectionRequest();
		store.setConnectionIfCurrent(third, { connected: true }, 'recheck-sharing');
		expect(store.hasSuccessfulReconnectAfter(second)).toBe(false);
		const fourth = store.beginConnectionRequest();
		store.setConnectionIfCurrent(fourth, { connected: false }, 'connect');
		expect(store.hasSuccessfulReconnectAfter(second)).toBe(false);
		const fifth = store.beginConnectionRequest();
		store.setConnectionIfCurrent(fifth, { connected: true }, 'change-folder');
		expect(store.hasSuccessfulReconnectAfter(second)).toBe(true);
		expect(store.hasSuccessfulReconnectAfter(fourth)).toBe(true);
		expect(store.hasSuccessfulReconnectAfter(fifth)).toBe(false);
	});

	it('treats an applied change-folder like connect for warning resolution but not recheck', (): void => {
		const store = createGoogleDriveStore();
		const seed = store.beginConnectionRequest();
		store.setDisconnectIfCurrent(seed, {
			connection: { connected: false },
			revocationUnconfirmed: true,
			revocationConfirmed: false,
			localErrorCode: 'LOCAL_STATE'
		});
		expect(get(store).revocationUnconfirmed).toBe(true);
		expect(get(store).partialDisconnectError).toBe('LOCAL_STATE');

		// Recheck-sharing validates sharing only — it must NOT clear the
		// disconnect warnings.
		const recheck = store.beginConnectionRequest();
		store.setConnectionIfCurrent(
			recheck,
			{ connected: true, folder: { id: 'f', name: 'F' } },
			'recheck-sharing'
		);
		expect(get(store).revocationUnconfirmed).toBe(true);
		expect(get(store).partialDisconnectError).toBe('LOCAL_STATE');

		// A successful change-folder runs the same OAuth+picker flow as
		// connect — it resolves both warnings.
		const folder = store.beginConnectionRequest();
		store.setConnectionIfCurrent(
			folder,
			{ connected: true, folder: { id: 'f2', name: 'F2' } },
			'change-folder'
		);
		expect(get(store).revocationUnconfirmed).toBe(false);
		expect(get(store).partialDisconnectError).toBeNull();
	});

	it('applies only the newest connection read and invalidates reads on mutation or reset', (): void => {
		const store = createGoogleDriveStore();
		const older = store.beginConnectionRead();
		const newer = store.beginConnectionRead();

		// The newer read applies; the older read resolving later is inert —
		// it can neither overwrite the newer data nor write an error.
		store.setConnectionIfReadCurrent(newer, {
			connected: true,
			folder: { id: 'f', name: 'F' }
		});
		expect(get(store).connection?.connected).toBe(true);
		store.setConnectionIfReadCurrent(older, { connected: false });
		expect(get(store).connection?.connected).toBe(true);
		store.setErrorIfReadCurrent(older, 'NETWORK');
		expect(get(store).error).toBeNull();

		// A read begun before a mutation is inert once the mutation claims
		// a generation — even when it is still the newest read.
		const stale = store.beginConnectionRead();
		store.beginConnectionRequest();
		store.setConnectionIfReadCurrent(stale, { connected: false });
		expect(get(store).connection?.connected).toBe(true);
		store.setErrorIfReadCurrent(stale, 'NETWORK');
		expect(get(store).error).toBeNull();

		// A read begun before a reset is inert for the same reason.
		const preReset = store.beginConnectionRead();
		store.reset();
		store.setConnectionIfReadCurrent(preReset, { connected: true });
		expect(get(store).connection).toBeNull();
	});

	it('captureResetEpoch increments only on reset', (): void => {
		const store = createGoogleDriveStore();
		const epoch = store.captureResetEpoch();
		store.beginConnectionRequest();
		expect(store.captureResetEpoch()).toBe(epoch);
		store.reset();
		expect(store.captureResetEpoch()).toBe(epoch + 1);
	});
});
