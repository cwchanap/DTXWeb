import Phaser from 'phaser';
import { EventBus } from '../EventBus';
import EventType from '../EventType';
import { BaseGame } from './BaseGame';
import { Preview } from './Preview';
import { get } from 'svelte/store';
import store from '../../store';
import type { LaneConfig } from '../interface';
import { LaneMeasureNote, getGroupNoteId } from '../../chart/note';
import type { DeletedNoteData } from './editor/NoteBuffer';
import { NoteManager } from './editor/NoteManager';
import { calculateHighResolutionPosition, HIGH_RESOLUTION_CELLS } from '../utils/notePositioning';
import { editorSession } from '../../services/editorSession';
import { isUserTyping } from '../../utils/isUserTyping';

interface Data {
	measureCount?: number;
}

export class Editor extends BaseGame {
	public static key = 'Editor';

	private isEditing = false;
	private noteManager: NoteManager;
	private contextMenuHandler: ((e: Event) => void) | null = null;
	private keyBindingHandler: ((e: KeyboardEvent) => void) | null = null;
	private currentLaneIndex = -1;
	private activeNoteSubscription: (() => void) | null = null;
	private keyBindingsSubscription: (() => void) | null = null;
	private dtxFileSubscription: (() => void) | null = null;
	private soundChipSubscription: (() => void) | null = null;
	private isDirty = false; // Track if editor has changes for preview rebuilding
	private keyBindings: Record<string, string> = {}; // key -> noteId mapping
	private isInitializing = false; // Flag to prevent dirty-marking during initialization
	private isLoaded = false; // Flag to track if scene has finished loading and drawing
	private readonly clampY = (newY: number) =>
		Phaser.Math.Clamp(
			newY,
			0,
			this.laneHeight - this.cameras.main.height + this.bottomMargin + this.cellMargin
		);
	private readonly handleGridSpacingUpdate = (cellsPerMeasure: number) => {
		this.updateGridSpacing(cellsPerMeasure);
	};
	private readonly handleCellHeightUpdate = (height: number) => {
		this.updateCellHeight(height);
	};
	private readonly handleMeasureUpdate = (measureCount: number) => {
		this.measureCount = get(store.measureCount);
		// Preview timing is built from measureCount, so a paused preview must
		// be rebuilt (updateData) rather than clean-resumed with stale timing.
		this.setDirty(true);
		this.restart({ measureCount });
	};
	private readonly handleNoteImport = (
		notes: LaneMeasureNote[],
		bpmNotes: Record<string, number>,
		draftMeasureCount?: number
	) => {
		const previousNotes = this.notes;
		const previousBpmNotes = this.bpmNotes;
		const previousMeasureCount = this.measureCount;
		const previousMeasureLength = [...this.measureLength];
		const previousDirty = this.isDirty;
		const previousIsLoaded = this.isLoaded;
		// EventBus.emit runs handlers synchronously, so a throw here would
		// surface in the emitting UI; report it as a validation error instead.
		try {
			// Mark as not loaded at the start of import process
			this.isLoaded = false;
			this.notes = {};
			notes.forEach((note) => {
				if (!(note.laneID in this.notes)) {
					this.notes[note.laneID] = [];
				}
				this.notes[note.laneID].push(note);
			});
			this.parseMeasureLength();
			if (notes.length > 0) {
				const maxMeasure = notes.reduce((max, note) => Math.max(max, note.measure), 0);
				const baseMeasureCount = maxMeasure + 1;
				this.measureCount = Math.max(baseMeasureCount, draftMeasureCount || 0);
			} else {
				// draftMeasureCount of 0 is invalid — treat as "not provided"
				this.measureCount = draftMeasureCount || this.measureCount;
			}
			store.measureCount.set(this.measureCount);
			this.bpmNotes = bpmNotes;
			this.syncNotesToStore();
			this.setDirty(false); // Clear dirty state after importing notes
			// A Preview still running the previous chart's timing must stop so
			// the restart below cannot leave it resumable. isActive()/isPaused()
			// only cover RUNNING/PAUSED; a Preview mid-preload() sits in
			// LOADING/CREATING and would finish loading into startPreview() with
			// the old chart. Worse, a launch queued this frame is invisible to
			// getStatus() — ScenePlugin ops drain on the next SceneManager
			// update, so it still reads SHUTDOWN — and a status check would
			// skip the stop. queueOp is FIFO, so an unconditional stop lands
			// after any pending start; SceneManager.stop() itself no-ops on
			// SHUTDOWN scenes. That ordering alone is not enough: a start op
			// whose preload assets are already cached completes synchronously
			// (LoaderPlugin skips cached keys, an empty list completes inside
			// start()), so create() runs BEFORE the queued stop. The
			// launchSeq bump below makes Preview.create() refuse that stale
			// boot; the stop still covers the async-load path, where the
			// pending start's loader is cancelled before it can complete.
			this.scene.stop(Preview.key);
			// Invalidate any Preview launch still queued in the SceneManager:
			// with cached preload assets its start op reaches create()
			// synchronously, ahead of the queued stop, and would boot the
			// previous chart's preview. The id check in Preview.create()
			// refuses it; a later Play re-stamps the new generation.
			Preview.launchSeq++;
			// Defer clearing sounds until the note/store mutations and Preview
			// stop have succeeded, so those rollback paths leave it resumable.
			this.sound.removeAll();
			this.restart({ measureCount: this.measureCount });
		} catch (error) {
			this.notes = previousNotes;
			this.bpmNotes = previousBpmNotes;
			this.measureCount = previousMeasureCount;
			this.measureLength = previousMeasureLength;
			this.isLoaded = previousIsLoaded;
			try {
				store.measureCount.set(previousMeasureCount);
				this.syncNotesToStore();
			} catch (rollbackError) {
				console.error(
					'[Editor] failed to restore note stores after import failure:',
					rollbackError
				);
			}
			this.setDirty(previousDirty);
			console.error('[Editor] handleNoteImport failed:', error);
			const message = `Failed to import notes: ${error instanceof Error ? error.message : String(error)}`;
			EventBus.emit(EventType.NOTE_IMPORT_ERROR, message);
			EventBus.emit(EventType.VALIDATION_ERROR, message);
		}
	};
	private readonly handleMeasureGoto = (measure: number) => {
		this.panelContainer.y = this.clampY(this.getTotalMeasureOffset(measure));
	};
	private readonly handleStartPreview = (bpm: number) => {
		// Grid subdivisions change cell height, and DTX measures can vary in length.
		let currentMeasure = 0;
		let remaining = this.panelContainer.y;
		while (currentMeasure + 1 < this.measureCount) {
			const height = this.getMeasureHeight(currentMeasure);
			if (remaining < height) break;
			remaining -= height;
			currentMeasure++;
		}
		this.scene.pause();
		this.scene.setVisible(false);

		// If preview scene doesn't exist, create it
		if (!this.scene.isActive(Preview.key) && !this.scene.isPaused(Preview.key)) {
			// Launch new preview
			this.scene.launch(Preview.key, {
				bpm: bpm,
				bpmNotes: this.bpmNotes,
				notes: this.notes,
				measureCount: this.measureCount,
				startMeasure: currentMeasure,
				launchId: Preview.launchSeq
			});

			// Clear dirty state after successful preview creation
			this.setDirty(false);
		} else if (this.isDirty) {
			// Update existing scene data without recreating
			const previewScene = this.scene.get(Preview.key) as Preview;
			if (previewScene) {
				// Update scene data
				previewScene.updateData({
					bpm: bpm,
					bpmNotes: this.bpmNotes,
					notes: this.notes,
					measureCount: this.measureCount,
					startMeasure: currentMeasure
				});
				this.scene.setVisible(true, Preview.key);
				this.scene.resume(Preview.key);

				// Clear dirty state after successful preview update
				this.setDirty(false);
			} else {
				// Fallback to recreation if scene not found
				this.scene.launch(Preview.key, {
					bpm: bpm,
					bpmNotes: this.bpmNotes,
					notes: this.notes,
					measureCount: this.measureCount,
					startMeasure: currentMeasure,
					launchId: Preview.launchSeq
				});

				// Clear dirty state after successful preview creation
				this.setDirty(false);
			}
		} else {
			// Resume existing preview if no changes
			this.scene.setVisible(true, Preview.key);
			this.scene.resume(Preview.key);
			EventBus.emit(EventType.RESUME_PREVIEW, {
				startMeasure: currentMeasure
			});
		}
	};
	private readonly handleStopPreview = () => {
		// Pause the preview scene to keep it alive for resume
		if (this.scene.isActive(Preview.key)) {
			this.scene.pause(Preview.key);
			this.scene.setVisible(false, Preview.key);
		}
		this.scene.resume();
		this.scene.setVisible(true);
	};

