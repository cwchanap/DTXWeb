import { DTXFile, SimFile, readChartText } from '@dtx/common';
import { SoundLibrary } from './soundLibrary';
import { resolveChipPath, toWorkspacePath, workspacePathKey } from './workspacePaths';

export interface WorkspaceFile {
	name: string;
	path: string;
	file?: File; // Store large files directly here
	isLarge?: boolean; // Flag to indicate if file is too large for localStorage
	hash?: string;
	libraryStorageFailed?: boolean; // Sound library storage or hashing failed during import — this record has no pinned bytes and stays unresolved
}

export interface WorkspaceDTX {
	name: string;
	content: string;
	path: string;
	/** The chart reader could only decode this file's bytes tolerantly; the
	 * original bytes cannot be recovered from the stored text. */
	hasDamagedBytes?: boolean;
	parsed?: DTXFile;
	simFile?: SimFile;
}

export interface Workspace {
	name: string;
	path: string;
	dtxFiles: WorkspaceDTX[];
	audioFiles: WorkspaceFile[];
	currentDTX: string | null;
	lastModified: number;
}

export interface ParsedWorkspaceDTX {
	dtxFile: DTXFile;
	simFile: SimFile;
	/** Commits the staged local audio cache and workspace snapshot. */
	publish?: () => void;
}

export class WorkspaceService {
	private static readonly STORAGE_KEY = 'dtx_workspaces';
	private static sessionLargeFiles: Map<string, File> = new Map(); // Store large files in memory

	/**
	 * Import a folder containing DTX and audio files
	 */
	async importFolder(files: FileList): Promise<Workspace> {
		const dtxFiles: WorkspaceDTX[] = [];
		const audioFiles: WorkspaceFile[] = [];

		// Get folder name from first file's path
		const firstFile = files[0];
		const pathParts = firstFile.webkitRelativePath?.split('/') || [firstFile.name];
		const baseFolderName = pathParts.length > 1 ? pathParts[0] : 'Imported Folder';

		// Generate unique workspace name if there's a conflict
		const folderName = this.generateUniqueWorkspaceName(baseFolderName);

		for (const file of Array.from(files)) {
			const fileName = file.name.toLowerCase();
			const relativePath = toWorkspacePath(file.webkitRelativePath, file.name);

			if (fileName.endsWith('.dtx')) {
				// Decode through the shared chart reader (BOM, strict UTF-8,
				// Shift-JIS, tolerant on damaged bytes).
				const { text, damaged } = readChartText(await file.arrayBuffer());

				dtxFiles.push({
					name: file.name,
					content: text,
					path: relativePath,
					hasDamagedBytes: damaged
				});
			} else if (this.isAudioFile(file)) {
				// Handle audio files - check if large before storing
				const isLarge = SoundLibrary.isLargeFile(file.size);

				// Store large files in session memory with unique key
				if (isLarge) {
					const fileKey = `${folderName}/${relativePath}`;
					WorkspaceService.sessionLargeFiles.set(fileKey, file);
				}

				const workspaceFile: WorkspaceFile = {
					name: file.name,
					path: relativePath,
					isLarge
				};

				audioFiles.push(workspaceFile);

				// Auto-import audio files to sound library
				const addResult = await SoundLibrary.addFiles([file]);

				// Pin the content hash only when the bytes are actually stored, so a
				// workspace that cannot be exported is not reported as fully imported.
				if (!isLarge && addResult.errors.length === 0) {
					try {
						workspaceFile.hash = await SoundLibrary.generateFileHash(file);
					} catch (error) {
						// Keep the record without a hash so one unreadable file does
						// not abort the import; audio-inclusive export stays blocked.
						console.error(`Failed to hash audio file ${file.name}:`, error);
						workspaceFile.libraryStorageFailed = true;
					}
				} else if (addResult.errors.length > 0) {
					console.error(
						`Failed to store audio file ${file.name} in the sound library:`,
						addResult.errors
					);
					workspaceFile.libraryStorageFailed = true;
				}
			}
		}

		// Sort DTX files by name to prioritize higher difficulties (following SET.def L1-L5 system)
		const sortedDtxFiles = dtxFiles.sort((a, b) => {
			// Extract difficulty indicators from filename based on SET.def L1-L5 levels
			const getDifficultyOrder = (name: string): number => {
				const lowerName = name.toLowerCase();
				// Level 5 (highest): REAL
				if (lowerName.includes('real')) return 5;
				// Level 4: MASTER
				if (lowerName.includes('master') || lowerName.includes('mas')) return 4;
				// Level 3: EXTREME
				if (lowerName.includes('extreme') || lowerName.includes('ext')) return 3;
				// Level 2: ADVANCED
				if (lowerName.includes('advanced') || lowerName.includes('adv')) return 2;
				// Level 1 (lowest): BASIC
				if (lowerName.includes('basic') || lowerName.includes('bas')) return 1;
				return 0; // Unknown difficulty - sort alphabetically
			};

			const diffA = getDifficultyOrder(a.name);
			const diffB = getDifficultyOrder(b.name);

			// If both have difficulty indicators, sort by difficulty (highest first)
			if (diffA > 0 && diffB > 0) {
				return diffB - diffA;
			}

			// If only one has difficulty indicator, prioritize it
			if (diffA > 0) return -1;
			if (diffB > 0) return 1;

			// Both unknown - sort alphabetically
			return a.name.localeCompare(b.name);
		});

		const workspace: Workspace = {
			name: folderName,
			path: folderName,
			dtxFiles: sortedDtxFiles,
			audioFiles,
			currentDTX: sortedDtxFiles.length > 0 ? sortedDtxFiles[0].path : null,
			lastModified: Date.now()
		};

		// Store workspace
		this.saveWorkspace(workspace);

		return workspace;
	}

