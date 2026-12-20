import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/svelte';
import ModalStub from '../../../../tests/stubs/ModalStub.svelte';
import SwitcherHarness from '../../../../tests/stubs/SwitcherHarness.svelte';
import { makeWorkspace } from '../../../../tests/mocks/services';

const mockService = vi.hoisted(() => ({
	getCurrentWorkspace: vi.fn(),
	parseDTXFile: vi.fn().mockResolvedValue({
		dtxFile: {
			parseNotes: vi.fn(() => []),
			parseBPMChanges: vi.fn(() => []),
			parseSoundChips: vi.fn(() => [])
		},
		simFile: { files: [] }
	}),
	switchDTXFile: vi.fn()
}));

vi.mock('$lib/services/workspaceService', () => ({
	workspaceService: mockService
}));

vi.mock('@dtx/common/components', () => ({
	Modal: ModalStub
}));

const mockEmit = vi.hoisted(() => vi.fn());
vi.mock('@dtx/common/game', () => ({
	EventBus: { emit: mockEmit },
	EventType: { STOP_PREVIEW: 'STOP_PREVIEW', NOTE_IMPORT: 'NOTE_IMPORT' }
}));

import DTXSwitcherModal from './DTXSwitcherModal.svelte';
import { editorSession } from '@dtx/common';