	// Store references to grid line graphics for direct access
	private cellLinesGraphics: Phaser.GameObjects.Graphics | null = null;
	private beatLinesGraphics: Phaser.GameObjects.Graphics | null = null;
	private measureLinesGraphics: Phaser.GameObjects.Graphics | null = null;
	private verticalLinesGraphics: Phaser.GameObjects.Graphics | null = null;

	public notes: Record<string, LaneMeasureNote[]> = {};
	protected bpmNotes: Record<string, number> = {};
	protected measureLength: number[] = [];

	constructor(protected measureCount: number = 10) {
		super({ key: Editor.key });
		this.noteManager = new NoteManager(this);
		// Set up callback for NoteManager to notify when notes are modified
		this.noteManager.setOnNotesModified(() => {
			this.setDirty(true);
			// Note edits report themselves to the session; playback refreshes
			// and metadata writes stay dirty-only.
			editorSession.markUnsaved();
		});
		// SHUTDOWN/DESTROY listeners are registered by BaseGame.init(), which
		// runs before create() on every scene start/restart. At DESTROY emit
		// time this.input is still valid: Phaser's Systems.destroy emits DESTROY
		// before nulling its props list (which does not include 'input'), and
		// the DESTROY listener fires before InputPlugin.destroy (registered at
		// scene boot).
	}

	init(data: Data) {
		super.init(data);
		this.measureCount = data.measureCount || this.measureCount;
	}

