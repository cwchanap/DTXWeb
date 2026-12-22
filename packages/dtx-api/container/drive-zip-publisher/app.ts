import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_DRIVE_ORIGIN } from './driveClient';
import { SerialOperationQueue } from './operationQueue';
import { packageArchive } from './packageArchive';
import {
	DRIVE_ZIP_ENDPOINTS,
	DRIVE_ZIP_ERROR_STATUS,
	DriveZipError,
	type DriveZipErrorBody,
	type DriveZipPackageResponse,
	type DriveZipUploadResponse,
	parseDriveZipCleanupRequest,
	parseDriveZipPackageRequest,
	parseDriveZipUploadRequest
} from './protocol';
import { uploadArchive, verifyArchive } from './uploadArchive';

export const ARCHIVE_FILE_NAME = 'archive.zip';

export type DriveZipPublisherOptions = {
	/** Holds one work directory per attempt. Removed at startup and per attempt by /cleanup. */
	workRoot: string;
	/** Google API origin. Only local and E2E configuration sets it. */
	driveOrigin?: string;
	/** Test hook: a smaller chunk exercises multi-chunk uploads with small archives. */
	chunkBytes?: number;
	/** Test hook: the recovery budget for one upload. */
	maxUploadRecoveries?: number;
	/** Test hook: the wait before each upload recovery. Defaults to 1, 2, 4, 8 and 16 seconds. */
	recoveryDelayMs?: (recovery: number) => number;
};

export type DriveZipPublisher = {
	/** The HTTP handler: POST /package, /upload and /cleanup. */
	handle(request: Request): Promise<Response>;
	/** Removes every attempt left by an earlier run. Call once before serving. */
	prepareWorkRoot(): Promise<void>;
};

const json = (status: number, body: unknown): Response =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json' }
	});

const errorResponse = (error: unknown): Response => {
	if (error instanceof DriveZipError) {
		const body: DriveZipErrorBody = { code: error.code, paths: error.paths };
		return json(DRIVE_ZIP_ERROR_STATUS[error.code], body);
	}
	// Only the error's name is logged: its message can carry a URL that holds a session.
	console.error(
		'Drive ZIP publisher failed unexpectedly',
		error instanceof Error ? error.name : ''
	);
	return json(DRIVE_ZIP_ERROR_STATUS.INTERNAL_ERROR, {
		code: 'INTERNAL_ERROR',
		paths: []
	} satisfies DriveZipErrorBody);
};

const readJson = async (request: Request): Promise<unknown> => {
	try {
		return await request.json();
	} catch {
		throw new DriveZipError('INVALID_REQUEST');
	}
};

export const createDriveZipPublisher = (options: DriveZipPublisherOptions): DriveZipPublisher => {
	const driveOrigin = options.driveOrigin ?? DEFAULT_DRIVE_ORIGIN;
	const queue = new SerialOperationQueue();

	const attemptDirectory = (attemptId: string): string => join(options.workRoot, attemptId);

	/**
	 * Runs one operation under the attempt's absolute deadline. The deadline starts at
	 * arrival, so time spent waiting in the queue counts against it. The operation's signal
	 * aborts when the deadline passes, or when the caller disconnects, whichever comes first.
	 * A passed deadline is answered DEADLINE_EXCEEDED.
	 */
	const runWithDeadline = async <T>(
		deadlineAt: number,
		callerSignal: AbortSignal,
		operation: (signal: AbortSignal) => Promise<T>
	): Promise<T> => {
		const remainingMs = deadlineAt - Date.now();
		if (remainingMs <= 0) {
			throw new DriveZipError('DEADLINE_EXCEEDED');
		}

		const deadline = new AbortController();
		const timer = setTimeout(() => deadline.abort(), remainingMs);
		const signal = AbortSignal.any([deadline.signal, callerSignal]);
		try {
			return await queue.run(signal, () => operation(signal));
		} catch (error) {
			if (deadline.signal.aborted) {
				throw new DriveZipError('DEADLINE_EXCEEDED');
			}
			throw error;
		} finally {
			clearTimeout(timer);
		}
	};

	const handlePackage = async (body: unknown, callerSignal: AbortSignal): Promise<Response> => {
		const request = parseDriveZipPackageRequest(body);
		return runWithDeadline(request.deadlineAt, callerSignal, async (signal) => {
			const directory = attemptDirectory(request.attemptId);
			await rm(directory, { recursive: true, force: true });
			await mkdir(directory, { recursive: true });

			const archive = await packageArchive({
				archivePath: join(directory, ARCHIVE_FILE_NAME),
				files: request.files,
				driveOrigin,
				accessToken: request.accessToken,
				signal
			});
			return json(200, {
				archiveMd5: archive.md5,
				archiveSize: archive.size
			} satisfies DriveZipPackageResponse);
		});
	};

	const handleUpload = async (body: unknown, callerSignal: AbortSignal): Promise<Response> => {
		const request = parseDriveZipUploadRequest(body);
		return runWithDeadline(request.deadlineAt, callerSignal, async (signal) => {
			const archivePath = join(attemptDirectory(request.attemptId), ARCHIVE_FILE_NAME);
			await verifyArchive(archivePath, {
				md5: request.archiveMd5,
				size: request.archiveSize
			});
			await uploadArchive({
				archivePath,
				driveOrigin,
				accessToken: request.accessToken,
				target: request,
				size: request.archiveSize,
				signal,
				chunkBytes: options.chunkBytes,
				maxUploadRecoveries: options.maxUploadRecoveries,
				recoveryDelayMs: options.recoveryDelayMs
			});
			return json(200, {
				fileId: request.fileId,
				archiveMd5: request.archiveMd5,
				archiveSize: request.archiveSize
			} satisfies DriveZipUploadResponse);
		});
	};

	const handleCleanup = async (body: unknown): Promise<Response> => {
		const request = parseDriveZipCleanupRequest(body);
		// Queued behind a running operation for the same container, but never abandoned by a
		// deadline: a finally block in the Worker must always be able to remove its attempt.
		await queue.run(new AbortController().signal, () =>
			rm(attemptDirectory(request.attemptId), { recursive: true, force: true })
		);
		return new Response(null, { status: 204 });
	};

	const routes = new Map<string, (body: unknown, callerSignal: AbortSignal) => Promise<Response>>(
		[
			[DRIVE_ZIP_ENDPOINTS.package, handlePackage],
			[DRIVE_ZIP_ENDPOINTS.upload, handleUpload],
			[DRIVE_ZIP_ENDPOINTS.cleanup, handleCleanup]
		]
	);

	const handle = async (request: Request): Promise<Response> => {
		try {
			const route = routes.get(new URL(request.url).pathname);
			if (!route) {
				return new Response('Not found', { status: 404 });
			}
			if (request.method !== 'POST') {
				return new Response('Method not allowed', {
					status: 405,
					headers: { Allow: 'POST' }
				});
			}
			return await route(await readJson(request), request.signal);
		} catch (error) {
			if (request.signal.aborted) {
				// The caller disconnected, so the operation was stopped on purpose and nobody reads
				// the answer. This is not a server error, so nothing is logged.
				return new Response(null, { status: 499 });
			}
			return errorResponse(error);
		}
	};

	const prepareWorkRoot = async (): Promise<void> => {
		await rm(options.workRoot, { recursive: true, force: true });
		await mkdir(options.workRoot, { recursive: true });
	};

	return { handle, prepareWorkRoot };
};
