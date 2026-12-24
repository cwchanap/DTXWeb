import { open, stat, type FileHandle } from 'node:fs/promises';
import { digestFile } from './packageArchive';
import { discardBody, failureFor, sendRequest, startResumableSession } from './driveClient';
import {
	DRIVE_ZIP_CHUNK_BYTES,
	DRIVE_ZIP_CHUNK_UNIT_BYTES,
	DriveZipError,
	type DriveZipUploadTarget
} from './protocol';

export const DEFAULT_MAX_UPLOAD_RECOVERIES = 5;

/** Wait before recovery number `recovery` (counted from 1): 1, 2, 4, 8 and 16 seconds at the default budget. */
export const defaultRecoveryDelayMs = (recovery: number): number => 1000 * 2 ** (recovery - 1);

/** Resolves after `milliseconds`, or rejects with the signal's reason as soon as the signal aborts. */
const waitFor = (milliseconds: number, signal: AbortSignal): Promise<void> =>
	new Promise<void>((resolve, reject) => {
		signal.throwIfAborted();
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal.reason);
		};
		const timer = setTimeout(() => {
			signal.removeEventListener('abort', onAbort);
			resolve();
		}, milliseconds);
		signal.addEventListener('abort', onAbort, { once: true });
	});

/** What a single request to a resumable session told us. */
type SessionOutcome =
	| { kind: 'complete' }
	| { kind: 'incomplete'; nextOffset: number }
	| { kind: 'expired' }
	| { kind: 'interrupted' };

/**
 * Confirms that the archive on disk is the one /package reported. This runs before any
 * Drive write, because an in-place update cannot be undone by a refused bind.
 */
export const verifyArchive = async (
	archivePath: string,
	expected: { md5: string; size: number }
): Promise<void> => {
	let fileSize: number;
	try {
		fileSize = (await stat(archivePath)).size;
	} catch (error) {
		if ((error as { code?: unknown }).code === 'ENOENT') {
			throw new DriveZipError('ARCHIVE_NOT_FOUND');
		}
		throw error;
	}
	if (fileSize !== expected.size) {
		throw new DriveZipError('ARCHIVE_MISMATCH');
	}
	const actual = await digestFile(archivePath);
	if (actual.md5 !== expected.md5) {
		throw new DriveZipError('ARCHIVE_MISMATCH');
	}
};

const readRange = async (handle: FileHandle, start: number, end: number): Promise<Uint8Array> => {
	const buffer = new Uint8Array(end - start);
	let filled = 0;
	while (filled < buffer.byteLength) {
		const { bytesRead } = await handle.read(
			buffer,
			filled,
			buffer.byteLength - filled,
			start + filled
		);
		if (bytesRead === 0) {
			// The file shrank after verification.
			throw new DriveZipError('ARCHIVE_MISMATCH');
		}
		filled += bytesRead;
	}
	return buffer;
};

/** Next byte the server still needs, from a `Range: bytes=0-N` header. */
const nextOffsetFrom = (range: string | null): number => {
	if (range === null) {
		return 0;
	}
	const match = /^bytes=0-(\d+)$/.exec(range);
	if (!match) {
		throw new DriveZipError('DRIVE_REQUEST_REJECTED');
	}
	return Number(match[1]) + 1;
};

/** One request to the session: a chunk when `body` has bytes, a status query when it is empty. */
const putToSession = async (
	sessionUri: string,
	body: Uint8Array,
	contentRange: string,
	signal: AbortSignal
): Promise<SessionOutcome> => {
	const response = await sendRequest(
		sessionUri,
		{ method: 'PUT', headers: { 'Content-Range': contentRange }, body },
		signal
	);
	if (!response) {
		return { kind: 'interrupted' };
	}
	try {
		if (response.status === 200 || response.status === 201) {
			return { kind: 'complete' };
		}
		if (response.status === 308) {
			return {
				kind: 'incomplete',
				nextOffset: nextOffsetFrom(response.headers.get('range'))
			};
		}
		if (response.status === 429 || response.status >= 500) {
			return { kind: 'interrupted' };
		}
		// A 401 or 403 is judged by its reason. failureFor reports a transient 403 (a rate limit is
		// one) as DRIVE_UNAVAILABLE, and that is retried like a 429. Any other refusal (an access
		// denial, a full Drive or a rejected token) would fail again on a new session, so it ends
		// the upload here.
		if (response.status === 401 || response.status === 403) {
			const failure = await failureFor(response, [], 'DRIVE_NOT_FOUND');
			if (failure.code !== 'DRIVE_UNAVAILABLE') throw failure;
			return { kind: 'interrupted' };
		}
		// Google's guide: any other 4xx on a session (401 and 403 were handled above) means the
		// session is gone. A new session tells a real denial or ID conflict apart with its own code.
		if (response.status >= 400 && response.status < 500) {
			return { kind: 'expired' };
		}
		throw await failureFor(response, [], 'DRIVE_NOT_FOUND');
	} finally {
		discardBody(response);
	}
};