	create() {
		// Set initialization flag to prevent dirty-marking during setup
		this.isInitializing = true;

		// Disable browser context menu on the game canvas
		this.disableBrowserContextMenu();

		// Initialize NoteManager after scene is created
		this.noteManager.initialize();

		this.drawPanel();
		this.drawNotes();

		// Enable input events
		this.input.on('pointerdown', (pointer: Phaser.Input.Pointer) => {
			// Try to handle with NoteManager first (for selection/drag operations)
			const handled = this.noteManager.handlePointerDown(pointer);
			if (handled) {
				return;
			}

			// Handle note creation/deletion in editing mode
			if (!this.isEditing) {
				return;
			}

			const x = pointer.x - this.offsetX;

			// Calculate the absolute Y position by accounting for the container's position (scrolling)
			// The panelContainer.y is positive when scrolled up, so we need to minus it to get the absolute position
			const absoluteY = pointer.y - this.offsetY - this.panelContainer.y;

			// Calculate the clicked lane
			const laneIndex = Math.floor(x / this.cellWidth);

			// Validate the click is within the lane bounds
			if (laneIndex >= 0 && laneIndex < this.laneConfigs.length) {
				// Calculate which measure was clicked using high-resolution positioning
				// We need to negate absoluteY because the grid is drawn from bottom to top
				const clickY = -absoluteY;

				// Find the measure and position within measure
				let currentY = 0;
				let measure = -1;
				let positionInMeasure = 0;

				// Iterate through measures to find which one contains the click
				for (let m = 0; m < this.measureCount; m++) {
					const measureHeight = this.getMeasureHeight(m);
					if (clickY >= currentY && clickY < currentY + measureHeight) {
						measure = m;
						positionInMeasure = (clickY - currentY) / measureHeight;
						break;
					}
					currentY += measureHeight;
				}

				// Validate the click is within a valid measure
				if (measure >= 0 && measure < this.measureCount) {
					// Snap to current grid spacing for note placement
					// Use Math.floor to ensure clicks stay within the current grid cell
					// This allows placement at 8th, 12th, 16th, 24th, 48th, or 64th note intervals
					const gridPosition = Math.floor(positionInMeasure * this.cellsPerMeasure);
					const rawCellOffset = gridPosition / this.cellsPerMeasure;

					// Normalize the position for storage compatibility with high-resolution system
					const cellOffset = this.normalizePosition(rawCellOffset);

					// Check if it's a right-click (pointer.rightButtonDown())
					if (pointer.rightButtonDown()) {
						if (!this.noteManager.isInChartViewport(pointer)) return;
						// Hit-test the drawn rectangles rather than distance to
						// a timing anchor: the graphic sits above its anchor, so
						// anchor distance can pick an adjacent chip or delete
						// from empty space. Scanning every stored note — not
						// just the clicked measure's first group — also reaches
						// notes that share a lane/measure across duplicate
						// pattern lines.
						const drawn = new Set(
							this.panelContainer.list
								.filter((child) => child.name?.startsWith('note-'))
								.map((child) => child.name)
						);
						const hits: {
							group: LaneMeasureNote;
							position: number;
							noteID: string;
							laneIndex: number;
							laneId: string;
							noteKey: string;
						}[] = [];
						this.laneConfigs.forEach((laneConfig, noteLaneIndex) => {
							const groups = this.notes[laneConfig.id];
							if (!groups) return;
							groups.forEach((group) => {
								group.notes.forEach((n) => {
									const noteKey = `note-${noteLaneIndex}-${group.measure}-${n.position}`;
									if (!drawn.has(noteKey)) return;
									const bounds = this.noteManager.calculateNoteBounds(noteKey);
									if (
										bounds &&
										pointer.x >= bounds.x &&
										pointer.x <= bounds.x + bounds.width &&
										pointer.y >= bounds.y &&
										pointer.y <= bounds.y + bounds.height
									) {
										hits.push({
											group,
											position: n.position,
											noteID: n.noteID,
											laneIndex: noteLaneIndex,
											laneId: laneConfig.id,
											noteKey
										});
									}
								});
							});
						});

						// Overlapping hits resolve to the frontmost graphic (last
						// drawn in the panel), not the highest stack index: a
						// chip stacked sideways can overlap the lane beside it.
						// Duplicate pattern lines share one key and one graphic;
						// ties keep the first stored chip, the one drawn.
						const drawIndex = new Map<string, number>();
						this.panelContainer.list.forEach((child, index) => {
							if (child.name?.startsWith('note-')) drawIndex.set(child.name, index);
						});
						const hit =
							hits.length > 0
								? hits.reduce((top, h) =>
										(drawIndex.get(h.noteKey) ?? -1) >
										(drawIndex.get(top.noteKey) ?? -1)
											? h
											: top
									)
								: null;

						if (hit) {
							const {
								group: measureNote,
								position: notePosition,
								noteID,
								laneIndex: hitLaneIndex,
								laneId: hitLaneId,
								noteKey
							} = hit;

							// Record undo action before deleting
							const deletedNoteData: DeletedNoteData = {
								noteKey,
								laneIndex: hitLaneIndex,
								measure: measureNote.measure,
								cellOffset: notePosition,
								laneId: hitLaneId,
								noteId: noteID,
								measureLength: measureNote.measureLength,
								groupIndex: this.notes[hitLaneId]?.indexOf(measureNote),
								groupNoteId: getGroupNoteId(measureNote)
							};
							this.noteManager.recordDeleteAction([deletedNoteData]);

							// Remove the note graphics, text, and selection overlay
							this.noteManager.cleanupNoteVisuals(noteKey);
							this.noteManager.selectedNotes.delete(noteKey);

							// Remove the specific note from the notes array
							// Check if the instance has the new method (backward compatibility)
							if (typeof measureNote.removeNote === 'function') {
								measureNote.removeNote(notePosition);
							} else {
								// Fallback: manually remove from notes array for old instances
								measureNote.notes = measureNote.notes.filter(
									(note) => note.position !== notePosition
								);
							}

							// If the measure is now empty, remove the entire LaneMeasureNote
							if (measureNote.notes.length === 0) {
								this.notes[hitLaneId] = this.notes[hitLaneId].filter(
									(note) => note !== measureNote
								);
							}

							// Clean up empty lane entries
							if (this.notes[hitLaneId].length === 0) {
								delete this.notes[hitLaneId];
							}
							// A duplicate pattern line may still hold this key and
							// its shared graphic was just destroyed — redraw it.
							const survivor = this.notes[hitLaneId]
								?.find(
									(g) =>
										g.measure === measureNote.measure &&
										g.notes.some((n) => n.position === notePosition)
								)
								?.notes.find((n) => n.position === notePosition);
							if (survivor) {
								this.drawNote(
									measureNote.measure,
									hitLaneIndex,
									notePosition,
									survivor.noteID
								);
							}
							this.syncNotesToStore();
							this.setDirty(true);
							// The pointerdown delete path bypasses NoteManager's
							// notification, so it reports itself.
							editorSession.markUnsaved();
						}
					} else {
						// Left-click: Add a note using the shared addNoteToEditor method
						const laneId = this.laneConfigs[laneIndex].id;
						const activeNote = get(store.activeNote);
						this.noteManager.addNoteToEditor(
							measure,
							laneIndex,
							cellOffset,
							laneId,
							activeNote
						);
						this.syncNotesToStore();
					}
				}
			}
		});

		this.input.on('pointermove', (pointer: Phaser.Input.Pointer) => {
			// Handle note operations (drag/selection) first
			this.noteManager.handlePointerMove(pointer);

			// Handle cursor updates in editing mode
			if (this.isEditing) {
				// Update cursor color based on hovered lane
				const x = pointer.x - this.offsetX;
				const laneIndex = Math.floor(x / this.cellWidth);

				// Only update if we're hovering over a valid lane and it's different from current
				if (
					laneIndex >= 0 &&
					laneIndex < this.laneConfigs.length &&
					laneIndex !== this.currentLaneIndex
				) {
					this.updateCursorForLane(laneIndex);
				}
			}
		});

		this.input.on('pointerup', () => {
			this.noteManager.handlePointerUp();
		});

		this.input.on(
			'wheel',
			(
				pointer: Phaser.Input.Pointer,
				_gameObjects: Phaser.GameObjects.GameObject[],
				_deltaX: number,
				deltaY: number
			) => {
				if (pointer.y < this.scale.height - this.bottomMargin) {
					const newY = this.panelContainer.y - deltaY * 0.5;
					this.panelContainer.y = this.clampY(newY);
				}
			}
		);

		// Phaser prevents the default focus change on canvas clicks, so a panel
		// field would keep swallowing the editor keys. Registered after the main
		// handler: blurring commits the field, which can restart this scene.
		this.input.on('pointerdown', () => {
			if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
		});

		this.input.keyboard?.on('keydown-Q', (event: KeyboardEvent) => {
			if (isUserTyping(event)) return;
			this.isEditing = !this.isEditing;
			this.updateCursorForEditingMode();
		});

		// Handle delete key for Mac (Backspace) and PC (Delete)
		this.input.keyboard?.on('keydown-BACKSPACE', (event: KeyboardEvent) => {
			if (isUserTyping(event)) return;
			if (!this.isEditing) {
				this.noteManager.deleteSelectedNotes();
			}
		});

		this.input.keyboard?.on('keydown-DELETE', (event: KeyboardEvent) => {
			if (isUserTyping(event)) return;
			if (!this.isEditing) {
				this.noteManager.deleteSelectedNotes();
			}
		});

		// Handle Ctrl+Z for undo (works on both Mac and PC)
		this.input.keyboard?.on('keydown-Z', (event: KeyboardEvent) => {
			if (isUserTyping(event)) return;
			if ((event.ctrlKey || event.metaKey) && !this.isEditing) {
				this.noteManager.undoLastAction();
			}
		});

		// Set up global key binding listener
		this.setupKeyBindingListener();

		EventBus.emit(EventType.SCENE_READY, this);
		EventBus.on(EventType.MEASURE_UPDATE, this.handleMeasureUpdate);
		EventBus.on(EventType.GRID_SPACING_UPDATE, this.handleGridSpacingUpdate);
		EventBus.on(EventType.CELL_HEIGHT_UPDATE, this.handleCellHeightUpdate);
		EventBus.on(EventType.NOTE_IMPORT, this.handleNoteImport);
		EventBus.on(EventType.MEASURE_GOTO, this.handleMeasureGoto);
		EventBus.on(EventType.START_PREVIEW, this.handleStartPreview);
		EventBus.on(EventType.STOP_PREVIEW, this.handleStopPreview);

		// Listen for active note changes to update cursor
		this.activeNoteSubscription = store.activeNote.subscribe(() => {
			if (this.isEditing) {
				this.updateCursorForEditingMode();
			}
		});

		// Listen for key bindings changes
		this.keyBindingsSubscription = store.keyBindings.subscribe((bindings) => {
			// Create reverse mapping: key -> noteId
			this.keyBindings = {};
			Object.entries(bindings).forEach(([noteId, key]) => {
				this.keyBindings[key] = noteId;
			});
		});

		// Listen for DTX file metadata changes (MainTab changes)
		this.dtxFileSubscription = store.currentDtxFile.subscribe((dtxFile) => {
			if (dtxFile && !this.isInitializing) {
				// Mark dirty when metadata changes
				// Only after initialization to avoid marking as dirty during load
				this.setDirty(true);
			}
		});

		// Listen for sound chip changes (SoundTab changes)
		this.soundChipSubscription = store.currentSoundChip.subscribe((soundChips) => {
			if (soundChips && !this.isInitializing) {
				// Mark dirty when sound chips change
				// Only after initialization to avoid marking as dirty during load
				this.setDirty(true);
			}
		});

		// Initialization complete
		this.isInitializing = false;

		// All drawing operations are synchronous, so scene is loaded when create() completes
		this.markAsLoaded();
	}

