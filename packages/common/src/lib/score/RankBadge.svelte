<script lang="ts">
	import { rankArt } from './art';
	import type { ScoreRank } from './types';

	let { rank }: { rank: ScoreRank } = $props();
</script>

<img class="rank" src={rankArt[rank]} alt={rank} />

<style>
	.rank {
		flex: none;
		width: var(--rank-width, 54px);
		height: var(--rank-height, 60px);
		object-fit: contain;
	}
</style>