	/**
	 * Parse a DTX file in the workspace
	 * @param options.isCurrent evaluated once after every await, immediately
	 * before the shared local: audio cache is committed; return false to skip
	 * the cache commit, the workspace entry mutation and saveWorkspace (a
	 * superseded parse resolving last must not overwrite the winner's chips
	 * or persist a stale snapshot)
	 * @param options.deferPublish return `publish` instead of committing those
	 * writes immediately, so the caller can publish them only after the editor
	 * accepts the chart import
	 */
	async parseDTXFile(
		workspace: Workspace,
		dtxPath: string,
		options?: { isCurrent?: () => boolean; deferPublish?: boolean }
	): Promise<ParsedWorkspaceDTX | null> {
		const dtxEntry = workspace.dtxFiles.find((f) => f.path === dtxPath);
		if (!dtxEntry) return null;

		try {
			const dtxFile = new DTXFile();

			// Parse DTX content (encoding already detected during import)
			await dtxFile.parseFromText(dtxEntry.content);
			dtxFile.hasDamagedBytes = dtxEntry.hasDamagedBytes ?? false;

			// Parse sound chips from DTX
			const soundChips = dtxFile.parseSoundChips();

			const simFile = new SimFile([]);
			simFile.title = dtxFile.title;

			const audioByKey = new Map<string, WorkspaceFile[]>();
			for (const af of workspace.audioFiles) {
				const key = workspacePathKey(af.path);
				const bucket = audioByKey.get(key) ?? [];
				bucket.push(af);
				audioByKey.set(key, bucket);
			}

			const soundLibraryFiles = SoundLibrary.getAll();
			const libraryByHash = new Map(soundLibraryFiles.map((sf) => [sf.hash, sf]));

			// Resolve each audio file once per parse: chips that share a sample
			// (or content-deduplicated hashes) reuse the same decoded File.
			const convertedByHash = new Map<string, File | null>();
			const resolvedByPath = new Map<string, File | null>();
			const resolveAudioFile = (audioFile: WorkspaceFile): File | null => {
				if (resolvedByPath.has(audioFile.path)) {
					return resolvedByPath.get(audioFile.path)!;
				}

				let file: File | null = null;
				if (audioFile.isLarge) {
					file = WorkspaceService.getLargeFile(workspace.name, audioFile.path) ?? null;
				} else {
					let converted: File | null = null;
					if (audioFile.hash) {
						if (!convertedByHash.has(audioFile.hash)) {
							const record = libraryByHash.get(audioFile.hash);
							convertedByHash.set(
								audioFile.hash,
								record ? SoundLibrary.toFile(record) : null
							);
						}
						converted = convertedByHash.get(audioFile.hash) ?? null;
					}
					// Records without a pinned hash (failed or pre-hash imports)
					// stay unresolved: a global name match could borrow another
					// song's same-named bytes. Re-import pins the hash.
					if (converted) {
						// Content-deduplicated records may carry another workspace's file name
						file =
							converted.name === audioFile.name
								? converted
								: new File([converted], audioFile.name, { type: converted.type });
					}
				}

				resolvedByPath.set(audioFile.path, file);
				return file;
			};

			// Await the FileManager import BEFORE the staleness check: once
			// isCurrent passes, the cache commit, entry mutation and
			// persistence below run synchronously — no await can interleave a
			// newer parse's commit between the check and the writes.
			const {
				setFile: setFileInManager,
				getKeys: getManagerKeys,
				removeFile: removeFileInManager
			} = await import('@dtx/common/services/fileManager');

			// Store all files in FileManager for the FileProvider, but only
			// while the caller still wants this chart: the local: namespace is
			// shared, so a superseded parse resolving last would otherwise
			// overwrite the winning chart's samples. Use null as simfileId for
			// local workspace files. Deferred publication keeps the previous
			// chart's samples authoritative until the new import is accepted.
			let published = false;
			const publish = (): void => {
				if (published || !(options?.isCurrent?.() ?? true)) return;
				// Drop entries left by a previous parse so a file missing from this
				// workspace cannot resolve through a stale local:<filename> entry.
				// Keys are the chips' lowercase lookup paths, which parseSoundChips
				// sets (SoundChip.path).
				for (const key of getManagerKeys()) {
					if (key.startsWith('local:')) removeFileInManager(key);
				}

				for (const soundChip of soundChips) {
					if (!soundChip.path) continue;
					const audioFile = resolveChipPath(
						dtxEntry.path,
						soundChip.path,
						audioByKey,
						dtxFile.pathWav
					);
					const file = audioFile ? resolveAudioFile(audioFile) : null;
					if (!file) {
						console.warn(
							`Unresolved sound chip "${soundChip.fileName}" in ${dtxEntry.path}: no workspace audio file resolved; the chip stays silent.`
						);
						continue;
					}
					setFileInManager(`local:${soundChip.path}`, file);
				}

				// Update the workspace entry and persist only for the winning
				// parse: a stale saveWorkspace could overwrite a newer
				// currentDTX or resurrect a deleted workspace.
				dtxEntry.parsed = dtxFile;
				dtxEntry.simFile = simFile;

				this.saveWorkspace(workspace);
				published = true;
			};

			if (!options?.deferPublish) {
				publish();
			}

			return {
				dtxFile,
				simFile,
				...(options?.deferPublish ? { publish } : {})
			};
		} catch (error) {
			console.error('Failed to parse DTX file:', error);
			return null;
		}
	}