	update() {
		// Update logic if needed
	}

	/**
	 * Update the grid spacing (cells per measure) for more precise note placement
	 * @param cellsPerMeasure - Number of cells per measure (4=quarter notes, 8=eighth notes, 16=sixteenth notes, 32=thirty-second notes, etc.)
	 */
	public updateGridSpacing(cellsPerMeasure: number): void {
		// Validate input
		if (cellsPerMeasure <= 0 || !Number.isInteger(cellsPerMeasure)) {
			console.warn('Invalid cellsPerMeasure value:', cellsPerMeasure);
			return;
		}

		this.cellsPerMeasure = cellsPerMeasure;

		// Redraw only the grid lines to show new spacing density
		this.redrawGridLines();
	}

	/**
	 * Update the base cell height (pixel size) for visual zoom
	 * @param height - Height in pixels for each cell
	 */
	public updateCellHeight(height: number): void {
		// Validate input
		if (height <= 0 || height > 100) {
			console.warn('Invalid cell height value:', height);
			return;
		}

		this.cellHeight = height;

		// Need to completely redraw the scene since cell height affects all measurements
		this.redrawScene();
	}

	/**
	 * Redraw the entire scene (used when cell height changes affect all measurements)
	 */
	private redrawScene(): void {
		// Clear existing visual elements
		this.panelContainer.removeAll(true);
		this.footerContainer.removeAll(true);

		// Reset graphics references since they're destroyed
		this.cellLinesGraphics = null;
		this.beatLinesGraphics = null;
		this.measureLinesGraphics = null;
		this.verticalLinesGraphics = null;

		// Redraw panel and notes with new settings
		this.drawPanel();
		this.drawNotes();

		// Mark as dirty since visual changes affect gameplay
		this.setDirty(true);
	}

