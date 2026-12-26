import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Override global @testing-library/svelte mock with the actual library
vi.mock('@testing-library/svelte', async () => await vi.importActual('@testing-library/svelte'));
vi.mock('@lucide/svelte');

const { mockStore, MockSoundChip, mockXAaudioContext } = vi.hoisted(() => {
	let nextMockChipUid = 0;

	class MockSoundChip {
		label: string;
		id: number;
		volume: number;
		pan: number;
		fileName: string;
		path: string;
		// The real SoundChip carries the pick/remove marker the writer requires
		// to persist an otherwise-placeholder slot.
		fileTouched: boolean;
		file?: File;
		// The real SoundChip assigns a stable per-occurrence uid at birth; the
		// component carries it over replacements so keyed rows survive.
		uid: number;

		constructor(
			label: string,
			id: number,
			volume: number,
			pan: number,
			fileName: string,
			file?: File
		) {
			this.uid = nextMockChipUid++;
			this.label = label;
			this.id = id;
			this.volume = volume;
			this.pan = pan;
			this.fileName = fileName || '';
			// The web lookup path is lowercase (parseSoundChips sets it).
			this.path = (fileName || '').toLowerCase();
			this.fileTouched = false;
			this.file = file;
		}
	}

	const mockStore = {
		currentSoundChip: {
			subscribe: vi.fn((cb: (v: MockSoundChip[]) => void) => {
				cb([]);
				return () => {};
			}),
			set: vi.fn()
		},
		currentSimfile: {
			subscribe: vi.fn((cb: (v: null) => void) => {
				cb(null);
				return () => {};
			})
		},
		activeNote: {
			subscribe: vi.fn((cb: (v: string) => void) => {
				cb('01');
				return () => {};
			}),
			set: vi.fn()
		},
		keyBindings: {
			set: vi.fn()
		}
	};

	const mockXAaudioContext = {
		createBufferSource: vi.fn(() => ({ buffer: null, connect: vi.fn(), start: vi.fn() })),
		createGain: vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn() })),
		decodeAudioData: vi.fn(() =>
			Promise.resolve({
				duration: 0,
				numberOfChannels: 1,
				sampleRate: 44100,
				length: 0,
				getChannelData: vi.fn(() => new Float32Array(0))
			})
		),
		destination: {}
	};

	return { mockStore, MockSoundChip, mockXAaudioContext };
});

type MockSoundChipInstance = InstanceType<typeof MockSoundChip>;

const setCurrentSoundChips = (chips: MockSoundChipInstance[]): void => {
	mockStore.currentSoundChip.subscribe.mockImplementation((cb) => {
		cb(chips);
		return () => {};
	});
};

// Feed store.set() back into subscribers so the component re-renders the
// replacement chip like a real writable would.
const setWritableSoundChips = (initial: MockSoundChipInstance[]): void => {
	const listeners = new Set<(v: MockSoundChipInstance[]) => void>();
	let chips = initial;
	mockStore.currentSoundChip.subscribe.mockImplementation((cb) => {
		listeners.add(cb);
		cb(chips);
		return () => listeners.delete(cb);
	});
	mockStore.currentSoundChip.set.mockImplementation((next: MockSoundChipInstance[]) => {
		chips = next;
		listeners.forEach((cb) => cb(chips));
	});
};

vi.mock('@dtx/common', () => ({
	store: mockStore,
	SoundChip: MockSoundChip,
	editorSession: { markUnsaved: vi.fn() }
}));

vi.mock('../../browser/audioDecoder', () => ({
	XAaudioContext: mockXAaudioContext
}));

import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';
import { editorSession } from '@dtx/common';
import { setFileProvider, type IFileProvider } from '../../services/fileProvider';
import { DTXFile } from '../../chart/dtx';
import { patchChartText } from '../../chart/dtxWriter';
import SoundTab from './SoundTab.svelte';

// Real fileProvider module (not mocked) so the component's getFileProvider()
// resolves this fake; only getFile is exercised by playAudio.
const fileProvider: IFileProvider = {
	getFile: vi.fn(),
	setFile: vi.fn(),
	removeFile: vi.fn(),
	clearFiles: vi.fn(),
	getFileKeys: vi.fn()
};
const mockGetFile = vi.mocked(fileProvider.getFile);
setFileProvider(fileProvider);

// ── utility tests (no component rendering) ──────────────────────────────────

describe('SoundTab utilities', () => {
	describe('volume validation', () => {
		const isValidVolume = (volume: number): boolean => volume >= 0 && volume <= 100;

		it('should validate volume ranges correctly', () => {
			expect(isValidVolume(75)).toBe(true);
			expect(isValidVolume(0)).toBe(true);
			expect(isValidVolume(100)).toBe(true);
			expect(isValidVolume(-1)).toBe(false);
			expect(isValidVolume(101)).toBe(false);
			expect(isValidVolume(50.5)).toBe(true);
		});

		it('should handle edge cases for volume validation', () => {
			expect(isValidVolume(Number.NaN)).toBe(false);
			expect(isValidVolume(Number.POSITIVE_INFINITY)).toBe(false);
			expect(isValidVolume(Number.NEGATIVE_INFINITY)).toBe(false);
		});
	});

	describe('volume normalization', () => {
		const normalizeVolume = (volume: number): number => Math.max(0, Math.min(1, volume / 100));

		it('should normalize volume for audio playback', () => {
			expect(normalizeVolume(75)).toBe(0.75);
			expect(normalizeVolume(0)).toBe(0);
			expect(normalizeVolume(100)).toBe(1);
			expect(normalizeVolume(50)).toBe(0.5);
		});

		it('should clamp out-of-range volumes', () => {
			expect(normalizeVolume(150)).toBe(1);
			expect(normalizeVolume(-50)).toBe(0);
		});
	});

	describe('file type detection', () => {
		const isXAFile = (fileName: string): boolean => fileName.toLowerCase().endsWith('.xa');

		it('should detect XA files correctly', () => {
			expect(isXAFile('test.xa')).toBe(true);
			expect(isXAFile('test.XA')).toBe(true);
			expect(isXAFile('Test.Xa')).toBe(true);
			expect(isXAFile('file.with.dots.xa')).toBe(true);
		});

		it('should reject non-XA files', () => {
			expect(isXAFile('test.wav')).toBe(false);
			expect(isXAFile('test.mp3')).toBe(false);
			expect(isXAFile('test.xa.backup')).toBe(false);
			expect(isXAFile('testxa')).toBe(false);
		});
	});
});

