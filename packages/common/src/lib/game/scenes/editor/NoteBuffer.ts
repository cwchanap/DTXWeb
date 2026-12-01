import { LaneMeasureNote, getGroupNoteId } from '../../../chart/note';
import type { Editor } from '../Editor';
import type { NoteMove } from './NoteMove';

/**
 * Interface for tracking undo actions
 */
export interface UndoAction {
	type: 'delete';
	data: DeletedNoteData[];
}

export interface MoveUndoAction {
	type: 'move';
	data: MovedNoteData[];
}

export interface PasteUndoAction {
	type: 'paste';
	data: PastedNoteData[];
}

export interface AddUndoAction {
	type: 'add';
	// Undoing an add deletes the inserted chips, so it needs the same fields
	// as undoing a paste.
	data: PastedNoteData[];
}

export interface CutUndoAction {
	type: 'cut';
	data: CutNoteData[];
}

export type AnyUndoAction =
	UndoAction | MoveUndoAction | PasteUndoAction | AddUndoAction | CutUndoAction;

/**
 * Interface for storing deleted note data for restoration
 */
export interface DeletedNoteData {
	noteKey: string;
	laneIndex: number;
	measure: number;
	cellOffset: number;
	laneId: string;
	noteId: string;
	measureLength?: number;
	groupIndex?: number;
	groupNoteId?: number;
}

/**
 * Interface for storing moved note data for restoration
 */
export interface MovedNoteData {
	// Original position
	originalNoteKey: string;
	originalLaneIndex: number;
	originalMeasure: number;
	originalCellOffset: number;
	originalLaneId: string;
	originalMeasureLength?: number;
	groupIndex?: number;
	groupNoteId?: number;
	noteId: string;
	// New position
	newNoteKey: string;
	newLaneIndex: number;
	newMeasure: number;
	newCellOffset: number;
	newLaneId: string;
}

interface RestorableNoteData {
	noteKey: string;
	laneIndex: number;
	measure: number;
	cellOffset: number;
	laneId: string;
	noteId: string;
	measureLength?: number;
	groupIndex?: number;
	groupNoteId?: number;
}

/**
 * Interface for storing pasted note data for undo (deletion)
 */
export interface PastedNoteData {
	noteKey: string;
	laneIndex: number;
	measure: number;
	cellOffset: number;
	laneId: string;
	noteId: string;
}

/**
 * Interface for storing cut note data for undo (restoration)
 */
export interface CutNoteData {
	noteKey: string;
	laneIndex: number;
	measure: number;
	cellOffset: number;
	laneId: string;
	noteId: string;
	measureLength?: number;
	groupIndex?: number;
	groupNoteId?: number;
}

/**
 * Manages undo/redo functionality for note operations in the DTX editor.
 * Provides a buffer system for tracking and reversing note operations.
 */
export class NoteBuffer {
	private undoHistory: AnyUndoAction[] = [];
	private readonly maxUndoSteps: number;
	private noteMove: NoteMove | null = null;
	// A recreated group receives a fresh session identity; remember which
	// original undo identity it represents across independent undo actions.
	private restoredGroupIdsByOriginalId = new Map<number, number>();

	/**
	 * Creates a new NoteBuffer instance
	 * @param maxUndoSteps Maximum number of undo steps to keep in memory (default: 50)
	 */
	constructor(maxUndoSteps: number = 50) {
		if (maxUndoSteps <= 0) {
			throw new Error('maxUndoSteps must be greater than 0');
		}
		this.maxUndoSteps = maxUndoSteps;
	}

	/**
	 * Sets the NoteMove instance for shared note placement logic
	 */
	setNoteMove(noteMove: NoteMove): void {
		this.noteMove = noteMove;
	}

	/**
	 * Records an undo action for later restoration
	 * @param type The type of action being recorded
	 * @param data Array of note data for the action
	 */
	recordAction(type: 'delete', data: DeletedNoteData[]): void;
	recordAction(type: 'move', data: MovedNoteData[]): void;
	recordAction(type: 'paste', data: PastedNoteData[]): void;
	recordAction(type: 'add', data: PastedNoteData[]): void;
	recordAction(type: 'cut', data: CutNoteData[]): void;
	recordAction(
		type: 'delete' | 'move' | 'paste' | 'add' | 'cut',
		data: DeletedNoteData[] | MovedNoteData[] | PastedNoteData[] | CutNoteData[]
	): void {
		if (!data || data.length === 0) {
			return; // Don't record empty actions
		}

		// Add new action to undo history
		if (type === 'delete') {
			this.undoHistory.push({ type, data: [...(data as DeletedNoteData[])] });
		} else if (type === 'move') {
			this.undoHistory.push({ type, data: [...(data as MovedNoteData[])] });
		} else if (type === 'paste' || type === 'add') {
			this.undoHistory.push({ type, data: [...(data as PastedNoteData[])] });
		} else if (type === 'cut') {
			this.undoHistory.push({ type, data: [...(data as CutNoteData[])] });
		}

		// Limit undo history to prevent memory issues
		if (this.undoHistory.length > this.maxUndoSteps) {
			this.undoHistory.shift(); // Remove oldest entry
		}
	}

