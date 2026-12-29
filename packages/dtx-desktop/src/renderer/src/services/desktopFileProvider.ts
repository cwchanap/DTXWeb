/**
 * Desktop File Provider Implementation
 *
 * Uses the desktop host to load files from the user's filesystem.
 */

import { get } from 'svelte/store';
import type { ChartSaveTarget, IFileProvider, SoundChip } from '@dtx/common';
import { containedPathWavDirectory, encodeChartText, store } from '@dtx/common';
import { desktopHost } from './desktopHost';
import { isWindowsPath } from '../utils/fileUtils';

/** Sound-copy candidate cap: kick.wav, kick_2.wav, … kick_99.wav. */
const MAX_SOUND_NAME_CANDIDATES = 99;

const bytesEqual = (a: Uint8Array | ArrayBuffer, b: Uint8Array): boolean => {
	const left = a instanceof Uint8Array ? a : new Uint8Array(a);
	if (left.byteLength !== b.byteLength) return false;
	for (let i = 0; i < left.byteLength; i++) {
		if (left[i] !== b[i]) return false;
	}
	return true;
};

/** A picked sound name must survive the one-line DTX value and the provider's
 * authored-path lookup: the reader trims edges, '\' is a separator there, and
 * a line break cannot appear inside the value. */
const roundTrippableSoundFileName = (fileName: string): string => {
	const normalized = fileName
		.trim()
		.replaceAll('\\', '_')
		.replace(/[\r\n]/g, '_');
	// Rust's Path treats `.wav` as a stemless dotfile, not as a .wav file.
	return /^\.[^.]+$/.test(normalized) ? `_${normalized}` : normalized;
};

export class DesktopFileProvider implements IFileProvider {
	private fileCache = new Map<string, File>();
	private listedFileNames: Set<string> | null = null;
	// Where each picked sound was already copied: chips keep their File after
	// a save, and resending megabytes on every save stalls the editor.
	private copiedSounds = new WeakMap<File, { directory: string; name: string }>();
	private _workspaceRoot: string | null = null;

	get workspaceRoot() {
		return this._workspaceRoot;
	}

	constructor(workspaceRoot?: string) {
		this._workspaceRoot = workspaceRoot || null;
	}

	setWorkspaceRoot(workspaceRoot: string): void {
		this._workspaceRoot = workspaceRoot;
		// Clear cache and registered literal names when workspace changes
		this.fileCache.clear();
		this.listedFileNames = null;
	}

	getWorkspaceRoot(): string {
		return this._workspaceRoot || '';
	}

	/**
	 * Register the names that must resolve literally — entries that came
	 * from the native directory listing and will be read back by name
	 * (chart .dtx files, SET.def). On POSIX a '\' is a filename character,
	 * not a separator. Names NOT registered keep authored-path semantics
	 * (#WAV/#PATH_WAV references where '\' is a Windows-authored separator),
	 * so a sample spelled `sound\kick.wav` still resolves to `sound/kick.wav`
	 * even when the root literally contains a `sound\kick.wav` file.
	 */
	setListedFileNames(fileNames: string[]): void {
		this.listedFileNames = new Set(fileNames);
	}

	async getFile(simfileId: string | null, fileName: string): Promise<File | undefined> {
		try {
			const windows = this._workspaceRoot ? isWindowsPath(this._workspaceRoot) : false;
			const lookup = this.resolveFileName(simfileId, fileName, windows);
			if (!lookup) {
				return undefined;
			}

			// Check cache first
			if (this.fileCache.has(lookup.key)) {
				return this.fileCache.get(lookup.key);
			}

			// Build file path relative to workspace root
			if (!this._workspaceRoot) {
				return undefined;
			}

			// For simfile-specific files, look in the simfile directory
			// For local files (simfileId is null), look in the workspace root
			// Only real Windows path syntax (drive/UNC) selects '\'; a literal
			// backslash inside a POSIX folder name is preserved.
			const separator = windows ? '\\' : '/';
			const normalizedRoot = this._workspaceRoot.replace(windows ? /[/\\]+$/ : /\/+$/, '');
			const filePath = simfileId
				? `${normalizedRoot}${separator}${simfileId}${separator}${lookup.relativeFileName}`
				: `${normalizedRoot}${separator}${lookup.relativeFileName}`;

			// Ask host process to read the local file
			const result = await desktopHost.readFile(filePath);

			if (result.error) {
				return undefined;
			}

			// Convert file content to File object. new File([blob], name) would
			// drop the Blob's type; string content is decoded text, so declare
			// UTF-8 for DTXFile's charset check.
			const content =
				result.content instanceof Uint8Array
					? this.copyToArrayBuffer(result.content)
					: result.content;
			const file = new File([content], fileName, {
				type:
					typeof content === 'string'
						? 'text/plain;charset=utf-8'
						: this.getFileType(fileName)
			});

			// Cache the file
			this.fileCache.set(lookup.key, file);

			return file;
		} catch (error) {
			console.error('Failed to get file:', error);
			return undefined;
		}
	}