	/**
	 * Redraw only the horizontal grid lines with new spacing, preserving existing notes
	 */
	private redrawGridLines(): void {
		// Remove existing horizontal grid line graphics using stored references
		if (this.cellLinesGraphics) {
			this.panelContainer.remove(this.cellLinesGraphics);
			this.cellLinesGraphics.destroy();
			this.cellLinesGraphics = null;
		}

		if (this.beatLinesGraphics) {
			this.panelContainer.remove(this.beatLinesGraphics);
			this.beatLinesGraphics.destroy();
			this.beatLinesGraphics = null;
		}

		if (this.measureLinesGraphics) {
			this.panelContainer.remove(this.measureLinesGraphics);
			this.measureLinesGraphics.destroy();
			this.measureLinesGraphics = null;
		}

		// Recreate horizontal grid lines with new spacing
		this.drawHorizontalGridLines();

		// Mark as dirty since grid spacing affects gameplay
		this.setDirty(true);
	}

	/**
	 * Draw horizontal grid lines (cell, beat, and measure lines) with current grid spacing
	 */
	private drawHorizontalGridLines(): void {
		// Create graphics objects for different line thicknesses
		this.cellLinesGraphics = this.add.graphics();
		this.beatLinesGraphics = this.add.graphics();
		this.measureLinesGraphics = this.add.graphics();

		this.styleGridLines(
			this.cellLinesGraphics,
			this.beatLinesGraphics,
			this.measureLinesGraphics
		);

		// Draw horizontal lines for cells and measures
		let y = this.offsetY;
		for (let j = 0; j < this.measureCount; j++) {
			const measureHeight = this.drawMeasure(
				j,
				y,
				this.cellLinesGraphics,
				this.beatLinesGraphics,
				this.measureLinesGraphics,
				false // Spacing changes leave the existing measure labels in place.
			);
			y -= measureHeight;
		}

		// Stroke all graphics objects
		this.cellLinesGraphics.strokePath();
		this.beatLinesGraphics.strokePath();
		this.measureLinesGraphics.strokePath();

		// Add to panel container at the beginning (behind notes and text)
		// This ensures grid lines appear behind existing notes
		this.panelContainer.addAt(this.cellLinesGraphics, 0);
		this.panelContainer.addAt(this.beatLinesGraphics, 0);
		this.panelContainer.addAt(this.measureLinesGraphics, 0);
	}

	protected styleGridLines(
		cell: Phaser.GameObjects.Graphics,
		beat: Phaser.GameObjects.Graphics,
		measure: Phaser.GameObjects.Graphics,
		vertical?: Phaser.GameObjects.Graphics
	) {
		vertical?.lineStyle(1, 0x888888, 1);
		cell.lineStyle(2, 0x888888, 0.5);
		beat.lineStyle(4, 0x888888, 0.5);
		measure.lineStyle(6, 0xffffff, 0.5);
	}

	drawPanel() {
		this.drawFooter();
		this.panelContainer = this.add.container(0, 0);
		const scrollableHeight = this.laneHeight + this.bottomMargin;
		this.panelContainer.setSize(this.scale.width, scrollableHeight);

		this.parseMeasureLength();

		// Create separate graphics objects for different line thicknesses
		this.verticalLinesGraphics = this.add.graphics();
		this.cellLinesGraphics = this.add.graphics();
		this.beatLinesGraphics = this.add.graphics();
		this.measureLinesGraphics = this.add.graphics();

		this.styleGridLines(
			this.cellLinesGraphics,
			this.beatLinesGraphics,
			this.measureLinesGraphics,
			this.verticalLinesGraphics
		);

		// Draw vertical lanes
		let currentX = this.offsetX;
		this.laneConfigs.forEach(() => {
			this.verticalLinesGraphics!.moveTo(currentX, this.offsetY);
			this.verticalLinesGraphics!.lineTo(currentX, this.offsetY - this.laneHeight);
			currentX += this.cellWidth;
		});

		// Draw the last vertical line
		this.verticalLinesGraphics.moveTo(currentX, this.offsetY);
		this.verticalLinesGraphics.lineTo(currentX, this.offsetY - this.laneHeight);

		// Draw horizontal lines for cells and measures
		let y = this.offsetY;
		for (let j = 0; j < this.measureCount; j++) {
			const measureHeight = this.drawMeasure(
				j,
				y,
				this.cellLinesGraphics,
				this.beatLinesGraphics,
				this.measureLinesGraphics
			);
			y -= measureHeight;
		}

		// Stroke all graphics objects
		this.verticalLinesGraphics.strokePath();
		this.cellLinesGraphics.strokePath();
		this.beatLinesGraphics.strokePath();
		this.measureLinesGraphics.strokePath();

		// Add all graphics to the panel container
		this.panelContainer.add(this.verticalLinesGraphics);
		this.panelContainer.add(this.cellLinesGraphics);
		this.panelContainer.add(this.beatLinesGraphics);
		this.panelContainer.add(this.measureLinesGraphics);

		this.setCameraBounds();

		const mask = this.make.graphics();
		mask.fillStyle(0xffffff);
		mask.fillRect(0, 0, this.scale.width, this.scale.height - this.bottomMargin);
		this.panelContainer.setMask(mask.createGeometryMask());
	}

	/**
	 * Override getCellHeight to maintain constant measure height regardless of grid spacing
	 * This ensures that changing from 16th to 24th notes doesn't change the total measure size
	 */
	getCellHeight(_measure: number, _cell: number): number {
		// mark parameters as intentionally unused while keeping signature compatible
		void _measure;
		void _cell;
		// Calculate base measure height using default 16 cells per measure
		const baseCellsPerMeasure = 16;
		const baseCellHeight = this.cellHeight; // Use current dynamic cell height
		const baseMeasureHeight = baseCellsPerMeasure * baseCellHeight; // 16 * cellHeight

		// Adjust cell height to maintain constant measure height
		// For 24 cells: 400/24 ≈ 16.67px per cell
		// For 8 cells: 400/8 = 50px per cell
		return baseMeasureHeight / this.cellsPerMeasure;
	}

	/**
	 * Override normalizePosition to use high-resolution grid for Editor
	 * This prevents 24th, 32nd, 48th, and 64th notes from being rounded to 16th note positions
	 */
	protected normalizePosition(cellOffset: number): number {
		// Use high-resolution grid (192 cells) instead of the standard 16-cell grid
		// This preserves the exact positioning of higher interval notes
		const highResPosition = Math.round(cellOffset * HIGH_RESOLUTION_CELLS);
		return highResPosition / HIGH_RESOLUTION_CELLS;
	}

