<script lang="ts">
	import { ArrowLeft, Save } from '@lucide/svelte';
	interface Props {
		songName: string | null;
		simFileId?: string;
		difficulties: { name: string }[];
		currentDtx: string;
		onBack: () => void;
		onSwitchDifficulty: (name: string) => void;
		hasUnsavedChanges: boolean;
		/** Disabled while the session has not delivered the chart's import. */
		saveDisabled?: boolean;
		onSave: () => void;
	}
	let {
		songName,
		simFileId,
		difficulties,
		currentDtx,
		onBack,
		onSwitchDifficulty,
		hasUnsavedChanges,
		saveDisabled = false,
		onSave
	}: Props = $props();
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
		<!-- Direct child of the bar so max-w resolves against the bar: the
			picker alone keeps the 40% cap it had before the Save button joined. -->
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
	<!-- Mockup `.ib.pri`: #ff2d9b on #190b19, radius 6px, min-width 42px; the
		unsaved dot is `.nd`: 12px, #ffb020, 2px ring in the bar colour. -->
	<button
		type="button"
		data-testid="save-button"
		aria-label={hasUnsavedChanges ? 'Save — unsaved changes' : 'Save'}
		title="Save"
		disabled={saveDisabled}
		class="relative flex h-9 w-auto min-w-[42px] shrink-0 items-center justify-center rounded-md bg-[#ff2d9b] px-2 text-[#190b19] hover:brightness-110 disabled:pointer-events-none disabled:opacity-50"
		class:ml-auto={difficulties.length <= 1}
		onclick={onSave}
	>
		<Save size={19} strokeWidth={2} />
		{#if hasUnsavedChanges}
			<span
				data-testid="unsaved-dot"
				aria-hidden="true"
				class="absolute -top-1 -right-1 h-3 w-3 rounded-full border-2 border-[#12101f] bg-[#ffb020]"
			></span>
		{/if}
	</button>
</header>