describe('DTXSwitcherModal', () => {
	const ws = makeWorkspace();

	beforeEach(() => {
		vi.clearAllMocks();
		mockService.getCurrentWorkspace.mockReturnValue(ws);
	});

	const defaultProps = { show: true };

	it('lists DTX files from the current workspace', () => {
		render(DTXSwitcherModal, { props: defaultProps });
		expect(screen.getAllByText('basic.dtx').length).toBeGreaterThan(0);
		expect(screen.getAllByText('advanced.dtx').length).toBeGreaterThan(0);
	});

	it('marks the active DTX file with "Currently active"', () => {
		render(DTXSwitcherModal, { props: defaultProps });
		expect(screen.getByText('Currently active')).toBeInTheDocument();
	});

	it('calls workspaceService.parseDTXFile when a non-active DTX file is clicked', async () => {
		render(DTXSwitcherModal, { props: defaultProps });
		const advancedBtn = screen.getAllByText('advanced.dtx')[0].closest('button')!;
		await fireEvent.click(advancedBtn);
		expect(mockService.parseDTXFile).toHaveBeenCalledWith(
			ws,
			'advanced.dtx',
			expect.objectContaining({ isCurrent: expect.any(Function) })
		);
	});

	it('opens the parsed chart through editorSession and switches the workspace file', async () => {
		const dtxFile = { name: 'parsed-dtx' };
		const simFile = { files: [] };
		mockService.parseDTXFile.mockResolvedValueOnce({ dtxFile, simFile });

		render(DTXSwitcherModal, { props: defaultProps });
		const advancedBtn = screen.getAllByText('advanced.dtx')[0].closest('button')!;
		await fireEvent.click(advancedBtn);

		await vi.waitFor(() => {
			expect(editorSession.open).toHaveBeenCalledWith({
				simfile: simFile,
				levels: [
					{
						id: 'advanced.dtx',
						label: 'advanced',
						fileName: 'advanced.dtx',
						dtx: dtxFile
					}
				]
			});
		});
		expect(mockService.switchDTXFile).toHaveBeenCalledWith(ws, 'advanced.dtx');
	});

	it('lets two same-named DTX files be switched independently by path', async () => {
		const pack = makeWorkspace({
			name: 'Pack',
			currentDTX: 'Song A/mas.dtx',
			dtxFiles: [
				{ name: 'mas.dtx', content: '#TITLE: Song A', path: 'Song A/mas.dtx' },
				{ name: 'mas.dtx', content: '#TITLE: Song B', path: 'Song B/mas.dtx' }
			]
		});
		mockService.getCurrentWorkspace.mockReturnValue(pack);
		render(DTXSwitcherModal, { props: defaultProps });

		expect(screen.getAllByText('mas.dtx')).toHaveLength(2);

		const songBBtn = screen.getByText('Song B/mas.dtx').closest('button')!;
		await fireEvent.click(songBBtn);

		expect(mockService.parseDTXFile).toHaveBeenCalledWith(
			pack,
			'Song B/mas.dtx',
			expect.objectContaining({ isCurrent: expect.any(Function) })
		);
		expect(mockService.switchDTXFile).toHaveBeenCalledWith(pack, 'Song B/mas.dtx');
		await vi.waitFor(() => {
			expect(vi.mocked(editorSession.open).mock.calls[0]?.[0].levels[0]).toMatchObject({
				id: 'Song B/mas.dtx',
				label: 'mas'
			});
		});
	});

	it("opens only the second chart when the first click's parse resolves last", async () => {
		const chartA = { dtxFile: { tag: 'A' }, simFile: { tag: 'simA' } };
		const chartB = { dtxFile: { tag: 'B' }, simFile: { tag: 'simB' } };
		let resolveA!: (value: unknown) => void;
		let resolveB!: (value: unknown) => void;
		mockService.parseDTXFile
			.mockImplementationOnce(() => new Promise((resolve) => (resolveA = resolve)))
			.mockImplementationOnce(() => new Promise((resolve) => (resolveB = resolve)));

		render(DTXSwitcherModal, { props: defaultProps });
		const advancedBtn = screen.getAllByText('advanced.dtx')[0].closest('button')!;
		const basicBtn = screen.getAllByText('basic.dtx')[0].closest('button')!;

		// First click (advanced) parses slowly; second click (basic) wins.
		await fireEvent.click(advancedBtn);
		await fireEvent.click(basicBtn);

		resolveB(chartB);
		await vi.waitFor(() => {
			expect(editorSession.open).toHaveBeenCalledTimes(1);
		});

		resolveA(chartA);
		// Let the stale continuation run; it must not open a second chart.
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(editorSession.open).toHaveBeenCalledTimes(1);
		expect(vi.mocked(editorSession.open).mock.calls[0]?.[0].levels[0]).toMatchObject({
			id: 'basic.dtx',
			dtx: chartB.dtxFile
		});
		expect(mockService.switchDTXFile).toHaveBeenCalledTimes(1);
		expect(mockService.switchDTXFile).toHaveBeenCalledWith(ws, 'basic.dtx');
	});

	it('does not open or commit when the modal closes while a parse is pending', async () => {
		const chart = { dtxFile: { tag: 'A' }, simFile: { tag: 'simA' } };
		let resolveParse!: (value: unknown) => void;
		let isCurrent!: () => boolean;
		mockService.parseDTXFile.mockImplementationOnce(
			(
				_ws: unknown,
				_path: string,
				opts: {
					isCurrent: () => boolean;
				}
			) => {
				isCurrent = opts.isCurrent;
				return new Promise((resolve) => (resolveParse = resolve));
			}
		);

		render(DTXSwitcherModal, { props: defaultProps });
		const advancedBtn = screen.getAllByText('advanced.dtx')[0].closest('button')!;
		await fireEvent.click(advancedBtn);
		expect(isCurrent()).toBe(true);

		// User closes the modal while the parse is still in flight; the close
		// must be visible to isCurrent synchronously, without waiting for the
		// $effect that bumps switchSeq.
		await fireEvent.click(screen.getByText('Cancel'));
		expect(isCurrent()).toBe(false);

		resolveParse(chart);
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(editorSession.open).not.toHaveBeenCalled();
		expect(mockService.switchDTXFile).not.toHaveBeenCalled();
	});

	it('does not open when the modal closes via prop in the same turn a parse resolves', async () => {
		const chart = { dtxFile: { tag: 'A' }, simFile: { tag: 'simA' } };
		let resolveParse!: (value: unknown) => void;
		mockService.parseDTXFile.mockImplementationOnce(() => {
			return new Promise((resolve) => (resolveParse = resolve));
		});

		const { rerender } = render(DTXSwitcherModal, { props: defaultProps });
		const advancedBtn = screen.getAllByText('advanced.dtx')[0].closest('button')!;
		await fireEvent.click(advancedBtn);

		// Queue the parse continuation, then close through the show prop —
		// the parent-driven write updates show synchronously while the
		// $effect that bumps switchSeq is still queued, so only the
		// synchronous !show guard can stop the open.
		resolveParse(chart);
		await rerender({ show: false });
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(editorSession.open).not.toHaveBeenCalled();
		expect(mockService.switchDTXFile).not.toHaveBeenCalled();
	});

	it('does not open a pending parse after the modal is closed and reopened', async () => {
		const chart = { dtxFile: { tag: 'A' }, simFile: { tag: 'simA' } };
		let resolveParse!: (value: unknown) => void;
		mockService.parseDTXFile.mockImplementationOnce(() => {
			return new Promise((resolve) => (resolveParse = resolve));
		});

		const { rerender } = render(DTXSwitcherModal, { props: defaultProps });
		const advancedBtn = screen.getAllByText('advanced.dtx')[0].closest('button')!;
		await fireEvent.click(advancedBtn);

		// Close (letting the close effect bump switchSeq), then reopen: the
		// reopened modal must not resurrect the cancelled parse.
		await fireEvent.click(screen.getByText('Cancel'));
		await rerender({ show: true });

		resolveParse(chart);
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(editorSession.open).not.toHaveBeenCalled();
		expect(mockService.switchDTXFile).not.toHaveBeenCalled();
	});

	it('does not open when the modal closes and reopens in the same turn a parse resolves', async () => {
		const chart = { dtxFile: { tag: 'A' }, simFile: { tag: 'simA' } };
		let resolveParse!: (value: unknown) => void;
		let isCurrentFn!: () => boolean;
		mockService.parseDTXFile.mockImplementationOnce(
			(
				_ws: unknown,
				_path: string,
				opts: {
					isCurrent: () => boolean;
				}
			) => {
				isCurrentFn = opts.isCurrent;
				return new Promise((resolve) => (resolveParse = resolve));
			}
		);

		const { component } = render(SwitcherHarness);
		const advancedBtn = screen.getAllByText('advanced.dtx')[0].closest('button')!;
		await fireEvent.click(advancedBtn);
		expect(isCurrentFn()).toBe(true);

		// Close through the Modal's own open write, then reopen through the
		// parent — synchronously, with no flush between, so the $effect sees
		// only the final show=true and cannot bump switchSeq. Only a
		// synchronous close invalidation can stop this parse from opening.
		const cancelBtn = screen.getByText('Cancel');
		cancelBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
		component.reopen();
		resolveParse(chart);
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(isCurrentFn()).toBe(false);
		expect(editorSession.open).not.toHaveBeenCalled();
		expect(mockService.switchDTXFile).not.toHaveBeenCalled();
	});

	it('does not open when the component is destroyed while a parse is pending', async () => {
		const chart = { dtxFile: { tag: 'A' }, simFile: { tag: 'simA' } };
		let resolveParse!: (value: unknown) => void;
		let isCurrent!: () => boolean;
		mockService.parseDTXFile.mockImplementationOnce(
			(
				_ws: unknown,
				_path: string,
				opts: {
					isCurrent: () => boolean;
				}
			) => {
				isCurrent = opts.isCurrent;
				return new Promise((resolve) => (resolveParse = resolve));
			}
		);

		const { unmount } = render(DTXSwitcherModal, { props: defaultProps });
		const advancedBtn = screen.getAllByText('advanced.dtx')[0].closest('button')!;
		await fireEvent.click(advancedBtn);
		expect(isCurrent()).toBe(true);

		unmount();
		expect(isCurrent()).toBe(false);

		resolveParse(chart);
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(editorSession.open).not.toHaveBeenCalled();
		expect(mockService.switchDTXFile).not.toHaveBeenCalled();
	});

	it('marks the active chart by path for same-named DTX files', () => {
		const pack = makeWorkspace({
			name: 'Pack',
			currentDTX: 'Song B/mas.dtx',
			dtxFiles: [
				{ name: 'mas.dtx', content: '#TITLE: Song A', path: 'Song A/mas.dtx' },
				{ name: 'mas.dtx', content: '#TITLE: Song B', path: 'Song B/mas.dtx' }
			]
		});
		mockService.getCurrentWorkspace.mockReturnValue(pack);
		render(DTXSwitcherModal, { props: defaultProps });

		const songABtn = screen.getByText('Song A/mas.dtx').closest('button')!;
		const songBBtn = screen.getByText('Song B/mas.dtx').closest('button')!;
		expect(within(songABtn).queryByText('Currently active')).toBeNull();
		expect(within(songBBtn).queryByText('Currently active')).not.toBeNull();
	});

	it('emits STOP_PREVIEW before switching DTX', async () => {
		render(DTXSwitcherModal, { props: defaultProps });
		const advancedBtn = screen.getAllByText('advanced.dtx')[0].closest('button')!;
		await fireEvent.click(advancedBtn);
		expect(mockEmit).toHaveBeenCalledWith('STOP_PREVIEW');
	});

	it('handles parseDTXFile returning null gracefully without opening a chart', async () => {
		mockService.parseDTXFile.mockResolvedValueOnce(null);
		render(DTXSwitcherModal, { props: defaultProps });
		const advancedBtn = screen.getAllByText('advanced.dtx')[0].closest('button')!;
		await fireEvent.click(advancedBtn);
		expect(mockService.parseDTXFile).toHaveBeenCalledOnce();
		expect(editorSession.open).not.toHaveBeenCalled();
		expect(mockService.switchDTXFile).not.toHaveBeenCalled();
	});

	it('does not render content when show is false', () => {
		render(DTXSwitcherModal, { props: { ...defaultProps, show: false } });
		expect(screen.queryAllByText('basic.dtx')).toHaveLength(0);
	});

	it('catches and logs errors from switchWorkspaceDTX', async () => {
		const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.mocked(editorSession.open).mockRejectedValueOnce(new Error('open failed'));

		render(DTXSwitcherModal, { props: defaultProps });
		const advancedBtn = screen.getAllByText('advanced.dtx')[0].closest('button')!;
		try {
			await fireEvent.click(advancedBtn);
			await vi.waitFor(() => {
				expect(consoleSpy).toHaveBeenCalledWith(
					'Error switching DTX file:',
					expect.any(Error)
				);
			});
			expect(mockService.switchDTXFile).not.toHaveBeenCalled();
		} finally {
			consoleSpy.mockRestore();
		}
	});
});