	/**
	 * Override drawNote to provide visual stacking for overlapping notes
	 * This makes it obvious when multiple notes are positioned close together
	 */
	drawNote(measure: number, laneIndex: number, cellOffset: number, noteId: string): boolean {
		// Grid normalization is for placement only. Graphics keep the exact
		// stored position in their key so off-grid notes that share a grid
		// cell stay individually selectable/deletable.
		const normalizedCellOffset = this.normalizePosition(cellOffset);

		const laneConfig = this.laneConfigs[laneIndex];
		if (!laneConfig) return false;

		// Find nearby notes in the same lane and measure to determine stacking
		const nearbyNotes = this.noteManager.findNearbyNotes(measure, laneIndex, cellOffset);
		const stackIndex = nearbyNotes.length; // Current note's position in the stack

		// Calculate base position
		const baseX = this.offsetX + this.cellWidth * laneIndex + this.cellMargin;

		// Calculate Y position using high-resolution positioning (same as BaseGame)
		const yOffset = this.getTotalMeasureOffset(measure);
		const { wholeCells, fractionalCell } = calculateHighResolutionPosition(
			normalizedCellOffset,
			this.cellsPerMeasure
		);

		let cellsYOffset = 0;
		for (let i = 0; i < wholeCells; i++) {
			cellsYOffset += this.getCellHeight(measure, i % this.cellsPerMeasure);
		}

		if (fractionalCell > 0) {
			cellsYOffset +=
				fractionalCell * this.getCellHeight(measure, wholeCells % this.cellsPerMeasure);
		}

		const baseY = this.offsetY - (yOffset + cellsYOffset) + this.cellMargin - this.noteSize;

		// Apply visual stacking
		const stackOffset = stackIndex * 3; // 3px horizontal offset per stacked note
		const x = baseX + stackOffset;
		const y = baseY;

		// Note dimensions
		const noteWidth = this.cellWidth - this.cellMargin * 2;
		const noteHeight = this.noteSize - this.cellMargin * 2;

		const noteKey = `note-${laneIndex}-${measure}-${cellOffset}`;
		const existingNote = this.panelContainer.getByName(noteKey);

		if (existingNote) {
			// If note already exists, don't create duplicate
			return false;
		}

		// Create visual note with enhanced styling for overlapped notes
		const graphics = this.add.graphics();

		// Add 2px border to all notes for better definition
		graphics.lineStyle(2, 0xffffff, stackIndex > 0 ? 0.9 : 0.7); // Brighter border for stacked notes

		// Set fill color with enhanced visual indicators for stacked notes
		if (stackIndex > 0) {
			graphics.fillStyle(laneConfig.noteColor, 0.9); // Slightly transparent for stacked notes
		} else {
			graphics.fillStyle(laneConfig.noteColor, 1.0); // Full opacity for single notes
		}

		graphics.fillRect(x, y, noteWidth, noteHeight);
		graphics.strokeRect(x, y, noteWidth, noteHeight); // Apply border to all notes

		graphics.setName(noteKey);
		this.panelContainer.add(graphics);
		this.noteManager.setStackIndex(noteKey, stackIndex);

		const text = this.add
			.text(
				x + noteWidth / 2,
				y + noteHeight / 2,
				noteId,
				this.noteLabelStyle(laneConfig, stackIndex > 0)
			)
			.setOrigin(0.5);

		const textKey = `text-${laneIndex}-${measure}-${cellOffset}`;
		text.setName(textKey);
		this.panelContainer.add(text);

		return true;
	}

	/**
	 * Reassign a shared position graphic to the first stored chip at that key.
	 * Duplicate pattern lines share one graphic; undo can restore the chip that
	 * originally owned it while the visible label still belongs to a survivor.
	 */
	reconcileSharedNoteVisual(
		measure: number,
		laneIndex: number,
		cellOffset: number,
		laneId: string
	): void {
		const owner = (this.notes[laneId] ?? [])
			.filter((group) => group.measure === measure)
			.flatMap((group) => group.notes)
			.find((chip) => chip.position === cellOffset);
		if (!owner) return;

		const noteKey = `note-${laneIndex}-${measure}-${cellOffset}`;
		const textKey = `text-${laneIndex}-${measure}-${cellOffset}`;
		const label = this.panelContainer.getByName(textKey) as Phaser.GameObjects.Text | null;
		if (label?.text === owner.noteID) return;
		this.noteManager.cleanupNoteVisuals(noteKey);
		this.drawNote(measure, laneIndex, cellOffset, owner.noteID);
	}

	/**
	 * Public teardown entry point. Auto-invoked by the SHUTDOWN and DESTROY
	 * listeners registered in BaseGame.init(). Delegates to tearDown()
	 * which is idempotent, so repeated calls (SHUTDOWN then DESTROY, or
	 * explicit restart() + listener) are safe.
	 */
	shutdown() {
		this.tearDown();
	}