// ── component rendering tests ────────────────────────────────────────────────

describe('SoundTab component', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockGetFile.mockResolvedValue(undefined);
		setCurrentSoundChips([]);
		mockStore.currentSimfile.subscribe.mockImplementation((cb: (v: null) => void) => {
			cb(null);
			return () => {};
		});
		mockStore.activeNote.subscribe.mockImplementation((cb: (v: string) => void) => {
			cb('01');
			return () => {};
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		delete (URL as unknown as Record<string, unknown>).createObjectURL;
	});

	it('renders table headers', () => {
		render(SoundTab);
		expect(screen.getByText('Active')).toBeInTheDocument();
		expect(screen.getByText('Label')).toBeInTheDocument();
		expect(screen.getByText('ID')).toBeInTheDocument();
		expect(screen.getByText('Volume')).toBeInTheDocument();
		expect(screen.getByText('Pan')).toBeInTheDocument();
		expect(screen.getByText('Key Binding')).toBeInTheDocument();
		expect(screen.getByText('File')).toBeInTheDocument();
	});

	it('shows New Sound button for local charts (no simfileID)', () => {
		render(SoundTab);
		expect(screen.getByText('New Sound')).toBeInTheDocument();
	});

	it('hides New Sound button for remote charts (simfileID provided with hasSimfile true)', () => {
		render(SoundTab, { props: { simfileID: 'sim-1', hasSimfile: true } });
		expect(screen.queryByText('New Sound')).not.toBeInTheDocument();
	});

	it('shows New Sound button when simfileID is set but hasSimfile is false (recovered draft)', () => {
		render(SoundTab, { props: { simfileID: 'sim-1', hasSimfile: false } });
		expect(screen.getByText('New Sound')).toBeInTheDocument();
	});

	it('clicking New Sound adds a chip to the store', async () => {
		render(SoundTab);
		await fireEvent.click(screen.getByText('New Sound'));
		expect(mockStore.currentSoundChip.set).toHaveBeenCalledWith(
			expect.arrayContaining([expect.objectContaining({ id: 1 })])
		);
	});

	it('clicking New Sound takes the first free number', async () => {
		const chip = new MockSoundChip('kick', 3, 100, 0, 'kick.wav');
		setCurrentSoundChips([chip]);
		render(SoundTab);
		await fireEvent.click(screen.getByText('New Sound'));
		expect(mockStore.currentSoundChip.set).toHaveBeenCalledWith(
			expect.arrayContaining([expect.objectContaining({ id: 1 })])
		);
	});

	// C5: a genuinely untouched placeholder stays transient — it must not be
	// marked as an unsaved change until the user fills it in.
	it('adding a placeholder slot does not mark the session until the slot is edited', async () => {
		setWritableSoundChips([]);
		render(SoundTab);
		vi.mocked(editorSession.markUnsaved).mockClear();
		await fireEvent.click(screen.getByText('New Sound'));
		expect(editorSession.markUnsaved).not.toHaveBeenCalled();

		// The slot's first real edit marks: typing a label into the new row.
		const labelInput = document
			.querySelectorAll('tbody tr')[0]
			?.querySelector('input[type="text"]');
		await fireEvent.input(labelInput!, { target: { value: 'Kick' } });
		expect(editorSession.markUnsaved).toHaveBeenCalledTimes(1);
	});

	// N1: keyed rows must survive a chip replacement — the focused input has
	// to stay the SAME DOM element or the first keystroke throws the user out
	// of the field they are typing in.
	it('keeps the focused label input across keystrokes in the table', async () => {
		const chip = new MockSoundChip('kick', 1, 100, 0, 'kick.wav');
		setWritableSoundChips([chip]);
		render(SoundTab);
		const label = document.querySelector('tbody tr input[type="text"]') as HTMLInputElement;
		label.focus();
		await fireEvent.input(label, { target: { value: 'H' } });

		// The chip object was replaced; the SAME input element must still be
		// mounted, still focused, holding what was typed.
		expect(document.querySelector('tbody tr input[type="text"]')).toBe(label);
		expect(document.activeElement).toBe(label);
		await fireEvent.input(label, { target: { value: 'Hello' } });
		expect(document.querySelector('tbody tr input[type="text"]')).toBe(label);
		expect(label.value).toBe('Hello');
		expect(document.activeElement).toBe(label);
		const stored = mockStore.currentSoundChip.set.mock.calls.at(-1)?.[0];
		expect(stored[0].label).toBe('Hello');
	});

	it('keeps the focused label input across keystrokes in the sound dock', async () => {
		const chip = new MockSoundChip('kick', 1, 100, 0, 'kick.wav');
		setWritableSoundChips([chip]);
		render(SoundTab, { props: { compact: true } });
		await fireEvent.click(screen.getByRole('button', { name: 'Sound 01 settings' }));
		const label = document.querySelector(
			'.sound-options input[type="text"]'
		) as HTMLInputElement;
		label.focus();
		await fireEvent.input(label, { target: { value: 'S' } });

		expect(document.querySelector('.sound-options input[type="text"]')).toBe(label);
		expect(document.activeElement).toBe(label);
		await fireEvent.input(label, { target: { value: 'Snare' } });
		expect(document.querySelector('.sound-options input[type="text"]')).toBe(label);
		expect(label.value).toBe('Snare');
		expect(document.activeElement).toBe(label);
	});

	it('keeps a multi-digit volume edit on the focused dock input', async () => {
		const chip = new MockSoundChip('kick', 1, 100, 0, 'kick.wav');
		setWritableSoundChips([chip]);
		render(SoundTab, { props: { compact: true } });
		await fireEvent.click(screen.getByRole('button', { name: 'Sound 01 settings' }));
		const volume = document.querySelector(
			'.sound-options input[type="number"]'
		) as HTMLInputElement;
		volume.focus();
		await fireEvent.input(volume, { target: { value: '5' } });

		expect(document.querySelector('.sound-options input[type="number"]')).toBe(volume);
		expect(document.activeElement).toBe(volume);
		await fireEvent.input(volume, { target: { value: '50' } });
		expect(document.querySelector('.sound-options input[type="number"]')).toBe(volume);
		expect(document.activeElement).toBe(volume);
		const stored = mockStore.currentSoundChip.set.mock.calls.at(-1)?.[0];
		expect(stored[0].volume).toBe(50);
	});

	// N2: volume and pan are ONE control set per id — an edit reaches every
	// occurrence of that id (the writer serializes them ID-level), while file
	// name and label stay per occurrence.
	it('applies a volume edit to every occurrence of the id, keeping file names per occurrence', async () => {
		const first = new MockSoundChip('kick', 1, 100, 0, 'a.wav');
		const second = new MockSoundChip('crash', 1, 100, 0, 'b.wav');
		setWritableSoundChips([first, second]);
		render(SoundTab);
		const rows = document.querySelectorAll('tbody tr');
		expect(rows).toHaveLength(2);
		const volume = rows[0].querySelector('input[type="number"]') as HTMLInputElement;

		await fireEvent.input(volume, { target: { value: '70' } });

		const stored = mockStore.currentSoundChip.set.mock.calls.at(-1)?.[0];
		expect(stored).toHaveLength(2);
		expect(stored[0].volume).toBe(70);
		expect(stored[1].volume).toBe(70);
		expect(stored[0].fileName).toBe('a.wav');
		expect(stored[1].fileName).toBe('b.wav');
		expect(stored[0].label).toBe('kick');
		expect(stored[1].label).toBe('crash');
	});

	// C5: add → pick → remove is an edit even though every value is back at
	// its default — the slot carries the touched marker the writer requires
	// to persist it.
	it('marks a slot as edited once a file was picked and then removed', async () => {
		setWritableSoundChips([]);
		render(SoundTab);
		await fireEvent.click(screen.getByText('New Sound'));

		const picker = document.querySelector('input[type="file"]') as HTMLInputElement;
		await fireEvent.change(picker, {
			target: { files: [new File(['picked'], 'kick.wav', { type: 'audio/wav' })] }
		});
		let stored = mockStore.currentSoundChip.set.mock.calls.at(-1)?.[0];
		expect(stored[0].fileName).toBe('kick.wav');

		await fireEvent.click(screen.getByTitle('Remove file'));
		stored = mockStore.currentSoundChip.set.mock.calls.at(-1)?.[0];
		expect(stored[0].fileName).toBe('');
		expect(stored[0].fileTouched).toBe(true);
		expect(editorSession.markUnsaved).toHaveBeenCalled();
	});

	// C5 (round 3): every replacement path must preserve every field — the
	// label and volume/pan replacements used to drop fileTouched, so a later
	// edit turned the touched slot back into an untouched placeholder that
	// the writer drops on save.
	it('add → pick → remove → type and clear a label → save keeps the empty slot', async () => {
		setWritableSoundChips([]);
		render(SoundTab);
		await fireEvent.click(screen.getByText('New Sound'));
		const picker = document.querySelector('input[type="file"]') as HTMLInputElement;
		await fireEvent.change(picker, {
			target: { files: [new File(['picked'], 'kick.wav', { type: 'audio/wav' })] }
		});
		await fireEvent.click(screen.getByTitle('Remove file'));
		const label = document.querySelector('tbody tr input[type="text"]') as HTMLInputElement;
		await fireEvent.input(label, { target: { value: 'Kick' } });
		await fireEvent.input(label, { target: { value: '' } });

		const chips = mockStore.currentSoundChip.set.mock.calls.at(-1)?.[0];
		const dtx = new DTXFile('#TITLE: t\r\n');
		await dtx.parse();
		const written = patchChartText(dtx, { sounds: chips });

		expect(written).toContain('#WAV01:');
		const reopened = new DTXFile(written);
		await reopened.parse();
		const reopenedChips = reopened.parseSoundChips();
		expect(reopenedChips).toHaveLength(1);
		expect(reopenedChips[0].id).toBe(1);
	});

	it('add → pick → remove → change and restore the volume → save keeps the empty slot', async () => {
		setWritableSoundChips([]);
		render(SoundTab);
		await fireEvent.click(screen.getByText('New Sound'));
		const picker = document.querySelector('input[type="file"]') as HTMLInputElement;
		await fireEvent.change(picker, {
			target: { files: [new File(['picked'], 'kick.wav', { type: 'audio/wav' })] }
		});
		await fireEvent.click(screen.getByTitle('Remove file'));
		let volume = document.querySelector('tbody tr input[type="number"]') as HTMLInputElement;
		await fireEvent.input(volume, { target: { value: '70' } });
		volume = document.querySelector('tbody tr input[type="number"]') as HTMLInputElement;
		await fireEvent.input(volume, { target: { value: '100' } });

		const chips = mockStore.currentSoundChip.set.mock.calls.at(-1)?.[0];
		const dtx = new DTXFile('#TITLE: t\r\n');
		await dtx.parse();
		const written = patchChartText(dtx, { sounds: chips });

		expect(written).toContain('#WAV01:');
		const reopened = new DTXFile(written);
		await reopened.parse();
		expect(reopened.parseSoundChips()).toHaveLength(1);
	});

	// I8: volume and pan take integer literals — parseInt('7.5') === 7 and
	// parseInt('1e2') === 1 would silently store truncated values.
	it('fractional and exponent volume text is never truncated and restores on blur', async () => {
		const chip = new MockSoundChip('kick', 1, 80, 0, 'kick.wav');
		setWritableSoundChips([chip]);
		render(SoundTab, { props: { compact: true } });
		await fireEvent.click(screen.getByRole('button', { name: 'Sound 01 settings' }));
		const volume = document.querySelector(
			'.sound-options input[type="number"]'
		) as HTMLInputElement;

		await fireEvent.input(volume, { target: { value: '7.5' } });
		expect(editorSession.markUnsaved).not.toHaveBeenCalled();
		let stored = mockStore.currentSoundChip.set.mock.calls.at(-1)?.[0];
		expect(stored?.[0]?.volume).toBeUndefined();
		await fireEvent.change(volume, { target: { value: '7.5' } });
		expect(volume.value).toBe('80');

		await fireEvent.input(volume, { target: { value: '1e2' } });
		expect(editorSession.markUnsaved).not.toHaveBeenCalled();
		stored = mockStore.currentSoundChip.set.mock.calls.at(-1)?.[0];
		expect(stored?.[0]?.volume).toBeUndefined();
		await fireEvent.change(volume, { target: { value: '1e2' } });
		expect(volume.value).toBe('80');
	});

	it('fractional and exponent pan text is never truncated and restores on blur', async () => {
		const chip = new MockSoundChip('kick', 1, 100, -30, 'kick.wav');
		setWritableSoundChips([chip]);
		render(SoundTab, { props: { compact: true } });
		await fireEvent.click(screen.getByRole('button', { name: 'Sound 01 settings' }));
		const numberInputs = document.querySelectorAll('.sound-options input[type="number"]');
		const pan = numberInputs[1] as HTMLInputElement;

		await fireEvent.input(pan, { target: { value: '-2.5' } });
		expect(editorSession.markUnsaved).not.toHaveBeenCalled();
		let stored = mockStore.currentSoundChip.set.mock.calls.at(-1)?.[0];
		expect(stored?.[0]?.pan).toBeUndefined();
		await fireEvent.change(pan, { target: { value: '-2.5' } });
		expect(pan.value).toBe('-30');

		await fireEvent.input(pan, { target: { value: '1e2' } });
		expect(editorSession.markUnsaved).not.toHaveBeenCalled();
		stored = mockStore.currentSoundChip.set.mock.calls.at(-1)?.[0];
		expect(stored?.[0]?.pan).toBeUndefined();
		await fireEvent.change(pan, { target: { value: '1e2' } });
		expect(pan.value).toBe('-30');
	});

	// C6: two #WAV01 definitions are two chips; editing one must not collapse
	// or overwrite the other.
	it('edits one of two duplicate-id chips without collapsing the other', async () => {
		const first = new MockSoundChip('kick', 1, 100, 0, 'a.wav');
		const second = new MockSoundChip('crash', 1, 100, 0, 'b.wav');
		setWritableSoundChips([first, second]);
		render(SoundTab);
		const rows = document.querySelectorAll('tbody tr');
		expect(rows).toHaveLength(2);
		const labelInputs = Array.from(rows).map((row) => row.querySelector('input[type="text"]')!);

		await fireEvent.input(labelInputs[0], { target: { value: 'First' } });

		const stored = mockStore.currentSoundChip.set.mock.calls.at(-1)?.[0];
		expect(stored).toHaveLength(2);
		expect(stored[0].label).toBe('First');
		expect(stored[0].fileName).toBe('a.wav');
		expect(stored[1].label).toBe('crash');
		expect(stored[1].fileName).toBe('b.wav');
	});

	it('a chart that already uses ZZ takes the first free number below it', async () => {
		const chips = [
			new MockSoundChip('kick', 1, 100, 0, 'kick.wav'),
			new MockSoundChip('zz', 1295, 100, 0, 'zz.wav')
		];
		setCurrentSoundChips(chips);
		render(SoundTab);
		await fireEvent.click(screen.getByText('New Sound'));
		expect(mockStore.currentSoundChip.set).toHaveBeenCalledWith(
			expect.arrayContaining([expect.objectContaining({ id: 2 })])
		);
	});

	it('a full chart says so and adds nothing', async () => {
		const chips = Array.from(
			{ length: 1295 },
			(_, i) => new MockSoundChip('', i + 1, 100, 0, '')
		);
		setCurrentSoundChips(chips);
		render(SoundTab);
		await fireEvent.click(screen.getByText('New Sound'));
		expect(mockStore.currentSoundChip.set).not.toHaveBeenCalled();
		expect(editorSession.markUnsaved).not.toHaveBeenCalled();
		expect(screen.getByRole('alert').textContent).toContain('already in use');
	});

	it('renders a chip row with correct ID (base-36)', () => {
		const chip = new MockSoundChip('kick', 1, 100, 0, 'kick.wav');
		setCurrentSoundChips([chip]);
		render(SoundTab);
		// id=1 -> base36='1' -> padded='01'
		expect(screen.getByText('01')).toBeInTheDocument();
	});

	it('clicking active button calls store.activeNote.set with chip ID', async () => {
		const chip = new MockSoundChip('kick', 1, 100, 0, 'kick.wav');
		setCurrentSoundChips([chip]);
		render(SoundTab);
		await fireEvent.click(screen.getByTitle('Set as active note'));
		expect(mockStore.activeNote.set).toHaveBeenCalledWith('01');
	});

	it('highlights the active chip with ring styling', () => {
		const chip = new MockSoundChip('kick', 1, 100, 0, 'kick.wav');
		setCurrentSoundChips([chip]);
		mockStore.activeNote.subscribe.mockImplementation((cb: (v: string) => void) => {
			cb('01');
			return () => {};
		});
		render(SoundTab);
		// Active chip row should have ring-2 class
		const row = document.querySelector('tr.ring-2');
		expect(row).toBeInTheDocument();
	});

	it('shows file upload input for local chip without a file', () => {
		const chip = new MockSoundChip('kick', 1, 100, 0, 'kick.wav');
		setCurrentSoundChips([chip]);
		render(SoundTab);
		expect(document.querySelector('input[type="file"]')).toBeInTheDocument();
	});

	it('shows chip file name as button for local chip with a file', () => {
		const file = new File(['content'], 'kick.wav', { type: 'audio/wav' });
		const chip = new MockSoundChip('kick', 1, 100, 0, 'kick.wav', file);
		setCurrentSoundChips([chip]);
		render(SoundTab);
		expect(screen.getByText('kick.wav')).toBeInTheDocument();
		// Should also have a remove button
		expect(screen.getByTitle('Remove file')).toBeInTheDocument();
	});

	it('removes file from chip when remove button clicked', async () => {
		const file = new File(['content'], 'kick.wav', { type: 'audio/wav' });
		const chip = new MockSoundChip('kick', 1, 100, 0, 'kick.wav', file);
		setCurrentSoundChips([chip]);
		render(SoundTab);
		await fireEvent.click(screen.getByTitle('Remove file'));
		expect(mockStore.currentSoundChip.set).toHaveBeenCalledWith(
			expect.arrayContaining([expect.not.objectContaining({ file: expect.anything() })])
		);
	});

	it('clears the authored name and lookup path on removal, keeping id and label', async () => {
		// The writer emits an empty #WAV value for a chip without a file, so
		// its number and label survive — the old file name must not linger.
		const file = new File(['content'], 'Kick.WAV', { type: 'audio/wav' });
		const chip = new MockSoundChip('Kick Drum', 1, 100, 0, 'Kick.WAV', file);
		chip.path = 'song/kick.wav';
		setCurrentSoundChips([chip]);
		render(SoundTab);
		await fireEvent.click(screen.getByTitle('Remove file'));

		const updated = mockStore.currentSoundChip.set.mock.calls[0]?.[0].find(
			(c: MockSoundChipInstance) => c.id === 1
		);
		expect(updated.fileName).toBe('');
		expect(updated.path).toBe('');
		expect(updated.label).toBe('Kick Drum');
		expect(updated.file).toBeUndefined();
	});

	it('auditions a desktop sample on demand through the file provider', async () => {
		const file = new File(['content'], 'song.wav', { type: 'audio/wav' });
		URL.createObjectURL = vi.fn(() => 'blob:mock-url');
		mockGetFile.mockResolvedValue(file);
		setCurrentSoundChips([new MockSoundChip('song', 1, 100, 0, 'song.wav')]);
		render(SoundTab, { props: { compact: true } });
		expect(mockGetFile).not.toHaveBeenCalled();
		await fireEvent.click(screen.getByRole('button', { name: 'song.wav' }));
		await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledWith(file));
		expect(mockGetFile).toHaveBeenCalledWith(null, 'song.wav');
	});

	it('keeps the blob URL alive until playback ends, then revokes it', async () => {
		const handlers = new Map<string, () => void>();
		const audio = {
			volume: 1,
			play: vi.fn().mockResolvedValue(undefined),
			addEventListener: vi.fn((event: string, cb: () => void) => handlers.set(event, cb))
		};
		vi.stubGlobal(
			'Audio',
			vi.fn(function (this: object) {
				Object.assign(this, audio);
			})
		);
		(URL as unknown as Record<string, unknown>).createObjectURL = vi.fn(() => 'blob:mock-url');
		const revokeObjectURL = vi.fn();
		(URL as unknown as Record<string, unknown>).revokeObjectURL = revokeObjectURL;
		const file = new File(['content'], 'kick.wav', { type: 'audio/wav' });
		setCurrentSoundChips([new MockSoundChip('kick', 1, 100, 0, 'kick.wav', file)]);

		render(SoundTab);
		await fireEvent.click(screen.getByText('kick.wav'));
		await waitFor(() => expect(audio.play).toHaveBeenCalled());
		// play() resolving only means playback started; revoking now would
		// break long sounds partway through in WKWebView/WebView2.
		expect(revokeObjectURL).not.toHaveBeenCalled();

		handlers.get('ended')?.();
		expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-url');
	});

	it('revokes the blob URL on destroy while playback is still running', async () => {
		const audio = {
			volume: 1,
			play: vi.fn().mockResolvedValue(undefined),
			addEventListener: vi.fn()
		};
		vi.stubGlobal(
			'Audio',
			vi.fn(function (this: object) {
				Object.assign(this, audio);
			})
		);
		(URL as unknown as Record<string, unknown>).createObjectURL = vi.fn(() => 'blob:mock-url');
		const revokeObjectURL = vi.fn();
		(URL as unknown as Record<string, unknown>).revokeObjectURL = revokeObjectURL;
		const file = new File(['content'], 'kick.wav', { type: 'audio/wav' });
		setCurrentSoundChips([new MockSoundChip('kick', 1, 100, 0, 'kick.wav', file)]);

		const { unmount } = render(SoundTab);
		await fireEvent.click(screen.getByText('kick.wav'));
		await waitFor(() => expect(audio.play).toHaveBeenCalled());
		expect(revokeObjectURL).not.toHaveBeenCalled();

		unmount();
		expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-url');
	});

	it('keeps desktop sample controls available from the compact sound list', async () => {
		setCurrentSoundChips([new MockSoundChip('Snare', 2, 75, 0, 'snare.wav')]);
		render(SoundTab, { props: { compact: true } });
		const select = screen.getByRole('button', { name: 'Select sound 02' });
		await fireEvent.click(select);
		expect(mockStore.activeNote.set).toHaveBeenCalledWith('02');
		const details = screen.getByRole('button', { name: 'Sound 02 settings' });
		expect(details).toHaveAttribute('aria-expanded', 'false');
		expect(screen.queryByLabelText('Volume')).toBeNull();
		await fireEvent.click(details);
		expect(details).toHaveAttribute('aria-expanded', 'true');
		expect(screen.getByLabelText('Choose sound 02 file')).toBeInTheDocument();
		expect(screen.getByLabelText('Volume')).toHaveValue(75);
		expect(screen.getByLabelText('Label')).toHaveValue('Snare');
	});

	it('plays local audio file when filename button clicked', async () => {
		const file = new File(['content'], 'kick.wav', { type: 'audio/wav' });
		(URL as unknown as Record<string, unknown>).createObjectURL = vi.fn(() => 'blob:mock-url');
		const chip = new MockSoundChip('kick', 1, 100, 0, 'kick.wav', file);
		setCurrentSoundChips([chip]);
		render(SoundTab);
		const fileBtn = screen.getByText('kick.wav');
		await fireEvent.click(fileBtn);
		expect(URL.createObjectURL).toHaveBeenCalled();
	});

	it('shows fileName as button for remote chip with fileName', () => {
		const chip = new MockSoundChip('kick', 1, 100, 0, 'snare.wav');
		setCurrentSoundChips([chip]);
		render(SoundTab, { props: { simfileID: 'sim-1', hasSimfile: true } });
		expect(screen.getByText('snare.wav')).toBeInTheDocument();
	});

	it('shows No file assigned for remote chip with empty fileName', () => {
		const chip = new MockSoundChip('kick', 1, 100, 0, '');
		setCurrentSoundChips([chip]);
		render(SoundTab, { props: { simfileID: 'sim-1', hasSimfile: true } });
		expect(screen.getByText('No file assigned')).toBeInTheDocument();
	});

	it('plays remote audio resolved through the file provider', async () => {
		const file = new File(['content'], 'snare.wav', { type: 'audio/wav' });
		(URL as unknown as Record<string, unknown>).createObjectURL = vi.fn(() => 'blob:mock-url');
		mockGetFile.mockResolvedValue(file);
		const chip = new MockSoundChip('snare', 1, 100, 0, 'snare.wav');
		setCurrentSoundChips([chip]);
		render(SoundTab, {
			props: { simfileID: 'sim-1', hasSimfile: true }
		});
		const fileBtn = screen.getByText('snare.wav');
		await fireEvent.click(fileBtn);
		await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledWith(file));
		expect(mockGetFile).toHaveBeenCalledWith('sim-1', 'snare.wav');
	});

	it('requests a remote chip sample by its path when set', async () => {
		const file = new File(['audio'], 'snare.wav', { type: 'audio/wav' });
		(URL as unknown as Record<string, unknown>).createObjectURL = vi.fn(() => 'blob:mock-url');
		mockGetFile.mockResolvedValue(file);
		const chip = new MockSoundChip('snare', 1, 100, 0, 'snare.wav');
		chip.path = 'song/snare.wav';
		setCurrentSoundChips([chip]);
		render(SoundTab, {
			props: { simfileID: 'sim-1', hasSimfile: true }
		});
		await fireEvent.click(screen.getByText('snare.wav'));
		await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledWith(file));
		expect(mockGetFile).toHaveBeenCalledWith('sim-1', 'song/snare.wav');
	});

	it('shows an error toast when no file source resolves', async () => {
		mockGetFile.mockResolvedValue(undefined);
		const chip = new MockSoundChip('snare', 1, 100, 0, 'snare.wav');
		setCurrentSoundChips([chip]);
		render(SoundTab, { props: { simfileID: 'sim-1', hasSimfile: true } });
		await fireEvent.click(screen.getByText('snare.wav'));
		await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
		expect(screen.getByRole('alert').textContent).toContain(
			'Could not load sound file "snare.wav"'
		);
	});

	it('falls back to simfile files when the provider misses', async () => {
		const file = new File(['audio'], 'snare.wav', { type: 'audio/wav' });
		(URL as unknown as Record<string, unknown>).createObjectURL = vi.fn(() => 'blob:mock-url');
		mockGetFile.mockResolvedValue(undefined);
		mockStore.currentSimfile.subscribe.mockImplementation((cb: (v: null) => void) => {
			cb({ files: [file] } as unknown as null);
			return () => {};
		});
		const chip = new MockSoundChip('snare', 1, 100, 0, 'snare.wav');
		setCurrentSoundChips([chip]);
		render(SoundTab, { props: { compact: true } });
		await fireEvent.click(screen.getByRole('button', { name: 'snare.wav' }));
		await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledWith(file));
	});

	it('auditions a picked file directly, without a provider lookup', async () => {
		const picked = new File(['picked'], 'kick.wav', { type: 'audio/wav' });
		const chip = new MockSoundChip('kick', 1, 100, 0, 'kick.wav');
		chip.path = 'song/kick.wav';
		setWritableSoundChips([chip]);
		(URL as unknown as Record<string, unknown>).createObjectURL = vi.fn(() => 'blob:mock-url');

		render(SoundTab, { props: { simfileID: 'sim-1', hasSimfile: true, compact: true } });

		await fireEvent.click(screen.getByRole('button', { name: 'Sound 01 settings' }));
		await fireEvent.change(screen.getByLabelText('Choose sound 01 file'), {
			target: { files: [picked] }
		});

		// The picked file wins over every provider lookup, chart-relative or not.
		await fireEvent.click(screen.getByRole('button', { name: 'kick.wav' }));
		await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledWith(picked));
		expect(mockGetFile).not.toHaveBeenCalled();
	});

	it('rebases onto the directory prefix when an empty-name chip picks a file', async () => {
		// Nested chart whose #WAV value is empty: editorSession still records
		// chip.path as the bare directory prefix ("song/").
		const chip = new MockSoundChip('empty', 1, 100, 0, '');
		chip.path = 'song/';
		setWritableSoundChips([chip]);

		render(SoundTab, { props: { simfileID: 'sim-1', hasSimfile: true, compact: true } });

		await fireEvent.click(screen.getByRole('button', { name: 'Sound 01 settings' }));
		await fireEvent.change(screen.getByLabelText('Choose sound 01 file'), {
			target: { files: [new File(['picked'], 'kick.wav', { type: 'audio/wav' })] }
		});

		// The rebase is what the store receives: prefix kept, name lowercased.
		await waitFor(() => {
			const updated = mockStore.currentSoundChip.set.mock.calls
				.at(-1)?.[0]
				.find((c: MockSoundChipInstance) => c.id === 1);
			expect(updated?.path).toBe('song/kick.wav');
			expect(updated?.fileName).toBe('kick.wav');
		});
	});

	it('plays XA file using XAaudioContext', async () => {
		const file = new File(['content'], 'kick.xa', { type: 'audio/xa' });
		file.arrayBuffer = vi.fn(() => Promise.resolve(new ArrayBuffer(0)));
		const chip = new MockSoundChip('kick', 1, 100, 0, 'kick.xa', file);
		setCurrentSoundChips([chip]);
		render(SoundTab);
		await fireEvent.click(screen.getByText('kick.xa'));
		await waitFor(() => expect(mockXAaudioContext.decodeAudioData).toHaveBeenCalled());
	});

	it('handles audio playback error gracefully (no throw)', async () => {
		// Make audio.play() reject to trigger the catch block at line 142-143
		const originalAudio = global.Audio;
		try {
			global.Audio = vi.fn().mockImplementation(() => ({
				play: vi.fn().mockRejectedValue(new Error('NotAllowedError')),
				volume: 1
			})) as unknown as typeof Audio;
			(URL as unknown as Record<string, unknown>).createObjectURL = vi.fn(
				() => 'blob:mock-url'
			);

			const file = new File(['content'], 'kick.wav', { type: 'audio/wav' });
			const chip = new MockSoundChip('kick', 1, 100, 0, 'kick.wav', file);
			setCurrentSoundChips([chip]);
			render(SoundTab);
			await fireEvent.click(screen.getByText('kick.wav'));
			// The error is swallowed — component should still be in the document
			await waitFor(() => expect(global.Audio).toHaveBeenCalled());
		} finally {
			global.Audio = originalAudio;
		}
	});

	it('assigns a file to a chip via file input change', async () => {
		const chip = new MockSoundChip('kick', 1, 100, 0, 'kick.wav');
		setCurrentSoundChips([chip]);
		render(SoundTab);
		const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
		const newFile = new File(['audio'], 'NewKick.WAV', { type: 'audio/wav' });
		await fireEvent.change(fileInput, { target: { files: [newFile] } });
		expect(mockStore.currentSoundChip.set).toHaveBeenCalledWith(
			expect.arrayContaining([
				// The authored name keeps its case; the lookup path is lowercase.
				expect.objectContaining({
					file: newFile,
					fileName: 'NewKick.WAV',
					path: 'newkick.wav'
				})
			])
		);
		expect(editorSession.markUnsaved).toHaveBeenCalled();
	});

	it('reports a removed file to the session', async () => {
		const file = new File(['content'], 'kick.wav', { type: 'audio/wav' });
		const chip = new MockSoundChip('kick', 1, 100, 0, 'kick.wav', file);
		setCurrentSoundChips([chip]);
		render(SoundTab);
		vi.mocked(editorSession.markUnsaved).mockClear();
		await fireEvent.click(screen.getByTitle('Remove file'));
		expect(editorSession.markUnsaved).toHaveBeenCalled();
	});

	it('limits the wide-layout sound picker to the four supported types', () => {
		const chip = new MockSoundChip('kick', 1, 100, 0, 'kick.wav');
		setCurrentSoundChips([chip]);
		render(SoundTab);
		const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
		expect(fileInput).toHaveAttribute('accept', '.wav,.ogg,.mp3,.xa');
	});

	it('limits the compact sound picker to the four supported types', async () => {
		const chip = new MockSoundChip('', 1, 100, 0, '');
		setCurrentSoundChips([chip]);
		render(SoundTab, { props: { compact: true } });
		await fireEvent.click(screen.getByRole('button', { name: 'Sound 01 settings' }));
		const fileInput = screen.getByLabelText('Choose sound 01 file');
		expect(fileInput).toHaveAttribute('accept', '.wav,.ogg,.mp3,.xa');
	});

	it('refuses sound files that are not .wav, .ogg, .mp3 or .xa', async () => {
		const chip = new MockSoundChip('kick', 1, 100, 0, 'kick.wav');
		setCurrentSoundChips([chip]);
		render(SoundTab);
		const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
		await fireEvent.change(fileInput, {
			target: { files: [new File(['x'], 'noise.txt')] }
		});
		expect(mockStore.currentSoundChip.set).not.toHaveBeenCalled();
		expect(editorSession.markUnsaved).not.toHaveBeenCalled();
		expect(screen.getByRole('alert').textContent).toContain('not a supported sound file');
	});

	it('refuses sound files larger than 10 MB', async () => {
		const chip = new MockSoundChip('kick', 1, 100, 0, 'kick.wav');
		setCurrentSoundChips([chip]);
		render(SoundTab);
		const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
		const bigFile = new File(['x'], 'big.wav', { type: 'audio/wav' });
		Object.defineProperty(bigFile, 'size', { value: 10 * 1024 * 1024 + 1 });
		await fireEvent.change(fileInput, { target: { files: [bigFile] } });
		expect(mockStore.currentSoundChip.set).not.toHaveBeenCalled();
		expect(screen.getByRole('alert').textContent).toContain('10 MB');
	});

	it('sets fileName from the chosen file for a new desktop sound, preserving case', async () => {
		const chip = new MockSoundChip('', 1, 100, 0, '');
		setCurrentSoundChips([chip]);
		render(SoundTab, { props: { compact: true } });
		await fireEvent.click(screen.getByRole('button', { name: 'Sound 01 settings' }));
		const newFile = new File(['audio'], 'KICK.WAV', { type: 'audio/wav' });
		await fireEvent.change(screen.getByLabelText('Choose sound 01 file'), {
			target: { files: [newFile] }
		});
		expect(mockStore.currentSoundChip.set).toHaveBeenCalledWith(
			expect.arrayContaining([
				expect.objectContaining({ id: 1, file: newFile, fileName: 'KICK.WAV' })
			])
		);
	});

	it('applies dark theme classes by default', () => {
		render(SoundTab);
		// Dark theme table head should have bg-slate-800/80
		const thead = document.querySelector('thead');
		expect(thead?.className).toContain('bg-slate-800');
	});

	it('applies light theme classes when theme=light', () => {
		render(SoundTab, { props: { theme: 'light' } });
		const thead = document.querySelector('thead');
		expect(thead?.className).toContain('bg-gray-100');
	});
});

