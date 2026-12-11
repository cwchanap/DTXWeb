<script lang="ts">
	import {
		ChevronRight,
		ChevronDown,
		Folder,
		FolderOpen,
		Loader,
		Music,
		Link,
		Unlink
	} from '@lucide/svelte';
	import { workspaceService } from '../services/workspaceService';
	import { linkingService } from '../services/linkingService';
	import type { TreeNode } from '../stores/workspaceStore';
	import WorkspaceTree from './WorkspaceTree.svelte';

	interface Props {
		nodes: TreeNode[];
		level?: number;
		selectedPath?: string;
	}

	let { nodes, level = 0, selectedPath }: Props = $props();

	const handleToggleNode = async (node: TreeNode) => {
		if (node.isLoading) return;

		// Handle song selection for folders containing .dtx files
		if (node.containsDtxFiles) {
			handleSongSelect(node);
			return;
		}

		try {
			if (node.isExpanded) {
				workspaceService.collapseTreeNode(node.path);
			} else {
				await workspaceService.expandTreeNode(node.path);
			}
		} catch (error) {
			console.error('Error toggling tree node:', error);
		}
	};

	const handleSongSelect = (song: TreeNode) => {
		workspaceService.selectSong(song);
	};

	const handleUnlinkFolder = async (event: Event, node: TreeNode) => {
		event.stopPropagation(); // Prevent triggering the folder click
		// Same async server unlink flow as SongDetails: the local association
		// is cleared only after the server source is cleared; on failure the
		// linked status stays intact.
		const ok = await linkingService.unlinkDriveFolder(node);
		if (!ok) {
			console.warn(`Unlink failed for "${node.name}"; link retained.`);
		}
	};
</script>

{#each nodes as node (node.path)}
	{@const selected = node.path === selectedPath}
	<div class="tree-node select-none">
		<div class="flex min-w-0 items-center gap-1">
			<button
				class="group flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-lg py-2 pr-3 text-left text-[13px] transition-colors disabled:cursor-wait {selected
					? 'bg-cyan/10 text-cyan inset-ring-cyan/25 inset-ring'
					: 'hover:bg-surface-2 text-base-text hover:text-hi'}"
				style:padding-left={`min(${10 + level * 18}px, 35%)`}
				onclick={() => handleToggleNode(node)}
				disabled={node.isLoading}
				data-song-path={node.path}
				aria-current={selected ? 'true' : undefined}
				aria-expanded={node.hasChildren && !node.containsDtxFiles
					? node.isExpanded
					: undefined}
				title={node.path}
			>
				{#if node.isLoading}
					<Loader size={16} class="text-dim shrink-0 animate-spin" />
				{:else if node.containsDtxFiles}
					<Music
						size={16}
						class={node.linkedSimFileId ? 'text-green shrink-0' : 'text-cyan shrink-0'}
					/>
				{:else}
					{#if node.hasChildren}
						{#if node.isExpanded}
							<ChevronDown size={15} class="text-dim shrink-0" />
						{:else}
							<ChevronRight size={15} class="text-dim shrink-0" />
						{/if}
					{/if}
					{#if node.isExpanded}
						<FolderOpen size={17} class="text-dim shrink-0" />
					{:else}
						<Folder size={17} class="text-dim shrink-0" />
					{/if}
				{/if}
				<span class="flex min-w-0 flex-1 flex-col">
					<span
						class="truncate font-medium {node.containsDtxFiles && !selected
							? 'text-hi'
							: ''}"
					>
						{node.songTitle || node.name}
					</span>
					{#if node.songTitle && node.name !== node.songTitle}
						<span class="font-mono-alt truncate text-xs text-[#aaa5c3]">
							{node.name}
						</span>
					{/if}
				</span>
				{#if node.containsDtxFiles && node.linkedSimFileId}
					<span class="text-green flex items-center gap-1 text-xs">
						<Link size={13} /> Linked
					</span>
				{/if}
			</button>
			{#if node.containsDtxFiles && node.linkedSimFileId}
				<button
					class="text-dim hover:bg-red/10 hover:text-red flex size-8 shrink-0 items-center justify-center rounded-lg transition-colors"
					onclick={(event) => handleUnlinkFolder(event, node)}
					title="Unlink from cloud"
					aria-label="Unlink folder from cloud simFile"
				>
					<Unlink size={15} />
				</button>
			{/if}
		</div>
		{#if node.isExpanded && node.children.length > 0 && !node.containsDtxFiles}
			<WorkspaceTree nodes={node.children} level={level + 1} {selectedPath} />
		{/if}
	</div>
{/each}