	/**
	 * Switch to a different DTX file in the workspace
	 */
	switchDTXFile(workspace: Workspace, dtxPath: string): void {
		const dtxEntry = workspace.dtxFiles.find((f) => f.path === dtxPath);
		if (dtxEntry) {
			workspace.currentDTX = dtxEntry.path;
			workspace.lastModified = Date.now();
			this.saveWorkspace(workspace);
		}
	}

	/**
	 * Get all workspaces from localStorage
	 */
	getWorkspaces(): Workspace[] {
		try {
			const stored = localStorage.getItem(WorkspaceService.STORAGE_KEY);
			return stored ? JSON.parse(stored) : [];
		} catch (error) {
			console.error('Failed to load workspaces:', error);
			return [];
		}
	}

	/**
	 * Get a specific workspace by name
	 */
	getWorkspace(name: string): Workspace | null {
		const workspaces = this.getWorkspaces();
		return workspaces.find((w) => w.name === name) || null;
	}

	/**
	 * Save a workspace to localStorage (without large file objects)
	 */
	saveWorkspace(workspace: Workspace): void {
		try {
			const workspaces = this.getWorkspaces();
			const existingIndex = workspaces.findIndex((w) => w.name === workspace.name);

			// Create a serializable copy without File objects
			const serializableWorkspace = {
				...workspace,
				audioFiles: workspace.audioFiles.map((af) => ({
					name: af.name,
					path: af.path,
					isLarge: af.isLarge,
					hash: af.hash,
					libraryStorageFailed: af.libraryStorageFailed
					// Don't store the File object
				}))
			};

			if (existingIndex >= 0) {
				workspaces[existingIndex] = serializableWorkspace;
			} else {
				workspaces.push(serializableWorkspace);
			}

			localStorage.setItem(WorkspaceService.STORAGE_KEY, JSON.stringify(workspaces));
		} catch (error) {
			console.error('Failed to save workspace:', error);
		}
	}

