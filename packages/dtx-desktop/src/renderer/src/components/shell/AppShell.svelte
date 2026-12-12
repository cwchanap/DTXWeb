<script lang="ts">
	import TopToolbar from './TopToolbar.svelte';
	import Login from '$lib/components/Login.svelte';
	import NavRail from './NavRail.svelte';
	import DetailPane from './DetailPane.svelte';
	import CommandPalette from './CommandPalette.svelte';
	import Workspace from '../Workspace.svelte';
	import SimFileList from '../SimFileList.svelte';
	import Templates from '../Templates.svelte';
	import Settings from '../Settings.svelte';
	import Scores from '../Scores.svelte';
	import NewSong from '../NewSong.svelte';
	import { workspaceStore } from '../../stores/workspaceStore';
	import { authStore } from '../../stores/authStore';
	import {
		preferencesStore,
		clampWidth as clampDetailWidth
	} from '../../stores/preferencesStore';
	import { resolveShellMode } from '../../lib/shellMode';
	import { authService } from '../../services/authService';
	import { onMount, untrack } from 'svelte';

	let width = $state(typeof window !== 'undefined' ? window.innerWidth : 1280);
	let paletteOpen = $state(false);
	const mode = $derived(resolveShellMode(width));
	const section = $derived($workspaceStore.activeSection);
	const isListSection = $derived(section === 'library' || section === 'cloud');
	const detailVisible = $derived($preferencesStore.detailPaneVisible);
	const hasSelection = $derived(
		!!$workspaceStore.selectedSong || !!$workspaceStore.selectedCloudSimFile
	);
	const showDetail = $derived(isListSection && hasSelection && detailVisible);

	// The Cloud section is auth-only: NavRail hides its button when signed out,
	// but activeSection is left untouched, so it would otherwise stay 'cloud'
	// and keep rendering the cloud list for a signed-out session. Reset to the
	// local library so the master pane always reflects an accessible section.
	$effect(() => {
		if (
			!$authStore.isAuthenticated &&
			($workspaceStore.activeSection === 'cloud' ||
				$workspaceStore.activeSection === 'scores')
		) {
			workspaceStore.setActiveSection('library');
		}
	});

	// Explicit selection (including reselecting the same row) reopens details.
	// Store updates such as background linking or hiding the panel must not.
	let lastSelection = -1;
	$effect(() => {
		if (!hasSelection) {
			lastSelection = -1;
			return;
		}
		if (!$preferencesStore.loaded || !isListSection) return;
		if ($workspaceStore.selectionRevision === lastSelection) return;
		lastSelection = $workspaceStore.selectionRevision;
		if (!untrack(() => $preferencesStore.detailPaneVisible)) {
			preferencesStore.setDetailVisible(true);
		}
	});

	let masterPane: HTMLElement | undefined = $state();
	let detailPane: HTMLElement | undefined = $state();
	const selectionRevision = $derived($workspaceStore.selectionRevision);
	const selectedSongPath = $derived($workspaceStore.selectedSong?.path ?? null);
	const selectedCloudSimFileId = $derived(
		$workspaceStore.selectedCloudSimFile
			? String($workspaceStore.selectedCloudSimFile.id)
			: null
	);
	type ReturnFocusTarget = { kind: 'song' | 'cloud'; key: string };
	let returnFocus: ReturnFocusTarget | null = null;
	const resolveReturnFocus = (target: ReturnFocusTarget): HTMLElement | null => {
		const attribute = target.kind === 'song' ? 'data-song-path' : 'data-simfile-id';
		for (const row of masterPane?.querySelectorAll<HTMLElement>(`[${attribute}]`) ?? []) {
			if (row.getAttribute(attribute) === target.key) return row;
		}
		return null;
	};
	$effect(() => {
		// Rows can be remounted by filtering while details stay open. Keep a
		// stable identity and resolve the live row only when focus is restored.
		selectionRevision;
		if (showDetail) {
			if (selectedSongPath) returnFocus = { kind: 'song', key: selectedSongPath };
			else if (selectedCloudSimFileId)
				returnFocus = { kind: 'cloud', key: selectedCloudSimFileId };
			const row = returnFocus ? resolveReturnFocus(returnFocus) : null;
			// Untracked: reading `mode` here would re-run this when the window
			// crosses a shell breakpoint and steal focus from a detail field
			// mid-typing; selection changes still re-run it via the read above.
			if (untrack(() => mode) === 'wide') {
				row?.scrollIntoView?.({ block: 'nearest' });
			} else {
				detailPane?.focus({ preventScroll: true });
			}
		} else if (returnFocus) {
			const row = resolveReturnFocus(returnFocus);
			row?.focus({ preventScroll: true });
			row?.scrollIntoView?.({ block: 'nearest' });
			returnFocus = null;
		}
	});

	const clampDetail = clampDetailWidth;
	let isDraggingDetail = $state(false);
	let dragDetailWidth = $state(420);

	// Give modals, menus and editable controls first use of Escape.
	const handleShellKeydown = (event: KeyboardEvent) => {
		if (event.key !== 'Escape' || event.defaultPrevented) return;
		if ($authStore.isLoginVisible) {
			event.preventDefault();
			void authService.cancelLogin();
			return;
		}
		if (!showDetail || paletteOpen || event.isComposing) return;
		if (
			event.target instanceof Element &&
			event.target.closest('input, textarea, select, [contenteditable]')
		)
			return;
		if (document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]')) return;
		event.preventDefault();
		if ($workspaceStore.selectedSong) workspaceStore.closeSongDetails();
		else workspaceStore.closeCloudSongDetails();
	};

	// The command palette must stay closed while the sign-in modal is active or
	// an auth transition is settling (isLoading — e.g. a logout whose native
	// logoutSession() has been dispatched). Otherwise a keyboard user can run the
	// Login command and start a new device flow that races that already-dispatched
	// native logout. The generation check protects renderer state but cannot
	// retract the native call, which cancels the newer device attempt natively.
	const openPalette = (): void => {
		if ($authStore.isLoginVisible || $authStore.isLoading) return;
		paletteOpen = true;
	};

	const detailRenderWidth = $derived(
		isDraggingDetail ? dragDetailWidth : $preferencesStore.detailPaneWidth
	);

	const handleDetailResizeMove = (e: MouseEvent) => {
		if (!isDraggingDetail) return;
		dragDetailWidth = clampDetail(window.innerWidth - e.clientX);
	};
	const handleDetailResizeUp = () => {
		isDraggingDetail = false;
		document.removeEventListener('mousemove', handleDetailResizeMove);
		document.removeEventListener('mouseup', handleDetailResizeUp);
		document.body.style.cursor = '';
		document.body.style.userSelect = '';
		if (dragDetailWidth !== $preferencesStore.detailPaneWidth) {
			preferencesStore.setDetailWidth(dragDetailWidth);
		}
	};
	const handleDetailResizeDown = (e: MouseEvent) => {
		e.preventDefault();
		dragDetailWidth = $preferencesStore.detailPaneWidth;
		isDraggingDetail = true;
		document.addEventListener('mousemove', handleDetailResizeMove);
		document.addEventListener('mouseup', handleDetailResizeUp);
		document.body.style.cursor = 'col-resize';
		document.body.style.userSelect = 'none';
	};
	const handleDetailResizeKey = (e: KeyboardEvent) => {
		if (e.key === 'ArrowLeft') {
			e.preventDefault();
			preferencesStore.setDetailWidth($preferencesStore.detailPaneWidth + 20);
		} else if (e.key === 'ArrowRight') {
			e.preventDefault();
			preferencesStore.setDetailWidth($preferencesStore.detailPaneWidth - 20);
		}
	};

	let rootEl: HTMLElement;
	onMount(() => {
		void preferencesStore.load();
		const ro = new ResizeObserver((entries) => {
			width = entries[0].contentRect.width;
		});
		ro.observe(rootEl);
		return () => {
			ro.disconnect();
			// If the component tears down while a drag is in progress, drop the document
			// listeners and restore body styles so nothing leaks behind.
			document.removeEventListener('mousemove', handleDetailResizeMove);
			document.removeEventListener('mouseup', handleDetailResizeUp);
			document.body.style.cursor = '';
			document.body.style.userSelect = '';
		};
	});
