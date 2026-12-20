<script lang="ts">
	import '../app.css';
	import { browser } from '$app/environment';
	import { PUBLIC_SIMFILE_BUCKET_URL } from '$env/static/public';
	import { Toaster } from '@skeletonlabs/skeleton-svelte';
	import { setFileProvider } from '@dtx/common/services/fileProvider';
	import type { Snippet } from 'svelte';
	import { onMount } from 'svelte';
	import toastStore from '@/lib/toaster';
	import { WebFileProvider } from '$lib/services/webFileProvider';

	interface Props {
		children?: Snippet;
	}

	let { children }: Props = $props();

	// Install the provider during instance init on the client so it is
	// registered before any child (SoundTab, Preview, ...) can call
	// getFileProvider(). Static subpath imports keep this safe during SSR.
	if (browser) {
		setFileProvider(new WebFileProvider(PUBLIC_SIMFILE_BUCKET_URL));
	}

	onMount(() => {
		if (import.meta.env.DEV || import.meta.env.VITE_E2E === 'true') {
			document.documentElement.dataset.e2eHydrated = 'true';
		}
	});
</script>

<Toaster toaster={toastStore} />
{@render children?.()}
