<script lang="ts">
	import { onMount } from 'svelte';
	import { _ } from 'svelte-i18n';
	import { googleDriveService } from '../services/googleDriveService';
	import { googleDriveStore } from '../stores/googleDriveStore';
	import { authStore } from '../stores/authStore';
	import { desktopHost } from '../services/desktopHost';
	import { workspaceService } from '../services/workspaceService';
	import type { DriveBackupStatusInfo } from '$lib/lib/generated/native-api-contracts';

	let busy = $state(false);
	let backupStatus = $state<DriveBackupStatusInfo | null>(null);
	let backupBusy = $state(false);
	// Monotonic refresh sequence + initiating owner: an out-of-order or
	// account-switched response must never overwrite newer state.
	let backupStatusSeq = 0;
	let lastStatusOwnerId = $authStore.user?.id ? String($authStore.user.id) : '';
	// Set while the browser setup flow is open; consumed once, on return.
	let awaitingSetupReturn = false;

	$effect(() => {
		const userId = $authStore.user?.id ? String($authStore.user.id) : '';
		if (userId === lastStatusOwnerId) return;
		lastStatusOwnerId = userId;
		backupStatusSeq += 1;
		backupStatus = null;
	});

	const refreshBackupStatus = async (): Promise<DriveBackupStatusInfo | null> => {
		const seq = ++backupStatusSeq;
		const ownerId = $authStore.user?.id ? String($authStore.user.id) : '';
		const stillCurrent = (): boolean =>
			seq === backupStatusSeq &&
			($authStore.user?.id ? String($authStore.user.id) : '') === ownerId;
		try {
			const status = await desktopHost.getDriveBackupStatus();
			if (!stillCurrent()) return null;
			backupStatus = status;
			return status;
		} catch (error) {
			if (!stillCurrent()) return null;
			console.warn('Drive backup status unavailable:', error);
			backupStatus = null;
			return null;
		}
	};

	// Returning from setup with READY may unlock library discovery for the
	// already-loaded tree.
	const refreshOnSetupReturn = async (): Promise<void> => {
		const status = await refreshBackupStatus();
		if (status?.status === 'READY') workspaceService.refreshDriveLinks();
	};

	const openBackupSettings = async (): Promise<void> => {
		if (backupBusy) return;
		backupBusy = true;
		awaitingSetupReturn = true;
		try {
			await desktopHost.openAccountDriveSettings();
			// open_url resolves on launch, not setup completion: leave
			// awaitingSetupReturn set until the focus listener consumes it.
		} catch (error) {
			awaitingSetupReturn = false;
			console.warn('Failed to open Drive backup settings:', error);
		} finally {
			backupBusy = false;
		}
	};

	const backupStatusKey = (): string => {
		switch (backupStatus?.status) {
			case 'READY':
				return 'googleDrive.backup.statusReady';
			case 'RECONNECT_REQUIRED':
				return 'googleDrive.backup.statusReconnect';
			case 'ROOT_REQUIRED':
				return 'googleDrive.backup.statusRootRequired';
			case 'ROOT_INVALID':
				return 'googleDrive.backup.statusRootInvalid';
			case 'UNAVAILABLE':
				return 'googleDrive.backup.statusUnavailable';
			default:
				return 'googleDrive.backup.statusSetupRequired';
		}
	};

	const run = async (action: () => Promise<unknown>) => {
		if (busy) return;
		busy = true;
		try {
			await action();
		} finally {
			busy = false;
		}
	};

	const errorMessageKey = (error: string): string => `googleDrive.connectionError.${error}`;

	onMount(() => {
		if ($authStore.isAuthenticated) {
			void googleDriveService.refreshConnection();
			void refreshBackupStatus();
		}
		// Returning from the web setup browser flow refreshes the status
		// (only when setup was actually opened, and only once).
		const onFocus = () => {
			if (!awaitingSetupReturn || !$authStore.isAuthenticated) return;
			awaitingSetupReturn = false;
			void refreshOnSetupReturn();
		};
		window.addEventListener('focus', onFocus);
		return () => window.removeEventListener('focus', onFocus);
	});
</script>

