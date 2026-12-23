<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { page } from '$app/stores';
	import { replaceState } from '$app/navigation';
	import { AlertCircle, CheckCircle2, Loader } from '@lucide/svelte';
	import type { ClientError } from 'graphql-request';
	import { env } from '$env/dynamic/public';
	import { authClient } from '$lib/auth/client';
	import { safeAppRedirectPath, sanitizeGoogleAuthError } from '$lib/auth/google';
	import {
		createDrivePickerToken,
		DriveBackupStatusValue,
		DrivePublishStatus,
		getDriveBackupStatus,
		getPublishArchiveSimfile,
		setDriveBackupRoot,
		setDrivePublishFolder,
		type DriveBackupStatusInfo,
		type PublishArchiveSimfile
	} from '$lib/api/driveBackup';
	import { pickDriveFile, pickDriveFolder } from '$lib/services/googlePicker';

	type ListAccountsResult = Awaited<ReturnType<typeof authClient.listAccounts>>;
	type LinkedAccount = NonNullable<ListAccountsResult['data']>[number];
	type DriveStatusValue = DriveBackupStatusValue;

	// Drive consent stays off by default in every environment. It is enabled
	// only for the authorized isolated environment after encrypted writers
	// are deployed and the one-time credential reset has been verified
	// (see docs/superpowers/hpa-1191-drive-oauth-runbook.md).
	const driveConsentEnabled = env.PUBLIC_DRIVE_BACKUP_CONSENT_ENABLED === 'true';
	const DRIVE_READONLY_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
	const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
	// Folder selection needs a Picker API key and the Cloud project number.
	const pickerApiKey = env.PUBLIC_GOOGLE_PICKER_API_KEY;
	const cloudProjectNumber = env.PUBLIC_GOOGLE_CLOUD_PROJECT_NUMBER;

	let { data } = $props();
	let { user } = $derived(data);

	let accounts = $state<LinkedAccount[]>([]);
	let isLoading = $state(true);
	let statusInfo = $state<DriveBackupStatusInfo | null>(null);
	// A denied/wrong-account callback must stay in setup/reconnect even if
	// an older grant still validates — that grant is not this callback's
	// result.
	let callbackFailed = $state(false);
	let effectiveDriveStatus = $derived<DriveStatusValue | null>(
		callbackFailed ? DriveBackupStatusValue.ReconnectRequired : (statusInfo?.status ?? null)
	);
	let googleAccount = $derived(
		accounts.find((account) => account.providerId === 'google') ?? null
	);
	let googleAccounts = $derived(accounts.filter((account) => account.providerId === 'google'));
	// Explicit user selection among owned Google rows (multi-row owners);
	// null keeps the server default (configured row, then earliest row).
	let selectedDriveAccountId = $state<string | null>(null);
	// The explicit selection wins, then the live-validated status row,
	// then the linked-accounts list — so a reconnected replacement
	// account (new row id after the configured row was deleted) never
	// leaves root selection hidden. NOTE: listAccounts entries carry both
	// `id` (the database row id the API selects by) and `accountId` (the
	// provider subject) — only `id` is a valid account selector value.
	let rootAccountId = $derived(
		selectedDriveAccountId ?? statusInfo?.googleAccountRowId ?? googleAccount?.id ?? null
	);
	let showRootForm = $derived(
		driveConsentEnabled &&
			!callbackFailed &&
			(statusInfo?.status === DriveBackupStatusValue.Ready ||
				statusInfo?.status === DriveBackupStatusValue.RootRequired ||
				statusInfo?.status === DriveBackupStatusValue.RootInvalid) &&
			Boolean(rootAccountId)
	);
	let isCheckingDrive = $state(driveConsentEnabled);
	let isConnecting = $state(false);
	let isSavingRoot = $state(false);
	let isChoosingFolder = $state(false);
	// The desktop app links here with ?authorizeArchive=<song id> to authorize
	// that one song's existing ZIP. The song is read from the owner's account.
	let authorizeSimfileId = $state<string | null>(null);
	let archiveSong = $state<PublishArchiveSimfile | null>(null);
	let archiveSongMissing = $state(false);
	let isLoadingArchiveSong = $state(false);
	let archiveSongLoadFailed = $state(false);
	let isChoosingFile = $state(false);
	let backupRootInput = $state('');
	let error = $state('');
	let message = $state('');

	const accountCallbackUrl = (path: string): string =>
		new URL(safeAppRedirectPath(path), window.location.origin).toString();

	const loadAccounts = async (): Promise<void> => {
		isLoading = true;
		try {
			const { data: accountData, error: accountError } = await authClient.listAccounts();

			if (accountError) {
				error = 'Unable to load linked account providers.';
				accounts = [];
			} else {
				accounts = accountData ?? [];
			}
		} catch (caughtError) {
			console.error('Failed to load account providers:', caughtError);
			error = 'Unable to load linked account providers.';
			accounts = [];
		} finally {
			isLoading = false;
		}
	};

	// Only this explicit Enable/Reconnect action requests the Drive scope,
	// a fresh consent prompt, and a login hint; ordinary login stays
	// identity-only. The hint is not authorization: the server re-checks the
	// existing account row by owner/provider, scope, and refresh token.
	// Verified grant state comes only from the owner-only GraphQL status
	// operation — never from callback query parameters or account-row
	// existence.
	// Monotonic status-request sequence: rapid account selections can
	// complete out of order, so only the latest request may apply its
	// response (stale responses are discarded, never dropping the
	// checking state owned by the latest request).
	let driveStatusRequestSeq = 0;

	// Pre-redirect grant fingerprint (scope + refresh presence) for the
	// hinted row, kept in sessionStorage across the OAuth round trip.
	// A callback is attributed success only when this fingerprint shows
	// the grant actually changed; otherwise the callback shows the
	// unattributed current-grant status (an identity-only link, or a
	// pre-existing grant this callback did not create).
	const DRIVE_FINGERPRINT_KEY = 'dtx-drive-consent-fingerprint';
	type DriveGrantFingerprint = {
		rowId: string;
		hasDriveReadonlyScope: boolean;
		hasRefreshToken: boolean;
		hasUsableAccessToken: boolean;
	};
	const readDriveFingerprint = (): DriveGrantFingerprint | null => {
		try {
			const raw = sessionStorage.getItem(DRIVE_FINGERPRINT_KEY);
			sessionStorage.removeItem(DRIVE_FINGERPRINT_KEY);
			if (!raw) return null;
			const parsed = JSON.parse(raw) as DriveGrantFingerprint;
			return typeof parsed.rowId === 'string' ? parsed : null;
		} catch {
			return null;
		}
	};

	const loadDriveStatus = async (afterCallback: boolean): Promise<void> => {
		if (!driveConsentEnabled) return;
		const requestSeq = ++driveStatusRequestSeq;
		const requestedAccountId = selectedDriveAccountId;
		const fingerprint = afterCallback ? readDriveFingerprint() : null;
		// Hide the previous account's status/root form while checking —
		// readiness is always re-derived for the selected account.
		statusInfo = null;
		isCheckingDrive = true;
		try {
			const info = await getDriveBackupStatus(requestedAccountId ?? undefined);
			if (requestSeq !== driveStatusRequestSeq) return;
			// Consent attribution: with an explicit selection carried
			// through the OAuth round trip as a hint, only that exact
			// row's verified status may present as this callback's
			// result. A different row's grant is never applied under the
			// selection (no false success); the server status query for
			// the hinted row is the verification. With no explicit
			// selection, show the unattributed current-grant status.
			if (
				afterCallback &&
				requestedAccountId &&
				info.googleAccountRowId !== requestedAccountId
			) {
				error =
					'Google account connected, but Drive backup access is not ready. Use Enable/Reconnect to try again.';
				return;
			}
			statusInfo = info;
			// An error signal (even alongside ?linked=google) takes
			// precedence: never present callback success or overwrite the
			// sanitized callback error. Success/error attribution requires
			// a grant change vs the pre-redirect fingerprint for the
			// hinted row; without one (identity-only link, or a grant that
			// already existed) show only the unattributed status above.
			// A reconnect of a revoked grant can leave scope/refresh-token
			// presence unchanged in the DB row while only the usable access
			// token flips — that is still this callback's grant change.
			const grantChanged =
				fingerprint !== null &&
				requestedAccountId !== null &&
				fingerprint.rowId === requestedAccountId &&
				(fingerprint.hasDriveReadonlyScope !== info.hasDriveReadonlyScope ||
					fingerprint.hasRefreshToken !== info.hasRefreshToken ||
					// ?? info: a fingerprint stored before this field existed
					// carries no baseline for it and proves no change.
					(fingerprint.hasUsableAccessToken ?? info.hasUsableAccessToken) !==
						info.hasUsableAccessToken);
			if (afterCallback && !callbackFailed && grantChanged) {
				if (
					info.status === DriveBackupStatusValue.Ready ||
					info.status === DriveBackupStatusValue.RootRequired
				) {
					message = 'Drive backup access is enabled.';
				} else {
					error =
						'Google account connected, but Drive backup access is not ready. Use Enable/Reconnect to try again.';
				}
			}
		} catch {
			if (requestSeq !== driveStatusRequestSeq) return;
			statusInfo = {
				status: DriveBackupStatusValue.Unavailable,
				hasGoogleAccount: false,
				hasDriveReadonlyScope: false,
				hasRefreshToken: false,
				hasUsableAccessToken: false,
				googleAccountRowId: null,
				backupRootFolderId: null,
				backupRootFolderName: null,
				hasDriveFileScope: false,
				publishFolderId: null,
				publishFolderName: null,
				publishStatus: DrivePublishStatus.Unavailable
			};
			if (afterCallback && !callbackFailed) {
				error =
					'Google account connected, but Drive backup access could not be verified. Use Enable/Reconnect to try again.';
			}
		} finally {
			if (requestSeq === driveStatusRequestSeq) isCheckingDrive = false;
		}
	};

	const handleDriveAccountChange = (event: Event): void => {
		const value = (event.currentTarget as HTMLSelectElement).value;
		selectedDriveAccountId = value ? value : null;
		// A failed callback belongs to the previously selected account:
		// selecting another account must not stay stuck on reconnect.
		callbackFailed = false;
		error = '';
		message = '';
		void loadDriveStatus(false);
	};

	const handleSaveBackupRoot = async (): Promise<void> => {
		const accountId = rootAccountId;
		const folderIdOrUrl = backupRootInput.trim();
		if (!accountId || !folderIdOrUrl || isSavingRoot || isChoosingFolder || isChoosingFile)
			return;
		isSavingRoot = true;
		error = '';
		message = '';
		try {
			const saved = await setDriveBackupRoot(accountId, folderIdOrUrl);
			// Apply the result only to the initiating selection: a switch
			// mid-save must never show account A's saved root (or its
			// success/error) under account B's selection.
			if (rootAccountId !== accountId) {
				void loadDriveStatus(false);
				return;
			}
			// Supersede any slow in-flight status load so its pre-save
			// response cannot overwrite the freshly saved root.
			driveStatusRequestSeq += 1;
			isCheckingDrive = false;
			statusInfo = saved;
			if (saved.status === DriveBackupStatusValue.Ready) {
				backupRootInput = '';
				message = 'Drive backup root saved.';
			} else {
				error =
					'The backup root could not be saved. Check the folder ID or URL and that it belongs to the connected Google account.';
			}
		} catch {
			if (rootAccountId === accountId) {
				error =
					'The backup root could not be saved. Check the folder ID or URL and that it belongs to the connected Google account.';
			}
		} finally {
			isSavingRoot = false;
		}
	};

	const handleChoosePublishFolder = async (): Promise<void> => {
		const accountId = rootAccountId;
		if (
			!accountId ||
			!pickerApiKey ||
			!cloudProjectNumber ||
			isChoosingFolder ||
			isSavingRoot ||
			isChoosingFile
		)
			return;
		isChoosingFolder = true;
		error = '';
		message = '';
		let folderId: string | null = null;
		try {
			// The Picker token is passed straight through, never kept.
			folderId = await pickDriveFolder({
				accessToken: await createDrivePickerToken(accountId),
				apiKey: pickerApiKey,
				appId: cloudProjectNumber
			});
			if (!folderId) return;
			const saved = await setDrivePublishFolder(accountId, folderId);
			// Same rules as a root save: ignore a result for an account
			// that is no longer selected, and supersede older status loads.
			if (rootAccountId !== accountId) {
				void loadDriveStatus(false);
				return;
			}
			driveStatusRequestSeq += 1;
			isCheckingDrive = false;
			statusInfo = saved;
			message = 'Publish folder saved.';
		} catch (caughtError) {
			if (rootAccountId !== accountId) return;
			if (folderId) {
				const rejected = (caughtError as ClientError).response?.errors?.some(
					(e) => e.extensions?.code === 'BAD_USER_INPUT'
				);
				error = rejected
					? 'The publish folder could not be saved. Choose a folder you can add files to, shared as "Anyone with the link", that is separate from the backup folder.'
					: 'The publish folder could not be saved. Please try again.';
			} else {
				error = 'Google Drive folder selection could not be opened. Please try again.';
			}
			// An expired or revoked grant shows up as Reconnect, so reload the
			// status after either kind of failure.
			void loadDriveStatus(false);
		} finally {
			isChoosingFolder = false;
		}
	};

	const loadArchiveSong = async (simfileId: string): Promise<void> => {
		isLoadingArchiveSong = true;
		archiveSongLoadFailed = false;
		try {
			archiveSong = await getPublishArchiveSimfile(simfileId);
			archiveSongMissing = archiveSong === null;
		} catch {
			archiveSong = null;
			archiveSongLoadFailed = true;
		} finally {
			isLoadingArchiveSong = false;
		}
	};

	const handleRetryArchiveSong = (): void => {
		if (authorizeSimfileId) void loadArchiveSong(authorizeSimfileId);
	};

	// Picker shows only the one bound ZIP, so the app is granted that file and no other.
	const handleAuthorizeArchive = async (): Promise<void> => {
		const accountId = rootAccountId;
		const fileId = archiveSong?.archiveFileId;
		if (
			!accountId ||
			!fileId ||
			!pickerApiKey ||
			!cloudProjectNumber ||
			isChoosingFile ||
			isChoosingFolder ||
			isSavingRoot
		)
			return;
		isChoosingFile = true;
		error = '';
		message = '';
		try {
			// The Picker token is passed straight through, never kept.
			const pickedId = await pickDriveFile({
				accessToken: await createDrivePickerToken(accountId),
				apiKey: pickerApiKey,
				appId: cloudProjectNumber,
				fileId
			});
			if (!pickedId || rootAccountId !== accountId) return;
			if (pickedId !== fileId) {
				error = 'Choose the ZIP named on this page.';
				return;
			}
			message =
				statusInfo?.publishStatus === DrivePublishStatus.Ready
					? 'ZIP authorized. Publish the song again from the desktop app.'
					: 'ZIP authorized. Choose a publish folder, then publish the song again from the desktop app.';
		} catch {
			if (rootAccountId !== accountId) return;
			error = 'Google Drive file selection could not be opened. Please try again.';
			// An expired or revoked grant shows up as Reconnect.
			void loadDriveStatus(false);
		} finally {
			isChoosingFile = false;
		}
	};

	// Identity-only linking (original behavior): no Drive scope, no consent
	// prompt, no login hint — available whenever no Google account is
	// linked, independent of the Drive consent flag. The server allowlist
	// passes identity-only requests through in both flag states.
	const handleConnectGoogle = async (): Promise<void> => {
		isConnecting = true;
		error = '';
		message = '';

		try {
			const { error: linkError } = await authClient.linkSocial({
				provider: 'google',
				callbackURL: accountCallbackUrl('/app/account?linked=google'),
				errorCallbackURL: accountCallbackUrl('/app/account')
			});

			if (linkError) {
				error = sanitizeGoogleAuthError(linkError.message);
			}
		} catch (caughtError) {
			console.error('Google account linking failed:', caughtError);
			error = sanitizeGoogleAuthError(
				caughtError instanceof Error ? caughtError.message : undefined
			);
		} finally {
			isConnecting = false;
		}
	};

	// Publishing needs both scopes from one consent.
	const requestDriveAccess = async (withPublishing: boolean): Promise<void> => {
		if (!driveConsentEnabled) return;
		isConnecting = true;
		error = '';
		message = '';

		try {
			// Fingerprint the hinted row's current grant pre-redirect so
			// the callback can tell a newly granted scope/refresh from a
			// pre-existing one. Only a verifiably-known baseline (status
			// for this exact row) is stored; otherwise no attribution.
			try {
				if (
					rootAccountId &&
					statusInfo &&
					statusInfo.googleAccountRowId === rootAccountId
				) {
					sessionStorage.setItem(
						DRIVE_FINGERPRINT_KEY,
						JSON.stringify({
							rowId: rootAccountId,
							hasDriveReadonlyScope: statusInfo.hasDriveReadonlyScope,
							hasRefreshToken: statusInfo.hasRefreshToken,
							hasUsableAccessToken: statusInfo.hasUsableAccessToken
						} satisfies DriveGrantFingerprint)
					);
				} else {
					sessionStorage.removeItem(DRIVE_FINGERPRINT_KEY);
				}
			} catch {
				// sessionStorage unavailable: callback stays unattributed.
			}
			const email = user?.email;
			const { error: linkError } = await authClient.linkSocial({
				provider: 'google',
				scopes: withPublishing
					? [DRIVE_READONLY_SCOPE, DRIVE_FILE_SCOPE]
					: [DRIVE_READONLY_SCOPE],
				additionalParams: { prompt: 'consent' },
				loginHint: typeof email === 'string' ? email : undefined,
				// Carry the selected row id as a hint through the round trip
				// so the callback can attribute success to that exact row
				// (the server status query verifies it; the hint alone
				// proves nothing).
				// The archive link (?authorizeArchive=<song id>) survives the round trip, so the
				// page opens the Picker for that song's ZIP after consent.
				callbackURL: accountCallbackUrl(
					(rootAccountId
						? `/app/account?linked=google&driveAccountId=${encodeURIComponent(rootAccountId)}`
						: '/app/account?linked=google') +
						(authorizeSimfileId ? `&authorizeArchive=${authorizeSimfileId}` : '')
				),
				errorCallbackURL: accountCallbackUrl('/app/account')
			});

			if (linkError) {
				error = sanitizeGoogleAuthError(linkError.message);
			}
		} catch (caughtError) {
			console.error('Google account linking failed:', caughtError);
			error = sanitizeGoogleAuthError(
				caughtError instanceof Error ? caughtError.message : undefined
			);
		} finally {
			isConnecting = false;
		}
	};

	// Reconnecting keeps publishing once it has been enabled. Only a loaded
	// status that is not Unavailable and shows no drive.file and no
	// destination may request readonly alone. An unknown status (not loaded,
	// or the status request failed) requests both scopes, because a
	// readonly-only consent would replace a stored drive.file grant.
	const handleEnableDriveBackup = (): Promise<void> => {
		const knownBackupOnly =
			statusInfo !== null &&
			statusInfo.status !== DriveBackupStatusValue.Unavailable &&
			!statusInfo.hasDriveFileScope &&
			!statusInfo.publishFolderId;
		return requestDriveAccess(!knownBackupOnly);
	};

	const handleEnablePublishing = (): Promise<void> => requestDriveAccess(true);

	onMount(() => {
		let active = true;
		const params = $page.url.searchParams;
		const afterCallback = params.get('linked') === 'google';
		// Detect each error parameter independently: an empty
		// error_description must not mask a present error/error_code
		// (and vice versa) via nullish coalescing.
		const hasCallbackError =
			params.has('error') || params.has('error_description') || params.has('error_code');
		const callbackError =
			params.get('error_description') || params.get('error') || params.get('error_code');
		if (hasCallbackError) {
			callbackFailed = true;
			error = sanitizeGoogleAuthError(callbackError);
		}

		// Restore the selected-row hint carried through the consent round
		// trip: the status query below targets exactly that owned row.
		const hintedAccountId = params.get('driveAccountId');
		if (hintedAccountId) {
			selectedDriveAccountId = hintedAccountId;
		}

		// Only a numeric song ID is taken; the file ID is read from that owned song.
		const archiveParam = params.get('authorizeArchive');
		if (driveConsentEnabled && archiveParam && /^\d+$/.test(archiveParam)) {
			authorizeSimfileId = archiveParam;
			void loadArchiveSong(archiveParam);
		}

		if (
			params.has('linked') ||
			params.has('driveAccountId') ||
			params.has('error') ||
			params.has('error_description') ||
			params.has('error_code')
		) {
			const cleanUrl = new URL($page.url);
			cleanUrl.searchParams.delete('linked');
			cleanUrl.searchParams.delete('driveAccountId');
			cleanUrl.searchParams.delete('error');
			cleanUrl.searchParams.delete('error_description');
			cleanUrl.searchParams.delete('error_code');
			// cleanUrl is a fully-resolved URL object; resolve() would
			// double-prefix a configured base path. Deferred past the
			// hydration flush: calling replaceState synchronously in
			// onMount rerenders mid-mount and crashes ($set on
			// undefined), leaving providers stuck loading. Same fix as
			// the login page.
			void tick().then(() => {
				// eslint-disable-next-line svelte/no-navigation-without-resolve
				if (active) replaceState(cleanUrl, {});
			});
		}

		// Identity-only callback while the Drive gate is off: restore the
		// original connected message (status-driven messages apply only
		// when the gate is on).
		if (afterCallback && !hasCallbackError && !driveConsentEnabled) {
			message = 'Google account connected.';
		}

		loadAccounts();
		void loadDriveStatus(afterCallback);
		return () => {
			active = false;
		};
	});
