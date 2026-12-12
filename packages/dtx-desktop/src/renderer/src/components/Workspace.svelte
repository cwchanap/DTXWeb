<script lang="ts">
	import { onMount } from 'svelte';
	import { workspaceStore, type TreeNode } from '../stores/workspaceStore';
	import { workspaceService } from '../services/workspaceService';
	import { Folder, FolderOpen, Loader, RefreshCw, X, Plus, Search } from '@lucide/svelte';
	import WorkspaceTree from './WorkspaceTree.svelte';
	import SubWorkspaceItem from './SubWorkspaceItem.svelte';
	import WorkspaceBookmarksMenu from './WorkspaceBookmarksMenu.svelte';
	import { linkingService } from '../services/linkingService';
	import { authStore } from '../stores/authStore';
	import type { DriveLinkCandidate, DriveRestoreCandidate } from '../stores/workspaceStore';
	import { _ } from 'svelte-i18n';

	let driveCandidates = $state<DriveLinkCandidate[]>([]);
	let driveLoadedSongCount = $state(0);
	let driveRestoreCandidates = $state<DriveRestoreCandidate[]>([]);
	let showBatchPreview = $state(false);
	let showRestorePreview = $state(false);
	let restoreBusy = $state(false);
	let batchBusy = $state(false);
	let batchError = $state<string | null>(null);
	let isLoading = $state(false);
	let workspacePath = $state('');
	let currentSubWorkspace = $state<string | null>(null);
	let subWorkspaces = $state<string[]>([]);
	let treeStructure = $state<TreeNode[]>([]);
	let error = $state('');
	let searchQuery = $state('');

	// Subscribe to the workspace store
	const unsubscribe = workspaceStore.subscribe((state) => {
		workspacePath = state.path || '';
		currentSubWorkspace = state.currentSubWorkspace;
		subWorkspaces = state.subWorkspaces;
		treeStructure = state.treeStructure;
		isLoading = state.isLoading;
		error = state.error || '';
		driveCandidates = state.driveCandidates;
		driveLoadedSongCount = state.driveLoadedSongCount;
		driveRestoreCandidates = state.driveRestoreCandidates ?? [];
	});

	// Exact matches awaiting explicit confirmation. Already-restored server
	// links (node linked to the same simfile) are not re-offered.
	// Restore offers are re-filtered to the CURRENT loaded tree and to
	// songs not already displaying a durable device link.
	const restoreCandidates = $derived.by(() => {
		const loadedPaths = new Set(
			linkingService.collectLoadedSongNodes(treeStructure).map((n) => n.path)
		);
		const linkedByPath = new Map(
			linkingService
				.collectLoadedSongNodes(treeStructure)
				.map((n) => [n.path, n.linkedSimFileId ? String(n.linkedSimFileId) : null])
		);
		return driveRestoreCandidates.filter(
			(candidate) => loadedPaths.has(candidate.path) && !linkedByPath.get(candidate.path)
		);
	});

	const handleConfirmRestore = async () => {
		if (restoreBusy) return;
		restoreBusy = true;
		batchError = null;
		const capturedPath = workspacePath;
		const capturedSubWorkspace = currentSubWorkspace;
		const capturedUserId = $authStore.user?.id ?? null;
		// Scope generation: an A→B→A subworkspace switch passes every value
		// comparison but must still invalidate the confirmation.
		const generationToken = linkingService.captureGeneration();
		const isCurrent = () =>
			workspacePath === capturedPath &&
			currentSubWorkspace === capturedSubWorkspace &&
			($authStore.user?.id ?? null) === capturedUserId &&
			linkingService.isGenerationCurrent(generationToken);
		try {
			const { failed, stopped } = await linkingService.confirmRestoreCandidates(
				restoreCandidates,
				isCurrent
			);
			if (stopped) {
				batchError = $_('googleDrive.backup.batchStopped');
			} else if (failed.length > 0) {
				batchError = $_('googleDrive.backup.restoreFailed', {
					values: { count: String(failed.length) }
				});
			} else {
				showRestorePreview = false;
			}
		} finally {
			restoreBusy = false;
		}
	};

	const batchCandidates = $derived.by(() => {
		const linkedByPath = new Map(
			linkingService
				.collectLoadedSongNodes(treeStructure)
				.map((n) => [n.path, n.linkedSimFileId ? String(n.linkedSimFileId) : null])
		);
		return driveCandidates.filter((candidate) => {
			// Only songs in the CURRENT loaded tree are eligible — a stale
			// candidate from a previous view must never be batch-confirmed.
			if (!linkedByPath.has(candidate.path)) return false;
			if (!linkingService.isBatchConfirmable(candidate)) return false;
			const targetId = candidate.linkedSimfileId ?? candidate.candidateSimfileId;
			return linkedByPath.get(candidate.path) !== targetId;
		});
	});

	const handleConfirmBatch = async () => {
		if (batchBusy) return;
		batchBusy = true;
		batchError = null;
		// Rechecked before every write inside the batch loop: if the owner
		// or the viewed workspace/subworkspace changed mid-batch, remaining
		// confirmations abort instead of writing unseen associations.
		const capturedPath = workspacePath;
		const capturedSubWorkspace = currentSubWorkspace;
		const capturedUserId = $authStore.user?.id ?? null;
		const isCurrent = () =>
			workspacePath === capturedPath &&
			currentSubWorkspace === capturedSubWorkspace &&
			($authStore.user?.id ?? null) === capturedUserId;
		try {
			const { failed, stopped } = await linkingService.confirmCandidates(
				batchCandidates,
				isCurrent
			);
			if (stopped) {
				batchError = $_('googleDrive.backup.batchStopped');
			} else if (failed.length > 0) {
				batchError = $_('googleDrive.backup.batchFailed', {
					values: { count: String(failed.length) }
				});
			} else {
				showBatchPreview = false;
			}
		} finally {
			batchBusy = false;
		}
	};

	const handleSelectWorkspace = async () => {
		await workspaceService.selectWorkspace();
	};

	// Handle refreshing the workspace
	const handleRefreshWorkspace = async () => {
		await workspaceService.loadSubWorkspaces();
		await workspaceService.loadTreeStructure();
	};

	// Handle clearing the workspace
	const handleClearWorkspace = () => {
		void workspaceService.clearWorkspace();
	};

	// Handle creating a new song
	const handleNewSong = () => {
		workspaceStore.showNewSongForm();
	};

	// Filter tree nodes based on search query
	const filterTreeNodes = (nodes: TreeNode[], query: string): TreeNode[] => {
		if (!query.trim()) return nodes;

		const searchTerm = query.toLowerCase();

		const filterNode = (node: TreeNode): TreeNode | null => {
			// Check if node matches search criteria
			const nameMatches = node.name.toLowerCase().includes(searchTerm);
			const songTitleMatches = node.songTitle?.toLowerCase().includes(searchTerm) || false;
			const matches = nameMatches || songTitleMatches;

			// Filter children recursively
			const filteredChildren = node.children
				.map((child) => filterNode(child))
				.filter((child) => child !== null);

			// Include node if it matches or has matching children
			if (matches || filteredChildren.length > 0) {
				return {
					...node,
					children: filteredChildren,
					// Auto-expand nodes that have matching children
					isExpanded: filteredChildren.length > 0 || node.isExpanded
				};
			}

			return null;
		};

		return nodes.map((node) => filterNode(node)).filter((node) => node !== null);
	};

	// Get filtered tree structure
	const filteredTreeStructure = $derived(filterTreeNodes(treeStructure, searchQuery));

	// Load workspace data on mount if a path is already set
	onMount(() => {
		if (workspacePath) {
			void workspaceService.loadSubWorkspaces();
			void workspaceService.loadTreeStructure();
		}

		return () => {
			unsubscribe();
		};
	});