	/**
	 * Undoes the last recorded action
	 * @param editor The Editor instance that contains all the necessary methods and properties
	 * @returns true if an action was undone, false if no actions available
	 */
	undoLastAction(editor: Editor): boolean {
		if (this.undoHistory.length === 0) {
			return false;
		}

		const lastAction = this.undoHistory.pop();
		if (!lastAction) {
			return false;
		}

		try {
			switch (lastAction.type) {
				case 'delete':
					this.undoDelete(lastAction.data, editor);
					return true;
				case 'move':
					this.undoMove(lastAction.data, editor);
					return true;
				case 'paste':
					this.undoPaste(lastAction.data, editor);
					return true;
				case 'add':
					// Delete the specific chip the add inserted (by noteID) so a
					// surviving duplicate-line chip at the same key is not removed.
					this.undoAdd(lastAction.data, editor);
					return true;
				case 'cut':
					this.undoCut(lastAction.data, editor);
					return true;
				default:
					return false;
			}
		} catch (error) {
			// If undo fails, put the action back in history
			this.undoHistory.push(lastAction);
			throw error;
		}
	}

	/**
	 * Records which group now represents an undo identity. A group recreated
	 * from an earlier recreation inherits its ancestors, so older undo actions
	 * still find the newest group instead of creating stale duplicates.
	 */
	private rememberRestoredGroup(originalId: number, restoredId: number): void {
		this.restoredGroupIdsByOriginalId.forEach((currentId, knownOriginalId) => {
			if (currentId === originalId) {
				this.restoredGroupIdsByOriginalId.set(knownOriginalId, restoredId);
			}
		});
		this.restoredGroupIdsByOriginalId.set(originalId, restoredId);
	}

	/**
	 * Finds the surviving or newly recreated group captured with a restored note.
	 */
	private preferredGroupFor(
		editor: Editor,
		note: {
			laneId: string;
			measure: number;
			cellOffset: number;
			groupNoteId?: number;
		}
	): LaneMeasureNote | undefined {
		if (note.groupNoteId === undefined) return undefined;
		const groups = editor.getNotes()[note.laneId] ?? [];
		const canAccept = (group: LaneMeasureNote): boolean =>
			group.measure === note.measure &&
			!group.notes.some((chip) => chip.position === note.cellOffset);
		const restoredGroupId = this.restoredGroupIdsByOriginalId.get(note.groupNoteId);
		const restoredGroup =
			restoredGroupId === undefined
				? undefined
				: groups.find((group) => getGroupNoteId(group) === restoredGroupId);
		if (restoredGroup && canAccept(restoredGroup)) {
			return restoredGroup;
		}
		return groups.find(
			(group) => getGroupNoteId(group) === note.groupNoteId && canAccept(group)
		);
	}

	/**
	 * Restores notes in ascending group slot order, keeping emptied groups in
	 * their original slots so shared-position visuals reconcile to the original owner.
	 */
	private restoreNotes(notesToRestore: RestorableNoteData[], editor: Editor): void {
		const restorationOrder = [...notesToRestore].sort(
			(a, b) => (a.groupIndex ?? Infinity) - (b.groupIndex ?? Infinity)
		);
		restorationOrder.forEach((note) => {
			const {
				measure,
				laneIndex,
				cellOffset,
				laneId,
				noteId,
				measureLength,
				groupIndex,
				groupNoteId
			} = note;

			// Use the exact stored position without normalization to preserve high-resolution positioning
			const preferredGroup = this.preferredGroupFor(editor, note);
			const groupsBefore =
				groupNoteId !== undefined && !preferredGroup
					? new Set(editor.getNotes()[laneId] ?? [])
					: undefined;
			const args: [
				number,
				number,
				number,
				string,
				string,
				number?,
				LaneMeasureNote?,
				number?
			] = [measure, laneIndex, cellOffset, laneId, noteId, measureLength];
			if (preferredGroup) {
				args.push(preferredGroup);
			} else if (groupIndex !== undefined) {
				args.push(undefined, groupIndex);
			}
			const restored = this.noteMove!.addNoteToEditor(...args);
			if (restored && groupsBefore && groupNoteId !== undefined) {
				const createdGroup = (editor.getNotes()[laneId] ?? []).find(
					(group) => !groupsBefore.has(group)
				);
				if (createdGroup) {
					this.rememberRestoredGroup(groupNoteId, getGroupNoteId(createdGroup));
				}
			} else if (!restored && editor.getByName(note.noteKey)) {
				this.restoreChipData(editor, note);
				editor.reconcileSharedNoteVisual(measure, laneIndex, cellOffset, laneId);
			}
		});
	}

