import { authStore, type User } from '../stores/authStore';
import {
	storeSessionData,
	getStoredSessionData,
	clearStoredSessionData,
	validateSession,
	type SessionValidationStatus
} from './sessionStorage';
import type { DesktopAuthSession, DesktopAuthUser } from '$lib/lib/generated/native-api-contracts';
import { simFileService } from './simFileService';
import { simFileStore } from '../stores/simFileStore';
import { workspaceStore, type WorkspaceState, type TreeNode } from '../stores/workspaceStore';
import { desktopHost, type DeviceAuthorizationPoll } from './desktopHost';
import { googleDriveService } from './googleDriveService';
import { googleDriveStore } from '../stores/googleDriveStore';
import { linkingService } from './linkingService';

const toRendererUser = (user: DesktopAuthUser): User => ({
	id: user.id,
	email: user.email || '',
	name: user.name || user.email || 'User'
});

const isDesktopAuthUser = (value: unknown): value is DesktopAuthUser => {
	if (!value || typeof value !== 'object') return false;
	const user = value as Partial<DesktopAuthUser>;
	return typeof user.id === 'string' && user.id.trim().length > 0;
};

const isDesktopAuthSession = (value: unknown): value is DesktopAuthSession => {
	if (!value || typeof value !== 'object') return false;
	const session = value as Partial<DesktopAuthSession>;
	return (
		typeof session.sessionToken === 'string' &&
		session.sessionToken.trim().length > 0 &&
		isDesktopAuthUser(session.user)
	);
};

const delay = async (milliseconds: number): Promise<void> => {
	if (milliseconds <= 0) return;
	await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
};

const manualAuthorizationMessage = (verificationUri: string, userCode: string): string =>
	`Open ${verificationUri} and enter code ${userCode} to finish signing in.`;

/**
 * Clears in-memory local-cloud file linkages while preserving workspace
 * structure. Durable native song_links preferences and the disposable v2
 * candidate cache intentionally survive logout: v2 ids are re-validated
 * as one-time candidates on the next discovery, and native preferences
 * are owner/root scoped so another account can never read them.
 */
const clearCloudLinkages = (): void => {
	workspaceStore.clearDriveCandidates();
	// Restore offers were owner-validated under the signed-out account:
	// never leave them confirmable (and writing) under the next account.
	// Supersede the offer identity too, so a confirmation in flight cannot
	// apply its state after logout.
	linkingService.invalidateRestoreOfferSet();
	workspaceStore.setDriveRestoreCandidates([]);

	let currentState: WorkspaceState | null = null;
	const unsubscribe = workspaceStore.subscribe((state) => {
		currentState = state;
	});
	unsubscribe();

	if (currentState?.treeStructure?.length > 0) {
		const clearLinkagesFromNodes = (nodes: TreeNode[]): TreeNode[] =>
			nodes.map((node) => ({
				...node,
				linkedSimFileId: null,
				linkedSimFile: null,
				children: node.children ? clearLinkagesFromNodes(node.children) : []
			}));

		workspaceStore.setTreeStructure(clearLinkagesFromNodes(currentState.treeStructure));
	}

	// The selected song may stay mounted across logout, but its cloud
	// identity must not: clear the linked id/model so no previous owner's
	// data can be displayed (or keyed) under the next account.
	if (
		currentState?.selectedSong &&
		(currentState.selectedSong.linkedSimFileId || currentState.selectedSong.linkedSimFile)
	) {
		workspaceStore.selectSong({
			...currentState.selectedSong,
			linkedSimFileId: null,
			linkedSimFile: null
		});
	}
};

let authFlowGeneration = 0;
// True while a logout is settling. The destructive native logoutSession()
// cancels any active device attempt and clears the installed session, and a
// renderer generation check cannot retract it once dispatched — so logins are
// refused until the native logout finishes.
let isLoggingOut = false;

const handleTerminalPoll = (poll: DeviceAuthorizationPoll): boolean => {
	switch (poll.status) {
		case 'denied':
			authStore.setError('Authentication was denied.');
			return true;
		case 'expired':
			authStore.setError('The authentication code expired.');
			return true;
		case 'invalidGrant':
			authStore.setError('The authentication code is no longer valid.');
			return true;
		default:
			return false;
	}
};