	/**
	 * Shared cleanup between shutdown(), DESTROY, and restart(). Idempotent:
	 * safe to call from the SHUTDOWN listener, the DESTROY listener, and
	 * restart()/shutdown(), since removeEventBusListeners(),
	 * enableBrowserContextMenu(), removeKeyBindingListener(), and the Svelte
	 * store unsubscribe calls are no-ops when already cleaned up.
	 * NoteManager.destroy() is also idempotent (Phaser GameObject.destroy
	 * guards on !this.scene, and all DOM listener removals are null-guarded).
	 */
	private tearDown(): void {
		this.removeEventBusListeners();
		// Reset cursor to default. Guard: on the DESTROY path (game.destroy()),
		// InputPlugin registers its DESTROY handler during BOOT (before
		// BaseGame.init() registers this listener), so InputPlugin.destroy()
		// runs first and nulls this.input.manager. Calling setDefaultCursor
		// then throws TypeError, aborting Systems.destroy() before it nulls
		// props/removeAllListeners and potentially hanging SceneManager.destroy
		// (and remount). On SHUTDOWN the input plugin is still alive, so the
		// cursor reset still runs.
		if (this.input?.manager) {
			this.input.setDefaultCursor('default');
		}
		// Unregister scene input/keyboard handlers so they do not leak across
		// non-restart shutdown/start cycles (scene.stop() then scene.start()).
		// Phaser's InputPlugin.shutdown/destroy also clears these, but
		// centralizing here ensures cleanup on every teardown path.
		this.input?.off('pointerdown');
		this.input?.off('pointermove');
		this.input?.off('pointerup');
		this.input?.off('wheel');
		this.input?.keyboard?.off('keydown-Q');
		this.input?.keyboard?.off('keydown-BACKSPACE');
		this.input?.keyboard?.off('keydown-DELETE');
		this.input?.keyboard?.off('keydown-Z');
		// Clean up context menu event listener
		this.enableBrowserContextMenu();
		// Clean up key binding listener to prevent memory leaks
		this.removeKeyBindingListener();
		// Clean up NoteManager: removes global DOM listeners (keydown/mousemove
		// on document) that Phaser's scene shutdown does NOT handle, plus
		// selection overlays and drag state.
		this.noteManager.destroy();
		// Clean up Svelte store subscriptions to prevent leaks across
		// scene.stop()/scene.restart() (SHUTDOWN) and game.destroy() (DESTROY)
		if (this.activeNoteSubscription) {
			this.activeNoteSubscription();
			this.activeNoteSubscription = null;
		}
		if (this.keyBindingsSubscription) {
			this.keyBindingsSubscription();
			this.keyBindingsSubscription = null;
		}
		if (this.dtxFileSubscription) {
			this.dtxFileSubscription();
			this.dtxFileSubscription = null;
		}
		if (this.soundChipSubscription) {
			this.soundChipSubscription();
			this.soundChipSubscription = null;
		}
	}

	restart(data: Data = {}) {
		// Reset loading state
		this.isLoaded = false;
		this.tearDown();
		this.scene.restart(data);
	}

	private removeEventBusListeners(): void {
		EventBus.off(EventType.MEASURE_UPDATE, this.handleMeasureUpdate);
		EventBus.off(EventType.GRID_SPACING_UPDATE, this.handleGridSpacingUpdate);
		EventBus.off(EventType.CELL_HEIGHT_UPDATE, this.handleCellHeightUpdate);
		EventBus.off(EventType.NOTE_IMPORT, this.handleNoteImport);
		EventBus.off(EventType.MEASURE_GOTO, this.handleMeasureGoto);
		EventBus.off(EventType.START_PREVIEW, this.handleStartPreview);
		EventBus.off(EventType.STOP_PREVIEW, this.handleStopPreview);
	}

	protected noteLabelStyle(
		_lane: LaneConfig,
		stacked: boolean
	): Phaser.Types.GameObjects.Text.TextStyle {
		return {
			fontSize: stacked ? '14px' : '16px',
			color: '#ffffff',
			stroke: '#000000',
			strokeThickness: 1
		};
	}

	protected laneLabelStyle: Phaser.Types.GameObjects.Text.TextStyle = {
		fontSize: '16px',
		color: '#ffffff'
	};

	drawFooterLane(laneConfig: LaneConfig, currentX: number) {
		const text = this.add
			.text(
				currentX + this.cellWidth / 2,
				this.offsetY + 20,
				laneConfig.name,
				this.laneLabelStyle
			)
			.setOrigin(0.5);
		this.footerContainer.add(text);
	}

	private disableBrowserContextMenu() {
		// Get the game canvas element
		const gameContainer = document.getElementById('game-container');
		if (gameContainer) {
			// Create the context menu handler
			this.contextMenuHandler = (e: Event) => {
				e.preventDefault();
				return false;
			};

			// Add event listener to prevent context menu
			gameContainer.addEventListener('contextmenu', this.contextMenuHandler);
		}
	}

	private enableBrowserContextMenu() {
		// Get the game canvas element
		const gameContainer = document.getElementById('game-container');
		if (gameContainer && this.contextMenuHandler) {
			// Remove the event listener
			gameContainer.removeEventListener('contextmenu', this.contextMenuHandler);
			this.contextMenuHandler = null;
		}
	}

	private createNoteCursor(laneIndex: number): string {
		try {
			// Use the same dimensions as the actual notes
			const noteWidth = this.cellWidth - this.cellMargin * 2; // 46 pixels
			const noteHeight = this.noteSize - this.cellMargin * 2; // 21 pixels

			// Create a canvas to draw the note cursor
			const canvas = document.createElement('canvas');
			canvas.width = noteWidth;
			canvas.height = noteHeight;
			const ctx = canvas.getContext('2d');

			if (!ctx) return 'default';

			// Get the note color for this lane
			const noteColor = this.laneConfigs[laneIndex]?.noteColor || 0xffffff;

			// Convert hex color to RGB
			const r = (noteColor >> 16) & 255;
			const g = (noteColor >> 8) & 255;
			const b = noteColor & 255;

			// Draw a rectangle that matches the exact note appearance
			ctx.fillStyle = `rgb(${r}, ${g}, ${b})`;
			ctx.fillRect(0, 0, noteWidth, noteHeight);

			// Add a white border to make it more visible
			ctx.strokeStyle = 'white';
			ctx.lineWidth = 1;
			ctx.strokeRect(0, 0, noteWidth, noteHeight);

			// Get the active note ID and draw it on the cursor
			const activeNote = get(store.activeNote);
			if (activeNote) {
				// Set up text styling to match the actual note text in editor (16px, centered)
				ctx.fillStyle = 'white';
				ctx.font = '16px sans-serif';
				ctx.textAlign = 'center';
				ctx.textBaseline = 'middle';

				// Add text shadow for better visibility
				ctx.strokeStyle = 'black';
				ctx.lineWidth = 1;
				ctx.strokeText(activeNote, noteWidth / 2, noteHeight / 2);

				// Draw the text
				ctx.fillStyle = 'white';
				ctx.fillText(activeNote, noteWidth / 2, noteHeight / 2);
			}

			// Convert canvas to data URL
			const dataUrl = canvas.toDataURL();
			// Center the cursor hotspot
			return `url(${dataUrl}) ${noteWidth / 2} ${noteHeight / 2}, auto`;
		} catch (error) {
			return 'crosshair';
		}
	}