	/**
	 * Restores deleted notes by recreating them in the editor
	 * @param deletedNotes Array of deleted note data to restore
	 * @param editor The editor instance to restore notes to
	 */
	private undoDelete(deletedNotes: DeletedNoteData[], editor: Editor): void {
		if (!deletedNotes || deletedNotes.length === 0) {
			return;
		}

		if (!this.noteMove) {
			throw new Error(
				'NoteMove instance not set. Call setNoteMove() before using undo functionality.'
			);
		}

		this.restoreNotes(deletedNotes, editor);

		// Select all restored notes
		this.selectRestoredNotes(deletedNotes, editor);
	}

	/**
	 * Restore a chip to the data structure when another duplicate pattern
	 * line still owns the shared graphic key. addNoteToEditor skips the
	 * data write when drawNote fails, so the chip would otherwise be lost.
	 */
	private restoreChipData(
		editor: Editor,
		note: {
			measure: number;
			cellOffset: number;
			laneId: string;
			noteId: string;
			measureLength?: number;
			groupIndex?: number;
			groupNoteId?: number;
		}
	): void {
		const groups = (editor.getNotes()[note.laneId] ??= []);
		const hasFreePosition = (group: LaneMeasureNote): boolean =>
			group.measure === note.measure &&
			!group.notes.some((chip) => chip.position === note.cellOffset);
		// Earlier restored groups can be appended, shifting indexes; prefer
		// the surviving or recreated group's identity before falling back to the slot.
		if (note.groupNoteId !== undefined) {
			const restoredGroupId = this.restoredGroupIdsByOriginalId.get(note.groupNoteId);
			const restoredTarget =
				restoredGroupId === undefined
					? undefined
					: groups.find((group) => getGroupNoteId(group) === restoredGroupId);
			if (restoredTarget && hasFreePosition(restoredTarget)) {
				restoredTarget.addNote(note.noteId, note.cellOffset);
				return;
			}
			const identityTarget = groups.find(
				(group) => getGroupNoteId(group) === note.groupNoteId && hasFreePosition(group)
			);
			if (identityTarget) {
				identityTarget.addNote(note.noteId, note.cellOffset);
				return;
			}
		}
		if (note.groupIndex !== undefined) {
			const indexedTarget = groups[note.groupIndex];
			if (
				indexedTarget &&
				hasFreePosition(indexedTarget) &&
				(note.groupNoteId === undefined ||
					getGroupNoteId(indexedTarget) === note.groupNoteId)
			) {
				indexedTarget.addNote(note.noteId, note.cellOffset);
				return;
			}
		} else {
			const target = groups.find(hasFreePosition);
			if (target) {
				target.addNote(note.noteId, note.cellOffset);
				return;
			}
		}
		const group = new LaneMeasureNote(note.measure, note.laneId, [], note.measureLength ?? 1);
		group.addNote(note.noteId, note.cellOffset);
		groups.splice(Math.min(note.groupIndex ?? groups.length, groups.length), 0, group);
		if (note.groupNoteId !== undefined) {
			this.rememberRestoredGroup(note.groupNoteId, getGroupNoteId(group));
		}
	}

	/**
	 * Selects all restored notes in the editor
	 */
	private selectRestoredNotes(deletedNotes: DeletedNoteData[], editor: Editor): void {
		// Clear current selection and select all restored notes
		editor.clearSelection();
		deletedNotes.forEach((deletedNote) => {
			const noteGraphics = editor.getByName(deletedNote.noteKey);
			if (noteGraphics) {
				// Add to selection set and create visual highlight overlay
				editor.selectedNotes.add(deletedNote.noteKey);
				editor.highlightSelectedNote(noteGraphics);
			}
		});
	}