	/**
	 * The destination {@link editorSession.save} writes through. Sounds are
	 * copied under free names and the chart is replaced atomically; the
	 * provider's cached chart copy is dropped after a write so the next read
	 * sees the saved file.
	 */
	get saveTarget(): ChartSaveTarget {
		// Capture the chart's #PATH_WAV folder with the target: duplicate chip
		// ids split one save into awaited batches, and a chart switch must not
		// move a later batch into the newly opened chart's folder.
		const pathWavDirectory =
			containedPathWavDirectory(get(store.currentDtxFile)?.pathWav) ?? '';
		return {
			copyAddedSounds: (chips, fileName) =>
				this.copyAddedSounds(chips, fileName, pathWavDirectory),
			writeChart: (fileName, text) => this.writeChart(fileName, text)
		};
	}

	private async writeChart(fileName: string, text: string): Promise<void> {
		await this.requireChartFolder(fileName);
		// Shift-JIS bytes, or UTF-8 with a BOM when the text does not fit.
		const encoded = encodeChartText(text);
		const bytes = typeof encoded === 'string' ? new TextEncoder().encode(encoded) : encoded;
		const result = await desktopHost.writeFile(
			this.joinAbsolutePath(fileName),
			Array.from(bytes),
			true
		);
		if (result.kind !== 'written') {
			throw new Error(`Could not write ${fileName}`);
		}
		// The cached copy predates the save: drop it so the next read goes
		// back to the host and sees the saved file.
		const lookup = this.resolveFileName(null, fileName, this.isWindowsRoot());
		if (lookup) this.fileCache.delete(lookup.key);
	}

	private async copyAddedSounds(
		chips: SoundChip[],
		fileName: string,
		pathWavDirectory: string
	): Promise<Map<number, string>> {
		await this.requireChartFolder(fileName);
		// The saved chart resolves its sound lines under its own contained
		// `#PATH_WAV` folder, so every copy belongs there — the chip lookup
		// path cannot tell: a chip added or re-picked in the editor has an
		// empty one. R29: the destination derives from the CHART FILE's
		// folder (the same base the guard checks above and the app resolves
		// lookups from), so a contained `#PATH_WAV` is joined onto it — never
		// onto the provider root. A non-contained value means next to the
		// chart.
		const directory = [this.directoryOf(fileName), pathWavDirectory].filter(Boolean).join('/');
		const renames = new Map<number, string>();
		for (const chip of chips) {
			if (!chip.file) continue;
			const finalName =
				(await this.findEarlierCopy(chip.file, directory)) ??
				(await this.writeSoundCopy(
					directory,
					roundTrippableSoundFileName(chip.fileName),
					new Uint8Array(await chip.file.arrayBuffer())
				));
			this.copiedSounds.set(chip.file, {
				directory: this.joinAbsolutePath(directory),
				name: finalName
			});
			if (finalName !== chip.fileName) renames.set(chip.id, finalName);
		}
		return renames;
	}

	/** The name this file was already copied under, if that copy still exists. */
	private async findEarlierCopy(file: File, directory: string): Promise<string | null> {
		const copied = this.copiedSounds.get(file);
		if (copied?.directory !== this.joinAbsolutePath(directory)) return null;
		const relative = directory ? `${directory}/${copied.name}` : copied.name;
		const { exists } = await desktopHost.pathExists(this.joinAbsolutePath(relative));
		return exists ? copied.name : null;
	}