</script>

<svelte:window
	onkeydown={(e) => {
		if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
			e.preventDefault();
			openPalette();
		}
		handleShellKeydown(e);
	}}
/>

<div bind:this={rootEl} class="bg-base text-base-text flex h-screen flex-col">
	<TopToolbar onOpenPalette={openPalette} />
	<div class="flex min-h-0 min-w-0 flex-1">
		<NavRail />
		<div class="flex min-h-0 min-w-0 flex-1">
			{#if section === 'settings'}
				<Settings />
			{:else if section === 'templates'}
				<Templates />
			{:else if section === 'scores'}
				<Scores />
			{:else if $workspaceStore.showNewSong}
				<NewSong />
			{:else}
				<!-- master pane -->
				<div
					bind:this={masterPane}
					data-testid="master-pane"
					class="border-hairline min-w-0 flex-1 overflow-auto border-r"
					class:hidden={mode !== 'wide' && showDetail}
				>
					{#if section === 'cloud'}<SimFileList />{:else}<Workspace />{/if}
				</div>
				<!-- detail pane -->
				{#if showDetail}
					<div
						bind:this={detailPane}
						tabindex="-1"
						role="region"
						aria-label="Song details"
						class="focus-visible:ring-cyan/40 relative min-w-0 outline-none focus-visible:ring-2"
						class:flex-1={mode !== 'wide'}
						style={mode === 'wide' ? `width:${detailRenderWidth}px` : ''}
					>
						{#if mode === 'wide'}
							<button
								type="button"
								class="hover:bg-cyan/40 focus-visible:ring-cyan/40 absolute top-0 left-0 z-10 h-full w-1 cursor-col-resize focus-visible:ring-2 focus-visible:outline-none"
								class:bg-cyan={isDraggingDetail}
								onmousedown={handleDetailResizeDown}
								onkeydown={handleDetailResizeKey}
								aria-label="Resize details panel"
							></button>
						{/if}
						<DetailPane />
					</div>
				{/if}
			{/if}
		</div>
	</div>
	<CommandPalette open={paletteOpen} onClose={() => (paletteOpen = false)} />
	{#if $authStore.isLoginVisible}
		<div
			class="fixed inset-0 z-50 flex items-start justify-center bg-black/60 pt-[12vh]"
			role="presentation"
		>
			<div
				class="border-hairline bg-surface-1 w-full max-w-xl overflow-hidden rounded-2xl border"
				role="dialog"
				aria-modal="true"
				aria-label="Sign in"
			>
				<Login />
			</div>
		</div>
	{/if}
</div>