export const authService = {
	login: async (): Promise<void> => {
		// Refuse before bumping the generation: a refused login must not
		// invalidate the in-flight logout's checks, and its device attempt must
		// not be created just so the pending native logout can clobber it.
		if (isLoggingOut) return;
		const generation = ++authFlowGeneration;
		authStore.startLogin();
		authStore.setLoading(true);

		try {
			const attempt = await desktopHost.beginDeviceAuthorization();
			if (generation !== authFlowGeneration) return;
			authStore.setDeviceAuthorization({
				verificationUri: attempt.verificationUri,
				userCode: attempt.userCode
			});

			try {
				await desktopHost.openExternalUrl(attempt.verificationUriComplete);
			} catch (error) {
				console.error('Failed to open device authorization URL:', error);
				// Ignore rejection results from superseded generations so they
				// cannot overwrite newer login state.
				if (generation !== authFlowGeneration) return;
				authStore.setError(
					manualAuthorizationMessage(attempt.verificationUri, attempt.userCode)
				);
				// Keep the device-code surface open while polling so the user can
				// cancel the pending flow after switching to the manual URL.
			}

			while (generation === authFlowGeneration) {
				const poll = await desktopHost.pollDeviceAuthorization();
				if (generation !== authFlowGeneration) return;

				if (poll.status === 'pending') {
					await delay(poll.retryAfterMs);
					continue;
				}

				if (poll.status === 'approved') {
					if (!isDesktopAuthSession(poll.session)) {
						throw new Error('Native device authorization returned an invalid session');
					}
					storeSessionData(poll.session);
					googleDriveStore.reset();
					authStore.setUser(toRendererUser(poll.session.user));
					void googleDriveService.refreshConnection();
					return;
				}

				if (handleTerminalPoll(poll)) return;
			}
		} catch (error) {
			if (generation === authFlowGeneration) {
				console.error('Authentication failed:', error);
				authStore.setError(
					error instanceof Error && error.message.trim()
						? `Authentication failed: ${error.message}`
						: 'Authentication failed'
				);
			}
		} finally {
			if (generation === authFlowGeneration) authStore.setLoading(false);
		}
	},

	cancelLogin: async (): Promise<void> => {
		const generation = ++authFlowGeneration;
		// Claim the loading surface before any native await so a retry cannot
		// start while cleanup is in flight. Without this, a terminal auth
		// result leaves isLoading=false with the modal visible, so "Try again"
		// stays clickable and a new login can begin during logoutSession() —
		// the in-flight native logout would then clobber its device attempt.
		authStore.setLoading(true);
		try {
			await desktopHost.cancelDeviceAuthorization();
		} catch (error) {
			console.error('Failed to cancel authentication:', error);
		}
		// A newer login or cancel has taken over while we were awaiting the
		// native cancel. Bail before logging out its just-installed session or
		// closing/resetting its login surface.
		if (generation !== authFlowGeneration) return;
		// A poll that won the race installs the native session before the
		// cancel command observes it (cancel only bumps the device-attempt
		// generation). Sign-in is only reachable while signed out, so a
		// follow-up logout clears that orphaned session.
		try {
			await desktopHost.logoutSession();
		} catch (error) {
			console.error('Failed to clear canceled session:', error);
		}
		if (generation !== authFlowGeneration) return;
		authStore.closeLogin();
		authStore.setLoading(false);
		authStore.setError('Sign-in canceled.');
	},

	restoreSession: async (): Promise<boolean> => {
		try {
			const session = getStoredSessionData();
			if (!session || !isDesktopAuthSession(session)) {
				if (session) clearStoredSessionData();
				return false;
			}

			const status: SessionValidationStatus = await validateSession();
			if (status === 'not-configured') {
				authStore.setError('Authentication is not configured on this build.');
				return false;
			}
			if (status === 'retry-later') {
				// Verification did not complete; keep the stored session so a
				// later retry can restore it instead of signing the user out.
				return false;
			}
			if (status !== 'valid') {
				clearStoredSessionData();
				return false;
			}

			authStore.setUser(toRendererUser(session.user));
			void googleDriveService.refreshConnection();
			return true;
		} catch (error) {
			console.error('Failed to restore session:', error);
			return false;
		}
	},

	logout: async (): Promise<void> => {
		const generation = ++authFlowGeneration;
		// Claim the auth surface for the whole logout. authStore.logout() below
		// flips the renderer to signed out, which re-enables the toolbar Login
		// button and command palette, but the destructive native logoutSession()
		// is still pending and would cancel a newer login's device attempt. The
		// renderer generation check cannot retract an already-dispatched native
		// call, so new logins are blocked until the native logout settles.
		isLoggingOut = true;
		authStore.setLoading(true);
		try {
			authStore.logout();
			googleDriveStore.reset();
			// Renderer state is invalidated before any native/network await. A
			// delayed native revoke must not leave credentials or cloud-owned
			// linkages visible while logout is in flight.
			clearStoredSessionData();
			simFileService.invalidateInFlightFetches();
			simFileService.clearCache();
			simFileStore.reset();
			clearCloudLinkages();
			try {
				await desktopHost.cancelDeviceAuthorization();
			} catch (error) {
				console.error('Failed to cancel authentication during logout:', error);
			}
			// A newer cancel or logout started while the native cancel was in
			// flight. Bail before logoutSession() so it cannot clear the session
			// the newer flow just installed.
			if (generation !== authFlowGeneration) return;
			try {
				await desktopHost.logoutSession();
			} catch (error) {
				console.error('Failed to logout:', error);
			}
		} finally {
			// Only release the surface when no newer auth flow has claimed it;
			// an overlapping logout still owns the surface and releases it when
			// its own native logout settles.
			if (generation === authFlowGeneration) {
				isLoggingOut = false;
				authStore.setLoading(false);
			}
		}
	}
};
