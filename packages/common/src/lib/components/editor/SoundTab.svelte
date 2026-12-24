<script lang="ts">
	import { onDestroy } from 'svelte';
	import { ChevronDown, Play, Plus } from '@lucide/svelte';
	import { store, editorSession } from '@dtx/common';
	import { SoundChip, type SimFile } from '@dtx/common';
	import { XAaudioContext } from '../../browser/audioDecoder';
	import { getFileProvider } from '../../services/fileProvider';

	interface Props {
		simfileID?: string;
		hasSimfile?: boolean;
		theme?: 'light' | 'dark';
		compact?: boolean;
	}

	let { simfileID, hasSimfile = false, theme = 'dark', compact = false }: Props = $props();

	// Theme-based classes
	const themeClasses = {
		light: {
			infoBox: 'bg-gray-100 text-gray-700',
			tableHead: 'bg-gray-100',
			tableRow: 'bg-white',
			border: 'border-gray-300',
			text: 'text-gray-700',
			textMuted: 'text-gray-500',
			input: 'bg-white text-gray-700 border-gray-300',
			link: 'text-blue-600 hover:text-blue-800',
			removeButton: 'border-red-300 text-red-600 hover:bg-red-50 hover:text-red-800'
		},
		dark: {
			infoBox: 'bg-slate-800/50 text-slate-200 backdrop-blur-sm border border-purple-500/20',
			tableHead: 'bg-slate-800/80 backdrop-blur-sm',
			tableRow: 'bg-slate-900/50 backdrop-blur-sm hover:bg-slate-800/50',
			border: 'border-purple-500/30',
			text: 'text-slate-200',
			textMuted: 'text-slate-400',
			input: 'music-input',
			link: 'text-cyan-400 hover:text-cyan-300',
			removeButton: 'border-red-400/50 text-red-400 hover:bg-red-500/20 hover:text-red-300'
		}
	};

	let classes = $derived(themeClasses[theme]);

	let soundChips: SoundChip[] = $state([]);
	let simfile: SimFile | null = null;
	let expandedChip = $state<number | null>(null);
	let activeNote: string = $state('01');
	let keyBindings: Record<string, string> = $state({}); // noteId -> key mapping
	let showToast = $state(false);
	let toastMessage = $state('');
	let toastType: 'warning' | 'error' = $state('warning');

	onDestroy(store.currentSoundChip.subscribe((value) => (soundChips = value)));
	onDestroy(store.currentSimfile.subscribe((value) => (simfile = value)));
	onDestroy(store.activeNote.subscribe((value) => (activeNote = value)));

	// The desktop app can only read back the four supported sound types and
	// up to the 10 MB its write command accepts.
	const SOUND_FILE_EXTENSIONS = ['.wav', '.ogg', '.mp3', '.xa'];
	const MAX_SOUND_FILE_BYTES = 10 * 1024 * 1024;

	// Blob URLs backing in-flight audition playback; revoked on ended/error
	// or when this tab is destroyed, never as soon as play() starts.
	const pendingAudioRevokes = new Set<() => void>();
	onDestroy(() => pendingAudioRevokes.forEach((revoke) => revoke()));

	function showToastMessage(message: string, type: 'warning' | 'error' = 'warning') {
		toastMessage = message;
		toastType = type;
		showToast = true;
		// Auto-hide toast after 4 seconds
		setTimeout(() => {
			showToast = false;
		}, 4000);
	}

	async function playAudio(file: string | File, volume: number = 100, chip?: SoundChip) {
		let soundFile: File | undefined;
		const volumeLevel = volume / 100;

		if (typeof file === 'string') {
			soundFile =
				chip?.file ??
				(await getFileProvider().getFile(simfileID ?? null, chip?.path || file)) ??
				simfile?.files.find((f) => f.name.toLowerCase() === file.toLowerCase());
			if (!soundFile) {
				showToastMessage(`Could not load sound file "${file}"`, 'error');
				return;
			}
		} else {
			soundFile = file;
		}

		if (soundFile) {
			try {
				if (soundFile.name.toLowerCase().endsWith('.xa')) {
					const source = XAaudioContext.createBufferSource();
					const gainNode = XAaudioContext.createGain();

					source.buffer = await XAaudioContext.decodeAudioData(
						await soundFile.arrayBuffer()
					);
					gainNode.gain.value = volumeLevel;

					source.connect(gainNode);
					gainNode.connect(XAaudioContext.destination);
					source.start();
				} else {
					const url = URL.createObjectURL(soundFile);
					const audio = new Audio(url);
					audio.volume = volumeLevel;
					let revoked = false;
					const revoke = () => {
						if (revoked) return;
						revoked = true;
						pendingAudioRevokes.delete(revoke);
						URL.revokeObjectURL(url);
					};
					pendingAudioRevokes.add(revoke);
					audio.addEventListener?.('ended', revoke, { once: true });
					audio.addEventListener?.('error', revoke, { once: true });
					try {
						await audio.play();
					} catch (error) {
						revoke();
						throw error;
					}
				}
			} catch (error) {
				console.error('Error playing audio:', error);
			}
		}
	}

	// A chart may define one number several times. Label and file belong to the
	// edited definition; volume and pan are one value per number.
	const replaceChip = (chip: SoundChip, updated: SoundChip): void => {
		store.currentSoundChip.set(
			soundChips.map((c) => {
				if (c === chip) return updated;
				if (c.id !== chip.id) return c;
				const sibling = c.clone();
				sibling.volume = updated.volume;
				sibling.pan = updated.pan;
				return sibling;
			})
		);
		editorSession.markUnsaved();
	};

	function changeFile(chip: SoundChip, file: File) {
		const extension = SOUND_FILE_EXTENSIONS.find((ext) =>
			file.name.toLowerCase().endsWith(ext)
		);
		if (!extension) {
			showToastMessage(
				`"${file.name}" is not a supported sound file. Use .wav, .ogg, .mp3 or .xa`,
				'error'
			);
			return;
		}
		if (file.size > MAX_SOUND_FILE_BYTES) {
			showToastMessage(`"${file.name}" is larger than 10 MB and cannot be used`, 'error');
			return;
		}
		const nextFileName = file.name;
		const updated = new SoundChip(
			chip.label,
			chip.id,
			chip.volume,
			chip.pan,
			nextFileName,
			file
		);
		// chip.path is the lookup path (lowercase name, with any directory
		// prefix); rebase its prefix onto the picked name's lowercase form so
		// provider lookups stay chart-relative after a pick-then-remove cycle.
		// An empty fileName means path is the bare directory prefix (e.g.
		// "song/") and is kept whole. A new or cleared chip has no path yet,
		// so its lookup key is just the picked name.
		updated.path = chip.path;
		updated.rebasePath(chip.fileName);
		if (!updated.path) updated.path = updated.fileName.toLowerCase();
		replaceChip(chip, updated);
	}

	function removeFile(chip: SoundChip) {
		// The writer emits an empty #WAV value so the chip's number and label
		// survive. The removed file's name goes, but its directory prefix stays
		// so a later pick can rebase into the same chart folder.
		const removed = new SoundChip(chip.label, chip.id, chip.volume, chip.pan, '');
		const nameLength = chip.fileName.length;
		if (nameLength > 0 && chip.path.toLowerCase().endsWith(chip.fileName.toLowerCase())) {
			removed.path = chip.path.slice(0, chip.path.length - nameLength);
		}
		replaceChip(chip, removed);
	}

	const handleNewSound = () => {
		// The first free number from 01 to ZZ; when all are used, say so and
		// add nothing.
		const used = new Set(soundChips.map((chip) => chip.id));
		let nextId: number | null = null;
		for (let id = 1; id < 36 * 36; id++) {
			if (!used.has(id)) {
				nextId = id;
				break;
			}
		}
		if (nextId === null) {
			showToastMessage('All sound numbers from 01 to ZZ are already in use', 'warning');
			return;
		}
		store.currentSoundChip.set([...soundChips, new SoundChip('', nextId, 100, 0, '')]);
		editorSession.markUnsaved();
		if (compact) expandedChip = nextId;
	};

	// Explicit edit handlers: the tab changed label, volume and pan in place
	// without telling the store, so the session never heard the edit.
	const editChip = (chip: SoundChip, edit: (updated: SoundChip) => void): void => {
		const updated = chip.clone();
		edit(updated);
		replaceChip(chip, updated);
	};

	// A change event that re-reports the loaded value (the browser can fire
	// one on blur after a programmatic value update during load) is no edit;
	// compare before marking so the session starts clean.
	const handleLabelChange = (chip: SoundChip, event: Event): void => {
		const value = (event.currentTarget as HTMLInputElement).value;
		if (chip.label === value) return;
		editChip(chip, (updated) => (updated.label = value));
	};

	const handleVolumeChange = (chip: SoundChip, event: Event): void => {
		const input = event.currentTarget as HTMLInputElement;
		const parsed = parseInt(input.value);
		const volume = Number.isNaN(parsed) ? chip.volume : Math.max(0, Math.min(100, parsed));
		// A rejected or clamped entry may leave the stored value as it was, so
		// the field is put back here rather than by a re-render.
		input.value = `${volume}`;
		if (volume === chip.volume) return;
		editChip(chip, (updated) => (updated.volume = volume));
	};

	const handlePanChange = (chip: SoundChip, event: Event): void => {
		// Pan clamps to -100..100 here; the writer never clamps.
		const input = event.currentTarget as HTMLInputElement;
		const parsed = parseInt(input.value);
		const pan = Number.isNaN(parsed) ? chip.pan : Math.max(-100, Math.min(100, parsed));
		input.value = `${pan}`;
		if (pan === chip.pan) return;
		editChip(chip, (updated) => (updated.pan = pan));
	};

	function selectActiveNote(noteId: string) {
		store.activeNote.set(noteId);
	}

	function setKeyBinding(noteId: string, key: string) {
		if (key) {
			keyBindings[noteId] = key.toLowerCase();
		} else {
			delete keyBindings[noteId];
		}
		// Update the store with key bindings
		store.keyBindings?.set(keyBindings);
	}

	function handleKeyInput(event: KeyboardEvent, noteId: string) {
		event.preventDefault();
		const key = event.key.toLowerCase();

		// Ignore modifier keys and special keys
		if (key.length > 1 && !['space', 'enter', 'backspace', 'delete'].includes(key)) {
			return;
		}

		// Clear binding if backspace or delete
		if (key === 'backspace' || key === 'delete') {
			setKeyBinding(noteId, '');
			return;
		}

		// Exclude reserved keys used by the editor
		const reservedKeys = ['q']; // Q is used for toggling editing mode
		if (reservedKeys.includes(key)) {
			showToastMessage(
				`Key "${key}" is reserved for editor controls and cannot be bound`,
				'error'
			);
			return;
		}

		// Check if key is already bound to another note
		const existingNoteId = Object.keys(keyBindings).find((id) => keyBindings[id] === key);
		if (existingNoteId && existingNoteId !== noteId) {
			showToastMessage(`Key "${key}" is already bound to note ${existingNoteId}`, 'warning');
			return;
		}

		setKeyBinding(noteId, key);
	}