{#if $authStore.isAuthenticated}
	<section
		class="border-hairline mt-6 space-y-3 border-t pt-6"
		aria-labelledby="google-drive-title"
	>
		<h4 id="google-drive-title" class="text-base-text text-sm font-medium">
			{$_('googleDrive.title')}
		</h4>

		{#if $googleDriveStore.connection?.connected}
			<p class="text-green text-sm">{$_('googleDrive.connected')}</p>
			{#if $googleDriveStore.connection.folder}
				<p class="text-dim text-sm">
					{$_('googleDrive.folder', {
						values: { name: $googleDriveStore.connection.folder.name }
					})}
				</p>
			{/if}
		{:else}
			<p class="text-dim text-sm">{$_('googleDrive.disconnected')}</p>
		{/if}

		<div aria-live="polite" class="space-y-1">
			{#if $googleDriveStore.error && $googleDriveStore.error !== $googleDriveStore.partialDisconnectError}
				<p class="text-yellow text-sm">{$_(errorMessageKey($googleDriveStore.error))}</p>
			{/if}
			{#if $googleDriveStore.partialDisconnectError}
				<p class="text-yellow text-sm">
					{$_(errorMessageKey($googleDriveStore.partialDisconnectError))}
				</p>
			{/if}
			{#if $googleDriveStore.connection?.requiresReconnect}
				<p class="text-yellow text-sm">{$_('googleDrive.warning.reconnect')}</p>
			{/if}
			{#if $googleDriveStore.connection?.credentialStoreUnavailable}
				<p class="text-yellow text-sm">{$_('googleDrive.warning.credentialStore')}</p>
			{/if}
			{#if $googleDriveStore.connection?.requiresPublicSharing}
				<p class="text-yellow text-sm">{$_('googleDrive.warning.privateSharing')}</p>
			{/if}
			{#if $googleDriveStore.connection?.sharingCheckUnavailable}
				<p class="text-yellow text-sm">{$_('googleDrive.warning.sharingCheck')}</p>
			{/if}
			{#if $googleDriveStore.connection?.connected && $googleDriveStore.publicDownloadVerified}
				<p class="text-green text-sm">{$_('googleDrive.verifiedPublic')}</p>
			{/if}
			{#if $googleDriveStore.connection?.connected && !$googleDriveStore.connection.credentialStoreUnavailable}
				<p class="text-dim text-sm">{$_('googleDrive.warning.existingFileAccess')}</p>
				<p class="text-dim text-sm">{$_('googleDrive.folderConsent')}</p>
			{/if}
			{#if $googleDriveStore.revocationUnconfirmed}
				<p class="text-yellow text-sm">{$_('googleDrive.revocationUnconfirmed')}</p>
			{/if}
		</div>

		<div class="border-hairline space-y-2 border-t pt-4" aria-live="polite">
			<h5 class="text-base-text text-sm font-medium">{$_('googleDrive.backup.title')}</h5>
			<p class="text-dim text-sm">{$_(backupStatusKey())}</p>
			{#if backupStatus?.status === 'READY' && backupStatus.backupRootFolderName}
				<p class="text-dim text-sm">
					{$_('googleDrive.backup.rootFolder', {
						values: { name: backupStatus.backupRootFolderName }
					})}
				</p>
			{/if}
			<p class="text-dim text-sm">{$_('googleDrive.backup.pendingSync')}</p>
			<p class="text-dim text-sm">{$_('googleDrive.backup.separateFromPublished')}</p>
			<button
				class="bg-magenta rounded-lg px-3 py-2 text-sm disabled:opacity-50"
				onclick={openBackupSettings}
				disabled={backupBusy}
			>
				{backupBusy
					? $_('googleDrive.backup.working')
					: $_('googleDrive.backup.openSettings')}
			</button>
		</div>

		<div class="flex flex-wrap gap-2">
			{#if $googleDriveStore.connection?.credentialStoreUnavailable}
				<button
					class="bg-magenta rounded-lg px-3 py-2 text-sm disabled:opacity-50"
					onclick={() => run(googleDriveService.refreshConnection)}
					disabled={busy}
				>
					{$_('googleDrive.action.refresh')}
				</button>
			{:else if !$googleDriveStore.connection?.connected || $googleDriveStore.connection?.requiresReconnect}
				<button
					class="bg-magenta rounded-lg px-3 py-2 text-sm disabled:opacity-50"
					onclick={() => run(googleDriveService.connectAndChooseFolder)}
					disabled={busy}
				>
					{busy ? $_('googleDrive.connecting') : $_('googleDrive.connect')}
				</button>
			{:else}
				<button
					class="border-hairline rounded-lg border px-3 py-2 text-sm disabled:opacity-50"
					onclick={() => run(googleDriveService.changeFolder)}
					disabled={busy}
				>
					{$_('googleDrive.changeFolder')}
				</button>
				<button
					class="border-hairline rounded-lg border px-3 py-2 text-sm disabled:opacity-50"
					onclick={() => run(googleDriveService.recheckSharing)}
					disabled={busy}
				>
					{$_('googleDrive.recheckSharing')}
				</button>
				<button
					class="text-dim rounded-lg px-3 py-2 text-sm disabled:opacity-50"
					onclick={() => run(googleDriveService.disconnect)}
					disabled={busy}
				>
					{$_('googleDrive.disconnect')}
				</button>
			{/if}
			{#if $googleDriveStore.partialDisconnectError && (!$googleDriveStore.connection?.connected || $googleDriveStore.connection?.requiresReconnect)}
				<!-- A partial local-cleanup failure keeps a retryable warning:
				     the Disconnect action retries the native cleanup even
				     though the connection summary already reads disconnected. -->
				<button
					class="text-dim rounded-lg px-3 py-2 text-sm disabled:opacity-50"
					onclick={() => run(googleDriveService.disconnect)}
					disabled={busy}
				>
					{$_('googleDrive.disconnect')}
				</button>
			{/if}
		</div>
	</section>
{/if}