</script>

<div class="bg-surface-1 flex h-full flex-col p-6">
	<!-- Header row: title + (when workspacePath) New Song / Refresh / Clear buttons -->
	<div class="mb-4 flex items-center justify-between gap-2">
		<div class="flex items-center gap-2">
			<Folder size={20} class="text-magenta" />
			<h2 class="font-display text-hi text-lg font-semibold tracking-wide">Library</h2>
		</div>
		{#if workspacePath}
			<div class="flex gap-2">
				<button
					class="bg-magenta font-display flex items-center gap-2 rounded-lg px-4 py-1.5 text-xs font-semibold text-[#16001a]"
					style="box-shadow:0 0 22px -6px var(--color-magenta)"
					onclick={handleNewSong}
					aria-label="Create new song"
				>
					<Plus size={14} />
					New Song
				</button>
				<button
					class="border-hairline bg-surface-2 text-dim hover:text-hi flex h-8 w-8 items-center justify-center rounded-lg border transition-colors"
					onclick={handleRefreshWorkspace}
					aria-label="Refresh workspace"
				>
					<RefreshCw size={14} />
				</button>
				<button
					class="border-hairline bg-surface-2 text-dim hover:text-hi flex h-8 w-8 items-center justify-center rounded-lg border transition-colors"
					onclick={handleClearWorkspace}
					aria-label="Clear workspace"
				>
					<X size={14} />
				</button>
			</div>
		{/if}
	</div>

	<!-- Content states -->
	{#if isLoading}
		<div class="flex flex-col items-center py-8">
			<div class="relative flex h-16 w-16 items-center justify-center">
				<Loader size={40} class="text-magenta animate-spin" />
			</div>
			<p class="text-dim mt-4">Loading workspace...</p>
		</div>
	{:else if error}
		<div class="border-hairline bg-surface-2 text-red rounded-lg border p-4">
			<p>{error}</p>
			<div class="mt-2 flex flex-wrap gap-2">
				<button
					class="border-hairline bg-surface-2 text-dim hover:text-hi rounded px-3 py-1 text-sm font-medium transition-colors"
					onclick={handleSelectWorkspace}
					aria-label="Try again"
				>
					Try Again
				</button>
			</div>
		</div>
	{:else if !workspacePath}
		<div class="flex flex-col items-center py-8">
			<div
				class="bg-surface-2 border-hairline mb-4 flex h-20 w-20 items-center justify-center rounded-full border"
			>
				<FolderOpen size={40} class="text-magenta" />
			</div>
			<p class="text-dim mb-6 text-center">
				Select a root folder for your DTX files workspace
			</p>
			<WorkspaceBookmarksMenu />
		</div>
	{:else}
		<!-- Workspace Content -->
		<div class="mb-4">
			<WorkspaceBookmarksMenu />
		</div>

		<!-- Search Filter -->
		<div class="mb-4">
			<div class="relative">
				<div class="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3">
					<Search size={16} class="text-dim" />
				</div>
				<input
					type="text"
					bind:value={searchQuery}
					placeholder="Search songs and folders..."
					class="border-hairline bg-surface-2 text-hi placeholder-dim focus:border-magenta w-full rounded-lg border py-2 pr-4 pl-10 text-sm focus:outline-none"
				/>
				{#if searchQuery}
					<button
						onclick={() => (searchQuery = '')}
						class="text-dim hover:text-hi absolute inset-y-0 right-0 flex items-center pr-3 transition-colors"
						aria-label="Clear search"
					>
						<X size={16} />
					</button>
				{/if}
			</div>
		</div>

		<!-- Sub-workspaces Section -->
		{#if subWorkspaces.length > 0}
			<div class="mb-4">
				<div class="space-y-1">
					{#each subWorkspaces as subWorkspace (subWorkspace)}
						<SubWorkspaceItem
							{subWorkspace}
							isActive={currentSubWorkspace === subWorkspace}
						/>
					{/each}
				</div>
			</div>
		{/if}

		{#if restoreCandidates.length > 0}
			<div class="border-amber/40 bg-amber/10 mb-4 rounded-lg border p-3">
				<div class="flex flex-wrap items-center justify-between gap-2">
					<p class="text-amber text-sm">
						{$_('googleDrive.backup.restoreSummary', {
							values: { count: String(restoreCandidates.length) }
						})}
					</p>
					<button
						class="border-hairline rounded-lg border px-3 py-1.5 text-sm focus:outline-none"
						onclick={() => (showRestorePreview = !showRestorePreview)}
						disabled={restoreBusy}
						aria-expanded={showRestorePreview}
					>
						{$_('googleDrive.backup.batchReview')}
					</button>
				</div>
				{#if showRestorePreview}
					<ul class="mt-2 space-y-1">
						{#each restoreCandidates as candidate (candidate.path)}
							<li class="text-hi text-sm">
								{candidate.name} → {candidate.folderName ??
									candidate.folderId ??
									candidate.simfileId}
							</li>
						{/each}
					</ul>
					<div class="mt-2 flex gap-2">
						<button
							class="bg-magenta rounded-lg px-3 py-1.5 text-sm font-medium text-[#16001a] hover:opacity-90 focus:outline-none disabled:opacity-50"
							onclick={handleConfirmRestore}
							disabled={restoreBusy}
						>
							{restoreBusy
								? $_('googleDrive.backup.working')
								: $_('googleDrive.backup.restoreConfirm')}
						</button>
						<button
							class="border-hairline rounded-lg border px-3 py-1.5 text-sm focus:outline-none"
							onclick={() => (showRestorePreview = false)}
							disabled={restoreBusy}
						>
							{$_('googleDrive.backup.batchCancel')}
						</button>
					</div>
				{/if}
			</div>
		{/if}

		{#if batchCandidates.length > 0}
			<div class="border-cyan/40 bg-cyan/10 mb-4 rounded-lg border p-3">
				<div class="flex flex-wrap items-center justify-between gap-2">
					<p class="text-cyan text-sm">
						{$_('googleDrive.backup.batchSummary', {
							values: {
								matches: String(batchCandidates.length),
								loaded: String(driveLoadedSongCount)
							}
						})}
					</p>
					<div class="flex gap-2">
						<button
							class="border-hairline rounded-lg border px-3 py-1.5 text-sm focus:outline-none"
							onclick={() => (showBatchPreview = !showBatchPreview)}
							disabled={batchBusy}
							aria-expanded={showBatchPreview}
						>
							{$_('googleDrive.backup.batchReview')}
						</button>
					</div>
				</div>
				{#if batchError}
					<p class="text-red mt-2 text-sm">{batchError}</p>
				{/if}
				{#if showBatchPreview}
					<ul class="mt-2 space-y-1">
						{#each batchCandidates as candidate (candidate.path)}
							<li class="text-hi text-sm">
								{candidate.name} → {candidate.folderName ?? candidate.folderId}
							</li>
						{/each}
					</ul>
					<p class="text-dim mt-2 text-xs">{$_('googleDrive.backup.pendingSync')}</p>
					<div class="mt-2 flex gap-2">
						<button
							class="bg-magenta rounded-lg px-3 py-1.5 text-sm font-medium text-[#16001a] hover:opacity-90 focus:outline-none disabled:opacity-50"
							onclick={handleConfirmBatch}
							disabled={batchBusy}
						>
							{batchBusy
								? $_('googleDrive.backup.working')
								: $_('googleDrive.backup.batchLinkAll')}
						</button>
						<button
							class="border-hairline rounded-lg border px-3 py-1.5 text-sm focus:outline-none"
							onclick={() => (showBatchPreview = false)}
							disabled={batchBusy}
						>
							{$_('googleDrive.backup.batchCancel')}
						</button>
					</div>
				{/if}
			</div>
		{/if}

		<!-- Tree Structure Section -->
		<div class="mb-6">
			<h3 class="text-hi mb-3 text-base font-medium">
				{currentSubWorkspace
					? `Tree: ${currentSubWorkspace.replace(/^DTXFiles\./, '')}`
					: 'Workspace Tree'}
			</h3>
			<div class="text-dim mb-2 text-sm">
				{currentSubWorkspace
					? 'Showing contents of selected sub-workspace'
					: 'Showing all folders in workspace'}
			</div>
			{#if filteredTreeStructure.length > 0}
				<div class="border-hairline bg-surface-2 rounded-lg border p-3">
					<WorkspaceTree nodes={filteredTreeStructure} />
				</div>
			{:else if searchQuery.trim()}
				<div
					class="border-hairline bg-surface-2 text-dim rounded-lg border p-3 text-center text-sm"
				>
					No results found for "{searchQuery}"
				</div>
			{:else}
				<div
					class="border-hairline bg-surface-2 text-dim rounded-lg border p-3 text-center text-sm"
				>
					No folders found
				</div>
			{/if}
		</div>
	{/if}
</div>
