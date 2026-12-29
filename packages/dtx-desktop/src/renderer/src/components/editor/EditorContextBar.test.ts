import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/svelte';
vi.mock('@lucide/svelte');
import EditorContextBar from './EditorContextBar.svelte';

const base = {
	songName: 'Tank',
	simFileId: undefined,
	difficulties: [{ name: 'mas.dtx' }, { name: 'bas.dtx' }],
	currentDtx: 'mas.dtx',
	onBack: vi.fn(),
	onSwitchDifficulty: vi.fn(),
	hasUnsavedChanges: false,
	canSave: true,
	onSave: vi.fn()
};

describe('EditorContextBar', () => {
	beforeEach(() => vi.clearAllMocks());
	afterEach(() => cleanup());

	it('shows the song name', () => {
		render(EditorContextBar, base);
		expect(screen.getByText(/Tank/)).toBeInTheDocument();
	});
	it('calls onBack', async () => {
		render(EditorContextBar, base);
		await fireEvent.click(screen.getByRole('button', { name: /Back to library/i }));
		expect(base.onBack).toHaveBeenCalled();
	});
	it('calls onSwitchDifficulty on change', async () => {
		render(EditorContextBar, base);
		await fireEvent.change(screen.getByRole('combobox'), { target: { value: 'bas.dtx' } });
		expect(base.onSwitchDifficulty).toHaveBeenCalledWith('bas.dtx');
	});

	it('shows the save button after the difficulty picker', () => {
		render(EditorContextBar, base);
		const save = screen.getByTestId('save-button');
		// The accessible name carries the state: clean chart reads plain Save.
		expect(save).toHaveAttribute('aria-label', 'Save');
		// Right end of the bar: Save is a sibling next to the picker, not a
		// child of the picker's width-capped wrapper — the 40%-of-bar cap
		// belongs to the picker alone.
		const bar = screen.getByRole('banner');
		expect(bar).toContainElement(save);
		expect(save.parentElement).toBe(bar);
		expect(save.previousElementSibling).toContainElement(screen.getByRole('combobox'));
	});

	it('names the unsaved state on the save button', () => {
		render(EditorContextBar, { ...base, hasUnsavedChanges: true });
		expect(screen.getByTestId('save-button')).toHaveAttribute(
			'aria-label',
			'Save — unsaved changes'
		);
	});

	it('keeps the unsaved dot decorative', () => {
		render(EditorContextBar, { ...base, hasUnsavedChanges: true });
		expect(screen.getByTestId('unsaved-dot')).toHaveAttribute('aria-hidden', 'true');
	});

	it('shows the unsaved dot only while there are unsaved changes', async () => {
		const { rerender } = render(EditorContextBar, base);
		expect(screen.queryByTestId('unsaved-dot')).not.toBeInTheDocument();

		await rerender({ ...base, hasUnsavedChanges: true });

		expect(screen.getByTestId('unsaved-dot')).toBeInTheDocument();
	});

	it('disables the save button when there is no chart file to save to', () => {
		render(EditorContextBar, { ...base, canSave: false });
		expect(screen.getByTestId('save-button')).toBeDisabled();
	});

	it('calls onSave when the save button is clicked', async () => {
		render(EditorContextBar, base);
		await fireEvent.click(screen.getByTestId('save-button'));
		expect(base.onSave).toHaveBeenCalledTimes(1);
	});
});
