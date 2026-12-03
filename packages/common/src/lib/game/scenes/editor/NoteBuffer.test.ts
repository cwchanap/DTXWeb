import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
	NoteBuffer,
	type UndoAction,
	type MoveUndoAction,
	type PasteUndoAction,
	type CutUndoAction,
	type DeletedNoteData,
	type MovedNoteData,
	type PastedNoteData,
	type CutNoteData
} from './NoteBuffer';
import { LaneMeasureNote, getGroupNoteId } from '$lib/chart/note';
import { normalizePosition } from '../../../utils/position';
import type { Editor } from '../Editor';
import { NoteMove } from './NoteMove';

// Mock the normalizePosition utility
vi.mock('../../../utils/position', () => ({
	normalizePosition: vi.fn((cellOffset: number) => cellOffset),
	canonicalizeCellOffset: vi.fn((cellOffset: number) => Number(cellOffset.toPrecision(15))),
	snapCellOffsetToBarline: vi.fn((cellOffset: number) => {
		const rounded = Math.round(cellOffset);
		return Math.abs(cellOffset - rounded) < 1e-9 ? rounded + 0 : cellOffset;
	})
}));

// Mock note graphics interface
interface MockNoteGraphics {
	name: string;
}

// Mock Editor interface for testing that matches what NoteBuffer expects
interface MockEditor {
	notes: Record<string, LaneMeasureNote[]>;
	selectedNotes: Set<string>;
	getNotes: () => Record<string, LaneMeasureNote[]>;
	getCellsPerMeasure: () => number;
	drawNote: (measure: number, laneIndex: number, cellOffset: number, noteId: string) => boolean;
	clearSelection: () => void;
	getByName: (name: string) => MockNoteGraphics | null;
	highlightSelectedNote: (noteGraphics: MockNoteGraphics) => void;
	deleteNoteByKey: (noteKey: string) => void;
	reconcileSharedNoteVisual: (
		measure: number,
		laneIndex: number,
		cellOffset: number,
		laneId: string
	) => void;
	getPanelContainer: () => {
		getByName: (name: string) => { destroy: () => void } | null;
	};
}

// Create mock NoteMove
const createMockNoteMove = () => {
	return {
		addNoteToEditor: vi
			.fn()
			.mockImplementation(
				(
					measure: number,
					laneIndex: number,
					cellOffset: number,
					laneId: string,
					noteId: string,
					measureLength: number
				) => {
					// Simulate the data structure update for testing
					return true;
				}
			)
	} as unknown as NoteMove;
};