// ── key binding tests ─────────────────────────────────────────────────────────

describe('SoundTab key binding', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockGetFile.mockReset();
		const chip = new MockSoundChip('kick', 1, 100, 0, 'kick.wav');
		setCurrentSoundChips([chip]);
		mockStore.currentSimfile.subscribe.mockImplementation((cb: (v: null) => void) => {
			cb(null);
			return () => {};
		});
		mockStore.activeNote.subscribe.mockImplementation((cb: (v: string) => void) => {
			cb('01');
			return () => {};
		});
	});

	it('sets key binding when a regular key is pressed', async () => {
		render(SoundTab);
		await fireEvent.keyDown(screen.getByPlaceholderText('Press key'), { key: 'a' });
		expect(mockStore.keyBindings.set).toHaveBeenCalled();
	});

	it('clears binding on Backspace', async () => {
		render(SoundTab);
		await fireEvent.keyDown(screen.getByPlaceholderText('Press key'), { key: 'Backspace' });
		expect(mockStore.keyBindings.set).toHaveBeenCalled();
	});

	it('clears binding on Delete', async () => {
		render(SoundTab);
		await fireEvent.keyDown(screen.getByPlaceholderText('Press key'), { key: 'Delete' });
		expect(mockStore.keyBindings.set).toHaveBeenCalled();
	});

	it('ignores modifier keys (Shift)', async () => {
		render(SoundTab);
		await fireEvent.keyDown(screen.getByPlaceholderText('Press key'), { key: 'Shift' });
		expect(mockStore.keyBindings.set).not.toHaveBeenCalled();
	});

	it('ignores modifier keys (Control)', async () => {
		render(SoundTab);
		await fireEvent.keyDown(screen.getByPlaceholderText('Press key'), { key: 'Control' });
		expect(mockStore.keyBindings.set).not.toHaveBeenCalled();
	});

	it('ignores ArrowUp key', async () => {
		render(SoundTab);
		await fireEvent.keyDown(screen.getByPlaceholderText('Press key'), { key: 'ArrowUp' });
		expect(mockStore.keyBindings.set).not.toHaveBeenCalled();
	});

	it('allows Enter key as a binding', async () => {
		render(SoundTab);
		await fireEvent.keyDown(screen.getByPlaceholderText('Press key'), { key: 'Enter' });
		expect(mockStore.keyBindings.set).toHaveBeenCalled();
	});

	it('shows error toast when reserved key q is pressed', async () => {
		render(SoundTab);
		await fireEvent.keyDown(screen.getByPlaceholderText('Press key'), { key: 'q' });
		const alert = screen.getByRole('alert');
		expect(alert).toBeInTheDocument();
		expect(alert.textContent).toContain('"q" is reserved');
	});

	it('closes toast when close button clicked', async () => {
		render(SoundTab);
		await fireEvent.keyDown(screen.getByPlaceholderText('Press key'), { key: 'q' });
		expect(screen.getByRole('alert')).toBeInTheDocument();
		await fireEvent.click(screen.getByLabelText('Close'));
		expect(screen.queryByRole('alert')).not.toBeInTheDocument();
	});

	it('shows warning toast when key is already bound to another note', async () => {
		// Two chips — bind 'a' to chip 1, then try to bind 'a' to chip 2
		const chip1 = new MockSoundChip('kick', 1, 100, 0, 'kick.wav');
		const chip2 = new MockSoundChip('snare', 2, 100, 0, 'snare.wav');
		setCurrentSoundChips([chip1, chip2]);
		render(SoundTab);

		const keyInputs = screen.getAllByPlaceholderText('Press key');
		// Bind 'a' to the first chip
		await fireEvent.keyDown(keyInputs[0], { key: 'a' });
		// Try to bind 'a' again to the second chip — should show warning
		await fireEvent.keyDown(keyInputs[1], { key: 'a' });
		const alert = screen.getByRole('alert');
		expect(alert).toBeInTheDocument();
		expect(alert.textContent).toContain('"a" is already bound');
	});

	it('updates chip label via input change', async () => {
		const chip = new MockSoundChip('kick', 1, 100, 0, 'kick.wav');
		setCurrentSoundChips([chip]);
		render(SoundTab);
		const labelInput = document.querySelector(
			'input[type="text"]:not([placeholder])'
		) as HTMLInputElement;
		await fireEvent.input(labelInput, { target: { value: 'snare' } });
		// The store receives the edited chip; the session hears the edit.
		const updated = mockStore.currentSoundChip.set.mock.calls
			.at(-1)?.[0]
			.find((c: MockSoundChipInstance) => c.id === 1);
		expect(updated.label).toBe('snare');
		expect(chip.label).toBe('kick');
		expect(editorSession.markUnsaved).toHaveBeenCalled();
	});

	it('commits a volume edit on input, before the field ever blurs', async () => {
		const chip = new MockSoundChip('kick', 1, 80, 0, 'kick.wav');
		setCurrentSoundChips([chip]);
		render(SoundTab);
		const inputs = document.querySelectorAll('input[type="number"]');
		await fireEvent.input(inputs[0], { target: { value: '90' } });
		const updated = mockStore.currentSoundChip.set.mock.calls
			.at(-1)?.[0]
			.find((c: MockSoundChipInstance) => c.id === 1);
		expect(updated.volume).toBe(90);
		expect(editorSession.markUnsaved).toHaveBeenCalledTimes(1);
	});

	it('a cleared volume never stores NaN and restores the committed value on blur', async () => {
		const chip = new MockSoundChip('kick', 1, 80, 0, 'kick.wav');
		setCurrentSoundChips([chip]);
		render(SoundTab);
		const inputs = document.querySelectorAll('input[type="number"]');

		// Clearing the field fires input with '': transiently invalid, so the
		// chip keeps its committed volume and the session hears no edit.
		await fireEvent.input(inputs[0], { target: { value: '' } });
		const stored = mockStore.currentSoundChip.set.mock.calls
			.at(-1)?.[0]
			.find((c: MockSoundChipInstance) => c.id === 1);
		expect(stored?.volume ?? chip.volume).not.toBeNaN();
		expect(editorSession.markUnsaved).not.toHaveBeenCalled();

		// Leaving the field with the empty value restores the committed volume.
		await fireEvent.change(inputs[0], { target: { value: '' } });
		expect((inputs[0] as HTMLInputElement).value).toBe('80');
		expect(editorSession.markUnsaved).not.toHaveBeenCalled();
	});

	it('updates chip pan via input change', async () => {
		const chip = new MockSoundChip('kick', 1, 100, 0, 'kick.wav');
		setCurrentSoundChips([chip]);
		render(SoundTab);
		const inputs = document.querySelectorAll('input[type="number"]');
		await fireEvent.input(inputs[1], { target: { value: '50' } });
		const updated = mockStore.currentSoundChip.set.mock.calls
			.at(-1)?.[0]
			.find((c: MockSoundChipInstance) => c.id === 1);
		expect(updated.pan).toBe(50);
		expect(editorSession.markUnsaved).toHaveBeenCalled();
	});

	it('rejects out-of-range typed values by restoring the chip value on blur', async () => {
		const chip = new MockSoundChip('kick', 1, 100, 0, 'kick.wav');
		setCurrentSoundChips([chip]);
		render(SoundTab);
		const inputs = document.querySelectorAll('input[type="number"]');
		expect(inputs[1]).toHaveAttribute('min', '-100');
		expect(inputs[1]).toHaveAttribute('max', '100');

		// Typing 150 fires input transiently: the chip never holds it.
		await fireEvent.input(inputs[1], { target: { value: '150' } });
		expect(mockStore.currentSoundChip.set).not.toHaveBeenCalled();
		expect(editorSession.markUnsaved).not.toHaveBeenCalled();

		// Leaving the field restores the chip's pan instead of substituting a
		// clamped value.
		await fireEvent.change(inputs[1], { target: { value: '150' } });
		expect((inputs[1] as HTMLInputElement).value).toBe('0');
		const stored = mockStore.currentSoundChip.set.mock.calls
			.at(-1)?.[0]
			.find((c: MockSoundChipInstance) => c.id === 1);
		expect(stored?.pan ?? chip.pan).toBe(0);
		expect(editorSession.markUnsaved).not.toHaveBeenCalled();
	});

	it('plays a remote chip file held in memory without a provider lookup', async () => {
		const fallbackFile = new File(['audio'], 'snare.wav', { type: 'audio/wav' });
		const createObjectURLFn = vi.fn(() => 'blob:mock-url');
		(URL as unknown as Record<string, unknown>).createObjectURL = createObjectURLFn;
		mockGetFile.mockResolvedValue(undefined);

		const chip = new MockSoundChip('snare', 1, 100, 0, 'snare.wav');
		chip.file = fallbackFile;
		setCurrentSoundChips([chip]);

		render(SoundTab, {
			props: { simfileID: 'sim-1', hasSimfile: true }
		});

		await fireEvent.click(screen.getByText('snare.wav'));

		await waitFor(() => expect(createObjectURLFn).toHaveBeenCalled());
		expect(mockGetFile).not.toHaveBeenCalled();
	});
});
