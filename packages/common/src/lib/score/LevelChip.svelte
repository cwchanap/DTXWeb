<script lang="ts">
	import { formatLevel } from './format';
	import { chartColumn } from './stats';
	import type { ScoreChart } from './types';

	let { chart }: { chart: ScoreChart } = $props();
</script>

<span class="level-chip" style:--c="var(--score-column-{chartColumn(chart)})" title={chart.label}>
	{formatLevel(chart.level)}
</span>

<style>
	.level-chip {
		display: inline-block;
		min-width: 58px;
		padding: 5px 9px;
		background: var(--c);
		color: #0a1122;
		font: 700 17px/1 var(--score-font-number);
		text-align: center;
		clip-path: polygon(7px 0, 100% 0, calc(100% - 7px) 100%, 0 100%);
	}

	@container score (max-width: 700px) {
		.level-chip {
			min-width: 52px;
			font-size: 15px;
		}
	}
</style>
