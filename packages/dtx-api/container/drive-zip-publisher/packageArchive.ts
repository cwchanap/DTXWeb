import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import * as zip from '@zip.js/zip.js';
import { openSourceFile } from './driveClient';
import { DRIVE_ZIP_MAX_SOURCE_BYTES, DriveZipError, type DriveZipFile } from './protocol';

export type ArchiveDigest = {
	md5: string;
	size: number;
};

type SourceGuard = {
	streamed: number;
	maxSourceBytes: number;
	/** The first check that failed. zip.js may wrap the error it rejects with. */
	failure?: DriveZipError;
};

export const digestFile = async (path: string): Promise<ArchiveDigest> => {
	const digest = createHash('md5');
	let size = 0;
	for await (const chunk of createReadStream(path)) {
		digest.update(chunk);
		size += chunk.byteLength;
	}
	return { md5: digest.digest('hex'), size };
};

/**
 * Relays the Drive body. A read error mid-download (a dropped connection) is transient, so it
 * becomes DRIVE_UNAVAILABLE with the file's path. An abort (deadline or caller gone) passes
 * through unchanged, so the operation can report why it stopped.
 */
const relaySource = (
	source: ReadableStream<Uint8Array>,
	file: DriveZipFile,
	guard: SourceGuard,
	signal: AbortSignal
): ReadableStream<Uint8Array> => {
	const reader = source.getReader();
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			const result = await reader.read().catch((error: unknown) => {
				if (signal.aborted) {
					throw error;
				}
				const failure = new DriveZipError('DRIVE_UNAVAILABLE', [file.path]);
				guard.failure ??= failure;
				throw failure;
			});
			if (result.done) {
				controller.close();
			} else {
				controller.enqueue(result.value);
			}
		},
		cancel(reason) {
			return reader.cancel(reason);
		}
	});
};

/**
 * Passes one source file through unchanged while it counts bytes and MD5. The size and
 * digest are checked when the stream ends, so a wrong file never produces a valid entry.
 */
const verifiedStream = (
	source: ReadableStream<Uint8Array>,
	file: DriveZipFile,
	guard: SourceGuard,
	signal: AbortSignal
): ReadableStream<Uint8Array> => {
	const digest = createHash('md5');
	let bytes = 0;
	const fail = (error: DriveZipError): never => {
		guard.failure ??= error;
		throw error;
	};

	return relaySource(source, file, guard, signal).pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				bytes += chunk.byteLength;
				guard.streamed += chunk.byteLength;
				if (bytes > file.size) {
					fail(new DriveZipError('SOURCE_SIZE_MISMATCH', [file.path]));
				}
				if (guard.streamed > guard.maxSourceBytes) {
					fail(new DriveZipError('SOURCE_TOO_LARGE'));
				}
				digest.update(chunk);
				controller.enqueue(chunk);
			},
			flush() {
				if (bytes !== file.size) {
					fail(new DriveZipError('SOURCE_SIZE_MISMATCH', [file.path]));
				}
				if (digest.digest('hex') !== file.md5) {
					fail(new DriveZipError('SOURCE_MD5_MISMATCH', [file.path]));
				}
			}
		})
	);
};

/**
 * Streams each source file from Drive into a ZIP at `archivePath`, one file at a time,
 * so no file or archive is held in memory. Entries keep their nested paths at the
 * archive root. Returns the finished ZIP's MD5 and size.
 */
export const packageArchive = async ({
	archivePath,
	files,
	driveOrigin,
	accessToken,
	signal,
	maxSourceBytes = DRIVE_ZIP_MAX_SOURCE_BYTES
}: {
	archivePath: string;
	files: DriveZipFile[];
	driveOrigin: string;
	accessToken: string;
	signal: AbortSignal;
	maxSourceBytes?: number;
}): Promise<ArchiveDigest> => {
	const sink = createWriteStream(archivePath, { flags: 'wx' });
	const writer = new zip.ZipWriter(Writable.toWeb(sink), { useWebWorkers: false });
	const guard: SourceGuard = { streamed: 0, maxSourceBytes };

	try {
		for (const file of files) {
			signal.throwIfAborted();
			const source = await openSourceFile({ driveOrigin, accessToken, file, signal });
			await writer.add(file.path, verifiedStream(source, file, guard, signal), {
				uncompressedSize: file.size,
				signal
			});
		}
		await writer.close();
	} catch (error) {
		sink.destroy();
		throw guard.failure ?? error;
	}

	await finished(sink);
	return digestFile(archivePath);
};
