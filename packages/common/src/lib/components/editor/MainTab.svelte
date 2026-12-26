<script lang="ts">
	import { get } from 'svelte/store';

	import { EventBus } from '../../game/EventBus';
	import EventType from '../../game/EventType';
	import { onMount } from 'svelte';
	import { store, editorSession } from '@dtx/common';
	import { DTXFile } from '@dtx/common';
	import { parseIntegerField } from '../../utils/parseIntegerField';

	let { compact = false }: { compact?: boolean } = $props();

	let dtxFile: DTXFile | null = $state(null);
	let measureCount = $state(10);
	let title = $state('');
	let artist = $state('');
	let comment = $state('');
	let bpm = $state(120);
	let level = $state(0);
	let gotoMeasure = $state(0);
	let isPreviewing = $state(false);
	let gridSpacing = $state(16);
	let cellHeight = $state(25); // Default cell height in pixels

	const gridSpacingOptions = [
		{ value: 8, label: '8th' },
		{ value: 12, label: '12th' },
		{ value: 16, label: '16th' },
		{ value: 24, label: '24th' },
		{ value: 48, label: '48th' },
		{ value: 64, label: '64th' }
	];

	const gridButtonBase =
		'inline-flex items-center justify-center border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-500/50 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900 disabled:opacity-50 disabled:pointer-events-none px-2 py-1 text-xs first:rounded-l-md last:rounded-r-md not-first:-ml-px focus-visible:z-10';
	const gridButtonSelected = 'bg-purple-600 text-white border-purple-600 hover:bg-purple-700';
	const gridButtonUnselected =
		'bg-slate-800/50 text-slate-300 border-purple-500/30 hover:bg-slate-700/50 hover:text-slate-200';

	// The number inputs' max attribute only constrains the spinner; typed
	// values still reach handleMeasureChange, so the bound lives here too.
	// DTX measure headers are three digits with zero-based indices 0-999,
	// so a chart may contain 1000 measures.
	const MAX_MEASURE_COUNT = 1000;
	const MAX_MEASURE_INDEX = MAX_MEASURE_COUNT - 1;

	// Explicit edit handlers: writing every field back to the store on each
	// load would look like an edit, so only a real field change reports itself
	// to the session. Edits commit on `input` — a save pressed while the field
	// still has focus must write the typed value, not the loaded one — and the
	// handler compares against the loaded value before marking: an event that
	// re-reports the loaded value is no edit.
	const applySavedField =
		(apply: (dtx: DTXFile, value: string) => boolean) =>
		(event: Event): void => {
			if (!dtxFile) return;
			const value = (event.currentTarget as HTMLInputElement).value;
			if (!apply(dtxFile, value)) return;
			store.currentDtxFile.set(dtxFile);
			editorSession.markUnsaved();
		};

	const handleTitleInput = applySavedField((dtx, value) => {
		if (dtx.title === value) return false;
		dtx.title = value;
		return true;
	});
	const handleArtistInput = applySavedField((dtx, value) => {
		if (dtx.artist === value) return false;
		dtx.artist = value;
		return true;
	});
	const handleCommentInput = applySavedField((dtx, value) => {
		if (dtx.comment === value) return false;
		dtx.comment = value;
		return true;
	});
	// Numeric domains: BPM is a positive finite decimal, level an integer
	// 0–999. While typing, a transient invalid value is ignored — the model
	// keeps its committed value and nothing is marked. On change (blur or
	// Enter) an invalid value is restored to the committed one instead of
	// storing NaN or silently substituting a default.
	const restoreBpmField = () => {
		bpm = dtxFile?.bpm ?? 0;
	};
	const handleBpmInput = applySavedField((dtx, value) => {
		const parsed = parseFloat(value);
		if (!Number.isFinite(parsed) || parsed <= 0) return false;
		if (dtx.bpm === parsed) return false;
		dtx.bpm = parsed;
		return true;
	});
	const handleBpmChange = (event: Event): void => {
		const parsed = parseFloat((event.currentTarget as HTMLInputElement).value);
		if (Number.isFinite(parsed) && parsed > 0) return;
		restoreBpmField();
	};
	const restoreLevelField = () => {
		level = dtxFile?.level ?? 0;
	};
	const handleLevelInput = applySavedField((dtx, value) => {
		const parsed = parseIntegerField(value);
		if (parsed === null || parsed < 0 || parsed > 999) return false;
		if (dtx.level === parsed) return false;
		dtx.level = parsed;
		return true;
	});
	const handleLevelChange = (event: Event): void => {
		const input = event.currentTarget as HTMLInputElement;
		const parsed = parseIntegerField(input.value);
		if (parsed !== null && parsed >= 0 && parsed <= 999) return;
		restoreLevelField();
		// Svelte skips rewriting an equal number (the bind reads 1e2 as the
		// committed 100), so the committed digits go into the DOM directly —
		// the same restore the sound handlers do.
		input.value = String(dtxFile?.level ?? 0);
	};

	function handleMeasureChange() {
		// Same contract as cell height: only an in-range integer may reach the
		// scene/store — fractional or empty input would throw in
		// buildTimingInput's `new Array(measureCount)`. The store still holds
		// the last committed count because set() runs only on success, so
		// restore from it.
		if (
			!Number.isInteger(measureCount) ||
			measureCount < 1 ||
			measureCount > MAX_MEASURE_COUNT
		) {
			EventBus.emit(
				EventType.VALIDATION_ERROR,
				`Number of measures must be an integer between 1 and ${MAX_MEASURE_COUNT}`
			);
			measureCount = get(store.measureCount);
			return;
		}
		store.measureCount.set(measureCount);
		EventBus.emit(EventType.MEASURE_UPDATE, measureCount);
	}

	function handleGotoMeasure() {
		EventBus.emit(EventType.MEASURE_GOTO, gotoMeasure);
	}

	function handleGridSpacingChange() {
		EventBus.emit(EventType.GRID_SPACING_UPDATE, gridSpacing);
	}

	function handleCellHeightApply() {
		// Validate cell height range
		if (cellHeight < 5 || cellHeight > 100) {
			EventBus.emit(
				EventType.VALIDATION_ERROR,
				'Cell height must be between 5 and 100 pixels'
			);
			return;
		}
		EventBus.emit(EventType.CELL_HEIGHT_UPDATE, cellHeight);
	}

	$effect(() => {
		handleGridSpacingChange();
	});

	onMount(() => {
		const unsubPreview = store.isPreviewing.subscribe((value) => {
			isPreviewing = value;
		});
		const unsubMeasure = store.measureCount.subscribe((value) => {
			measureCount = value;
		});
		const dtxFileUnsubscribe = store.currentDtxFile.subscribe((value) => {
			dtxFile = value;
			title = dtxFile?.title ?? '';
			artist = dtxFile?.artist ?? '';
			comment = dtxFile?.comment ?? '';
			bpm = dtxFile?.bpm ?? 0;
			level = dtxFile?.level ?? 0;
		});

		// Cleanup function
		return () => {
			unsubPreview();
			unsubMeasure();
			dtxFileUnsubscribe();
		};
	});