describe('NoteBuffer', () => {
	let noteBuffer: NoteBuffer;
	let mockEditor: MockEditor;
	let mockDeletedNoteData: DeletedNoteData;
	let mockNoteMove: NoteMove;

	beforeEach(() => {
		noteBuffer = new NoteBuffer();
		mockNoteMove = createMockNoteMove();
		noteBuffer.setNoteMove(mockNoteMove);

		// Set up normalizePosition mock to return the input value (identity function for tests)
		vi.mocked(normalizePosition).mockImplementation((cellOffset: number) => cellOffset);

		// Create mock editor
		mockEditor = {
			notes: {},
			selectedNotes: new Set<string>(),
			getNotes: () => mockEditor.notes,
			getCellsPerMeasure: vi.fn().mockReturnValue(16),
			drawNote: vi.fn().mockReturnValue(true),
			clearSelection: vi.fn(),
			getByName: vi.fn().mockReturnValue({ name: 'mockNote' }),
			highlightSelectedNote: vi.fn(),
			deleteNoteByKey: vi.fn(),
			reconcileSharedNoteVisual: vi.fn(),
			getPanelContainer: vi.fn().mockReturnValue({
				getByName: vi.fn().mockReturnValue({ destroy: vi.fn() })
			})
		};

		// Create mock deleted note data
		mockDeletedNoteData = {
			noteKey: 'test-note-1',
			laneIndex: 0,
			measure: 1,
			cellOffset: 0.5,
			laneId: 'lane1',
			noteId: '11',
			measureLength: 1
		};
	});

	describe('constructor', () => {
		it('should create with default max undo steps', () => {
			const buffer = new NoteBuffer();
			expect(buffer.getHistoryLength()).toBe(0);
			expect(buffer.canUndo()).toBe(false);
		});

		it('should create with custom max undo steps', () => {
			const buffer = new NoteBuffer(25);
			expect(buffer.getHistoryLength()).toBe(0);
			expect(buffer.canUndo()).toBe(false);
		});

		it('should throw error for invalid max undo steps', () => {
			expect(() => new NoteBuffer(0)).toThrow('maxUndoSteps must be greater than 0');
			expect(() => new NoteBuffer(-5)).toThrow('maxUndoSteps must be greater than 0');
		});
	});

	describe('recordAction', () => {
		it('should record a delete action', () => {
			noteBuffer.recordAction('delete', [mockDeletedNoteData]);

			expect(noteBuffer.getHistoryLength()).toBe(1);
			expect(noteBuffer.canUndo()).toBe(true);

			const history = noteBuffer.getHistory();
			expect(history[0].type).toBe('delete');
			expect(history[0].data).toHaveLength(1);
			expect(history[0].data[0]).toEqual(mockDeletedNoteData);
		});

		it('should record multiple delete actions', () => {
			const data1 = [mockDeletedNoteData];
			const data2 = [{ ...mockDeletedNoteData, noteKey: 'test-note-2' }];

			noteBuffer.recordAction('delete', data1);
			noteBuffer.recordAction('delete', data2);

			expect(noteBuffer.getHistoryLength()).toBe(2);

			const history = noteBuffer.getHistory();
			expect((history[0].data[0] as DeletedNoteData).noteKey).toBe('test-note-1');
			expect((history[1].data[0] as DeletedNoteData).noteKey).toBe('test-note-2');
		});

		it('should not record empty actions', () => {
			noteBuffer.recordAction('delete', []);

			expect(noteBuffer.getHistoryLength()).toBe(0);
			expect(noteBuffer.canUndo()).toBe(false);
		});

		it('should limit history to max undo steps', () => {
			const smallBuffer = new NoteBuffer(2);

			// Add 3 actions to exceed the limit
			smallBuffer.recordAction('delete', [mockDeletedNoteData]);
			smallBuffer.recordAction('delete', [{ ...mockDeletedNoteData, noteKey: 'note-2' }]);
			smallBuffer.recordAction('delete', [{ ...mockDeletedNoteData, noteKey: 'note-3' }]);

			expect(smallBuffer.getHistoryLength()).toBe(2);

			const history = smallBuffer.getHistory();
			expect((history[0].data[0] as DeletedNoteData).noteKey).toBe('note-2'); // First action was removed
			expect((history[1].data[0] as DeletedNoteData).noteKey).toBe('note-3');
		});

		it('should create a copy of the data array', () => {
			const originalData = [mockDeletedNoteData];
			noteBuffer.recordAction('delete', originalData);

			// Modify original array
			originalData.push({ ...mockDeletedNoteData, noteKey: 'modified' });

			// History should not be affected
			const history = noteBuffer.getHistory();
			expect(history[0].data).toHaveLength(1);
			expect((history[0].data[0] as DeletedNoteData).noteKey).toBe('test-note-1');
		});
	});

	describe('undoLastAction', () => {
		it('should return false when no actions to undo', () => {
			const result = noteBuffer.undoLastAction(mockEditor as unknown as Editor);
			expect(result).toBe(false);
		});

		it('should return false when pop returns undefined despite non-zero length', () => {
			// Inject undefined into history to cover the !lastAction branch (lines 158-160)
			noteBuffer['undoHistory'] = [undefined] as any;
			const result = noteBuffer.undoLastAction(mockEditor as unknown as Editor);
			expect(result).toBe(false);
		});

		it('should return false for unknown action type (default switch case)', () => {
			noteBuffer['undoHistory'] = [{ type: 'unknown_type', data: [] }] as any;

			const result = noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(result).toBe(false);
		});

		it('should successfully undo a delete action', () => {
			// Setup: Add a note to editor and record its deletion
			mockEditor.notes['lane1'] = [];
			noteBuffer.recordAction('delete', [mockDeletedNoteData]);

			const result = noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(result).toBe(true);
			expect(noteBuffer.getHistoryLength()).toBe(0);
			expect(vi.mocked(mockNoteMove.addNoteToEditor)).toHaveBeenCalledWith(
				1,
				0,
				0.5,
				'lane1',
				'11',
				1
			);
			expect(mockEditor.clearSelection).toHaveBeenCalled();
		});

		it('should restore multiple deleted notes', () => {
			const data = [
				mockDeletedNoteData,
				{ ...mockDeletedNoteData, noteKey: 'test-note-2', cellOffset: 0.75, noteId: '12' }
			];

			mockEditor.notes['lane1'] = [];
			noteBuffer.recordAction('delete', data);

			const result = noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(result).toBe(true);
			expect(vi.mocked(mockNoteMove.addNoteToEditor)).toHaveBeenCalledTimes(2);
			expect(vi.mocked(mockNoteMove.addNoteToEditor)).toHaveBeenCalledWith(
				1,
				0,
				0.5,
				'lane1',
				'11',
				1
			);
			expect(vi.mocked(mockNoteMove.addNoteToEditor)).toHaveBeenCalledWith(
				1,
				0,
				0.75,
				'lane1',
				'12',
				1
			);
		});

		it('should undo an add action by deleting the inserted chip by noteID', () => {
			noteBuffer.recordAction('add', [mockDeletedNoteData]);

			const result = noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(result).toBe(true);
			expect(mockEditor.deleteNoteByKey).toHaveBeenCalledWith('test-note-1', '11');
			expect(noteBuffer.getHistoryLength()).toBe(0);
		});

		it('should remove the added chip rather than a surviving duplicate-line chip when undoing add', () => {
			const survivorGroup = new LaneMeasureNote(1, 'lane1', [
				{ noteID: '99', position: 0.5 }
			]);
			const insertedGroup = new LaneMeasureNote(1, 'lane1', [
				{ noteID: '11', position: 0.5 }
			]);
			mockEditor.notes = { lane1: [survivorGroup, insertedGroup] };
			vi.mocked(mockEditor.deleteNoteByKey).mockImplementation(
				(_noteKey: string, targetNoteId?: string) => {
					const idx = mockEditor.notes.lane1.findIndex((g) =>
						g.notes.some(
							(n) =>
								n.position === 0.5 &&
								(targetNoteId === undefined || n.noteID === targetNoteId)
						)
					);
					if (idx !== -1) mockEditor.notes.lane1.splice(idx, 1);
				}
			);

			noteBuffer.recordAction('add', [mockDeletedNoteData]);
			noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(mockEditor.notes.lane1).toEqual([survivorGroup]);
		});

		it('should restore action to history if undo fails', () => {
			// Mock addNoteToEditor to throw an error
			vi.mocked(mockNoteMove.addNoteToEditor).mockImplementation(() => {
				throw new Error('Draw failed');
			});

			noteBuffer.recordAction('delete', [mockDeletedNoteData]);

			expect(() => noteBuffer.undoLastAction(mockEditor as unknown as Editor)).toThrow(
				'Draw failed'
			);
			expect(noteBuffer.getHistoryLength()).toBe(1); // Action restored to history
		});
	});

	describe('note restoration logic', () => {
		it('should use shared addNoteToEditor logic for restoration', () => {
			mockEditor.notes = {}; // Empty notes
			noteBuffer.recordAction('delete', [mockDeletedNoteData]);

			noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(vi.mocked(mockNoteMove.addNoteToEditor)).toHaveBeenCalledWith(
				1,
				0,
				0.5,
				'lane1',
				'11',
				1
			);
		});

		it('should delegate to addNoteToEditor regardless of existing data structure', () => {
			// Setup existing measure note
			const existingNote = new LaneMeasureNote(
				1,
				'lane1',
				LaneMeasureNote.parseFromPattern('0000000000000000000000000000000000')
			);
			mockEditor.notes['lane1'] = [existingNote];

			noteBuffer.recordAction('delete', [mockDeletedNoteData]);
			noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			// Should delegate to shared logic which handles data structure updates
			expect(vi.mocked(mockNoteMove.addNoteToEditor)).toHaveBeenCalledWith(
				1,
				0,
				0.5,
				'lane1',
				'11',
				1
			);
		});

		it('should select restored notes', () => {
			const data = [mockDeletedNoteData, { ...mockDeletedNoteData, noteKey: 'test-note-2' }];

			mockEditor.notes['lane1'] = [];
			noteBuffer.recordAction('delete', data);

			noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(mockEditor.clearSelection).toHaveBeenCalled();
			expect(mockEditor.selectedNotes.has('test-note-1')).toBe(true);
			expect(mockEditor.selectedNotes.has('test-note-2')).toBe(true);
			// Note: Highlighting is now handled internally by NoteManager, no explicit highlighting call needed
		});

		it('should restore a deleted chip when another pattern line owns the shared graphic key', () => {
			// Duplicate pattern lines share one note-{lane}-{measure}-{offset}
			// key: drawNote refuses the second chip, so addNoteToEditor must
			// not be the only path that writes the restored chip.
			mockEditor.notes['lane1'] = [
				new LaneMeasureNote(1, 'lane1', [{ noteID: '12', position: 0.5 }])
			];
			vi.mocked(mockNoteMove.addNoteToEditor).mockReturnValue(false);

			noteBuffer.recordAction('delete', [mockDeletedNoteData]);
			const result = noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(result).toBe(true);
			const groups = mockEditor.notes['lane1'];
			expect(groups.some((group) => group.notes.some((chip) => chip.noteID === '12'))).toBe(
				true
			);
			expect(
				groups.some((group) =>
					group.notes.some((chip) => chip.noteID === '11' && chip.position === 0.5)
				)
			).toBe(true);
		});

		it('should restore a pruned shared-position owner at its original group slot', () => {
			mockEditor.notes['lane1'] = [
				new LaneMeasureNote(1, 'lane1', [{ noteID: '12', position: 0.5 }])
			];
			vi.mocked(mockNoteMove.addNoteToEditor).mockReturnValue(false);
			const deletedWithGroupSlot = {
				...mockDeletedNoteData,
				groupIndex: 0
			};

			noteBuffer.recordAction('delete', [deletedWithGroupSlot]);
			noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			const groups = mockEditor.notes['lane1'];
			expect(groups[0].notes).toContainEqual({ noteID: '11', position: 0.5 });
			expect(groups[1].notes).toContainEqual({ noteID: '12', position: 0.5 });
			expect(mockEditor.reconcileSharedNoteVisual).toHaveBeenCalledWith(1, 0, 0.5, 'lane1');
		});

		it('should restore a shared-position owner at its group slot when a third group exists', () => {
			mockEditor.notes['lane1'] = [
				new LaneMeasureNote(1, 'lane1', [{ noteID: '12', position: 0.5 }]),
				new LaneMeasureNote(1, 'lane1', [{ noteID: '13', position: 0.25 }])
			];
			vi.mocked(mockNoteMove.addNoteToEditor).mockReturnValue(false);
			const deletedWithGroupSlot = {
				...mockDeletedNoteData,
				groupIndex: 0
			};

			noteBuffer.recordAction('delete', [deletedWithGroupSlot]);
			noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			const groups = mockEditor.notes['lane1'];
			expect(groups).toHaveLength(3);
			expect(groups[0].notes).toEqual([{ noteID: '11', position: 0.5 }]);
			expect(groups[1].notes).toEqual([{ noteID: '12', position: 0.5 }]);
			expect(groups[2].notes).toEqual([{ noteID: '13', position: 0.25 }]);
		});

		it('should restore deleted groups in ascending group slot order', () => {
			const survivor = new LaneMeasureNote(1, 'lane1', [
				{ noteID: '99', position: 0 },
				{ noteID: '98', position: 0.5 }
			]);
			mockEditor.notes['lane1'] = [survivor];
			vi.mocked(mockNoteMove.addNoteToEditor).mockReturnValue(false);
			const deletedNotes = [
				{
					...mockDeletedNoteData,
					noteKey: 'note-b',
					noteId: '12',
					cellOffset: 0.5,
					groupIndex: 1
				},
				{
					...mockDeletedNoteData,
					noteKey: 'note-a',
					noteId: '11',
					cellOffset: 0,
					groupIndex: 0
				}
			];

			noteBuffer.recordAction('delete', deletedNotes);
			noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			const groups = mockEditor.notes['lane1'];
			expect(groups).toHaveLength(3);
			expect(groups[0].notes).toEqual([{ noteID: '11', position: 0 }]);
			expect(groups[1].notes).toEqual([{ noteID: '12', position: 0.5 }]);
			expect(groups[2]).toBe(survivor);
		});

		it('should restore a surviving group by identity after earlier pruned groups append', () => {
			const earlyA = new LaneMeasureNote(0, 'lane1', [{ noteID: '01', position: 0.25 }]);
			const earlyB = new LaneMeasureNote(1, 'lane1', [{ noteID: '02', position: 0.5 }]);
			const target = new LaneMeasureNote(2, 'lane1', [
				{ noteID: '11', position: 0.25 },
				{ noteID: '12', position: 0.5 }
			]);
			const duplicate = new LaneMeasureNote(2, 'lane1', [{ noteID: '13', position: 0.5 }]);
			const later = new LaneMeasureNote(2, 'lane1', [{ noteID: '14', position: 0.75 }]);
			mockEditor.notes['lane1'] = [target, duplicate, later];
			target.removeNote(0.5);

			// Simulate addNoteToEditor appending the two pruned early groups,
			// which shifts the surviving group's original index.
			vi.mocked(mockNoteMove.addNoteToEditor).mockImplementation(
				(measure, _laneIndex, cellOffset, laneId, noteId, measureLength) => {
					if (noteId === '01' || noteId === '02') {
						mockEditor.notes[laneId].push(
							new LaneMeasureNote(
								measure,
								laneId,
								[{ noteID: noteId, position: cellOffset }],
								measureLength
							)
						);
						return true;
					}
					return false;
				}
			);

			const deletedNotes = [
				{
					...mockDeletedNoteData,
					noteKey: 'early-a',
					measure: 0,
					cellOffset: 0.25,
					noteId: '01',
					groupIndex: 0,
					groupNoteId: getGroupNoteId(earlyA)
				},
				{
					...mockDeletedNoteData,
					noteKey: 'early-b',
					measure: 1,
					cellOffset: 0.5,
					noteId: '02',
					groupIndex: 1,
					groupNoteId: getGroupNoteId(earlyB)
				},
				{
					...mockDeletedNoteData,
					noteKey: 'target',
					measure: 2,
					cellOffset: 0.5,
					noteId: '12',
					groupIndex: 2,
					groupNoteId: getGroupNoteId(target)
				}
			];

			noteBuffer.recordAction('delete', deletedNotes);
			noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(target.notes).toContainEqual({ noteID: '12', position: 0.5 });
			expect(duplicate.notes).not.toContainEqual({ noteID: '12', position: 0.5 });
			expect(later.notes).not.toContainEqual({ noteID: '12', position: 0.5 });
		});

		it('should prefer the captured group when addNoteToEditor succeeds', () => {
			const first = new LaneMeasureNote(1, 'lane1', [{ noteID: '99', position: 0 }]);
			const target = new LaneMeasureNote(1, 'lane1', [{ noteID: '11', position: 0.25 }]);
			mockEditor.notes['lane1'] = [first, target];
			vi.mocked(mockNoteMove.addNoteToEditor).mockImplementation(
				(
					measure,
					_laneIndex,
					cellOffset,
					laneId,
					noteId,
					_measureLength,
					preferredGroup
				) => {
					const groups = mockEditor.notes[laneId];
					const destination =
						preferredGroup ??
						groups.find(
							(group) =>
								group.measure === measure &&
								!group.notes.some((chip) => chip.position === cellOffset)
						);
					if (!destination) return false;
					destination.addNote(noteId, cellOffset);
					return true;
				}
			);

			const deletedNote = {
				...mockDeletedNoteData,
				measure: 1,
				cellOffset: 0.5,
				noteId: '12',
				groupIndex: 1,
				groupNoteId: getGroupNoteId(target)
			};

			noteBuffer.recordAction('delete', [deletedNote]);
			noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(target.notes).toContainEqual({ noteID: '12', position: 0.5 });
			expect(first.notes).not.toContainEqual({ noteID: '12', position: 0.5 });
		});

		it('should restore cut groups in ascending group slot order', () => {
			const survivor = new LaneMeasureNote(1, 'lane1', [
				{ noteID: '99', position: 0 },
				{ noteID: '98', position: 0.5 }
			]);
			mockEditor.notes['lane1'] = [survivor];
			vi.mocked(mockNoteMove.addNoteToEditor).mockReturnValue(false);
			const cutNotes = [
				{
					...mockDeletedNoteData,
					noteKey: 'note-b',
					noteId: '12',
					cellOffset: 0.5,
					groupIndex: 1
				},
				{
					...mockDeletedNoteData,
					noteKey: 'note-a',
					noteId: '11',
					cellOffset: 0,
					groupIndex: 0
				}
			];

			noteBuffer.recordAction('cut', cutNotes);
			noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			const groups = mockEditor.notes['lane1'];
			expect(groups).toHaveLength(3);
			expect(groups[0].notes).toEqual([{ noteID: '11', position: 0 }]);
			expect(groups[1].notes).toEqual([{ noteID: '12', position: 0.5 }]);
			expect(groups[2]).toBe(survivor);
		});

		it('should restore a chip into its pattern line when that line still exists', () => {
			mockEditor.notes['lane1'] = [
				new LaneMeasureNote(1, 'lane1', [{ noteID: '12', position: 0.5 }]),
				new LaneMeasureNote(1, 'lane1', [{ noteID: '13', position: 0.25 }])
			];
			vi.mocked(mockNoteMove.addNoteToEditor).mockReturnValue(false);

			noteBuffer.recordAction('delete', [mockDeletedNoteData]);
			noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			const groups = mockEditor.notes['lane1'];
			expect(groups).toHaveLength(2);
			expect(groups[1].notes).toContainEqual({ noteID: '11', position: 0.5 });
		});

		it('should restore a cut chip when another pattern line owns the shared graphic key', () => {
			mockEditor.notes['lane1'] = [
				new LaneMeasureNote(1, 'lane1', [{ noteID: '12', position: 0.5 }])
			];
			vi.mocked(mockNoteMove.addNoteToEditor).mockReturnValue(false);

			noteBuffer.recordAction('cut', [mockDeletedNoteData]);
			noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(
				mockEditor.notes['lane1'].some((group) =>
					group.notes.some((chip) => chip.noteID === '11' && chip.position === 0.5)
				)
			).toBe(true);
			expect(mockEditor.reconcileSharedNoteVisual).toHaveBeenCalledWith(1, 0, 0.5, 'lane1');
		});

		it('restores emptied groups at their original slots when addNoteToEditor precedes a shared-position survivor', () => {
			const groupP = new LaneMeasureNote(1, 'lane1', [{ noteID: '21', position: 0.75 }]);
			const groupA = new LaneMeasureNote(1, 'lane1', [{ noteID: '11', position: 0.5 }]);
			const groupB = new LaneMeasureNote(1, 'lane1', [{ noteID: '12', position: 0.5 }]);
			// P and A were deleted, leaving only B owning the shared 0.5 graphic.
			mockEditor.notes['lane1'] = [groupB];
			mockEditor.drawNote = vi.fn(
				(_measure: number, _laneIndex: number, cellOffset: number) => cellOffset !== 0.5
			);
			noteBuffer.setNoteMove(new NoteMove(mockEditor as unknown as Editor, vi.fn()));

			noteBuffer.recordAction('delete', [
				{
					noteKey: 'note-0-1-0.75',
					laneIndex: 0,
					measure: 1,
					cellOffset: 0.75,
					laneId: 'lane1',
					noteId: '21',
					measureLength: 1,
					groupIndex: 0,
					groupNoteId: getGroupNoteId(groupP)
				},
				{
					noteKey: 'note-0-1-0.5',
					laneIndex: 0,
					measure: 1,
					cellOffset: 0.5,
					laneId: 'lane1',
					noteId: '11',
					measureLength: 1,
					groupIndex: 1,
					groupNoteId: getGroupNoteId(groupA)
				}
			]);
			noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			const groups = mockEditor.notes['lane1'];
			expect(groups).toHaveLength(3);
			expect(groups[0].notes).toEqual([{ noteID: '21', position: 0.75 }]);
			expect(groups[1].notes).toEqual([{ noteID: '11', position: 0.5 }]);
			expect(groups[2]).toBe(groupB);
			expect(mockEditor.reconcileSharedNoteVisual).toHaveBeenCalledWith(1, 0, 0.5, 'lane1');
		});

		it('preserves recreated group identities across separate undo actions', () => {
			const groupA = new LaneMeasureNote(1, 'lane1', [
				{ noteID: '01', position: 0 },
				{ noteID: '02', position: 0.5 }
			]);
			const groupB = new LaneMeasureNote(1, 'lane1', [
				{ noteID: '03', position: 0.5 },
				{ noteID: '04', position: 0.75 }
			]);
			const groupAId = getGroupNoteId(groupA);
			const groupBId = getGroupNoteId(groupB);
			// The separate deletions emptied both groups. Capture the undo metadata
			// each delete would have recorded at that moment; by the time 04 was
			// deleted, group A had already been removed and B occupied slot 0.
			mockEditor.notes['lane1'] = [];
			mockEditor.drawNote = vi.fn(
				(_measure: number, _laneIndex: number, cellOffset: number) =>
					!(mockEditor.notes['lane1'] ?? []).some(
						(group) =>
							group.measure === 1 &&
							group.notes.some((chip) => chip.position === cellOffset)
					)
			);
			noteBuffer.setNoteMove(new NoteMove(mockEditor as unknown as Editor, vi.fn()));
			const deletedChip = (
				noteId: string,
				cellOffset: number,
				groupIndex: number,
				groupNoteId: number
			): DeletedNoteData => ({
				noteKey: `note-0-1-${cellOffset}`,
				laneIndex: 0,
				measure: 1,
				cellOffset,
				laneId: 'lane1',
				noteId,
				measureLength: 1,
				groupIndex,
				groupNoteId
			});

			noteBuffer.recordAction('delete', [deletedChip('03', 0.5, 1, groupBId)]);
			noteBuffer.recordAction('delete', [deletedChip('01', 0, 0, groupAId)]);
			noteBuffer.recordAction('delete', [deletedChip('02', 0.5, 0, groupAId)]);
			noteBuffer.recordAction('delete', [deletedChip('04', 0.75, 0, groupBId)]);
			for (let undoCount = 0; undoCount < 4; undoCount++) {
				expect(noteBuffer.undoLastAction(mockEditor as unknown as Editor)).toBe(true);
			}

			const groups = mockEditor.notes['lane1'];
			expect(groups).toHaveLength(2);
			expect(groups[0].notes).toEqual([
				{ noteID: '01', position: 0 },
				{ noteID: '02', position: 0.5 }
			]);
			expect(groups[1].notes).toEqual([
				{ noteID: '03', position: 0.5 },
				{ noteID: '04', position: 0.75 }
			]);
		});

		it('restores recreated group identities transitively across later undo actions', () => {
			const groupA = new LaneMeasureNote(1, 'lane1', [
				{ noteID: '01', position: 0 },
				{ noteID: '02', position: 0.5 }
			]);
			const groupB = new LaneMeasureNote(1, 'lane1', [
				{ noteID: '03', position: 0.5 },
				{ noteID: '04', position: 0.75 }
			]);
			const groupAId = getGroupNoteId(groupA);
			const groupBId = getGroupNoteId(groupB);
			mockEditor.notes['lane1'] = [];
			mockEditor.drawNote = vi.fn(
				(_measure: number, _laneIndex: number, cellOffset: number) =>
					!(mockEditor.notes['lane1'] ?? []).some(
						(group) =>
							group.measure === 1 &&
							group.notes.some((chip) => chip.position === cellOffset)
					)
			);
			noteBuffer.setNoteMove(new NoteMove(mockEditor as unknown as Editor, vi.fn()));
			const deletedChip = (
				noteId: string,
				cellOffset: number,
				groupIndex: number,
				groupNoteId: number
			): DeletedNoteData => ({
				noteKey: `note-0-1-${cellOffset}`,
				laneIndex: 0,
				measure: 1,
				cellOffset,
				laneId: 'lane1',
				noteId,
				measureLength: 1,
				groupIndex,
				groupNoteId
			});
			const deleteChip = (noteId: string, cellOffset: number): void => {
				const groups = mockEditor.notes['lane1'];
				const groupArrayIndex = groups.findIndex((candidate) =>
					candidate.notes.some((chip) => chip.noteID === noteId)
				);
				const group = groups[groupArrayIndex];
				noteBuffer.recordAction('delete', [
					deletedChip(noteId, cellOffset, groupArrayIndex, getGroupNoteId(group))
				]);
				group.notes.splice(
					group.notes.findIndex((chip) => chip.noteID === noteId),
					1
				);
				if (group.notes.length === 0) groups.splice(groupArrayIndex, 1);
			};
			const undo = () => {
				expect(noteBuffer.undoLastAction(mockEditor as unknown as Editor)).toBe(true);
			};

			noteBuffer.recordAction('delete', [deletedChip('03', 0.5, 1, groupBId)]);
			noteBuffer.recordAction('delete', [deletedChip('01', 0, 0, groupAId)]);
			noteBuffer.recordAction('delete', [deletedChip('02', 0.5, 0, groupAId)]);
			noteBuffer.recordAction('delete', [deletedChip('04', 0.75, 0, groupBId)]);
			undo();
			// Delete and restore the recreated group again, then repeat for the
			// group holding 02; each cycle adds another identity hop.
			deleteChip('04', 0.75);
			undo();
			undo();
			deleteChip('02', 0.5);
			undo();
			undo();
			undo();

			const groups = mockEditor.notes['lane1'];
			expect(groups).toHaveLength(2);
			expect(groups[0].notes).toEqual([
				{ noteID: '01', position: 0 },
				{ noteID: '02', position: 0.5 }
			]);
			expect(groups[1].notes).toEqual([
				{ noteID: '03', position: 0.5 },
				{ noteID: '04', position: 0.75 }
			]);
		});
	});

	describe('utility methods', () => {
		it('should clear history', () => {
			noteBuffer.recordAction('delete', [mockDeletedNoteData]);
			expect(noteBuffer.getHistoryLength()).toBe(1);

			noteBuffer.clearHistory();

			expect(noteBuffer.getHistoryLength()).toBe(0);
			expect(noteBuffer.canUndo()).toBe(false);
		});

		it('should return correct history length', () => {
			expect(noteBuffer.getHistoryLength()).toBe(0);

			noteBuffer.recordAction('delete', [mockDeletedNoteData]);
			expect(noteBuffer.getHistoryLength()).toBe(1);

			noteBuffer.recordAction('delete', [mockDeletedNoteData]);
			expect(noteBuffer.getHistoryLength()).toBe(2);
		});

		it('should return copy of history', () => {
			noteBuffer.recordAction('delete', [mockDeletedNoteData]);

			const history1 = noteBuffer.getHistory();
			const history2 = noteBuffer.getHistory();

			expect(history1).toEqual(history2);
			expect(history1).not.toBe(history2); // Different objects
		});

		it('should correctly report if can undo', () => {
			expect(noteBuffer.canUndo()).toBe(false);

			noteBuffer.recordAction('delete', [mockDeletedNoteData]);
			expect(noteBuffer.canUndo()).toBe(true);

			noteBuffer.undoLastAction(mockEditor as unknown as Editor);
			expect(noteBuffer.canUndo()).toBe(false);
		});
	});

	describe('edge cases', () => {
		it('should handle empty deleted notes array in undo', () => {
			// This shouldn't happen due to recordAction filtering, but test defensive coding
			const emptyAction: UndoAction = { type: 'delete', data: [] };
			noteBuffer['undoHistory'] = [emptyAction]; // Direct manipulation for edge case test

			const result = noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(result).toBe(true); // Method completes successfully
			expect(vi.mocked(mockNoteMove.addNoteToEditor)).not.toHaveBeenCalled();
		});

		it('should handle notes with different measures in same lane', () => {
			const data = [
				mockDeletedNoteData, // measure 1
				{ ...mockDeletedNoteData, noteKey: 'note-2', measure: 2 } // measure 2
			];

			mockEditor.notes['lane1'] = [];
			noteBuffer.recordAction('delete', data);

			noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(vi.mocked(mockNoteMove.addNoteToEditor)).toHaveBeenCalledTimes(2);
			expect(vi.mocked(mockNoteMove.addNoteToEditor)).toHaveBeenCalledWith(
				1,
				0,
				0.5,
				'lane1',
				'11',
				1
			);
			expect(vi.mocked(mockNoteMove.addNoteToEditor)).toHaveBeenCalledWith(
				2,
				0,
				0.5,
				'lane1',
				'11',
				1
			);
		});

		it('should handle notes from different lanes', () => {
			const data = [
				mockDeletedNoteData, // lane1
				{ ...mockDeletedNoteData, noteKey: 'note-2', laneId: 'lane2' } // lane2
			];

			mockEditor.notes = {};
			noteBuffer.recordAction('delete', data);

			noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(vi.mocked(mockNoteMove.addNoteToEditor)).toHaveBeenCalledTimes(2);
			expect(vi.mocked(mockNoteMove.addNoteToEditor)).toHaveBeenCalledWith(
				1,
				0,
				0.5,
				'lane1',
				'11',
				1
			);
			expect(vi.mocked(mockNoteMove.addNoteToEditor)).toHaveBeenCalledWith(
				1,
				0,
				0.5,
				'lane2',
				'11',
				1
			);
		});
	});

	describe('undoMove', () => {
		let mockMovedNoteData: MovedNoteData;

		beforeEach(() => {
			// Create mock moved note data
			mockMovedNoteData = {
				originalNoteKey: 'note-0-1-0.5',
				originalLaneIndex: 0,
				originalMeasure: 1,
				originalCellOffset: 0.5,
				originalLaneId: 'lane1',
				noteId: '11',
				newNoteKey: 'note-1-2-0.25',
				newLaneIndex: 1,
				newMeasure: 2,
				newCellOffset: 0.25,
				newLaneId: 'lane2'
			};
		});

		it('should successfully undo a move action', () => {
			// Set up editor state - note is currently at new position
			mockEditor.notes['lane2'] = [
				new LaneMeasureNote(
					2,
					'lane2',
					LaneMeasureNote.parseFromPattern('11000000000000000000000000000000')
				)
			];

			noteBuffer.recordAction('move', [mockMovedNoteData]);
			expect(noteBuffer.getHistoryLength()).toBe(1);

			const result = noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(result).toBe(true);
			// Should remove from new position and restore to original position
			expect(vi.mocked(mockNoteMove.addNoteToEditor)).toHaveBeenCalledWith(
				1,
				0,
				0.5,
				'lane1',
				'11',
				1
			);
			expect(noteBuffer.getHistoryLength()).toBe(0); // Action is consumed
		});

		it('should handle multiple moved notes in one action', () => {
			const mockMovedNoteData2: MovedNoteData = {
				originalNoteKey: 'note-0-1-0.75',
				originalLaneIndex: 0,
				originalMeasure: 1,
				originalCellOffset: 0.75,
				originalLaneId: 'lane1',
				noteId: '12',
				newNoteKey: 'note-1-2-0.50',
				newLaneIndex: 1,
				newMeasure: 2,
				newCellOffset: 0.5,
				newLaneId: 'lane2'
			};

			// Set up editor state - notes are currently at new positions
			mockEditor.notes['lane2'] = [
				new LaneMeasureNote(
					2,
					'lane2',
					LaneMeasureNote.parseFromPattern('11120000000000000000000000000000')
				)
			];

			noteBuffer.recordAction('move', [mockMovedNoteData, mockMovedNoteData2]);

			const result = noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(result).toBe(true);
			// Should restore both notes to original positions
			expect(vi.mocked(mockNoteMove.addNoteToEditor)).toHaveBeenCalledWith(
				1,
				0,
				0.5,
				'lane1',
				'11',
				1
			);
			expect(vi.mocked(mockNoteMove.addNoteToEditor)).toHaveBeenCalledWith(
				1,
				0,
				0.75,
				'lane1',
				'12',
				1
			);
			expect(vi.mocked(mockNoteMove.addNoteToEditor)).toHaveBeenCalledTimes(2);
		});

		it('should restore notes to data structure correctly', () => {
			// Set up editor state - note is at new position
			mockEditor.notes['lane2'] = [
				new LaneMeasureNote(
					2,
					'lane2',
					LaneMeasureNote.parseFromPattern('11000000000000000000000000000000')
				)
			];

			noteBuffer.recordAction('move', [mockMovedNoteData]);
			noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			// Should delegate to shared logic for restoration
			expect(vi.mocked(mockNoteMove.addNoteToEditor)).toHaveBeenCalledWith(
				1,
				0,
				0.5,
				'lane1',
				'11',
				1
			);
		});

		it('should handle empty moved notes array', () => {
			const result = noteBuffer.undoLastAction(mockEditor as unknown as Editor);
			expect(result).toBe(false);
		});

		it('should properly clean up visual elements', () => {
			mockEditor.notes['lane2'] = [
				new LaneMeasureNote(
					2,
					'lane2',
					LaneMeasureNote.parseFromPattern('11000000000000000000000000000000')
				)
			];

			noteBuffer.recordAction('move', [mockMovedNoteData]);
			noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			// Should have called deleteNoteByKey to remove notes from new positions
			expect(mockEditor.deleteNoteByKey).toHaveBeenCalledWith('note-1-2-0.25');
		});

		it('should select restored notes', () => {
			mockEditor.notes['lane2'] = [
				new LaneMeasureNote(
					2,
					'lane2',
					LaneMeasureNote.parseFromPattern('11000000000000000000000000000000')
				)
			];

			noteBuffer.recordAction('move', [mockMovedNoteData]);
			noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			// Should clear selection and add restored note
			expect(mockEditor.clearSelection).toHaveBeenCalled();
			expect(mockEditor.selectedNotes.has(mockMovedNoteData.originalNoteKey)).toBe(true);
		});

		it('should restore notes with existing notes in original lane', () => {
			// Set up a scenario where the original lane already has other notes
			const dataWithExistingNotes = {
				...mockMovedNoteData
			};

			mockEditor.notes['lane2'] = [
				new LaneMeasureNote(
					2,
					'lane2',
					LaneMeasureNote.parseFromPattern('11000000000000000000000000000000')
				)
			];

			// Mock an existing measure note in the original lane with some content
			mockEditor.notes['lane1'] = [
				new LaneMeasureNote(
					1,
					'lane1',
					LaneMeasureNote.parseFromPattern('00120000000000000000000000000000')
				) // Has different note
			];

			noteBuffer.recordAction('move', [dataWithExistingNotes]);
			noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			// Should delegate to shared logic regardless of existing notes complexity
			expect(vi.mocked(mockNoteMove.addNoteToEditor)).toHaveBeenCalledWith(
				1,
				0,
				0.5,
				'lane1',
				'11',
				1
			);
		});

		it('should return early from undoMove when movedNotes array is empty', () => {
			const emptyMoveAction: MoveUndoAction = { type: 'move', data: [] };
			noteBuffer['undoHistory'] = [emptyMoveAction];

			const deleteNoteByKeySpy = vi.spyOn(mockEditor as unknown as Editor, 'deleteNoteByKey');
			const result = noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(result).toBe(true);
			expect(deleteNoteByKeySpy).not.toHaveBeenCalled();
		});

		it('should restore a moved chip when another pattern line owns the source graphic', () => {
			// The survivor chip still owns the shared note-0-1-0.5 graphic, so
			// drawNote refuses the restore; the chip must go back into the data
			// directly, like undoDelete and undoCut already do.
			mockEditor.notes['lane1'] = [
				new LaneMeasureNote(1, 'lane1', [{ noteID: '12', position: 0.5 }])
			];
			vi.mocked(mockNoteMove.addNoteToEditor).mockReturnValue(false);

			noteBuffer.recordAction('move', [mockMovedNoteData]);
			const result = noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(result).toBe(true);
			const groups = mockEditor.notes['lane1'];
			expect(
				groups.some((group) =>
					group.notes.some((chip) => chip.noteID === '11' && chip.position === 0.5)
				)
			).toBe(true);
			expect(groups.some((group) => group.notes.some((chip) => chip.noteID === '12'))).toBe(
				true
			);
			expect(mockEditor.reconcileSharedNoteVisual).toHaveBeenCalledWith(1, 0, 0.5, 'lane1');
		});

		it('preserves originalMeasureLength in both addNoteToEditor and restoreChipData paths', () => {
			const moveWithLen2: MovedNoteData = {
				...mockMovedNoteData,
				originalMeasureLength: 2
			};

			noteBuffer.recordAction('move', [moveWithLen2]);
			noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(mockNoteMove.addNoteToEditor).toHaveBeenCalledWith(1, 0, 0.5, 'lane1', '11', 2);

			// Fallback path when another pattern line owns the graphic
			mockEditor.notes['lane1'] = [
				new LaneMeasureNote(1, 'lane1', [{ noteID: '12', position: 0.5 }], 2)
			];
			vi.mocked(mockNoteMove.addNoteToEditor).mockReturnValue(false);

			noteBuffer.recordAction('move', [moveWithLen2]);
			noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			const restoredGroup = mockEditor.notes['lane1'].find((g) =>
				g.notes.some((c) => c.noteID === '11' && c.position === 0.5)
			);
			expect(restoredGroup?.measureLength).toBe(2);
			// Position 0.5 in a measureLength=2 group is 1/4 of the measure (noteID '11')
			expect(restoredGroup?.toPattern()).toBe('00110000');
		});

		it('should throw when undoMove is called but noteMove is not set', () => {
			const moveAction: MoveUndoAction = {
				type: 'move',
				data: [
					{
						originalNoteKey: 'note-0-0-0',
						originalLaneIndex: 0,
						originalMeasure: 0,
						originalCellOffset: 0,
						originalLaneId: '11',
						noteId: '01',
						newNoteKey: 'note-0-1-0',
						newLaneIndex: 0,
						newMeasure: 1,
						newCellOffset: 0,
						newLaneId: '11'
					}
				]
			};
			const bufferWithoutNoteMove = new NoteBuffer();
			bufferWithoutNoteMove['undoHistory'] = [moveAction];

			expect(() =>
				bufferWithoutNoteMove.undoLastAction(mockEditor as unknown as Editor)
			).toThrow(
				'NoteMove instance not set. Call setNoteMove() before using undo functionality.'
			);
		});

		it('restores moved groups at their original slots ahead of a shared-position survivor', () => {
			const groupP = new LaneMeasureNote(1, 'lane1', [{ noteID: '21', position: 0.75 }]);
			const groupA = new LaneMeasureNote(1, 'lane1', [{ noteID: '11', position: 0.5 }]);
			const groupB = new LaneMeasureNote(1, 'lane1', [{ noteID: '12', position: 0.5 }]);
			mockEditor.notes['lane1'] = [groupB];
			mockEditor.drawNote = vi.fn(
				(_measure: number, _laneIndex: number, cellOffset: number) => cellOffset !== 0.5
			);
			noteBuffer.setNoteMove(new NoteMove(mockEditor as unknown as Editor, vi.fn()));

			noteBuffer.recordAction('move', [
				{
					originalNoteKey: 'note-0-1-0.75',
					originalLaneIndex: 0,
					originalMeasure: 1,
					originalCellOffset: 0.75,
					originalLaneId: 'lane1',
					originalMeasureLength: 1,
					groupIndex: 0,
					groupNoteId: getGroupNoteId(groupP),
					noteId: '21',
					newNoteKey: 'note-1-2-0.25',
					newLaneIndex: 1,
					newMeasure: 2,
					newCellOffset: 0.25,
					newLaneId: 'lane2'
				},
				{
					originalNoteKey: 'note-0-1-0.5',
					originalLaneIndex: 0,
					originalMeasure: 1,
					originalCellOffset: 0.5,
					originalLaneId: 'lane1',
					originalMeasureLength: 1,
					groupIndex: 1,
					groupNoteId: getGroupNoteId(groupA),
					noteId: '11',
					newNoteKey: 'note-1-2-0',
					newLaneIndex: 1,
					newMeasure: 2,
					newCellOffset: 0,
					newLaneId: 'lane2'
				}
			]);
			noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			const groups = mockEditor.notes['lane1'];
			expect(groups).toHaveLength(3);
			expect(groups[0].notes).toEqual([{ noteID: '21', position: 0.75 }]);
			expect(groups[1].notes).toEqual([{ noteID: '11', position: 0.5 }]);
			expect(groups[2]).toBe(groupB);
			expect(mockEditor.reconcileSharedNoteVisual).toHaveBeenCalledWith(1, 0, 0.5, 'lane1');
		});
	});

	describe('undoDelete', () => {
		it('should throw when noteMove is not set', () => {
			const deleteAction: UndoAction = {
				type: 'delete',
				data: [
					{
						measure: 0,
						laneIndex: 0,
						cellOffset: 0,
						noteId: '01',
						laneId: '11',
						measureLength: 1
					}
				] as DeletedNoteData[]
			};
			const bufferWithoutNoteMove = new NoteBuffer();
			bufferWithoutNoteMove['undoHistory'] = [deleteAction];

			expect(() =>
				bufferWithoutNoteMove.undoLastAction(mockEditor as unknown as Editor)
			).toThrow(
				'NoteMove instance not set. Call setNoteMove() before using undo functionality.'
			);
		});
	});

	describe('undoPaste', () => {
		const mockPastedNoteData: PastedNoteData = {
			noteKey: 'note-1-2-0.5',
			laneIndex: 1,
			measure: 2,
			cellOffset: 0.5,
			laneId: 'lane2',
			noteId: '11'
		};

		beforeEach(() => {
			vi.clearAllMocks();
			noteBuffer.setNoteMove(mockNoteMove);
		});

		it('should successfully undo a paste action by deleting pasted notes', () => {
			// Set up editor state - pasted note exists
			mockEditor.notes['lane2'] = [
				new LaneMeasureNote(
					2,
					'lane2',
					LaneMeasureNote.parseFromPattern('11000000000000000000000000000000')
				)
			];

			noteBuffer.recordAction('paste', [mockPastedNoteData]);

			const result = noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(result).toBe(true);
			// Should delete the pasted note
			expect(mockEditor.deleteNoteByKey).toHaveBeenCalledWith('note-1-2-0.5');
			expect(mockEditor.clearSelection).toHaveBeenCalled();
			expect(noteBuffer.getHistoryLength()).toBe(0); // Action is consumed
		});

		it('should handle multiple pasted notes in one action', () => {
			const mockPastedNoteData2: PastedNoteData = {
				noteKey: 'note-2-2-0.75',
				laneIndex: 2,
				measure: 2,
				cellOffset: 0.75,
				laneId: 'lane3',
				noteId: '12'
			};

			// Set up editor state - multiple pasted notes exist
			mockEditor.notes['lane2'] = [
				new LaneMeasureNote(
					2,
					'lane2',
					LaneMeasureNote.parseFromPattern('11000000000000000000000000000000')
				)
			];
			mockEditor.notes['lane3'] = [
				new LaneMeasureNote(
					2,
					'lane3',
					LaneMeasureNote.parseFromPattern('12000000000000000000000000000000')
				)
			];

			noteBuffer.recordAction('paste', [mockPastedNoteData, mockPastedNoteData2]);

			const result = noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(result).toBe(true);
			// Should delete both pasted notes
			expect(mockEditor.deleteNoteByKey).toHaveBeenCalledWith('note-1-2-0.5');
			expect(mockEditor.deleteNoteByKey).toHaveBeenCalledWith('note-2-2-0.75');
			expect(mockEditor.clearSelection).toHaveBeenCalled();
		});

		it('should handle empty pasted notes array', () => {
			noteBuffer.recordAction('paste', []);

			const result = noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(result).toBe(false); // Empty action shouldn't be recorded
			expect(mockEditor.deleteNoteByKey).not.toHaveBeenCalled();
		});

		it('should handle paste undo when notes are already deleted', () => {
			// Record a paste action
			noteBuffer.recordAction('paste', [mockPastedNoteData]);

			// Undo should still work even if note is already deleted
			const result = noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(result).toBe(true);
			// Should try to delete the note (NoteManager will handle if it doesn't exist)
			expect(mockEditor.deleteNoteByKey).toHaveBeenCalledWith('note-1-2-0.5');
			expect(mockEditor.clearSelection).toHaveBeenCalled();
		});

		it('should return early from undoPaste when pastedNotes array is empty', () => {
			// Directly inject empty paste action to bypass recordAction filtering
			const emptyPasteAction: PasteUndoAction = { type: 'paste', data: [] };
			noteBuffer['undoHistory'] = [emptyPasteAction];

			const deleteNoteByKeySpy = vi.spyOn(mockEditor as unknown as Editor, 'deleteNoteByKey');
			const result = noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(result).toBe(true);
			expect(deleteNoteByKeySpy).not.toHaveBeenCalled();
		});
	});

	describe('undoCut', () => {
		const mockCutNoteData: CutNoteData = {
			noteKey: 'note-1-2-0.5',
			laneIndex: 1,
			measure: 2,
			cellOffset: 0.5,
			laneId: 'lane2',
			noteId: '11',
			measureLength: 1
		};

		beforeEach(() => {
			vi.clearAllMocks();
			noteBuffer.setNoteMove(mockNoteMove);
		});

		it('should successfully undo a cut action by restoring cut notes', () => {
			// Set up editor state - cut notes no longer exist
			mockEditor.notes['lane2'] = [];

			noteBuffer.recordAction('cut', [mockCutNoteData]);

			const result = noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(result).toBe(true);
			// Should restore the cut note
			expect(vi.mocked(mockNoteMove.addNoteToEditor)).toHaveBeenCalledWith(
				2,
				1,
				0.5,
				'lane2',
				'11',
				1
			);
			expect(mockEditor.clearSelection).toHaveBeenCalled();
			expect(noteBuffer.getHistoryLength()).toBe(0); // Action is consumed
		});

		it('should handle multiple cut notes in one action', () => {
			const mockCutNoteData2: CutNoteData = {
				noteKey: 'note-2-2-0.75',
				laneIndex: 2,
				measure: 2,
				cellOffset: 0.75,
				laneId: 'lane3',
				noteId: '12',
				measureLength: 1
			};

			// Set up editor state - cut notes no longer exist
			mockEditor.notes['lane2'] = [];
			mockEditor.notes['lane3'] = [];

			noteBuffer.recordAction('cut', [mockCutNoteData, mockCutNoteData2]);

			const result = noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(result).toBe(true);
			// Should restore both cut notes
			expect(vi.mocked(mockNoteMove.addNoteToEditor)).toHaveBeenCalledWith(
				2,
				1,
				0.5,
				'lane2',
				'11',
				1
			);
			expect(vi.mocked(mockNoteMove.addNoteToEditor)).toHaveBeenCalledWith(
				2,
				2,
				0.75,
				'lane3',
				'12',
				1
			);
			expect(mockEditor.clearSelection).toHaveBeenCalled();
		});

		it('should handle empty cut notes array', () => {
			noteBuffer.recordAction('cut', []);

			const result = noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(result).toBe(false); // Empty action shouldn't be recorded
			expect(vi.mocked(mockNoteMove.addNoteToEditor)).not.toHaveBeenCalled();
		});

		it('should select restored cut notes', () => {
			// Record a cut action
			noteBuffer.recordAction('cut', [mockCutNoteData]);

			// Undo the cut
			const result = noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(result).toBe(true);
			// Should clear selection and add restored note
			expect(mockEditor.clearSelection).toHaveBeenCalled();
			expect(mockEditor.selectedNotes.has('note-1-2-0.5')).toBe(true);
		});

		it('should restore cut notes with exact stored positions', () => {
			// Test that we use the exact position stored in cut data (already normalized)
			const cutDataWithExactPosition: CutNoteData = {
				noteKey: 'note-1-2-0.4375',
				laneIndex: 1,
				measure: 2,
				cellOffset: 0.4375, // Already normalized position from data structure
				laneId: 'lane2',
				noteId: '11',
				measureLength: 1
			};

			noteBuffer.recordAction('cut', [cutDataWithExactPosition]);

			const result = noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(result).toBe(true);
			// Should use exact stored position without further normalization
			expect(vi.mocked(mockNoteMove.addNoteToEditor)).toHaveBeenCalledWith(
				2,
				1,
				0.4375, // Exact stored value
				'lane2',
				'11',
				1
			);
		});

		it('should restore a cut chip without overwriting a same-position chip in another pattern line', () => {
			// A real cut destroys the shared graphic, so drawNote succeeds and
			// the data write must not replace the chip that survived the cut.
			mockEditor.notes['lane1'] = [
				new LaneMeasureNote(1, 'lane1', [{ noteID: '12', position: 0.5 }])
			];
			vi.mocked(mockEditor.drawNote).mockReturnValue(true);
			noteBuffer.setNoteMove(new NoteMove(mockEditor as unknown as Editor, vi.fn()));

			noteBuffer.recordAction('cut', [mockDeletedNoteData]);
			noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			const chips = mockEditor.notes['lane1'].flatMap((group) => group.notes);
			expect(chips).toContainEqual({ noteID: '11', position: 0.5 });
			expect(chips).toContainEqual({ noteID: '12', position: 0.5 });
		});

		it('should handle cut undo when NoteMove is not set', () => {
			const bufferWithoutNoteMove = new NoteBuffer();
			bufferWithoutNoteMove.recordAction('cut', [mockCutNoteData]);

			expect(() =>
				bufferWithoutNoteMove.undoLastAction(mockEditor as unknown as Editor)
			).toThrow(
				'NoteMove instance not set. Call setNoteMove() before using undo functionality.'
			);
		});

		it('should return early from undoCut when cutNotes array is empty', () => {
			// Directly inject empty cut action to bypass recordAction filtering
			const emptyCutAction: CutUndoAction = { type: 'cut', data: [] };
			noteBuffer['undoHistory'] = [emptyCutAction];

			const result = noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			expect(result).toBe(true);
			expect(vi.mocked(mockNoteMove.addNoteToEditor)).not.toHaveBeenCalled();
		});

		it('restores emptied cut groups at their original slots ahead of a shared-position survivor', () => {
			const groupP = new LaneMeasureNote(1, 'lane1', [{ noteID: '21', position: 0.75 }]);
			const groupA = new LaneMeasureNote(1, 'lane1', [{ noteID: '11', position: 0.5 }]);
			const groupB = new LaneMeasureNote(1, 'lane1', [{ noteID: '12', position: 0.5 }]);
			mockEditor.notes['lane1'] = [groupB];
			mockEditor.drawNote = vi.fn(
				(_measure: number, _laneIndex: number, cellOffset: number) => cellOffset !== 0.5
			);
			noteBuffer.setNoteMove(new NoteMove(mockEditor as unknown as Editor, vi.fn()));

			noteBuffer.recordAction('cut', [
				{
					noteKey: 'note-0-1-0.75',
					laneIndex: 0,
					measure: 1,
					cellOffset: 0.75,
					laneId: 'lane1',
					noteId: '21',
					measureLength: 1,
					groupIndex: 0,
					groupNoteId: getGroupNoteId(groupP)
				},
				{
					noteKey: 'note-0-1-0.5',
					laneIndex: 0,
					measure: 1,
					cellOffset: 0.5,
					laneId: 'lane1',
					noteId: '11',
					measureLength: 1,
					groupIndex: 1,
					groupNoteId: getGroupNoteId(groupA)
				}
			]);
			noteBuffer.undoLastAction(mockEditor as unknown as Editor);

			const groups = mockEditor.notes['lane1'];
			expect(groups).toHaveLength(3);
			expect(groups[0].notes).toEqual([{ noteID: '21', position: 0.75 }]);
			expect(groups[1].notes).toEqual([{ noteID: '11', position: 0.5 }]);
			expect(groups[2]).toBe(groupB);
			expect(mockEditor.reconcileSharedNoteVisual).toHaveBeenCalledWith(1, 0, 0.5, 'lane1');
		});
	});
});