</script>

<section class="container mx-auto max-w-3xl p-6 text-white">
	<h1 class="mb-6 text-3xl font-bold">Account</h1>

	{#if message}
		<div
			class="mb-4 rounded-lg border border-emerald-400/30 bg-emerald-950/30 p-4 text-emerald-100"
			role="status"
		>
			<div class="flex items-center gap-2">
				<CheckCircle2 size={18} />
				<p>{message}</p>
			</div>
		</div>
	{/if}

	{#if error}
		<div
			class="mb-4 rounded-lg border border-red-400/30 bg-red-950/30 p-4 text-red-100"
			role="alert"
		>
			<div class="flex items-center gap-2">
				<AlertCircle size={18} />
				<p>{error}</p>
			</div>
		</div>
	{/if}

	<div class="rounded-lg border border-purple-500/20 bg-slate-950/60 p-6">
		<div class="mb-6">
			<h2 class="mb-2 text-xl font-semibold">Profile</h2>
			<p class="text-sm text-slate-400">Primary account email</p>
			<p class="mt-1 text-slate-100">{user?.email ?? 'Unknown email'}</p>
		</div>

		<div>
			<h2 class="mb-4 text-xl font-semibold">Connected providers</h2>

			{#if isLoading}
				<div class="flex items-center gap-3 text-slate-300">
					<Loader size={18} class="animate-spin" />
					<span>Loading providers...</span>
				</div>
			{:else}
				<div class="rounded-md border border-slate-700 bg-slate-900/80 p-4">
					<div class="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
						<div>
							<p class="font-medium">Google</p>
							{#if !driveConsentEnabled}
								<p class="text-sm text-slate-400">
									{googleAccount
										? 'Google is connected'
										: 'Google is not connected'}
								</p>
								<p class="mt-1 text-sm text-slate-400">
									Drive backup access is not enabled in this environment.
								</p>
							{:else if isCheckingDrive}
								<p class="text-sm text-slate-300">
									Checking Drive backup access...
								</p>
							{:else if effectiveDriveStatus === DriveBackupStatusValue.Ready}
								<p class="text-sm text-emerald-300">
									Drive backup access is enabled
								</p>
								<p class="mt-1 text-sm text-slate-400">
									Backup root: {statusInfo?.backupRootFolderName ??
										statusInfo?.backupRootFolderId}
								</p>
							{:else if effectiveDriveStatus === DriveBackupStatusValue.RootRequired}
								<p class="text-sm text-emerald-300">
									Google Drive access is enabled — choose your backup root folder
								</p>
							{:else if effectiveDriveStatus === DriveBackupStatusValue.RootInvalid}
								<p class="text-sm text-amber-300">
									Your backup root folder is no longer available. Choose a new
									backup root folder.
								</p>
							{:else if effectiveDriveStatus === DriveBackupStatusValue.ReconnectRequired}
								<p class="text-sm text-amber-300">
									Google is connected, but Drive backup access needs reconnect
								</p>
							{:else if effectiveDriveStatus === DriveBackupStatusValue.Unavailable}
								<p class="text-sm text-slate-300">
									Drive backup status is unavailable. Please try again.
								</p>
							{:else}
								<p class="text-sm text-slate-400">Google is not connected</p>
							{/if}

							{#if driveConsentEnabled && googleAccounts.length > 1}
								<div class="mt-4">
									<label
										for="drive-account-select"
										class="text-sm text-slate-300"
									>
										Google account for Drive backup
									</label>
									<select
										id="drive-account-select"
										value={selectedDriveAccountId ?? ''}
										onchange={handleDriveAccountChange}
										class="mt-1 w-full rounded-md border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100 focus:ring-2 focus:ring-cyan-400 focus:outline-none sm:w-auto"
									>
										<option value="">Default Google account</option>
										{#each googleAccounts as account (account.id)}
											<option value={account.id}>
												Google …{account.id.slice(-4)}
											</option>
										{/each}
									</select>
								</div>
							{/if}

							{#if showRootForm}
								<form
									class="mt-4 flex flex-col gap-2 sm:flex-row sm:items-end"
									onsubmit={(event) => {
										event.preventDefault();
										void handleSaveBackupRoot();
									}}
								>
									<div class="flex-1">
										<label
											for="backup-root-input"
											class="text-sm text-slate-300"
										>
											Backup root folder ID or URL
										</label>
										<input
											id="backup-root-input"
											type="text"
											bind:value={backupRootInput}
											placeholder="https://drive.google.com/drive/folders/…"
											class="mt-1 w-full rounded-md border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100 focus:ring-2 focus:ring-cyan-400 focus:outline-none"
										/>
									</div>
									<button
										type="submit"
										disabled={isSavingRoot ||
											isChoosingFolder ||
											isChoosingFile ||
											backupRootInput.trim().length === 0}
										class="connect-google-btn"
									>
										{isSavingRoot ? 'Saving...' : 'Save backup root'}
									</button>
								</form>
							{/if}
						</div>

						{#if !googleAccount}
							<button
								type="button"
								onclick={handleConnectGoogle}
								disabled={isConnecting}
								class="connect-google-btn"
							>
								{isConnecting ? 'Connecting...' : 'Connect Google'}
							</button>
						{/if}
						{#if driveConsentEnabled}
							<button
								type="button"
								onclick={handleEnableDriveBackup}
								disabled={isConnecting || isCheckingDrive}
								class="connect-google-btn"
							>
								{isConnecting
									? 'Connecting...'
									: googleAccount
										? 'Reconnect Drive backup access'
										: 'Enable Drive backup access'}
							</button>
						{/if}
					</div>
				</div>
			{/if}
		</div>

		{#if driveConsentEnabled && !callbackFailed && statusInfo}
			<div class="mt-6">
				<h2 class="mb-4 text-xl font-semibold">Archive publishing</h2>
				<div class="rounded-md border border-slate-700 bg-slate-900/80 p-4">
					{#if statusInfo.publishStatus === DrivePublishStatus.SetupRequired}
						<p class="text-sm text-slate-400">Set up Drive backup first.</p>
					{:else if statusInfo.publishStatus === DrivePublishStatus.PermissionRequired}
						<p class="mb-3 text-sm text-amber-300">
							Publishing permission needed to upload song ZIPs to your Drive.
						</p>
						<button
							type="button"
							onclick={handleEnablePublishing}
							disabled={isConnecting}
							class="connect-google-btn"
						>
							Enable publishing
						</button>
					{:else if statusInfo.publishStatus === DrivePublishStatus.ReconnectRequired}
						<p class="mb-3 text-sm text-amber-300">
							Reconnect Google Drive to publish archives.
						</p>
						<button
							type="button"
							onclick={handleEnablePublishing}
							disabled={isConnecting}
							class="connect-google-btn"
						>
							Reconnect publishing access
						</button>
					{:else if statusInfo.publishStatus === DrivePublishStatus.FolderRequired || statusInfo.publishStatus === DrivePublishStatus.FolderInvalid || statusInfo.publishStatus === DrivePublishStatus.Ready}
						{#if statusInfo.publishStatus === DrivePublishStatus.Ready}
							<p class="text-sm text-emerald-300">
								Publish folder: {statusInfo.publishFolderName ??
									statusInfo.publishFolderId}
							</p>
						{:else if statusInfo.publishStatus === DrivePublishStatus.FolderInvalid}
							<p class="text-sm text-amber-300">
								Your publish folder can no longer be used. Choose another folder.
							</p>
						{:else}
							<p class="text-sm text-slate-300">
								Choose the public Drive folder for published song ZIPs.
							</p>
						{/if}
						<p class="mt-1 mb-3 text-sm text-slate-400">
							It must be shared as "Anyone with the link" and separate from your
							backup folder.
						</p>
						{#if pickerApiKey && cloudProjectNumber}
							<button
								type="button"
								onclick={handleChoosePublishFolder}
								disabled={isChoosingFolder || isSavingRoot || isChoosingFile}
								class="connect-google-btn"
							>
								{statusInfo.publishStatus === DrivePublishStatus.Ready
									? 'Change folder'
									: 'Choose folder'}
							</button>
						{:else}
							<p class="text-sm text-slate-400">
								Folder selection is not available in this environment.
							</p>
						{/if}
						{#if authorizeSimfileId}
							<div class="mt-4 border-t border-slate-700 pt-4">
								<h3 class="mb-2 font-semibold">Authorize a song's ZIP</h3>
								{#if isLoadingArchiveSong}
									<p class="text-sm text-slate-300">Loading song…</p>
								{:else if archiveSongLoadFailed}
									<p class="mb-3 text-sm text-amber-300">
										Could not load this song. Please try again.
									</p>
									<button
										type="button"
										onclick={handleRetryArchiveSong}
										class="connect-google-btn"
									>
										Try again
									</button>
								{:else if archiveSongMissing}
									<p class="text-sm text-amber-300">
										This song was not found in your account.
									</p>
								{:else if archiveSong?.archiveFileId}
									<p class="mb-3 text-sm text-slate-300">
										Choose the existing ZIP of {archiveSong.title ||
											'this song'} so publishing can update it. Picker shows only
										that file.
									</p>
									{#if pickerApiKey && cloudProjectNumber}
										<button
											type="button"
											onclick={handleAuthorizeArchive}
											disabled={isChoosingFile ||
												isChoosingFolder ||
												isSavingRoot}
											class="connect-google-btn"
										>
											Choose ZIP
										</button>
									{:else}
										<p class="text-sm text-slate-400">
											File selection is not available in this environment.
										</p>
									{/if}
								{:else if archiveSong}
									<p class="text-sm text-slate-400">
										This song has no linked ZIP to authorize.
									</p>
								{/if}
							</div>
						{/if}
					{:else}
						<p class="text-sm text-slate-300">
							Publishing status is unavailable. Please try again.
						</p>
					{/if}
				</div>
			</div>
		{/if}
	</div>
</section>

<style>
	@reference 'tailwindcss';

	.connect-google-btn {
		@apply rounded-md bg-cyan-600 px-4 py-2 font-medium text-white hover:bg-cyan-500 focus:ring-2 focus:ring-cyan-300 focus:ring-offset-2 focus:ring-offset-slate-950 focus:outline-none disabled:opacity-50;
	}
</style>