</script>

<div class="flex flex-col space-y-2" class:chart-fields={compact}>
	<!-- Text input fields (full width) -->
	<div class="flex items-center space-x-2">
		<label class="w-[15%] text-slate-300 2xl:w-1/3" for="title-input">
			{compact ? 'Title' : 'Title:'}
		</label>
		<input
			id="title-input"
			class="music-input w-[85%] 2xl:w-2/3"
			type="text"
			bind:value={title}
			oninput={handleTitleInput}
		/>
	</div>
	<div class="flex items-center space-x-2">
		<label class="w-[15%] text-slate-300 2xl:w-1/3" for="artist-input">
			{compact ? 'Artist' : 'Artist:'}
		</label>
		<input
			id="artist-input"
			class="music-input w-[85%] 2xl:w-2/3"
			type="text"
			bind:value={artist}
			oninput={handleArtistInput}
		/>
	</div>
	<div class="flex items-center space-x-2">
		<label class="w-[15%] text-slate-300 2xl:w-1/3" for="comment-input">
			{compact ? 'Comment' : 'Comment:'}
		</label>
		<input
			id="comment-input"
			class="music-input w-[85%] 2xl:w-2/3"
			type="text"
			bind:value={comment}
			oninput={handleCommentInput}
		/>
	</div>

	<!-- Numeric input fields (fixed width) -->
	<div class="flex items-center space-x-2">
		<label class="w-[15%] text-slate-300 2xl:w-1/3" for="bpm-input">
			{compact ? 'BPM' : 'BPM:'}
		</label>
		<input
			id="bpm-input"
			class="music-input w-24"
			type="number"
			bind:value={bpm}
			oninput={handleBpmInput}
			onchange={handleBpmChange}
			disabled={isPreviewing}
		/>
	</div>
	<div class="flex items-center space-x-2">
		<label class="w-[15%] text-slate-300 2xl:w-1/3" for="level-input">
			{compact ? 'Level' : 'Level:'}
		</label>
		<input
			id="level-input"
			class="music-input w-24"
			type="number"
			min="0"
			max="999"
			bind:value={level}
			oninput={handleLevelInput}
			onchange={handleLevelChange}
		/>
	</div>
	<div class="flex items-center space-x-2">
		<label class="w-[15%] text-slate-300 2xl:w-1/3" for="measure-input">
			{compact ? 'Measures' : 'Number of Measures:'}
		</label>
		<input
			id="measure-input"
			type="number"
			class="music-input w-24"
			min="1"
			max={MAX_MEASURE_COUNT}
			bind:value={measureCount}
			onchange={handleMeasureChange}
			disabled={isPreviewing}
		/>
	</div>
	<div class="flex items-center space-x-2">
		<span id="grid-spacing-label" class="w-[15%] text-slate-300 2xl:w-1/3">
			{compact ? 'Grid spacing' : 'Grid Spacing:'}
		</span>
		<div
			role="group"
			aria-labelledby="grid-spacing-label"
			class="inline-flex rounded-md shadow-sm"
		>
			{#each gridSpacingOptions as option (option.value)}
				{@const selected = gridSpacing === option.value}
				<button
					type="button"
					class={[
						gridButtonBase,
						{
							[gridButtonSelected]: selected,
							[gridButtonUnselected]: !selected,
							'z-10': selected
						}
					]}
					aria-pressed={selected}
					disabled={isPreviewing}
					onclick={() => (gridSpacing = option.value)}
				>
					{option.label}
				</button>
			{/each}
		</div>
	</div>
	<div class="flex items-center space-x-2">
		<label class="w-[15%] text-slate-300 2xl:w-1/3" for="cell-height-input">
			{compact ? 'Cell height' : 'Cell Height:'}
		</label>
		<div class="flex items-center space-x-2">
			<input
				id="cell-height-input"
				type="number"
				class="music-input w-16"
				min="5"
				max="100"
				bind:value={cellHeight}
				onkeydown={(e) => e.key === 'Enter' && handleCellHeightApply()}
				disabled={isPreviewing}
			/>
			<span class="text-xs text-slate-400">px</span>
			<button
				class="music-btn-secondary px-2 py-1 text-sm"
				onclick={handleCellHeightApply}
				disabled={isPreviewing}
			>
				Apply
			</button>
		</div>
	</div>
	<div class="flex items-center space-x-2">
		<label class="w-[15%] text-slate-300 2xl:w-1/3" for="goto-input">
			{compact ? 'Go to measure' : 'Go to Measure:'}
		</label>
		<div class="flex items-center space-x-2">
			<input
				id="goto-input"
				type="number"
				class="music-input w-24"
				min="0"
				max={MAX_MEASURE_INDEX}
				bind:value={gotoMeasure}
				disabled={isPreviewing}
			/>
			<button
				class="music-btn-secondary px-2 py-1"
				onclick={handleGotoMeasure}
				disabled={isPreviewing}
			>
				Go
			</button>
		</div>
	</div>
</div>