	/**
	 * Undoes a move operation by moving notes back to their original positions
	 * @param movedNotes Array of moved note data to restore to original positions
	 * @param editor The editor instance to restore notes to
	 */
	private undoMove(movedNotes: MovedNoteData[], editor: Editor): void {
		if (!movedNotes || movedNotes.length === 0) {
			return;
		}

		if (!this.noteMove) {
			throw new Error(
				'NoteMove instance not set. Call setNoteMove() before using undo functionality.'
			);
		}

		// First, remove notes from their current (new) positions using NoteManager's deleteNoteByKey
		movedNotes.forEach((movedNote) => {
			editor.deleteNoteByKey(movedNote.newNoteKey);
		});

		// Then, restore notes to their original positions using shared logic
		this.restoreNotes(
			movedNotes.map((movedNote) => ({
				noteKey: movedNote.originalNoteKey,
				laneIndex: movedNote.originalLaneIndex,
				measure: movedNote.originalMeasure,
				cellOffset: movedNote.originalCellOffset,
				laneId: movedNote.originalLaneId,
				noteId: movedNote.noteId,
				measureLength: movedNote.originalMeasureLength ?? 1,
				groupIndex: movedNote.groupIndex,
				groupNoteId: movedNote.groupNoteId
			})),
			editor
		);

		// Select all restored notes at their original positions
		this.selectRestoredMovedNotes(movedNotes, editor);
	}

	/**
	 * Selects all restored notes at their original positions
	 */
	private selectRestoredMovedNotes(movedNotes: MovedNoteData[], editor: Editor): void {
		// Clear current selection and select all restored notes at original positions
		editor.clearSelection();
		movedNotes.forEach((movedNote) => {
			const noteGraphics = editor.getPanelContainer().getByName(movedNote.originalNoteKey);
			if (noteGraphics) {
				// Add to selection set and create visual highlight overlay
				editor.selectedNotes.add(movedNote.originalNoteKey);
				editor.highlightSelectedNote(noteGraphics);
			}
		});
	}

	/**
	 * Undoes a paste operation by deleting the pasted notes
	 * @param pastedNotes Array of pasted note data to delete
	 * @param editor The editor instance to delete notes from
	 */
	private undoPaste(pastedNotes: PastedNoteData[], editor: Editor): void {
		if (!pastedNotes || pastedNotes.length === 0) {
			return;
		}

		// Delete each pasted note using the existing deletion logic from NoteManager
		pastedNotes.forEach((pastedNote) => {
			editor.deleteNoteByKey(pastedNote.noteKey);
		});

		// Clear selection after undoing paste
		editor.clearSelection();
	}

	/**
	 * Undoes an add operation by deleting the specific chip that was inserted
	 */
	private undoAdd(addedNotes: PastedNoteData[], editor: Editor): void {
		if (!addedNotes || addedNotes.length === 0) {
			return;
		}

		addedNotes.forEach((addedNote) => {
			editor.deleteNoteByKey(addedNote.noteKey, addedNote.noteId);
		});

		editor.clearSelection();
	}

	/**
	 * Undoes a cut operation by restoring the cut notes to their original positions
	 * @param cutNotes Array of cut note data to restore
	 * @param editor The editor instance to restore notes to
	 */
	private undoCut(cutNotes: CutNoteData[], editor: Editor): void {
		if (!cutNotes || cutNotes.length === 0) {
			return;
		}

		if (!this.noteMove) {
			throw new Error(
				'NoteMove instance not set. Call setNoteMove() before using undo functionality.'
			);
		}

		// Restore each cut note using the shared note addition logic
		this.restoreNotes(cutNotes, editor);

		// Select all restored notes
		this.selectRestoredCutNotes(cutNotes, editor);
	}

	/**
	 * Selects all restored cut notes in the editor
	 */
	private selectRestoredCutNotes(cutNotes: CutNoteData[], editor: Editor): void {
		// Clear current selection and select all restored notes
		editor.clearSelection();
		cutNotes.forEach((cutNote) => {
			const noteGraphics = editor.getByName(cutNote.noteKey);
			if (noteGraphics) {
				// Add to selection set and create visual highlight overlay
				editor.selectedNotes.add(cutNote.noteKey);
				editor.highlightSelectedNote(noteGraphics);
			}
		});
	}

	/**
	 * Clears all undo history
	 */
	clearHistory(): void {
		this.undoHistory = [];
		this.restoredGroupIdsByOriginalId.clear();
	}

	/**
	 * Gets the current number of undo actions available
	 */
	getHistoryLength(): number {
		return this.undoHistory.length;
	}

	/**
	 * Gets a copy of the undo history for testing purposes
	 */
	getHistory(): AnyUndoAction[] {
		return [...this.undoHistory];
	}

	/**
	 * Checks if there are any actions available to undo
	 */
	canUndo(): boolean {
		return this.undoHistory.length > 0;
	}
}
