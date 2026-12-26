<script lang="ts">
	import { onDestroy } from 'svelte';
	import { ChevronDown, Play, Plus } from '@lucide/svelte';
	import { store, editorSession } from '@dtx/common';
	import { SoundChip, type SimFile } from '@dtx/common';
	import { XAaudioContext } from '../../browser/audioDecoder';
	import { getFileProvider } from '../../services/fileProvider';
	import { parseIntegerField } from '../../utils/parseIntegerField';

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
	// The expanded row, tracked by chip OBJECT: duplicate definitions of one
	// id (#WAV01 twice) are separate chips with separate rows.
	let expandedChip = $state<SoundChip | null>(null);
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
		// The occurrence key rides the replacement, so the keyed row — and the
		// picker the user just used — stays mounted.
		updated.uid = chip.uid;
		// Picking a file is an edit: the slot must survive a later remove.
		updated.fileTouched = true;
		// chip.path is the lookup path (lowercase name, with any directory
		// prefix); rebase its prefix onto the picked name's lowercase form so
		// provider lookups stay chart-relative after a pick-then-remove cycle.
		// An empty fileName means path is the bare directory prefix (e.g.
		// "song/") and is kept whole.
		if (chip.path) {
			const nameLength = chip.fileName.length;
			const keepsPrefix =
				nameLength === 0 || chip.path.toLowerCase().endsWith(chip.fileName.toLowerCase());
			updated.path = keepsPrefix
				? chip.path.slice(0, chip.path.length - nameLength) + updated.fileName.toLowerCase()
				: chip.path;
		}
		replaceChip(chip, updated);
		editorSession.markUnsaved();
	}

	function removeFile(chip: SoundChip) {
		// The writer emits an empty #WAV value so the chip's number and label
		// survive; the authored file name and its lookup path go with the
		// removed file.
		const updated = new SoundChip(chip.label, chip.id, chip.volume, chip.pan, '');
		updated.uid = chip.uid;
		// Removing the picked file is an edit too — the slot survives the save.
		updated.fileTouched = true;
		replaceChip(chip, updated);
		editorSession.markUnsaved();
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
		const chip = new SoundChip('', nextId, 100, 0, '');
		store.currentSoundChip.set([...soundChips, chip]);
		// An untouched placeholder stays transient (the writer drops it, and
		// no edit has been made to mark); its first real edit marks unsaved.
		if (compact) expandedChip = chip;
	};

	// Explicit edit handlers: the tab changed label, volume and pan in place
	// without telling the store, so the session never heard the edit.
	const replaceChip = (chip: SoundChip, updated: SoundChip): void => {
		// By OBJECT identity: duplicate definitions of one id are separate
		// chips, so replacing by id would collapse or overwrite the other.
		store.currentSoundChip.set(soundChips.map((c) => (c === chip ? updated : c)));
		if (expandedChip === chip) expandedChip = updated;
	};
	// Every replacement path preserves every field: dropping fileTouched here
	// turned an add → pick → remove slot back into an untouched placeholder
	// the writer drops on save.
	const withEdits = (chip: SoundChip, edit: (updated: SoundChip) => void): SoundChip => {
		const updated = new SoundChip(
			chip.label,
			chip.id,
			chip.volume,
			chip.pan,
			chip.fileName,
			chip.file
		);
		updated.path = chip.path;
		// Same occurrence, new value: keep the key so the focused row input is
		// never destroyed mid-typing.
		updated.uid = chip.uid;
		updated.fileTouched = chip.fileTouched;
		edit(updated);
		return updated;
	};
	const editChip = (chip: SoundChip, edit: (updated: SoundChip) => void): void => {
		// By OBJECT identity: duplicate definitions of one id are separate
		// chips, so replacing by id would collapse or overwrite the other.
		replaceChip(chip, withEdits(chip, edit));
		editorSession.markUnsaved();
	};

	// Label edits commit on `input` like every other field — a save pressed
	// while the field still has focus must write the typed label. A change
	// event that re-reports the loaded value (the browser can fire one on
	// blur after a programmatic value update during load) is no edit; compare
	// before marking so the session starts clean.
	const handleLabelInput = (chip: SoundChip, event: Event): void => {
		const value = (event.currentTarget as HTMLInputElement).value;
		if (chip.label === value) return;
		editChip(chip, (updated) => (updated.label = value));
	};

	// Volume and pan are one control set per id in DTX: the reader loads a
	// single value for all occurrences and the writer serializes them
	// ID-level, so an edit updates every occurrence of that id. File name and
	// label stay per occurrence (editChip).
	const editChipControl = (chip: SoundChip, edit: (updated: SoundChip) => void): void => {
		const previous = soundChips;
		const next = previous.map((c) => (c.id !== chip.id ? c : withEdits(c, edit)));
		store.currentSoundChip.set(next);
		if (expandedChip !== null) {
			const at = previous.indexOf(expandedChip);
			if (at !== -1 && previous[at].id === chip.id) expandedChip = next[at];
		}
		editorSession.markUnsaved();
	};

	// Edits commit on `input` — a save pressed while the field still has focus
	// must write the typed value — and only an in-domain integer LITERAL may
	// reach the chip (parseIntegerField, never parseInt's silent truncation):
	// a transient invalid one (mid-typing) is ignored without marking. On
	// change (blur or Enter) an out-of-domain value restores the committed
	// chip value instead of storing NaN or silently clamping.
	const volumeDomain = (value: number): boolean =>
		Number.isInteger(value) && value >= 0 && value <= 100;
	const panDomain = (value: number): boolean =>
		Number.isInteger(value) && value >= -100 && value <= 100;

	const handleVolumeInput = (chip: SoundChip, event: Event): void => {
		const parsed = parseIntegerField((event.currentTarget as HTMLInputElement).value);
		if (parsed === null || !volumeDomain(parsed) || chip.volume === parsed) return;
		editChipControl(chip, (updated) => (updated.volume = parsed));
	};

	const handleVolumeChange = (chip: SoundChip, event: Event): void => {
		const parsed = parseIntegerField((event.currentTarget as HTMLInputElement).value);
		if (parsed !== null && volumeDomain(parsed)) return;
		(event.currentTarget as HTMLInputElement).value = String(chip.volume);
	};

	const handlePanInput = (chip: SoundChip, event: Event): void => {
		const parsed = parseIntegerField((event.currentTarget as HTMLInputElement).value);
		if (parsed === null || !panDomain(parsed) || chip.pan === parsed) return;
		editChipControl(chip, (updated) => (updated.pan = parsed));
	};

	const handlePanChange = (chip: SoundChip, event: Event): void => {
		const parsed = parseIntegerField((event.currentTarget as HTMLInputElement).value);
		if (parsed !== null && panDomain(parsed)) return;
		(event.currentTarget as HTMLInputElement).value = String(chip.pan);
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
			{#each soundChips as chip (chip.uid)}
				{@const id = chip.id.toString(36).toUpperCase().padStart(2, '0')}
				{@const name = chip.file?.name || chip.fileName}
				{@const expanded = expandedChip === chip}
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
							onclick={() => (expandedChip = expanded ? null : chip)}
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
									oninput={(event) => handleLabelInput(chip, event)}
								/>
							</label>
							<label>
								Volume<input
									class="music-input"
									type="number"
									min="0"
									max="100"
									value={chip.volume}
									oninput={(event) => handleVolumeInput(chip, event)}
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
									oninput={(event) => handlePanInput(chip, event)}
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
					{#each soundChips as chip (chip.uid)}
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
									oninput={(e) => handleLabelInput(chip, e)}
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
									oninput={(e) => handleVolumeInput(chip, e)}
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
									oninput={(e) => handlePanInput(chip, e)}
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
