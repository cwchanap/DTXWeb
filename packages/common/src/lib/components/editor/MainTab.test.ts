import { describe, it, expect, vi, beforeEach } from 'vitest';

// Use the real testing library (override global setup mock)
vi.mock('@testing-library/svelte', async () => await vi.importActual('@testing-library/svelte'));

type MockDtxFile = {
	title: string;
	artist: string;
	comment: string;
	bpm: number;
	level: number;
};

const { mockEmit, mockStore } = vi.hoisted(() => {
	const mockEmit = vi.fn();
	const mockStore = {
		isPreviewing: {
			subscribe: vi.fn((cb: (v: boolean) => void) => {
				cb(false);
				return () => {};
			}),
			set: vi.fn()
		},
		measureCount: {
			subscribe: vi.fn((cb: (v: number) => void) => {
				cb(10);
				return () => {};
			}),
			set: vi.fn()
		},
		currentDtxFile: {
			subscribe: vi.fn((cb: (v: MockDtxFile | null) => void) => {
				cb(null);
				return () => {};
			}),
			set: vi.fn()
		}
	};
	return { mockEmit, mockStore };
});

vi.mock('@dtx/common', () => ({
	store: mockStore,
	DTXFile: vi.fn(),
	editorSession: { markUnsaved: vi.fn() }
}));

vi.mock('../../game/EventBus', () => ({
	EventBus: { on: vi.fn(), off: vi.fn(), emit: mockEmit }
}));

vi.mock('../../game/EventType', () => ({
	default: {
		MEASURE_UPDATE: 'measure-update',
		MEASURE_GOTO: 'measure-goto',
		GRID_SPACING_UPDATE: 'grid-spacing-update',
		CELL_HEIGHT_UPDATE: 'cell-height-update',
		VALIDATION_ERROR: 'validation-error'
	}
}));

import { render, screen, fireEvent, waitFor, within } from '@testing-library/svelte';
import { editorSession } from '@dtx/common';
import MainTab from './MainTab.svelte';