	private requireWorkspaceRoot(): void {
		if (!this._workspaceRoot) {
			throw new Error('No song folder is open');
		}
	}

	/** R27: the guard checks the directory that will RECEIVE THE WRITE — the
	 * chart file's parent (root joined with the directory part of the level's
	 * fileName) — for BOTH save steps: sounds land in that folder or its
	 * contained `#PATH_WAV`. A missing folder refuses the write before
	 * anything is created, so a deleted song folder is never resurrected.
	 * shortcut: a folder deleted between this check and the write can still be
	 * recreated (same-user race); descriptor-relative opens are out of scope. */
	private async requireChartFolder(fileName: string): Promise<void> {
		this.requireWorkspaceRoot();
		const directory = this.directoryOf(fileName);
		const folder = directory ? this.joinAbsolutePath(directory) : this._workspaceRoot!;
		const result = await desktopHost.pathExists(folder);
		if (!result.exists) {
			throw new Error(
				result.error && result.error !== 'not-found'
					? `Could not check the song folder: ${result.error}`
					: 'Song folder is missing'
			);
		}
	}

	/** The chart fileName's directory part. On POSIX a '\' is a filename
	 * character, not a separator, so only '/' splits; on Windows both do. */
	private directoryOf(fileName: string): string {
		const segments = this.isWindowsRoot() ? fileName.split(/[\\/]/) : fileName.split('/');
		segments.pop();
		return segments.join(this.isWindowsRoot() ? '\\' : '/');
	}

	/**
	 * Copies a sound's bytes under the first free name. A taken name is
	 * reused only when the file there already holds exactly these bytes (the
	 * earlier copy of a retry); different content moves to the next candidate
	 * (`kick_2.wav`, `kick_3.wav`, …) so an existing sound is never replaced.
	 */
	private async writeSoundCopy(
		directory: string,
		fileName: string,
		bytes: Uint8Array
	): Promise<string> {
		const dotIndex = fileName.lastIndexOf('.');
		const base = dotIndex > 0 ? fileName.slice(0, dotIndex) : fileName;
		const extension = dotIndex > 0 ? fileName.slice(dotIndex) : '';
		let candidate = fileName;
		const content = Array.from(bytes);
		for (let attempt = 1; attempt <= MAX_SOUND_NAME_CANDIDATES; attempt++) {
			if (attempt > 1) candidate = `${base}_${attempt}${extension}`;
			const relative = directory ? `${directory}/${candidate}` : candidate;
			const result = await desktopHost.writeFile(
				this.joinAbsolutePath(relative),
				content,
				false
			);
			if (result.kind === 'written') return candidate;
			// The name is taken: compare the file there by content.
			const existing = await desktopHost.readFile(this.joinAbsolutePath(relative));
			const existingBytes =
				existing.error === null &&
				(existing.content instanceof Uint8Array || existing.content instanceof ArrayBuffer)
					? existing.content
					: null;
			if (existingBytes && bytesEqual(existingBytes, bytes)) return candidate;
		}
		throw new Error(`Could not find a free name for ${fileName}`);
	}

	private isWindowsRoot(): boolean {
		return this._workspaceRoot ? isWindowsPath(this._workspaceRoot) : false;
	}

	/** Joins a '/'-separated path relative to the song folder into an
	 * absolute host path. Authored '\' separators inside a name are kept on
	 * POSIX (a literal filename character); on Windows '/' becomes '\\'. */
	private joinAbsolutePath(relative: string): string {
		const windows = this.isWindowsRoot();
		const normalizedRoot = this._workspaceRoot!.replace(windows ? /[\\/]+$/ : /\/+$/, '');
		const separator = windows ? '\\' : '/';
		return `${normalizedRoot}${separator}${relative.replaceAll('/', separator)}`;
	}

	async setFile(simfileId: string | null, fileName: string, file: File): Promise<boolean> {
		try {
			const windows = this._workspaceRoot ? isWindowsPath(this._workspaceRoot) : false;
			const lookup = this.resolveFileName(simfileId, fileName, windows);
			if (!lookup) {
				return false;
			}

			// For desktop app, we just cache the file in memory
			// Actual file writing to disk would require additional IPC handlers
			this.fileCache.set(lookup.key, file);

			return true;
		} catch (error) {
			console.error('Failed to set file:', error);
			return false;
		}
	}

