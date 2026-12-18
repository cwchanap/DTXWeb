import { writable } from 'svelte/store';
import type {
	GoogleDriveConnectionState,
	GoogleDriveDisconnectResult,
	GoogleDriveUploadProgress
} from '../services/desktopHost';

export type GoogleDriveOperation = GoogleDriveUploadProgress;
export type GoogleDriveConnectionSource =
	'refresh' | 'connect' | 'change-folder' | 'recheck-sharing';

// Token returned by beginConnectionRead: a connection read applies only
// while BOTH its read sequence is still the latest AND the mutation
// generation is unchanged. Read and mutation sequences are independent —
// reads never claim a mutation generation, so an older concurrent read
// can never overwrite a newer one, and any mutation or reset that begins
// mid-read makes the older read inert.
export type GoogleDriveReadToken = { read: number; generation: number };

export type GoogleDriveStoreState = {
	connection: GoogleDriveConnectionState | null;
	publicDownloadVerified: boolean;
	revocationUnconfirmed: boolean;
	operations: Record<string, GoogleDriveOperation>;
	error: string | null;
	// Stable code from a disconnect whose local cleanup only partially
	// succeeded (credential-store/local-state). Kept separate from `error`
	// so the settings UI can keep offering a cleanup retry after refreshes
	// clear the generic error slot. Cleared by reset, by a fully clean
	// disconnect result, and by a fresh successful connect — never by
	// refresh/recheck, and never across an account switch (reset).
	partialDisconnectError: string | null;
};

const initialState = (): GoogleDriveStoreState => ({
	connection: null,
	publicDownloadVerified: false,
	revocationUnconfirmed: false,
	operations: {},
	error: null,
	partialDisconnectError: null
});

const stageRank: Record<GoogleDriveUploadProgress['stage'], number> = {
	'waiting-for-upload-slot': 0,
	'preparing-zip': 1,
	'connecting-to-google-drive': 2,
	uploading: 3,
	finalizing: 4,
	'synchronizing-download-metadata': 5,
	'upload-complete': 6,
	'upload-failed-save-succeeded': 6
};

const terminalStages = new Set<GoogleDriveUploadProgress['stage']>([
	'upload-complete',
	'upload-failed-save-succeeded'
]);

export const getActiveGoogleDriveOperationForSimfile = (
	state: GoogleDriveStoreState,
	simfileId: string | null | undefined
): GoogleDriveOperation | undefined => {
	if (!simfileId) return undefined;
	return Object.values(state.operations).find(
		(operation) => operation.simfileId === simfileId && !terminalStages.has(operation.stage)
	);
};

