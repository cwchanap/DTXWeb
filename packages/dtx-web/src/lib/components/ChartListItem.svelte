<script lang="ts">
	import { _ } from 'svelte-i18n';
	import ImageAudio from './ImageAudio.svelte';
	import type { SimfileModel } from '@dtx/common';
	import { Popover } from '@skeletonlabs/skeleton-svelte';
	import { formatLevelDisplay, buildPreviewUrl } from '$lib/utils';
	import {
		EllipsisVertical,
		Eye,
		EyeOff,
		FileDown,
		EighthNotes,
		SquarePen,
		Trash,
		TriangleAlert,
		User
	} from '@lucide/svelte/icons';
	import { Modal, Button } from '@dtx/common/components';
	import DownloadDropdown from '$lib/components/DownloadDropdown.svelte';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import toastStore from '$lib/toaster';
	import { isPreviewable, chartTitleHref } from '$lib/components/ChartList.helpers';
	import { createAudioPreview } from '$lib/audioPreview.svelte';

	type ChartListItemData = Partial<SimfileModel>;

	type Props = {
		item: ChartListItemData;
		isBlog: boolean;
		enableDownload?: boolean;
		togglePublishChart: (id: number, published: boolean) => Promise<void>;
		simfileBucketUrl: string;
		onFileDelete: (id: number) => void;
	};

	let {
		item,
		isBlog,
		enableDownload = false,
		togglePublishChart,
		simfileBucketUrl,
		onFileDelete
	}: Props = $props();

	let popoverOpen = $state(false);
	let modalOpen = $state(false);

	const hasUploadedChart = $derived(item.id !== undefined && item.hasUploadedFiles === true);
	const previewable = $derived(isPreviewable(item));
	const titleHref = $derived(chartTitleHref(item, isBlog));

	const audio = createAudioPreview(() => item.previewUrl ?? null);
	const blogMenuVisible = $derived(isBlog && (previewable || hasUploadedChart));

	const handleDeleteConfirm = () => {
		if (item.id !== undefined) {
			onFileDelete(item.id);
		}
	};

	const handleOpenModal = () => {
		modalOpen = true;
		popoverOpen = false;
	};

	const handleOpenInEditor = async () => {
		if (item.id === undefined) return;
		try {
			await goto(resolve(`/editor/${item.id}`));
		} catch (error) {
			console.error('Failed to navigate to editor:', error);
			toastStore.error({ title: $_('toast.open_in_editor_failed'), duration: 3000 });
		}
	};
</script>

