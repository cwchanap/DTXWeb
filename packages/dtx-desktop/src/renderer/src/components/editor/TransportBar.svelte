<script lang="ts">
	import { Play, Square } from '@lucide/svelte';
	import { store } from '@dtx/common';
	import { EventBus, EventType } from '@dtx/common/game';

	interface Props {
		isEditorReady?: boolean;
	}
	let { isEditorReady = false }: Props = $props();

	let isPreviewing = $state(false);
	let bpm = $state(120);
	let measures = $state(0);
	let zoom = $state(25);

	$effect(() => {
		const u1 = store.isPreviewing.subscribe((v) => (isPreviewing = v));
		const u2 = store.currentDtxFile.subscribe((v) => (bpm = v?.bpm ?? 120));
		const u3 = store.measureCount.subscribe((v) => (measures = v));
		return () => {
			u1();
			u2();
			u3();
		};
	});

	const handlePlay = () => {
		const next = !isPreviewing;
		store.isPreviewing.set(next);
		if (next) EventBus.emit(EventType.START_PREVIEW, bpm);
		else EventBus.emit(EventType.STOP_PREVIEW);
	};
	const handleZoom = (e: Event) => {
		zoom = Number((e.target as HTMLInputElement).value);
		EventBus.emit(EventType.CELL_HEIGHT_UPDATE, zoom);
	};
</script>

<div class="border-hairline bg-surface-1 flex h-16 shrink-0 items-center gap-7 border-t px-5">
	<button
		class="bg-magenta flex h-9 w-24 items-center justify-center gap-2 rounded-md text-sm font-semibold text-[#190b19] transition hover:brightness-110 disabled:opacity-50"
		onclick={handlePlay}
		disabled={!isEditorReady}
		aria-label={isPreviewing ? 'Stop preview' : 'Play preview'}
	>
		{#if isPreviewing}<Square size={15} fill="currentColor" /> Stop{:else}<Play
				size={15}
				fill="currentColor"
			/> Play{/if}
	</button>
	<div class="flex items-baseline gap-2">
		<span class="font-display text-base-text text-xs font-semibold tracking-wider">BPM</span>
		<span class="text-hi font-mono-alt text-base font-semibold">{bpm}</span>
	</div>
	<div class="flex items-baseline gap-2">
		<span class="font-display text-base-text text-xs font-semibold tracking-wider">
			MEASURES
		</span>
		<span class="text-hi font-mono-alt text-base font-semibold">{measures}</span>
	</div>
	<label
		class="font-display text-base-text ml-auto flex items-center gap-3 text-xs font-semibold tracking-wider"
	>
		ZOOM
		<input
			type="range"
			min="8"
			max="48"
			value={zoom}
			oninput={handleZoom}
			disabled={!isEditorReady}
			aria-label="Zoom"
			class="accent-cyan w-32 disabled:opacity-50"
		/>
	</label>
</div>