describe('MainTab', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockStore.isPreviewing.subscribe.mockImplementation((cb: (v: boolean) => void) => {
			cb(false);
			return () => {};
		});
		mockStore.measureCount.subscribe.mockImplementation((cb: (v: number) => void) => {
			cb(10);
			return () => {};
		});
		mockStore.currentDtxFile.subscribe.mockImplementation(
			(cb: (v: MockDtxFile | null) => void) => {
				cb(null);
				return () => {};
			}
		);
	});

	it('renders Title input', () => {
		render(MainTab);
		expect(screen.getByLabelText('Title:')).toBeInTheDocument();
	});

	it('renders Artist input', () => {
		render(MainTab);
		expect(screen.getByLabelText('Artist:')).toBeInTheDocument();
	});

	it('renders Comment input', () => {
		render(MainTab);
		expect(screen.getByLabelText('Comment:')).toBeInTheDocument();
	});

	it('renders BPM input', () => {
		render(MainTab);
		expect(screen.getByLabelText('BPM:')).toBeInTheDocument();
	});

	it('renders Level input', () => {
		render(MainTab);
		expect(screen.getByLabelText('Level:')).toBeInTheDocument();
	});

	it('renders Number of Measures input', () => {
		render(MainTab);
		expect(screen.getByLabelText('Number of Measures:')).toBeInTheDocument();
	});

	it('renders Cell Height Apply button', () => {
		render(MainTab);
		expect(screen.getByRole('button', { name: 'Apply' })).toBeInTheDocument();
	});

	it('renders Go to Measure Go button', () => {
		render(MainTab);
		expect(screen.getByRole('button', { name: 'Go' })).toBeInTheDocument();
	});

	it('emits MEASURE_UPDATE when measure count changes', async () => {
		render(MainTab);
		const input = screen.getByLabelText('Number of Measures:');
		await fireEvent.change(input);
		expect(mockEmit).toHaveBeenCalledWith('measure-update', expect.anything());
	});

	it('emits MEASURE_GOTO when Go button clicked', async () => {
		render(MainTab);
		const btn = screen.getByRole('button', { name: 'Go' });
		await fireEvent.click(btn);
		expect(mockEmit).toHaveBeenCalledWith('measure-goto', expect.anything());
	});

	it('emits CELL_HEIGHT_UPDATE when Apply button clicked with valid height', async () => {
		render(MainTab);
		const btn = screen.getByRole('button', { name: 'Apply' });
		await fireEvent.click(btn);
		expect(mockEmit).toHaveBeenCalledWith('cell-height-update', expect.anything());
	});

	it('emits VALIDATION_ERROR when cell height is out of range', async () => {
		render(MainTab);
		const cellHeightInput = screen.getByLabelText('Cell Height:');
		// Use fireEvent.input so Svelte's bind:value sees the change
		await fireEvent.input(cellHeightInput, { target: { value: '2' } });
		await fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
		expect(mockEmit).toHaveBeenCalledWith('validation-error', expect.anything());
	});

	it('handles Enter key on cell height input', async () => {
		render(MainTab);
		const cellHeightInput = screen.getByLabelText('Cell Height:');
		await fireEvent.keyDown(cellHeightInput, { key: 'Enter' });
		expect(mockEmit).toHaveBeenCalled();
	});

	it('renders with isPreviewing=true disables inputs', async () => {
		mockStore.isPreviewing.subscribe.mockImplementation((cb: (v: boolean) => void) => {
			cb(true);
			return () => {};
		});
		render(MainTab);
		expect(screen.getByLabelText('BPM:')).toBeDisabled();
		expect(screen.getByLabelText('Number of Measures:')).toBeDisabled();
		const group = screen.getByRole('group', { name: 'Grid Spacing:' });
		const buttons = within(group).getAllByRole('button');
		expect(buttons).toHaveLength(6);
		for (const button of buttons) {
			expect(button).toBeDisabled();
		}
	});

	it('renders six grid spacing options in order, selects only the clicked option and emits once', async () => {
		render(MainTab);
		const group = screen.getByRole('group', { name: 'Grid Spacing:' });
		const buttons = within(group).getAllByRole('button');
		expect(buttons).toHaveLength(6);
		expect(buttons.map((b) => b.textContent)).toEqual([
			'8th',
			'12th',
			'16th',
			'24th',
			'48th',
			'64th'
		]);
		expect(buttons[2]).toHaveAttribute('aria-pressed', 'true');
		expect(buttons.filter((b) => b.getAttribute('aria-pressed') === 'true')).toHaveLength(1);

		mockEmit.mockClear();
		await fireEvent.click(buttons[3]);

		await waitFor(() => {
			expect(buttons[3]).toHaveAttribute('aria-pressed', 'true');
		});
		expect(buttons.filter((b) => b.getAttribute('aria-pressed') === 'true')).toEqual([
			buttons[3]
		]);

		const spacingCalls = mockEmit.mock.calls.filter(
			(call) => call[0] === 'grid-spacing-update'
		);
		expect(spacingCalls).toEqual([['grid-spacing-update', 24]]);
	});

	it('sets store.measureCount when measure count changes', async () => {
		render(MainTab);
		const input = screen.getByLabelText('Number of Measures:');
		await fireEvent.change(input);
		expect(mockStore.measureCount.set).toHaveBeenCalled();
	});

	it('rejects fractional, negative and over-max measure counts, keeping the last valid value', async () => {
		render(MainTab);
		const input = screen.getByLabelText('Number of Measures:');

		// Fractional input would reach `new Array(measureCount)` in
		// buildTimingInput and throw a RangeError; negative likewise. The
		// input's max attribute does not constrain typed values, so 1001 must
		// be rejected here just like the spinner bound.
		await fireEvent.input(input, { target: { value: '2.5' } });
		await fireEvent.change(input);
		await fireEvent.input(input, { target: { value: '-3' } });
		await fireEvent.change(input);
		await fireEvent.input(input, { target: { value: '1001' } });
		await fireEvent.change(input);

		expect(mockEmit).toHaveBeenCalledWith('validation-error', expect.anything());
		expect(mockEmit).not.toHaveBeenCalledWith('measure-update', expect.anything());
		expect(mockStore.measureCount.set).not.toHaveBeenCalled();
		// The input snaps back to the last committed count (store holds 10).
		await waitFor(() => expect(input).toHaveValue(10));
	});

	it('accepts measure counts above 499 through the 1000-count DTX boundary', async () => {
		render(MainTab);
		const input = screen.getByLabelText('Number of Measures:');

		await fireEvent.input(input, { target: { value: '1' } });
		await fireEvent.change(input);
		await fireEvent.input(input, { target: { value: '500' } });
		await fireEvent.change(input);
		await fireEvent.input(input, { target: { value: '1000' } });
		await fireEvent.change(input);

		expect(mockStore.measureCount.set).toHaveBeenNthCalledWith(1, 1);
		expect(mockStore.measureCount.set).toHaveBeenNthCalledWith(2, 500);
		expect(mockStore.measureCount.set).toHaveBeenNthCalledWith(3, 1000);
		expect(mockEmit).toHaveBeenCalledWith('measure-update', 1);
		expect(mockEmit).toHaveBeenCalledWith('measure-update', 500);
		expect(mockEmit).toHaveBeenCalledWith('measure-update', 1000);
	});

	const renderWithDtxFile = (overrides: Partial<MockDtxFile> = {}): MockDtxFile => {
		const mockDtxFile: MockDtxFile = {
			title: 'Original Title',
			artist: 'Artist',
			comment: '',
			bpm: 120,
			level: 0,
			...overrides
		};
		mockStore.currentDtxFile.subscribe.mockImplementation(
			(cb: (v: typeof mockDtxFile | null) => void) => {
				cb(mockDtxFile);
				return () => {};
			}
		);
		render(MainTab);
		return mockDtxFile;
	};

	it('updates dtxFile title property when title input changes', async () => {
		renderWithDtxFile();

		const titleInput = screen.getByLabelText('Title:');
		mockStore.currentDtxFile.set.mockClear();
		// Typing feeds the bind; leaving the field commits the edit.
		await fireEvent.input(titleInput, { target: { value: 'New Title' } });
		await fireEvent.change(titleInput);

		// The store receives the edited chart — MainTab edits its $state copy
		// of the dtx file in place, so the published value carries the change.
		const written = mockStore.currentDtxFile.set.mock.calls.at(-1)?.[0] as MockDtxFile;
		expect(written.title).toBe('New Title');
		expect(editorSession.markUnsaved).toHaveBeenCalledTimes(1);
	});

	it('reports a committed field edit to the session as unsaved', async () => {
		renderWithDtxFile();

		const bpmInput = screen.getByLabelText('BPM:');
		await fireEvent.input(bpmInput, { target: { value: '160' } });
		await fireEvent.change(bpmInput);

		expect(editorSession.markUnsaved).toHaveBeenCalled();
	});

	it('commits a title edit on input, before the field ever blurs', async () => {
		renderWithDtxFile();

		const titleInput = screen.getByLabelText('Title:');
		mockStore.currentDtxFile.set.mockClear();
		await fireEvent.input(titleInput, { target: { value: 'Typed While Focused' } });

		const written = mockStore.currentDtxFile.set.mock.calls.at(-1)?.[0] as MockDtxFile;
		expect(written.title).toBe('Typed While Focused');
		expect(editorSession.markUnsaved).toHaveBeenCalledTimes(1);
	});

	it('a change that re-reports the loaded title is no edit', async () => {
		renderWithDtxFile();

		await fireEvent.change(screen.getByLabelText('Title:'));

		expect(editorSession.markUnsaved).not.toHaveBeenCalled();
		expect(mockStore.currentDtxFile.set).not.toHaveBeenCalled();
	});

	it('a transient BPM of 0 never marks or stores, and restores the committed value on blur', async () => {
		renderWithDtxFile();

		const bpmInput = screen.getByLabelText('BPM:');
		mockStore.currentDtxFile.set.mockClear();
		await fireEvent.input(bpmInput, { target: { value: '0' } });
		expect(editorSession.markUnsaved).not.toHaveBeenCalled();
		expect(mockStore.currentDtxFile.set).not.toHaveBeenCalled();

		// Leaving the field with the invalid value restores the committed BPM
		// instead of storing 0.
		await fireEvent.change(bpmInput, { target: { value: '0' } });
		await waitFor(() => expect(bpmInput).toHaveValue(120));
		const written = mockStore.currentDtxFile.set.mock.calls.at(-1)?.[0] as
			MockDtxFile | undefined;
		expect(written?.bpm).not.toBe(0);
	});

	it('a BPM typed as a valid value commits on input', async () => {
		renderWithDtxFile();

		const bpmInput = screen.getByLabelText('BPM:');
		mockStore.currentDtxFile.set.mockClear();
		await fireEvent.input(bpmInput, { target: { value: '160' } });

		const written = mockStore.currentDtxFile.set.mock.calls.at(-1)?.[0] as MockDtxFile;
		expect(written.bpm).toBe(160);
		expect(editorSession.markUnsaved).toHaveBeenCalledTimes(1);
	});

	it('a level outside 0–999 is ignored while typing and restored on blur', async () => {
		renderWithDtxFile({ level: 50 });

		const levelInput = screen.getByLabelText('Level:');
		mockStore.currentDtxFile.set.mockClear();
		await fireEvent.input(levelInput, { target: { value: '1000' } });
		expect(editorSession.markUnsaved).not.toHaveBeenCalled();
		expect(mockStore.currentDtxFile.set).not.toHaveBeenCalled();

		await fireEvent.change(levelInput, { target: { value: '1000' } });
		await waitFor(() => expect(levelInput).toHaveValue(50));
	});

	// I8: integer domains take integer LITERALS — parseInt('7.5') === 7 and
	// parseInt('1e2') === 1 would silently store a truncated value the field
	// never showed.
	it('fractional and exponent level text is never truncated and restores on blur', async () => {
		renderWithDtxFile({ level: 50 });

		const levelInput = screen.getByLabelText('Level:');
		mockStore.currentDtxFile.set.mockClear();
		await fireEvent.input(levelInput, { target: { value: '7.5' } });
		expect(editorSession.markUnsaved).not.toHaveBeenCalled();
		expect(mockStore.currentDtxFile.set).not.toHaveBeenCalled();
		await fireEvent.change(levelInput, { target: { value: '7.5' } });
		await waitFor(() => expect(levelInput).toHaveValue(50));

		await fireEvent.input(levelInput, { target: { value: '1e2' } });
		expect(editorSession.markUnsaved).not.toHaveBeenCalled();
		expect(mockStore.currentDtxFile.set).not.toHaveBeenCalled();
		await fireEvent.change(levelInput, { target: { value: '1e2' } });
		await waitFor(() => expect(levelInput).toHaveValue(50));
	});

	it('a rejected exponent that reads as the committed number still restores the digits in the input', async () => {
		const mockDtxFile = renderWithDtxFile({ level: 100 });

		const levelInput = screen.getByLabelText('Level:') as HTMLInputElement;
		mockStore.currentDtxFile.set.mockClear();
		await fireEvent.input(levelInput, { target: { value: '1e2' } });
		expect(editorSession.markUnsaved).not.toHaveBeenCalled();
		expect(mockStore.currentDtxFile.set).not.toHaveBeenCalled();

		await fireEvent.change(levelInput, { target: { value: '1e2' } });
		// Svelte skips rewriting an equal number (the bind reads 1e2 as the
		// committed 100), so only a direct DOM write can clear the literal.
		expect(levelInput.value).toBe('100');
		expect(mockDtxFile.level).toBe(100);
	});

	it('loading a chart writes nothing back and does not mark the session unsaved', () => {
		renderWithDtxFile({ title: 'Loaded', artist: 'Loaded Artist' });

		expect(mockStore.currentDtxFile.set).not.toHaveBeenCalled();
		expect(editorSession.markUnsaved).not.toHaveBeenCalled();
	});

	it('a measure count change is a scene setting, not a saved field', async () => {
		renderWithDtxFile();

		await fireEvent.change(screen.getByLabelText('Number of Measures:'), {
			target: { value: '20' }
		});

		expect(editorSession.markUnsaved).not.toHaveBeenCalled();
	});
});