<div class="music-card group relative flex min-h-[280px] flex-col" style="overflow: visible">
	<!-- Header with title and menu -->
	<div class="p-6 pb-4">
		<div class="mb-3 flex items-start justify-between">
			<div class="flex-1">
				<div class="mb-2 flex items-center gap-2">
					<div
						class="h-1.5 w-1.5 rounded-full bg-gradient-to-r from-purple-400 to-cyan-400"
					></div>
					<span class="text-xs font-medium tracking-wider text-purple-300 uppercase">
						#{item.displayId}
					</span>
				</div>
				<h2
					class="text-xl leading-tight font-bold text-slate-100 transition-colors duration-200 group-hover:text-purple-300"
				>
					{#if titleHref}
						<a href={resolve(titleHref)} class="hover:text-purple-300">{item.title}</a>
					{:else}
						{item.title}
					{/if}
				</h2>
			</div>
			{#if !isBlog || blogMenuVisible}
				<Popover
					open={popoverOpen}
					onOpenChange={(details) => (popoverOpen = details.open)}
					zIndex="120"
					positioning={{ placement: 'bottom-start' }}
					triggerAriaLabel={$_('chart_list.actions')}
					triggerClasses="rounded-lg p-2 text-slate-400 transition-all duration-200 hover:bg-purple-600/20 hover:text-purple-300"
					contentBase="w-48 p-0 rounded-lg border border-purple-500/30 bg-slate-800 shadow-xl backdrop-blur-sm"
				>
					{#snippet trigger()}
						<EllipsisVertical size="18" />
					{/snippet}
					{#snippet content()}
						<div class="py-2">
							{#if hasUploadedChart}
								<Button
									onclick={handleOpenInEditor}
									variant="menuItem"
									fullWidth
									justify="start"
									class="text-slate-300 hover:bg-purple-600/20 hover:text-purple-200"
								>
									<EighthNotes class="mr-3 h-4 w-4" />
									{$_('chart_list.open_in_editor')}
								</Button>
							{/if}
							{#if previewable}
								<a
									href={resolve(`/preview/${item.id}`)}
									class="flex items-center gap-3 px-4 py-2 text-sm text-slate-300 transition-colors hover:bg-purple-600/20 hover:text-purple-200"
									role="menuitem"
								>
									<Eye class="h-4 w-4" />
									{$_('preview.open')}
								</a>
							{/if}
							{#if !isBlog && item.id !== undefined}
								<a
									href={resolve(`/app/chart/${item.id}`)}
									class="flex items-center gap-3 px-4 py-2 text-sm text-slate-300 transition-colors hover:bg-purple-600/20 hover:text-purple-200"
									role="menuitem"
								>
									<SquarePen class="h-4 w-4" />
									Edit details
								</a>
							{/if}

							{#if !isBlog && item.id !== undefined && item.isPublished !== undefined}
								<Button
									onclick={() => {
										togglePublishChart(item.id!, item.isPublished!);
									}}
									variant="menuItem"
									fullWidth
									justify="start"
									class="text-slate-300 hover:bg-cyan-600/20 hover:text-cyan-200"
								>
									{#if item.isPublished}
										<EyeOff class="mr-3 h-4 w-4" />
									{:else}
										<Eye class="mr-3 h-4 w-4" />
									{/if}
									{item.isPublished ? 'Unpublish' : 'Publish'}
								</Button>
							{/if}

							{#if !isBlog && item.id !== undefined}
								<Button
									onclick={handleOpenModal}
									variant="menuItem"
									fullWidth
									justify="start"
									class="text-slate-300 hover:bg-red-600/20 hover:text-red-200"
								>
									<Trash class="mr-3 h-4 w-4" />
									Delete
								</Button>
							{/if}
						</div>
					{/snippet}
				</Popover>
			{/if}
		</div>

		<!-- Artist and BPM info -->
		<div class="mb-4 space-y-2">
			<div class="flex items-center gap-2">
				<User class="h-4 w-4 text-purple-400" />
				<span class="font-medium text-slate-300">{item.artist}</span>
			</div>
			<div class="flex items-center gap-2">
				<EighthNotes class="h-4 w-4 text-cyan-400" />
				<span class="font-medium text-slate-300">{item.bpm} BPM</span>
			</div>
		</div>
	</div>

	<!-- Preview image/audio section -->
	<div class="flex-1 px-6">
		<div
			class="relative overflow-hidden rounded-lg transition-shadow duration-200 group-hover:shadow-lg"
		>
			{#if item.id !== undefined}
				<ImageAudio
					previewUrl={buildPreviewUrl(simfileBucketUrl, item.id, 'jpg')!}
					{audio}
				/>
			{:else}
				<div
					class="flex h-full min-h-[120px] items-center justify-center text-xs text-slate-500"
				>
					{$_('chart_list.preview_unavailable')}
				</div>
			{/if}
		</div>
	</div>

	<!-- Footer with levels and actions -->
	<div class="p-6 pt-4">
		<div class="flex items-center justify-between">
			<div class="flex items-center gap-2">
				<span class="text-xs font-medium text-slate-400">{$_('blog.level')}:</span>
				<div class="flex flex-wrap gap-1">
					{#each formatLevelDisplay(item.dtxFiles ?? []).split(', ') as level, index (index)}
						<span
							class="rounded-full border border-amber-500/30 bg-gradient-to-r from-amber-600/30 to-orange-600/30 px-2 py-0.5 text-xs text-amber-200"
						>
							{level}
						</span>
					{/each}
				</div>
			</div>
		</div>

		{#if isBlog && item.id !== undefined}
			<div class="mt-4 flex flex-wrap items-center gap-3">
				{#if enableDownload}
					<DownloadDropdown
						simfileId={item.id}
						externalUrl={item.downloadUrl ?? null}
						hasUploadedFiles={item.hasUploadedFiles}
					/>
				{:else if item.downloadUrl}
					<!-- eslint-disable svelte/no-navigation-without-resolve -->
					<a
						href={item.downloadUrl}
						target="_blank"
						rel="noopener noreferrer"
						class="music-btn-primary inline-flex items-center gap-2 px-4 py-2 text-sm"
					>
						<FileDown class="h-4 w-4" />
						{$_('blog.download')}
					</a>
					<!-- eslint-enable svelte/no-navigation-without-resolve -->
				{:else}
					<div class="text-sm text-slate-500 italic">
						{$_('chart_list.download_not_available')}
					</div>
				{/if}
			</div>
		{/if}
	</div>
</div>

<!-- Delete Confirmation Modal -->
<Modal
	bind:open={modalOpen}
	title="Delete Chart"
	onConfirm={handleDeleteConfirm}
	confirmText="Delete"
	confirmVariant="danger"
>
	<div class="space-y-4">
		<div class="flex items-center gap-3">
			<div
				class="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full bg-red-600/20"
			>
				<TriangleAlert class="h-5 w-5 text-red-400" />
			</div>
			<div>
				<h3 class="text-lg font-semibold text-slate-100">Confirm Deletion</h3>
				<p class="mt-1 text-slate-300">
					Are you sure you want to delete "<span class="font-medium text-purple-300">
						{item.title}
					</span>"?
				</p>
			</div>
		</div>
		<p class="rounded-lg border border-red-500/20 bg-red-600/10 p-3 text-sm text-slate-400">
			⚠️ This action cannot be undone and will permanently remove the chart and all associated
			files.
		</p>
	</div>
</Modal>