</script>

<div class="flex flex-col space-y-2">
	{#if !(simfileID && hasSimfile)}
		<!-- Only show "New Sound" button for local charts -->
		<button class="music-btn-primary w-1/5" onclick={handleNewSound}>
			{#if compact}<Plus size={15} />{/if} New Sound
		</button>
	{/if}

	{#if compact}
		<ul class="sound-list">
			{#each soundChips as chip, index (index)}
				{@const id = chip.id.toString(36).toUpperCase().padStart(2, '0')}
				{@const name = chip.file?.name || chip.fileName}
				{@const expanded = expandedChip === chip.id}
				<li>
					<div class="sound-row">
						<button
							class="sound-id"
							aria-label={`Select sound ${id}`}
							aria-pressed={activeNote === id}
							title="Set as active note"
							onclick={() => selectActiveNote(id)}
						>
							{id}
						</button>
						<button
							class="sound-file"
							disabled={!name}
							title={name}
							onclick={() => playAudio(chip.file ?? chip.fileName, chip.volume, chip)}
						>
							<Play size={13} fill="currentColor" />
							<span class="truncate">{name || 'No file assigned'}</span>
						</button>
						<button
							class="sound-settings"
							aria-expanded={expanded}
							aria-label={`Sound ${id} settings`}
							onclick={() => (expandedChip = expanded ? null : chip.id)}
						>
							<ChevronDown size={16} class={expanded ? 'rotate-180' : ''} />
						</button>
					</div>
					{#if expanded}
						<div class="sound-options">
							<label>
								Label<input
									class="music-input"
									type="text"
									value={chip.label}
									onchange={(event) => handleLabelChange(chip, event)}
								/>
							</label>
							<label>
								Volume<input
									class="music-input"
									type="number"
									min="0"
									max="100"
									value={chip.volume}
									onchange={(event) => handleVolumeChange(chip, event)}
								/>
							</label>
							<label>
								Pan<input
									class="music-input"
									type="number"
									min="-100"
									max="100"
									value={chip.pan}
									onchange={(event) => handlePanChange(chip, event)}
								/>
							</label>
							<label>
								Key binding<input
									class="music-input"
									value={keyBindings[id] || ''}
									onkeydown={(event) => handleKeyInput(event, id)}
									placeholder="Press key"
									readonly
								/>
							</label>
							{#if chip.file}
								<button
									class="music-btn-secondary"
									onclick={() => removeFile(chip)}
								>
									Remove file
								</button>
							{:else}
								<input
									type="file"
									aria-label={`Choose sound ${id} file`}
									accept=".wav,.ogg,.mp3,.xa"
									onchange={(event) => {
										const file = event.currentTarget.files?.[0];
										if (file) changeFile(chip, file);
									}}
								/>
							{/if}
						</div>
					{/if}
				</li>
			{/each}
		</ul>
	{:else}
		<div class="overflow-auto" style="max-height: 80vh;">
			<table class="w-full border-collapse">
				<thead class={classes.tableHead}>
					<tr>
						<td class="w-[10%] border text-center {classes.border} {classes.text}">
							Active
						</td>
						<td class="w-[12%] border text-center {classes.border} {classes.text}">
							Label
						</td>
						<td class="w-[8%] border text-center {classes.border} {classes.text}">
							ID
						</td>
						<td class="w-[12%] border text-center {classes.border} {classes.text}">
							Volume
						</td>
						<td class="w-[12%] border text-center {classes.border} {classes.text}">
							Pan
						</td>
						<td class="w-[12%] border text-center {classes.border} {classes.text}">
							Key Binding
						</td>
						<td class="w-[34%] border text-center {classes.border} {classes.text}">
							File
						</td>
					</tr>
				</thead>
				<tbody>
					{#each soundChips as chip, index (index)}
						{@const chipId = chip.id.toString(36).toUpperCase().padStart(2, '0')}
						<tr
							class="{classes.tableRow} {activeNote === chipId
								? 'ring-2 ring-blue-500'
								: ''}"
						>
							<td class="border px-2 py-1 text-center {classes.border}">
								<button
									onclick={() => selectActiveNote(chipId)}
									class="rounded-full border-2 {activeNote === chipId
										? 'border-blue-500 bg-blue-500'
										: 'border-gray-500'} h-5 w-5 hover:border-blue-400"
									title="Set as active note"
								>
									{#if activeNote === chipId}
										<span class="block h-3 w-3 rounded-full bg-white"></span>
									{/if}
								</button>
							</td>
							<td class="border px-2 py-1 {classes.border}">
								<input
									type="text"
									value={chip.label}
									onchange={(e) => handleLabelChange(chip, e)}
									class="w-full text-center {classes.input}"
								/>
							</td>
							<td class="border px-2 py-1 text-center {classes.border}">
								<span class="font-mono text-sm {classes.text}">{chipId}</span>
							</td>
							<td class="border px-2 py-1 {classes.border}">
								<input
									type="number"
									value={chip.volume}
									onchange={(e) => handleVolumeChange(chip, e)}
									min="0"
									max="100"
									class="w-full text-center {classes.input}"
								/>
							</td>
							<td class="border px-2 py-1 {classes.border}">
								<input
									type="number"
									value={chip.pan}
									onchange={(e) => handlePanChange(chip, e)}
									min="-100"
									max="100"
									class="w-full text-center {classes.input}"
								/>
							</td>
							<td class="border px-2 py-1 {classes.border}">
								<input
									type="text"
									value={keyBindings[chipId] || ''}
									onkeydown={(e) => handleKeyInput(e, chipId)}
									placeholder="Press key"
									class="w-full text-center text-sm {classes.input}"
									readonly
								/>
							</td>

							<td class="border px-2 py-1 {classes.border}">
								{#if simfileID && hasSimfile}
									{#if chip.fileName}
										<button
											onclick={() => {
												playAudio(chip.fileName, chip.volume, chip);
											}}
											class="flex-1 text-left {classes.link} underline"
										>
											{chip.fileName}
										</button>
									{:else}
										<span class="text-sm italic {classes.textMuted}">
											No file assigned
										</span>
									{/if}
								{:else if chip.file}
									<!-- For local charts with files -->
									<div class="flex items-center space-x-2">
										<button
											onclick={() => {
												if (chip.file) {
													playAudio(chip.file, chip.volume);
												}
											}}
											class="flex-1 text-left {classes.link} underline"
										>
											{typeof chip.file === 'string'
												? chip.file
												: chip.file.name}
										</button>
										<button
											onclick={() => removeFile(chip)}
											class="rounded border px-2 py-1 text-xs {classes.removeButton}"
											title="Remove file"
										>
											✕
										</button>
									</div>
								{:else}
									<input
										type="file"
										accept=".wav,.ogg,.mp3,.xa"
										onchange={(e) => {
											const target = e.target as HTMLInputElement;
											if (target.files?.[0]) {
												changeFile(chip, target.files[0]);
											}
										}}
										class="w-full text-sm {classes.input} file:mr-2 file:cursor-pointer file:rounded file:border-0 file:bg-blue-500 file:px-3 file:py-1 file:text-sm file:text-white hover:file:bg-blue-600"
									/>
								{/if}
							</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	{/if}
</div>

<!-- Toast notifications -->
{#if showToast}
	<div
		class="fixed top-4 right-4 z-50 w-full max-w-sm"
		role="alert"
		aria-live="polite"
		aria-atomic="true"
	>
		<div
			class="flex items-center rounded-lg p-4 shadow-lg {toastType === 'error'
				? 'border-red-200 bg-red-50 text-red-800'
				: 'border-yellow-200 bg-yellow-50 text-yellow-800'} border"
		>
			<div class="flex-shrink-0">
				{#if toastType === 'error'}
					<svg
						class="h-5 w-5 text-red-400"
						fill="currentColor"
						viewBox="0 0 20 20"
						aria-hidden="true"
					>
						<path
							fill-rule="evenodd"
							d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7 4a1 1 0 11-2 0 1 1 0 012 0zm-1-9a1 1 0 00-1 1v4a1 1 0 102 0V6a1 1 0 00-1-1z"
							clip-rule="evenodd"
						/>
					</svg>
				{:else}
					<svg
						class="h-5 w-5 text-yellow-400"
						fill="currentColor"
						viewBox="0 0 20 20"
						aria-hidden="true"
					>
						<path
							fill-rule="evenodd"
							d="M8.257 3.099c.765-1.36 2.722-1.36 3.486 0l5.58 9.92c.75 1.334-.213 2.98-1.742 2.98H4.42c-1.53 0-2.493-1.646-1.743-2.98l5.58-9.92zM11 13a1 1 0 11-2 0 1 1 0 012 0zm-1-8a1 1 0 00-1 1v3a1 1 0 002 0V6a1 1 0 00-1-1z"
							clip-rule="evenodd"
						/>
					</svg>
				{/if}
			</div>
			<div class="ml-3 flex-1">
				<p class="text-sm font-medium">{toastMessage}</p>
			</div>
			<button
				type="button"
				class="-mx-1.5 -my-1.5 ml-auto inline-flex h-8 w-8 items-center justify-center rounded-lg p-1.5 {toastType ===
				'error'
					? 'text-red-500 hover:bg-red-100'
					: 'text-yellow-500 hover:bg-yellow-100'} focus:ring-2 focus:ring-offset-2 {toastType ===
				'error'
					? 'focus:ring-red-500'
					: 'focus:ring-yellow-500'}"
				onclick={() => (showToast = false)}
				aria-label="Close"
			>
				<span class="sr-only">Close</span>
				<svg class="h-3 w-3" aria-hidden="true" fill="none" viewBox="0 0 14 14">
					<path
						stroke="currentColor"
						stroke-linecap="round"
						stroke-linejoin="round"
						stroke-width="2"
						d="m1 1 6 6m0 0 6 6M7 7l6-6M7 7l-6 6"
					/>
				</svg>
			</button>
		</div>
	</div>
{/if}
