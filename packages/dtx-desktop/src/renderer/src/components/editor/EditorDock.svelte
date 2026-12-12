<script lang="ts">
	import { AudioLines, ChevronDown, SlidersHorizontal, Headphones } from '@lucide/svelte';
	import { getFileProvider } from '@dtx/common';
	import { MainTab, SoundTab, PreviewTab } from '@dtx/common/components';

	interface Props {
		simfileId: string | null;
		isEditorReady?: boolean;
		chartLoadError?: string | null;
		validationError?: string | null;
	}
	let {
		simfileId,
		isEditorReady = false,
		chartLoadError = null,
		validationError = null
	}: Props = $props();

	let open = $state({ main: true, sound: true, playback: false });
	const loadLocalFile = (name: string) => getFileProvider().getFile(null, name);
	const toggle = (k: 'main' | 'sound' | 'playback') => (open[k] = !open[k]);
</script>

<div class="editor-dock bg-surface-1 h-full overflow-y-auto">
	<section>
		<button
			class="dock-heading"
			onclick={() => toggle('main')}
			aria-expanded={open.main}
			aria-label="Chart Info"
		>
			<SlidersHorizontal size={16} /> Chart info <ChevronDown
				size={15}
				class={open.main ? 'rotate-180 transition' : 'transition'}
			/>
		</button>
		{#if open.main}
			<div class="dock-content">
				{#if chartLoadError}<div
						class="border-red/40 bg-red/10 text-red mb-3 rounded-md border p-2 text-xs"
					>
						{chartLoadError}
					</div>{/if}
				{#if validationError}<div
						class="border-red/40 bg-red/10 text-red mb-3 rounded-md border p-2 text-xs"
					>
						{validationError}
					</div>{/if}
				<MainTab compact />
			</div>
		{/if}
	</section>
	<section>
		<button
			class="dock-heading"
			onclick={() => toggle('sound')}
			aria-expanded={open.sound}
			aria-label="Sounds"
		>
			<AudioLines size={16} /> Sounds <ChevronDown
				size={15}
				class={open.sound ? 'rotate-180 transition' : 'transition'}
			/>
		</button>
		{#if open.sound}<div class="dock-content">
				<SoundTab simfileID={simfileId} {loadLocalFile} />
			</div>{/if}
	</section>
	<section>
		<button
			class="dock-heading"
			onclick={() => toggle('playback')}
			aria-expanded={open.playback}
			aria-label="Playback"
		>
			<Headphones size={16} /> Playback <ChevronDown
				size={15}
				class={open.playback ? 'rotate-180 transition' : 'transition'}
			/>
		</button>
		{#if open.playback}<div class="dock-content"><PreviewTab {isEditorReady} /></div>{/if}
	</section>
</div>
