<script lang="ts">
	let {
		url,
		variant = 'picture'
	}: {
		url: string | null;
		/** A backdrop fills its parent and shows nothing when there is no cover. */
		variant?: 'picture' | 'backdrop';
	} = $props();

	let failedUrl = $state<string | null>(null);
	const visible = $derived(url !== null && url !== failedUrl);
</script>

{#if visible}
	<img
		class={variant}
		src={url}
		alt=""
		loading="lazy"
		decoding="async"
		onerror={() => (failedUrl = url)}
	/>
{:else if variant === 'picture'}
	<span class="picture no-cover" data-testid="cover-placeholder"></span>
{/if}

<style>
	.picture {
		display: block;
		flex: none;
		width: var(--cover-width, 56px);
		height: var(--cover-height, var(--cover-width, 56px));
		object-fit: cover;
		background: #1a2747;
	}

	.no-cover {
		background: linear-gradient(135deg, #22d3ee, #1b2a55 55%, #e879f9);
	}

	.backdrop {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		max-width: none;
		object-fit: cover;
		filter: var(--backdrop-filter, blur(3px) saturate(1.25));
		opacity: var(--backdrop-opacity, 0.42);
		transform: var(--backdrop-transform, none);
	}
</style>