	private updateCursorForEditingMode() {
		if (this.isEditing) {
			// Set cursor based on current lane or default note cursor
			const laneIndex = this.currentLaneIndex >= 0 ? this.currentLaneIndex : 0;
			const noteCursor = this.createNoteCursor(laneIndex);
			this.input.setDefaultCursor(noteCursor);
		} else {
			// Reset to default cursor when not editing
			this.input.setDefaultCursor('default');
		}
	}

	private updateCursorForLane(laneIndex: number) {
		if (this.isEditing && laneIndex >= 0 && laneIndex < this.laneConfigs.length) {
			this.currentLaneIndex = laneIndex;
			const noteCursor = this.createNoteCursor(laneIndex);
			this.input.setDefaultCursor(noteCursor);
		}
	}

	/**
	 * Set up global key binding listener for triggering active note changes
	 */
	private setupKeyBindingListener(): void {
		// Store the handler function so it can be removed later
		this.keyBindingHandler = (event: KeyboardEvent) => {
			// Only handle when editing mode is on and no modifier keys are pressed
			if (!this.isEditing || event.ctrlKey || event.metaKey || event.altKey) {
				return;
			}

			// Ignore keys while the user is in a field
			if (isUserTyping(event)) {
				return;
			}

			const key = event.key.toLowerCase();
			const noteId = this.keyBindings[key];

			if (noteId) {
				event.preventDefault();
				// Set the active note to the bound note
				store.activeNote.set(noteId);

				// Update cursor to reflect new active note
				this.updateCursorForEditingMode();
			}
		};

		// Use document-level keydown listener to catch key presses
		document.addEventListener('keydown', this.keyBindingHandler);
	}

	/**
	 * Remove the global key binding listener to prevent memory leaks
	 */
	private removeKeyBindingListener(): void {
		if (this.keyBindingHandler) {
			document.removeEventListener('keydown', this.keyBindingHandler);
			this.keyBindingHandler = null;
		}
	}

	/**
	 * Mark the editor as dirty (has changes that require preview rebuild)
	 */
	public setDirty(dirty: boolean = true): void {
		this.isDirty = dirty;
	}

	/**
	 * Check if the editor has changes that require preview rebuild
	 */
	public getDirty(): boolean {
		return this.isDirty;
	}

	/**
	 * Check if the editor has finished loading and drawing
	 */
	public getIsLoaded(): boolean {
		return this.isLoaded;
	}

	/**
	 * Mark the editor as fully loaded and emit the event
	 */
	private markAsLoaded(): void {
		if (!this.isLoaded) {
			this.isLoaded = true;
			EventBus.emit(EventType.EDITOR_LOADED, this);
		}
	}

	/**
	 * Clear selection - delegate to NoteManager
	 */
	clearSelection(): void {
		this.noteManager.clearSelection();
	}

	/**
	 * Delete note by key - delegate to NoteManager
	 */
	deleteNoteByKey(noteKey: string, targetNoteId?: string): void {
		if (targetNoteId !== undefined) {
			this.noteManager.deleteNoteByKey(noteKey, targetNoteId);
		} else {
			this.noteManager.deleteNoteByKey(noteKey);
		}
	}

	/**
	 * Highlight selected note - delegate to NoteManager
	 */
	highlightSelectedNote(noteGraphics: { name: string }): void {
		this.noteManager.highlightSelectedNote(noteGraphics);
	}

	/**
	 * Get selected notes - delegate to NoteManager
	 */
	get selectedNotes(): Set<string> {
		return this.noteManager.selectedNotes;
	}

	// Getter methods for NoteManager access
	getIsEditing(): boolean {
		return this.isEditing;
	}

	getLaneConfigs(): LaneConfig[] {
		return this.laneConfigs;
	}

	getNotes(): Record<string, LaneMeasureNote[]> {
		return this.notes;
	}

	getPanelContainer(): Phaser.GameObjects.Container {
		return this.panelContainer;
	}

	getOffsetX(): number {
		return this.offsetX;
	}

	getOffsetY(): number {
		return this.offsetY;
	}

	getCellWidth(): number {
		return this.cellWidth;
	}

	getCellHeightValue(): number {
		return this.cellHeight;
	}

	// Wrapper method to access the inherited getCellHeight with parameters
	getCellHeightAt(measure: number, cell: number): number {
		return this.getCellHeight(measure, cell);
	}

	getCellMargin(): number {
		return this.cellMargin;
	}

	getCellsPerMeasure(): number {
		return this.cellsPerMeasure;
	}

	/**
	 * Get current grid spacing (cells per measure)
	 */
	getGridSpacing(): number {
		return this.cellsPerMeasure;
	}

	getNoteSize(): number {
		return this.noteSize;
	}

	getMeasureCount(): number {
		return this.measureCount;
	}

	// Compatibility getters for tests - delegate to NoteManager
	get isSelecting(): boolean {
		return this.noteManager?.isSelecting ?? false;
	}

	set isSelecting(value: boolean) {
		if (this.noteManager) {
			this.noteManager.isSelecting = value;
		}
	}

	get selectionStartX(): number {
		return this.noteManager?.selectionStartX ?? 0;
	}

	set selectionStartX(value: number) {
		if (this.noteManager) {
			this.noteManager.selectionStartX = value;
		}
	}

	get selectionStartY(): number {
		return this.noteManager?.selectionStartY ?? 0;
	}

	set selectionStartY(value: number) {
		if (this.noteManager) {
			this.noteManager.selectionStartY = value;
		}
	}

	get selectionRectangle(): Phaser.GameObjects.Rectangle | undefined {
		return this.noteManager?.selectionRectangle;
	}

	public getByName(name: string): { name: string } | null {
		return this.panelContainer.getByName(name);
	}

	/**
	 * Sync current notes to the Svelte store for export
	 */
	private syncNotesToStore(): void {
		store.editorNotes.set(this.notes);
	}
}
