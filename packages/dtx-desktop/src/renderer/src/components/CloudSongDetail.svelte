<script lang="ts">
	import { Music, X, Calendar, Link, Cloud } from '@lucide/svelte';
	import { type SimfileModel, formatLevel } from '@dtx/common';
	import { workspaceStore, linkedSongs } from '$lib/stores/workspaceStore';
	import { formatPublishDate } from '../lib/publishDate';

	interface Props {
		simFile: SimfileModel;
	}
	let { simFile }: Props = $props();

	const localSong = $derived($linkedSongs.get(String(simFile.id)));
	const openLocalSong = () => {
		const song = localSong;
		if (!song) return;
		workspaceStore.selectSong(song, { reveal: true });
	};

	const levels = $derived(
		(simFile.dtxFiles ?? [])
			.map((f) => f.level)
			.filter((l): l is number => typeof l === 'number')
			.sort((a, b) => a - b)
	);
</script>

<div class="flex h-full flex-col">
	<header
		class="border-hairline bg-surface-2 flex items-start justify-between gap-3 border-b p-4"
	>
		<div class="min-w-0">
			<div class="text-cyan flex items-center gap-2 text-xs tracking-widest uppercase">
				<Cloud size={14} />
				Cloud simfile
			</div>
			<h2 class="font-display text-hi mt-1 truncate text-xl font-bold">{simFile.title}</h2>
			<p class="text-base-text mt-0.5 truncate text-sm">{simFile.artist}</p>
		</div>
		<button
			type="button"
			class="text-base-text hover:text-hi hover:bg-surface-3 shrink-0 rounded-lg p-2"
			aria-label="Close cloud song details"
			title="Close details (Esc)"
			onclick={() => workspaceStore.closeCloudSongDetails()}
		>
			<X size={18} />
		</button>
	</header>

	<div class="flex-1 overflow-auto p-4">
		<dl class="grid grid-cols-1 gap-3 text-sm">
			<div class="border-hairline bg-surface-1 flex items-center gap-3 rounded-lg border p-3">
				<Music size={16} class="text-base-text font-mono-alt shrink-0" />
				<span class="text-base-text w-24 shrink-0">BPM</span>
				<span class="text-hi font-mono-alt min-w-0 wrap-anywhere">
					{simFile.bpm ?? '—'}
				</span>
			</div>
			<div class="border-hairline bg-surface-1 flex items-center gap-3 rounded-lg border p-3">
				<Calendar size={16} class="text-base-text shrink-0" />
				<span class="text-base-text w-24 shrink-0">Publish date</span>
				<span class="text-hi">{formatPublishDate(simFile.publishDate)}</span>
			</div>
			<div class="border-hairline bg-surface-1 flex items-center gap-3 rounded-lg border p-3">
				<Music size={16} class="text-base-text shrink-0" />
				<span class="text-base-text w-24 shrink-0">Levels</span>
				<span class="text-hi font-mono-alt min-w-0 wrap-anywhere">
					{#if levels.length}{levels.map(formatLevel).join(', ')}{:else}—{/if}
				</span>
			</div>
		</dl>

		<div class="mt-4 flex flex-wrap gap-2">
			{#if localSong}
				<span
					class="border-cyan/40 bg-cyan/10 text-cyan flex items-center gap-1 rounded px-2 py-1 text-xs"
				>
					<Link size={12} />
					Linked to workspace
				</span>
			{/if}
			{#if simFile.isPublished}
				<span class="border-green/40 bg-green/10 text-green rounded px-2 py-1 text-xs">
					Published
				</span>
			{:else}
				<span class="bg-surface-2 text-base-text rounded px-2 py-1 text-xs">Draft</span>
			{/if}
		</div>

		{#if localSong}
			<button
				class="bg-magenta mt-5 flex h-9 items-center gap-2 rounded-lg px-4 text-[13px] font-semibold text-[#16001a] transition-colors hover:bg-pink-400"
				onclick={openLocalSong}
				title={localSong.path}
			>
				<Music size={16} /> Open local song
			</button>
		{:else}
			<p class="text-base-text mt-5 text-[13px] leading-relaxed">
				To edit this chart, open its local folder in Library and choose Link to Cloud.
			</p>
		{/if}
	</div>
</div>
