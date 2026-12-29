<script lang="ts">
	import Login from './components/Login.svelte';
	import AppShell from './components/shell/AppShell.svelte';
	import DesktopEditor from './components/DesktopEditor.svelte';
	import VersionsModal from './components/VersionsModal.svelte';
	import Toaster from './components/shell/Toaster.svelte';
	import { authStore } from './stores/authStore';
	import { authService } from './services/authService';
	import { simFileService } from './services/simFileService';
	import { simFileStore } from './stores/simFileStore';
	import { workspaceStore } from './stores/workspaceStore';
	import { bookmarkStore } from './stores/bookmarkStore';
	import { workspaceService } from './services/workspaceService';
	import { desktopHost } from './services/desktopHost';
	import { requestEditorHashNavigation } from './services/editorLeaveGuard';
	import { onMount, onDestroy } from 'svelte';
	import { _ } from 'svelte-i18n';

	// Routing state
	let currentRoute = $state('workspace');
	let routeParams = $state<{ simFileId?: string }>({});
	let workspaceHydrationSettled = $state(false);
	let destroyed = false;
	// The hash of the last ACCEPTED route: a refused navigation restores it.
	let acceptedHash = '';

	const restoreAcceptedHash = () => {
		// replaceState fires no hashchange (no loop) and adds no history entry:
		// the refused navigation is erased, the editor stays exactly as it was.
		history.replaceState(
			null,
			'',
			acceptedHash || `${window.location.pathname}${window.location.search}`
		);
	};

	// Function to handle route changes
	function handleRouteChange() {
		const hash = window.location.hash.slice(1); // Remove the # character
		// A hash-driven departure (history navigation among them) must not
		// unmount the editor behind unsaved edits — the editor's guard raises
		// the shared prompt and the hash is restored.
		if (!requestEditorHashNavigation(hash)) {
			restoreAcceptedHash();
			return;
		}
		acceptedHash = window.location.hash;
		if (!hash) {
			currentRoute = 'workspace';
			routeParams = {};
			return;
		}

		const [route, ...params] = hash.split('/');

		if (route === 'editor') {
			currentRoute = 'editor';
			routeParams = { simFileId: params[0] || undefined };
		} else if (route === 'login') {
			currentRoute = 'login';
			routeParams = {};
		} else {
			currentRoute = 'workspace';
			routeParams = {};
		}
	}

	// Try to restore the session on app start
	onMount(async () => {
		destroyed = false;
		// Set up routing
		handleRouteChange();
		window.addEventListener('hashchange', handleRouteChange);

		const hydrationTransition = workspaceService.getTransitionGeneration();
		try {
			const nativeWorkspace = await desktopHost.getWorkspaceRoot();
			if (destroyed || !workspaceService.isTransitionCurrent(hydrationTransition)) return;

			workspaceStore.hydratePath(nativeWorkspace);
			if (nativeWorkspace) {
				// rootId is display-only metadata; a lookup failure must not
				// abort workspace hydration (the outer catch clears the path).
				let nativeRootId: string | null = null;
				try {
					nativeRootId = await desktopHost.getCurrentWorkspaceRootId();
				} catch (error) {
					console.error('Failed to hydrate workspace root id:', error);
				}
				if (destroyed || !workspaceService.isTransitionCurrent(hydrationTransition)) return;
				workspaceStore.hydrateRootId(nativeRootId);
				await workspaceService.loadSubWorkspaces();
				if (destroyed || !workspaceService.isTransitionCurrent(hydrationTransition)) return;
				await workspaceService.loadTreeStructure();
			}
		} catch (error) {
			console.error('Failed to hydrate native workspace:', error);
			if (!destroyed && workspaceService.isTransitionCurrent(hydrationTransition)) {
				workspaceStore.hydratePath(null);
			}
		} finally {
			if (!destroyed) {
				workspaceHydrationSettled = true;
				// Hydrate the bookmark cache from the native trust pool. This is
				// display-only metadata; the authoritative bookmark set lives in
				// native and is refreshed after every mutation.
				void bookmarkStore.refresh().catch((error) => {
					console.error('Failed to hydrate bookmarks:', error);
				});
			}
		}

		if (destroyed) return;

		// Try to restore session
		if (destroyed) return;
		await authService.restoreSession();
	});

	// Effect to fetch simFile data when user becomes authenticated. Reads
	// auth state only: reading currentRoute here would re-run the fetch
	// (and full Drive discovery) on every workspace/editor route switch.
	$effect(() => {
		if ($authStore.isAuthenticated && $authStore.user) {
			fetchSimFileData();
		}
	});

	// Redirect off the login page once authenticated (its own effect, so
	// navigations TO login while already authenticated still redirect).
	$effect(() => {
		if ($authStore.isAuthenticated && $authStore.user && currentRoute === 'login') {
			window.location.hash = '';
		}
	});

	// Function to fetch simFile data
	async function fetchSimFileData() {
		try {
			simFileStore.setLoading(true);
			const result = await simFileService.fetchUserSimFiles();

			// A response superseded by logout/refresh/owner switch belongs to
			// the previous scope: never commit it and never run Drive
			// discovery for it. The service's stale flag covers invalidation
			// before resolution; isCurrent() revalidates in the microtask gap
			// between resolution and this commit. Only release the loading
			// state when no newer fetch still owns it.
			if (result.stale || result.isCurrent?.() === false) {
				if (!simFileService.hasPendingFetch()) {
					simFileStore.setLoading(false);
				}
				return;
			}

			if (result.error) {
				simFileStore.setError(result.error);
			} else {
				simFileStore.setUserSimFiles(result.data, result.fromCache);
				console.log(
					`Loaded ${result.data.length} simFiles ${result.fromCache ? 'from cache' : 'from server'}`
				);
			}

			// Re-run device-link hydration + read-only discovery now that the
			// session is authenticated. Device links are local native state,
			// so apply them even when the catalog fetch failed (display
			// models then fall back to the v2 cache). Discovery never
			// writes; nothing links without explicit confirmation.
			workspaceService.refreshDriveLinks();
		} catch (error) {
			console.error('Failed to fetch simFile data:', error);
			simFileStore.setError(
				error instanceof Error ? error.message : 'Failed to load simFiles'
			);
		}
	}

	// Clean up listeners when component is destroyed
	onDestroy(() => {
		destroyed = true;
		workspaceService.disposeOperations();
		window.removeEventListener('hashchange', handleRouteChange);
	});
</script>

{#if workspaceHydrationSettled}
	{#if currentRoute === 'login'}
		<div class="bg-base flex min-h-screen items-center justify-center p-8">
			<div
				class="border-hairline bg-surface-1 w-full max-w-3xl overflow-hidden rounded-2xl border"
			>
				<Login />
			</div>
		</div>
	{:else if currentRoute === 'editor'}
		{#key routeParams.simFileId}
			<DesktopEditor simFileId={routeParams.simFileId} />
		{/key}
	{:else}
		<AppShell />
	{/if}
{:else}
	<div class="bg-base flex min-h-screen items-center justify-center" role="status">
		{$_('app.loadingWorkspace')}
	</div>
{/if}

{#if $authStore.isAuthenticated}
	<VersionsModal />
{/if}

<!-- Global ephemeral notifications (preference-save failures, etc.) -->
<Toaster />