export const createGoogleDriveStore = () => {
	// Connect and change-folder run the identical OAuth+picker flow, so a
	// successful applied result from either re-establishes the session:
	// it resolves disconnect warnings and counts as the reconnect that
	// suppresses older disconnect evidence. Recheck-sharing validates
	// sharing only and must not.
	const isSessionReconnect = (source: GoogleDriveConnectionSource): boolean =>
		source === 'connect' || source === 'change-folder';
	const { subscribe, set, update } = writable<GoogleDriveStoreState>(initialState());
	let generation = 0;
	// Independent read sequence: bumped only by beginConnectionRead and
	// reset(). Mutations never touch it, and reads never touch `generation`.
	let readSequence = 0;
	// Bumped ONLY by reset(). Disconnect evidence recording compares it so
	// a wiped slate (logout/account switch) never inherits warnings from
	// a previous session's in-flight disconnect.
	let resetEpoch = 0;
	// Generation of the most recent reconnect (connect or change-folder)
	// result that actually passed the currency check and was applied.
	// Disconnect evidence consults it so a successful reconnect suppresses
	// warnings owned by an older, superseded disconnect. Generations are
	// monotonic across resets, so the comparison stays meaningful without
	// clearing this on reset.
	let lastAppliedReconnectGeneration: number | null = null;
	// Disconnect-operation generation that most recently contributed
	// warning evidence. Strictly older disconnect results are ignored so
	// a late failure cannot resurrect warnings a newer cleanup resolved.
	// Generations are monotonic across resets — never cleared on reset.
	let lastEvidenceGeneration: number | null = null;
	const isCurrent = (candidate: number) => candidate === generation;
	const isReadCurrent = (token: GoogleDriveReadToken): boolean =>
		token.read === readSequence && token.generation === generation;
	const applyConnection = (
		state: GoogleDriveStoreState,
		connection: GoogleDriveConnectionState,
		source: GoogleDriveConnectionSource
	): GoogleDriveStoreState => ({
		...state,
		connection,
		// The native summary alone is deliberately not proof of public access.
		// Only an explicit connect, folder-change, or sharing recheck result is
		// treated as a fresh validation, and that renderer-only fact is never
		// persisted across reset/restart.
		publicDownloadVerified:
			connection.connected &&
			source !== 'refresh' &&
			!connection.requiresPublicSharing &&
			!connection.sharingCheckUnavailable,
		// A normal cache/refresh read has no authority to dismiss a warning that
		// OAuth revocation was not confirmed. A fresh successful session
		// re-establishment (connect or change-folder) does.
		revocationUnconfirmed:
			isSessionReconnect(source) && connection.connected
				? false
				: state.revocationUnconfirmed,
		// A fresh successful session re-establishment also resolves any
		// partial local-cleanup warning: the new session re-establishes
		// credential state. Refresh and recheck deliberately preserve it.
		partialDisconnectError:
			isSessionReconnect(source) && connection.connected
				? null
				: state.partialDisconnectError,
		error: null
	});

	return {
		subscribe,
		captureGeneration: (): number => generation,
		captureResetEpoch: (): number => resetEpoch,
		hasSuccessfulReconnectAfter: (candidate: number): boolean =>
			lastAppliedReconnectGeneration !== null && lastAppliedReconnectGeneration > candidate,
		// Each connection MUTATION (connect, change-folder, recheck-sharing,
		// disconnect) must reserve its OWN generation before awaiting the
		// native call. refreshConnection is a read: it never calls this —
		// it calls beginConnectionRead instead, so reads and mutations
		// order against each other on independent sequences. Sharing a
		// single generation across concurrent mutations lets a stale result
		// from the earlier action overwrite the newer one because both
		// compare equal to the current generation. Bumping the generation
		// up-front ensures only the most recently begun action's result is
		// applied.
		beginConnectionRequest: (): number => {
			generation += 1;
			return generation;
		},
		// A connection READ (refresh) claims only the read sequence — never
		// a mutation generation. The returned token pins both sequences at
		// read start; the read-aware setters below apply the result only
		// while the token is still the newest read AND no mutation or reset
		// has begun since.
		beginConnectionRead: (): GoogleDriveReadToken => {
			readSequence += 1;
			return { read: readSequence, generation };
		},
		setConnection: (
			connection: GoogleDriveConnectionState,
			source: GoogleDriveConnectionSource = 'refresh'
		) => update((state) => applyConnection(state, connection, source)),
		setConnectionIfCurrent: (
			candidate: number,
			connection: GoogleDriveConnectionState,
			source: GoogleDriveConnectionSource = 'refresh'
		): boolean => {
			if (!isCurrent(candidate)) return false;
			if (isSessionReconnect(source) && connection.connected) {
				lastAppliedReconnectGeneration = candidate;
			}
			update((state) => applyConnection(state, connection, source));
			return true;
		},
		// Read-path connection apply, gated on BOTH the read sequence still
		// being latest and the mutation generation being unchanged since the
		// read began. Reconciliation may pass proven reconnect evidence.
		setConnectionIfReadCurrent: (
			token: GoogleDriveReadToken,
			connection: GoogleDriveConnectionState,
			source: GoogleDriveConnectionSource = 'refresh'
		): boolean => {
			if (!isReadCurrent(token)) return false;
			update((state) => applyConnection(state, connection, source));
			return true;
		},
		// Disconnect warning evidence, recorded independently of whether
		// the disconnect's generation still wins the connection state.
		// Warning fields only — never connection, publicDownloadVerified,
		// or the generic error slot. Evidence is additive: a result with
		// no local error must not erase a warning owned by a newer
		// in-flight or current action, and only positive revocation
		// evidence (revocationConfirmed) clears revocationUnconfirmed.
		// Ordered by disconnect-operation generation: evidence from a
		// strictly older disconnect is ignored so a late failure cannot
		// resurrect warnings a newer cleanup already resolved.
		recordDisconnectEvidence: (candidate: number, result: GoogleDriveDisconnectResult) => {
			if (lastEvidenceGeneration !== null && candidate < lastEvidenceGeneration) return;
			lastEvidenceGeneration = candidate;
			update((state) => ({
				...state,
				revocationUnconfirmed:
					result.revocationUnconfirmed ||
					(state.revocationUnconfirmed && !result.revocationConfirmed),
				partialDisconnectError: result.localErrorCode ?? state.partialDisconnectError
			}));
		},
		setDisconnectIfCurrent: (
			candidate: number,
			result: GoogleDriveDisconnectResult
		): boolean => {
			if (!isCurrent(candidate)) return false;
			update((state) => ({
				...state,
				connection: result.connection,
				publicDownloadVerified: false,
				// A cleanup retry that finds no token to revoke reports
				// revocationUnconfirmed=false AND revocationConfirmed=false:
				// without positive revocation evidence the earlier warning
				// must survive. A retry that really revokes a still-present
				// token (revocationConfirmed=true) clears it.
				revocationUnconfirmed:
					result.revocationUnconfirmed ||
					(state.revocationUnconfirmed && !result.revocationConfirmed),
				// A partial local-cleanup failure arrives as a result field
				// (not an invoke rejection) so revocationUnconfirmed stays
				// visible alongside it; the stable code drives the same
				// connectionError.* message as other connection errors.
				error: result.localErrorCode ?? null,
				// The same code is retained separately so the UI can offer a
				// cleanup retry even after a refresh clears `error`. A clean
				// disconnect (no localErrorCode) clears it.
				partialDisconnectError: result.localErrorCode ?? null
			}));
			return true;
		},
		setErrorIfCurrent: (candidate: number, error: string | null) => {
			if (!isCurrent(candidate)) return;
			update((state) => ({ ...state, error }));
		},
		// Read-path error apply: same dual gate as setConnectionIfReadCurrent
		// so an older concurrent refresh failure cannot overwrite a newer
		// refresh's applied state.
		setErrorIfReadCurrent: (token: GoogleDriveReadToken, error: string | null) => {
			if (!isReadCurrent(token)) return;
			update((state) => ({ ...state, error }));
		},
		beginOperation: (operationId: string, simfileId: string) =>
			update((state) => {
				// Remove terminal operations for the same simfile so completed
				// entries do not accumulate across repeated uploads in a session.
				const cleanedOperations = Object.fromEntries(
					Object.entries(state.operations).filter(
						([, op]) => op.simfileId !== simfileId || !terminalStages.has(op.stage)
					)
				);
				return {
					...state,
					operations: {
						...cleanedOperations,
						[operationId]: { operationId, simfileId, stage: 'waiting-for-upload-slot' }
					},
					error: null
				};
			}),
		applyProgress: (progress: GoogleDriveUploadProgress) =>
			update((state) => {
				const operation = state.operations[progress.operationId];
				if (
					!operation ||
					!(progress.stage in stageRank) ||
					operation.simfileId !== progress.simfileId ||
					terminalStages.has(operation.stage) ||
					stageRank[progress.stage] < stageRank[operation.stage]
				) {
					return state;
				}

				return {
					...state,
					operations: { ...state.operations, [progress.operationId]: progress }
				};
			}),
		reset: () => {
			generation += 1;
			readSequence += 1;
			resetEpoch += 1;
			set(initialState());
		}
	};
};

export const googleDriveStore = createGoogleDriveStore();
