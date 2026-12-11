<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/stores';
	import { replaceState } from '$app/navigation';
	import { AlertCircle, CheckCircle2, Loader } from '@lucide/svelte';
	import { env } from '$env/dynamic/public';
	import { authClient } from '$lib/auth/client';
	import { safeAppRedirectPath, sanitizeGoogleAuthError } from '$lib/auth/google';

	type ListAccountsResult = Awaited<ReturnType<typeof authClient.listAccounts>>;
	type LinkedAccount = NonNullable<ListAccountsResult['data']>[number];
	type DriveGrantStatus = 'ready' | 'setup-required' | 'reconnect-required' | 'unavailable';

	// Drive consent stays off by default in every environment. It is enabled
	// only for the authorized isolated environment after encrypted writers
	// are deployed and the one-time credential reset has been verified
	// (see docs/superpowers/hpa-1191-drive-oauth-runbook.md).
	const driveConsentEnabled = env.PUBLIC_DRIVE_BACKUP_CONSENT_ENABLED === 'true';

	let { data } = $props();
	let { user } = $derived(data);

	let accounts = $state<LinkedAccount[]>([]);
	let isLoading = $state(true);
	let driveStatus = $state<DriveGrantStatus | null>(null);
	// A denied/wrong-account callback must stay in setup/reconnect even if
	// an older grant still probes ready — that grant is not this callback's
	// result.
	let callbackFailed = $state(false);
	let effectiveDriveStatus = $derived(callbackFailed ? 'reconnect-required' : driveStatus);
	let isCheckingDrive = $state(driveConsentEnabled);
	let isConnecting = $state(false);
	let error = $state('');
	let message = $state('');

	let googleAccount = $derived(
		accounts.find((account) => account.providerId === 'google') ?? null
	);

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
	// Verified grant state comes only from the owner-only server probe —
	// never from callback query parameters or account-row existence.
	const loadDriveStatus = async (afterCallback: boolean): Promise<void> => {
		if (!driveConsentEnabled) return;
		isCheckingDrive = true;
		try {
			const apiBase = (env.PUBLIC_DTX_API_URL ?? '').replace(/\/$/, '');
			const response = await fetch(`${apiBase}/drive-backup/probe`, {
				credentials: 'include'
			});
			if (!response.ok) throw new Error(`probe failed: ${response.status}`);
			const probe = (await response.json()) as { status: DriveGrantStatus };
			driveStatus = probe.status;
			// An error signal (even alongside ?linked=google) takes
			// precedence: never present callback success or overwrite the
			// sanitized callback error.
			if (afterCallback && !callbackFailed) {
				if (probe.status === 'ready') {
					message = 'Drive backup access is enabled.';
				} else {
					error =
						'Google account connected, but Drive backup access is not ready. Use Enable/Reconnect to try again.';
				}
			}
		} catch {
			driveStatus = 'unavailable';
			if (afterCallback && !callbackFailed) {
				error =
					'Google account connected, but Drive backup access could not be verified. Use Enable/Reconnect to try again.';
			}
		} finally {
			isCheckingDrive = false;
		}
	};

	const handleConnectGoogle = async (): Promise<void> => {
		if (!driveConsentEnabled) return;
		isConnecting = true;
		error = '';
		message = '';

		try {
			const email = user?.email;
			const { error: linkError } = await authClient.linkSocial({
				provider: 'google',
				scopes: ['https://www.googleapis.com/auth/drive.readonly'],
				additionalParams: { prompt: 'consent' },
				loginHint: typeof email === 'string' ? email : undefined,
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

	onMount(() => {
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

		if (
			params.has('linked') ||
			params.has('error') ||
			params.has('error_description') ||
			params.has('error_code')
		) {
			const cleanUrl = new URL($page.url);
			cleanUrl.searchParams.delete('linked');
			cleanUrl.searchParams.delete('error');
			cleanUrl.searchParams.delete('error_description');
			cleanUrl.searchParams.delete('error_code');
			// cleanUrl is a fully-resolved URL object; resolve() would
			// double-prefix a configured base path.
			// eslint-disable-next-line svelte/no-navigation-without-resolve
			replaceState(cleanUrl, {});
		}

		loadAccounts();
		void loadDriveStatus(afterCallback);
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
									Drive backup access is not enabled in this environment.
								</p>
							{:else if isCheckingDrive}
								<p class="text-sm text-slate-300">
									Checking Drive backup access...
								</p>
							{:else if effectiveDriveStatus === 'ready'}
								<p class="text-sm text-emerald-300">
									Drive backup access is enabled
								</p>
							{:else if effectiveDriveStatus === 'reconnect-required'}
								<p class="text-sm text-amber-300">
									Google is connected, but Drive backup access needs reconnect
								</p>
							{:else if effectiveDriveStatus === 'unavailable'}
								<p class="text-sm text-slate-300">
									Drive backup status is unavailable. Please try again.
								</p>
							{:else}
								<p class="text-sm text-slate-400">Google is not connected</p>
							{/if}
						</div>

						{#if driveConsentEnabled}
							<button
								type="button"
								onclick={handleConnectGoogle}
								disabled={isConnecting}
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
	</div>
</section>

<style>
	@reference 'tailwindcss';

	.connect-google-btn {
		@apply rounded-md bg-cyan-600 px-4 py-2 font-medium text-white hover:bg-cyan-500 focus:ring-2 focus:ring-cyan-300 focus:ring-offset-2 focus:ring-offset-slate-950 focus:outline-none disabled:opacity-50;
	}
</style>
