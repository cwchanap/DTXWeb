<script lang="ts">
	import { ArrowLeft } from '@lucide/svelte';
	interface Props {
		songName: string | null;
		simFileId?: string;
		difficulties: { name: string }[];
		currentDtx: string;
		onBack: () => void;
		onSwitchDifficulty: (name: string) => void;
	}
	let { songName, simFileId, difficulties, currentDtx, onBack, onSwitchDifficulty }: Props =
		$props();
	const title = $derived(
		songName ? `· ${songName}` : simFileId ? `· ${simFileId}` : '· New Chart'
	);
</script>

<header class="border-hairline bg-surface-1 flex h-14 shrink-0 items-center gap-4 border-b px-4">
	<button
		class="text-base-text hover:text-hi hover:bg-surface-3 flex shrink-0 items-center gap-2 rounded-md py-2 pr-2 text-[13px] font-medium"
		onclick={onBack}
		aria-label="Back to library"
	>
		<ArrowLeft size={17} /> Back
	</button>
	<h1 class="border-hairline flex min-w-0 items-center gap-2 border-l pl-5">
		<span class="font-display text-hi shrink-0 text-base font-bold tracking-wide">
			DTX EDITOR
		</span>
		<span class="text-base-text truncate text-sm">{title}</span>
	</h1>
	{#if difficulties.length > 1}
		<label
			class="text-base-text ml-auto flex max-w-[40%] shrink-0 items-center gap-3 text-[13px]"
		>
			Difficulty
			<select
				class="border-hairline bg-surface-2 font-mono-alt text-hi focus:border-cyan min-w-0 truncate rounded-md border px-3 py-1.5 text-sm font-semibold focus:outline-none"
				value={currentDtx}
				onchange={(e) => onSwitchDifficulty((e.target as HTMLSelectElement).value)}
				aria-label="Difficulty"
			>
				{#each difficulties as d (d.name)}<option value={d.name}>
						{d.name.replace(/\.dtx$/i, '').toUpperCase()}
					</option>{/each}
			</select>
		</label>
	{/if}
</header>