	async removeFile(simfileId: string | null, fileName: string): Promise<boolean> {
		try {
			const windows = this._workspaceRoot ? isWindowsPath(this._workspaceRoot) : false;
			const lookup = this.resolveFileName(simfileId, fileName, windows);
			return lookup ? this.fileCache.delete(lookup.key) : false;
		} catch (error) {
			console.error('Failed to remove file:', error);
			return false;
		}
	}

	async clearFiles(simfileId?: string | null): Promise<boolean> {
		try {
			if (simfileId === undefined) {
				// Clear all files
				this.fileCache.clear();
			} else {
				// Clear files for specific simfile
				const prefix = `${simfileId || 'local'}:`;
				const keysToRemove = Array.from(this.fileCache.keys()).filter((key) =>
					key.startsWith(prefix)
				);
				keysToRemove.forEach((key) => this.fileCache.delete(key));
			}
			return true;
		} catch (error) {
			console.error('Failed to clear files:', error);
			return false;
		}
	}

	async getFileKeys(simfileId?: string | null): Promise<string[]> {
		const allKeys = Array.from(this.fileCache.keys());

		if (simfileId === undefined) {
			return allKeys;
		}

		const prefix = `${simfileId || 'local'}:`;
		return allKeys
			.filter((key) => key.startsWith(prefix))
			.map((key) => key.substring(prefix.length)); // Return just the filename part
	}

	/**
	 * Resolve a requested name to its cache key and the relative path used
	 * for the host read. A name registered via setListedFileNames is a
	 * literal filesystem entry: on POSIX a '\' is a filename character,
	 * so `AC\DC.dtx` opens that exact file — never the normalized
	 * `AC/DC.dtx`, and never a fallback when the listed file is unreadable.
	 * Unregistered names are authored paths (#WAV/#PATH_WAV references)
	 * where '\' is a Windows-authored separator: they normalize to '/' and
	 * are checked for '..' under that form. The literal form has no
	 * directory semantics for '\' on POSIX, so `AC\..\DC.dtx` stays a
	 * legal filename while `songs/../x` still rejects. Cache keys use the
	 * logical name so the two resolved files never share an entry.
	 */
	private resolveFileName(
		simfileId: string | null,
		fileName: string,
		windows: boolean
	): { key: string; relativeFileName: string } | null {
		const listed = simfileId === null && this.listedFileNames?.has(fileName) === true;
		const logicalName = listed ? fileName : this.normalizeFileName(fileName);
		const relativeFileName = windows ? logicalName.replaceAll('/', '\\') : logicalName;
		if (this.containsParentTraversal(relativeFileName, windows)) {
			return null;
		}
		return { key: this.generateKey(simfileId, logicalName), relativeFileName };
	}

	private generateKey(simfileId: string | null, logicalFileName: string): string {
		return `${simfileId || 'local'}:${logicalFileName}`;
	}

	private normalizeFileName(fileName: string): string {
		return fileName.replaceAll('\\', '/');
	}

	/**
	 * Returns true if any path segment is a parent-directory reference (`..`)
	 * under the platform's real separators — both '/' and '\' on Windows,
	 * only '/' on POSIX where a literal '\' is a filename character. Used as
	 * defense-in-depth alongside the Rust-layer containment check.
	 */
	private containsParentTraversal(path: string, windows: boolean): boolean {
		const segments = windows ? path.split(/[\\/]/) : path.split('/');
		return segments.some((segment) => segment === '..');
	}

	private copyToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
		const arrayBuffer = new ArrayBuffer(bytes.byteLength);
		new Uint8Array(arrayBuffer).set(bytes);
		return arrayBuffer;
	}

	private getFileType(fileName: string): string {
		const ext = fileName.toLowerCase().split('.').pop();
		switch (ext) {
			case 'wav':
				return 'audio/wav';
			case 'mp3':
				return 'audio/mpeg';
			case 'ogg':
				return 'audio/ogg';
			case 'xa':
				return 'audio/xa';
			case 'dtx':
				return 'text/plain';
			case 'def':
				return 'text/plain';
			default:
				return 'application/octet-stream';
		}
	}
}