	/**
	 * Delete a workspace
	 */
	deleteWorkspace(name: string): void {
		try {
			const workspaces = this.getWorkspaces();
			const filtered = workspaces.filter((w) => w.name !== name);
			localStorage.setItem(WorkspaceService.STORAGE_KEY, JSON.stringify(filtered));
		} catch (error) {
			console.error('Failed to delete workspace:', error);
		}
	}

	/**
	 * Get current workspace from URL or localStorage
	 */
	getCurrentWorkspace(): Workspace | null {
		// Try to get from URL hash
		const urlHash = window.location.hash.replace('#', '');
		if (urlHash && urlHash.startsWith('workspace:')) {
			const workspaceName = urlHash.replace('workspace:', '');
			return this.getWorkspace(workspaceName);
		}

		// Try to get last used workspace
		try {
			const lastWorkspace = localStorage.getItem('last_workspace');
			return lastWorkspace ? this.getWorkspace(lastWorkspace) : null;
		} catch (error) {
			return null;
		}
	}

	/**
	 * Set current workspace
	 */
	setCurrentWorkspace(workspace: Workspace | null): void {
		try {
			if (workspace) {
				localStorage.setItem('last_workspace', workspace.name);
				window.location.hash = `workspace:${workspace.name}`;
			} else {
				localStorage.removeItem('last_workspace');
				window.location.hash = '';
			}
		} catch (error) {
			console.error('Failed to set current workspace:', error);
		}
	}

	private isAudioFile(file: File): boolean {
		const audioExtensions = ['.wav', '.mp3', '.ogg', '.m4a', '.xa'];
		const fileName = file.name.toLowerCase();
		return (
			audioExtensions.some((ext) => fileName.endsWith(ext)) || file.type.startsWith('audio/')
		);
	}

	private formatFileSize(bytes: number): string {
		const units = ['B', 'KB', 'MB', 'GB'];
		let size = bytes;
		let unitIndex = 0;

		while (size >= 1024 && unitIndex < units.length - 1) {
			size /= 1024;
			unitIndex++;
		}

		return `${size.toFixed(1)} ${units[unitIndex]}`;
	}

	/**
	 * Generate a unique workspace name to avoid conflicts
	 */
	private generateUniqueWorkspaceName(baseName: string): string {
		const existingWorkspaces = this.getWorkspaces();
		const existingNames = new Set(existingWorkspaces.map((w) => w.name));

		if (!existingNames.has(baseName)) {
			return baseName;
		}

		// Find a unique name by appending a number
		let counter = 1;
		let uniqueName = `${baseName} (${counter})`;

		while (existingNames.has(uniqueName)) {
			counter++;
			uniqueName = `${baseName} (${counter})`;
		}

		return uniqueName;
	}

	/**
	 * Get a large file from session memory
	 */
	static getLargeFile(workspaceName: string, filePath: string): File | undefined {
		const fileKey = `${workspaceName}/${filePath}`;
		return WorkspaceService.sessionLargeFiles.get(fileKey);
	}

	/**
	 * Clear session large files for a specific workspace or all if no workspace specified
	 */
	static clearSessionFiles(workspaceName?: string): void {
		if (!workspaceName) {
			WorkspaceService.sessionLargeFiles.clear();
			return;
		}

		// Clear only files for the specified workspace
		const keysToDelete: string[] = [];
		for (const [key] of WorkspaceService.sessionLargeFiles) {
			if (key.startsWith(`${workspaceName}/`)) {
				keysToDelete.push(key);
			}
		}

		keysToDelete.forEach((key) => WorkspaceService.sessionLargeFiles.delete(key));
	}
}

export const workspaceService = new WorkspaceService();