/**
 * Uploads the archive through one resumable session in chunks. An interrupted request is
 * followed by a status query, which says how much Drive kept. An expired session is
 * replaced and the upload starts again from byte 0. Each recovery waits before it runs and
 * counts against a budget. The budget resets only when a response keeps bytes past the
 * furthest offset any session has reached, so a restart that re-sends bytes Drive already
 * had does not refill it.
 */
export const uploadArchive = async ({
	archivePath,
	driveOrigin,
	accessToken,
	target,
	size,
	signal,
	chunkBytes = DRIVE_ZIP_CHUNK_BYTES,
	maxUploadRecoveries = DEFAULT_MAX_UPLOAD_RECOVERIES,
	recoveryDelayMs = defaultRecoveryDelayMs
}: {
	archivePath: string;
	driveOrigin: string;
	accessToken: string;
	target: DriveZipUploadTarget & { fileId: string };
	size: number;
	signal: AbortSignal;
	chunkBytes?: number;
	maxUploadRecoveries?: number;
	recoveryDelayMs?: (recovery: number) => number;
}): Promise<void> => {
	if (chunkBytes <= 0 || chunkBytes % DRIVE_ZIP_CHUNK_UNIT_BYTES !== 0) {
		throw new RangeError('Upload chunks must be a multiple of 256 KiB');
	}

	const startSession = () =>
		startResumableSession({
			driveOrigin,
			accessToken,
			target,
			fileId: target.fileId,
			size,
			signal
		});

	const handle = await open(archivePath, 'r');
	try {
		let sessionUri = await startSession();
		let offset = 0;
		/** Highest offset any session has reached. A restart begins again at 0 but does not lower it. */
		let furthestOffset = 0;
		let recoveries = 0;
		let queryStatus = false;

		/** Spends one unit of budget and waits before the recovery runs. */
		const recover = async (): Promise<void> => {
			recoveries += 1;
			if (recoveries > maxUploadRecoveries) {
				throw new DriveZipError('UPLOAD_INTERRUPTED');
			}
			await waitFor(recoveryDelayMs(recoveries), signal);
		};

		for (;;) {
			const isStatusQuery = queryStatus;
			queryStatus = false;
			const end = Math.min(offset + chunkBytes, size);

			const outcome = isStatusQuery
				? await putToSession(sessionUri, new Uint8Array(0), `bytes */${size}`, signal)
				: await putToSession(
						sessionUri,
						await readRange(handle, offset, end),
						`bytes ${offset}-${end - 1}/${size}`,
						signal
					);

			if (outcome.kind === 'complete') {
				if (isStatusQuery || end === size) {
					return;
				}
				throw new DriveZipError('DRIVE_REQUEST_REJECTED');
			}
			if (outcome.kind === 'incomplete') {
				if (outcome.nextOffset < 0 || outcome.nextOffset >= size) {
					throw new DriveZipError('DRIVE_REQUEST_REJECTED');
				}
				if (outcome.nextOffset > furthestOffset) {
					// New bytes beyond everything an earlier session kept: real progress.
					recoveries = 0;
					furthestOffset = outcome.nextOffset;
				} else if (outcome.nextOffset <= offset && !isStatusQuery) {
					// A chunk came back 308 without keeping anything past its own offset. Only the
					// chunk's own answer is counted: a status query that finds nothing kept just sends
					// the chunk again. A restart that re-sends bytes Drive already holds is not counted
					// here, because the restart itself was counted when the session expired.
					await recover();
				}
				offset = outcome.nextOffset;
				continue;
			}

			await recover();
			if (outcome.kind === 'expired') {
				sessionUri = await startSession();
				offset = 0;
			} else {
				queryStatus = true;
			}
		}
	} finally {
		await handle.close();
	}
};
