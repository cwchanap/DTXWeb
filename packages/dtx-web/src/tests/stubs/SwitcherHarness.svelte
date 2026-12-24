<script lang="ts">
	import DTXSwitcherModal from '../../lib/components/editor/modals/DTXSwitcherModal.svelte';

	let show = $state(true);

	// Test hook: reopen in the same synchronous turn a Modal-originated close
	// just ran, so Svelte batches the show false→true writes and the modal's
	// $effect only ever sees the final value.
	export function reopen() {
		show = true;
	}
</script>

<DTXSwitcherModal bind:show />
