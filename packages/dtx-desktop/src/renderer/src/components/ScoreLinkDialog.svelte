<script lang="ts">
	import { onMount } from 'svelte';
	import { _ } from 'svelte-i18n';
	import { Check, Cloud, CloudOff, Search, WandSparkles, X } from '@lucide/svelte';
	import { formatLevel, type SimfileModel } from '@dtx/common';
	import { normalizeText, type ScoreSong } from '@dtx/common/score';
	import { LEAVE_UNLINKED } from '../lib/scoreSource';

	interface Props {
		song: ScoreSong;
		cloudSongs: SimfileModel[];
		linkedTo: SimfileModel | undefined;
		/** Cloud song id to the title of the local song it is linked to. */
		owners: ReadonlyMap<string, string>;
		/** The saved choice, or undefined when the song is matched automatically. */
		choice: string | undefined;
		/** Cloud chart id of each chart of the song. */
		matches: (string | null)[];
		onChoose: (choice: string | null) => void;
		onPickChart: (chartId: string, cloudChartId: string) => void;
		onClose: () => void;
	}

	let {
		song,
		cloudSongs,
		linkedTo,
		owners,
		choice,
		matches,
		onChoose,
		onPickChart,
		onClose
	}: Props = $props();

	let query = $state('');
	let dialog: HTMLElement;
	let searchInput: HTMLInputElement;
	const found = $derived(
		cloudSongs.filter(({ title, artist }) =>
			normalizeText(`${title} ${artist}`).includes(normalizeText(query))
		)
	);

	onMount(() => {
		const opener = document.activeElement;
		searchInput.focus();
		return () => opener instanceof HTMLElement && opener.focus();
	});

	/** Moves the focus round from the last control to the first, or back with Shift. */
	const handleTab = (event: KeyboardEvent): void => {
		const controls = [
			...dialog.querySelectorAll<HTMLElement>('button:not(:disabled), input, select')
		];
		const [first, last] = event.shiftKey
			? [controls.at(-1), controls[0]]
			: [controls[0], controls.at(-1)];
		const focused = document.activeElement;
		if (focused !== last && dialog.contains(focused)) return;
		event.preventDefault();
		first?.focus();
	};

	const handleKeydown = (event: KeyboardEvent): void => {
		if (event.key === 'Tab') handleTab(event);
		if (event.key !== 'Escape' || event.isComposing) return;
		event.preventDefault();
		onClose();
	};

	const handleBackdropClick = (event: MouseEvent): void => {
		if (event.target === event.currentTarget) onClose();
	};
</script>

<!-- On the window, as focus leaves the dialog when the focused button turns disabled. -->
<svelte:window onkeydown={handleKeydown} />

<!-- svelte-ignore a11y_click_events_have_key_events -->
<div
	bind:this={dialog}
	class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
	role="dialog"
	aria-modal="true"
	aria-labelledby="score-link-title"
	tabindex="-1"
	onclick={handleBackdropClick}
>
	<div
		class="border-hairline bg-surface-1 flex max-h-full w-full max-w-xl flex-col gap-4 overflow-hidden rounded-xl border p-5 shadow-xl"
	>
		<div class="flex items-start gap-3">
			<div class="min-w-0 flex-1">
				<h2 id="score-link-title" class="text-hi truncate text-lg font-semibold">
					{song.title}
				</h2>
				<p
					class="mt-1 flex items-center gap-2 text-sm {linkedTo
						? 'text-cyan'
						: 'text-dim'}"
				>
					{#if linkedTo}
						<Cloud size={16} aria-hidden="true" />
						{$_('score.link.linked', { values: { title: linkedTo.title } })}
					{:else}
						<CloudOff size={16} aria-hidden="true" />
						{$_('score.link.not_linked')}
					{/if}
				</p>
			</div>
			<button
				class="text-faint hover:bg-surface-2 hover:text-hi rounded-lg p-1"
				aria-label={$_('score.link.close')}
				onclick={onClose}
			>
				<X size={20} />
			</button>
		</div>

		{#if linkedTo}
			<div class="flex flex-col gap-2">
				{#each song.charts as chart, index (chart.id)}
					<label class="flex items-center gap-3 text-sm">
						<span class="text-hi flex-1">
							{chart.label || $_('score.drums_fallback')}
							<span class="text-dim ml-1">{chart.level?.toFixed(2) ?? ''}</span>
						</span>
						<select
							class="border-hairline bg-surface-2 text-hi w-56 rounded border px-2 py-1"
							value={matches[index] ?? ''}
							onchange={(event) => onPickChart(chart.id, event.currentTarget.value)}
						>
							<option value="">{$_('score.none')}</option>
							{#each linkedTo.dtxFiles as { id, label, level } (id)}
								<option value={String(id)}>{label} {formatLevel(level)}</option>
							{/each}
						</select>
					</label>
				{/each}
			</div>
		{/if}

		<label
			class="border-hairline bg-surface-2 focus-within:border-cyan flex items-center gap-2 rounded-lg border px-3 py-2"
		>
			<Search size={16} class="text-faint" aria-hidden="true" />
			<input
				bind:this={searchInput}
				bind:value={query}
				type="search"
				class="text-hi placeholder-faint min-w-0 flex-1 bg-transparent outline-none"
				placeholder={$_('score.link.search_placeholder')}
				aria-label={$_('score.link.search_placeholder')}
			/>
		</label>

		<ul class="min-h-24 flex-1 overflow-y-auto">
			{#each found as cloud (cloud.id)}
				{@const owner = owners.get(String(cloud.id))}
				<li>
					<button
						class="hover:bg-surface-2 flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left -outline-offset-2"
						onclick={() => onChoose(String(cloud.id))}
					>
						<span class="min-w-0 flex-1">
							<span class="text-hi block truncate">{cloud.title}</span>
							<span class="text-dim block truncate text-sm">{cloud.artist}</span>
						</span>
						{#if cloud.id === linkedTo?.id}
							<Check size={18} class="text-cyan" aria-hidden="true" />
						{:else if owner}
							<span class="text-faint max-w-40 truncate text-xs">
								{$_('score.link.linked', { values: { title: owner } })}
							</span>
						{/if}
					</button>
				</li>
			{:else}
				<li class="text-dim p-6 text-center text-sm">{$_('score.link.no_results')}</li>
			{/each}
		</ul>

		<div class="flex flex-wrap justify-end gap-2">
			<button
				class="border-hairline hover:bg-surface-2 flex items-center gap-2 rounded-lg border px-3 py-1.5 text-sm disabled:opacity-50"
				disabled={choice === LEAVE_UNLINKED}
				onclick={() => onChoose(LEAVE_UNLINKED)}
			>
				<CloudOff size={16} aria-hidden="true" />{$_('score.link.leave_unlinked')}
			</button>
			<button
				class="border-hairline hover:bg-surface-2 flex items-center gap-2 rounded-lg border px-3 py-1.5 text-sm disabled:opacity-50"
				disabled={choice === undefined}
				onclick={() => onChoose(null)}
			>
				<WandSparkles size={16} aria-hidden="true" />{$_('score.link.automatic')}
			</button>
		</div>
	</div>
</div>
