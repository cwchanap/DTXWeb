/**
 * Test double for the packaging container client (HPA-1046). It keeps the container's
 * contract (package, upload, cleanup, the error codes and the deadline) but does the
 * work in-process: it downloads each source file through the Drive fixture, checks its
 * size and MD5, and stores the archive bytes under the attempt ID. The archive is not a
 * real ZIP: the job only compares its digest and size, and the container suite covers
 * the ZIP itself. Uploads follow the resumable protocol against the fixture, as the
 * container does, but in one chunk.
 *
 * Test-only; never part of a build output.
 */
import { createHash } from 'node:crypto';
import {
	DRIVE_ZIP_ARCHIVE_MIME_TYPE,
	DriveZipError,
	type DriveZipCleanupRequest,
	type DriveZipErrorCode,
	type DriveZipPackageRequest,
	type DriveZipPackageResponse,
	type DriveZipUploadRequest,
	type DriveZipUploadResponse
} from '../../container/drive-zip-publisher/protocol';
import type { DriveZipContainerClient } from '../containers/driveZipPublisher';
import type { DriveFetch } from '../services/driveBackup';

const DRIVE_API = 'https://www.googleapis.com';

export type FakeDriveZipContainer = {
	client: DriveZipContainerClient;
	/** Operations received, in order: `package`, `upload` or `cleanup`. */
	operations: string[];
	/** Attempts whose archive is still held. */
	attempts: Map<string, { bytes: Uint8Array; md5: string; size: number }>;
	/** Runs before the matching call. A hook may change Drive or the database. */
	hooks: {
		beforePackage?: () => Promise<void>;
		afterPackage?: () => Promise<void>;
		beforeUpload?: () => Promise<void>;
	};
	/** Forgets every archive, as a restarted container does. */
	loseAttempts: () => void;
	/** The next upload fails with this code, before any Drive call. */
	failNextUpload: (code: DriveZipErrorCode) => void;
};

export type FakeDriveZipContainerOptions = {
	fetchImpl: DriveFetch;
	now?: () => number;
};

const md5Hex = (bytes: Uint8Array): string => createHash('md5').update(bytes).digest('hex');

const concat = (parts: Uint8Array[]): Uint8Array => {
	const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.byteLength;
	}
	return out;
};

/** A Drive HTTP status mapped the way the real container maps it. */
const driveFailure = (status: number, reason: string | undefined): DriveZipError => {
	if (status === 401) return new DriveZipError('DRIVE_UNAUTHORIZED');
	if (status === 403 && reason === 'insufficientFilePermissions') {
		return new DriveZipError('DRIVE_ACCESS_DENIED');
	}
	if (status === 404) return new DriveZipError('DRIVE_NOT_FOUND');
	if (status === 409) return new DriveZipError('DRIVE_CONFLICT');
	return new DriveZipError('DRIVE_UNAVAILABLE');
};

const reasonOf = async (response: Response): Promise<string | undefined> => {
	const body = (await response
		.clone()
		.json()
		.catch(() => null)) as { error?: { errors?: { reason?: string }[] } } | null;
	return body?.error?.errors?.[0]?.reason;
};

export const createFakeDriveZipContainer = (
	options: FakeDriveZipContainerOptions
): FakeDriveZipContainer => {
	const now = options.now ?? Date.now;
	const { fetchImpl } = options;
	const attempts = new Map<string, { bytes: Uint8Array; md5: string; size: number }>();
	const operations: string[] = [];
	let nextUploadFailure: DriveZipErrorCode | null = null;
	const hooks: FakeDriveZipContainer['hooks'] = {};

	/** A failed Drive call: a dropped connection is transient, a status is mapped. */
	const driveCall = async (
		url: string,
		init: RequestInit,
		onStatus: (response: Response) => Promise<DriveZipError> | DriveZipError = async (
			response
		) => driveFailure(response.status, await reasonOf(response))
	): Promise<Response> => {
		let response: Response;
		try {
			response = await fetchImpl(url, init);
		} catch {
			throw new DriveZipError('DRIVE_UNAVAILABLE');
		}
		if (!response.ok) throw await onStatus(response);
		return response;
	};

	const authorization = (accessToken: string): Record<string, string> => ({
		Authorization: `Bearer ${accessToken}`
	});

	const assertBeforeDeadline = (deadlineAt: number): void => {
		if (now() >= deadlineAt) throw new DriveZipError('DEADLINE_EXCEEDED');
	};

	const client: DriveZipContainerClient = {
		async package(request: DriveZipPackageRequest): Promise<DriveZipPackageResponse> {
			operations.push('package');
			assertBeforeDeadline(request.deadlineAt);
			await hooks.beforePackage?.();
			const parts: Uint8Array[] = [];
			for (const file of request.files) {
				const response = await driveCall(
					`${DRIVE_API}/drive/v3/files/${encodeURIComponent(file.driveFileId)}?alt=media`,
					{ headers: authorization(request.accessToken) },
					async (failed) => {
						if (failed.status === 404) {
							return new DriveZipError('SOURCE_NOT_FOUND', [file.path]);
						}
						return driveFailure(failed.status, await reasonOf(failed));
					}
				);
				const bytes = new Uint8Array(await response.arrayBuffer());
				if (bytes.byteLength !== file.size) {
					throw new DriveZipError('SOURCE_SIZE_MISMATCH', [file.path]);
				}
				if (md5Hex(bytes) !== file.md5) {
					throw new DriveZipError('SOURCE_MD5_MISMATCH', [file.path]);
				}
				parts.push(new TextEncoder().encode(`${file.path}\n`), bytes);
			}
			const archive = concat(parts);
			const md5 = md5Hex(archive);
			attempts.set(request.attemptId, { bytes: archive, md5, size: archive.byteLength });
			await hooks.afterPackage?.();
			return { archiveMd5: md5, archiveSize: archive.byteLength };
		},

		async upload(request: DriveZipUploadRequest): Promise<DriveZipUploadResponse> {
			operations.push('upload');
			assertBeforeDeadline(request.deadlineAt);
			if (nextUploadFailure) {
				const code = nextUploadFailure;
				nextUploadFailure = null;
				throw new DriveZipError(code);
			}
			await hooks.beforeUpload?.();
			const archive = attempts.get(request.attemptId);
			if (!archive) throw new DriveZipError('ARCHIVE_NOT_FOUND');
			const headers = {
				...authorization(request.accessToken),
				'X-Upload-Content-Type': DRIVE_ZIP_ARCHIVE_MIME_TYPE,
				'X-Upload-Content-Length': String(archive.size)
			};
			const session =
				request.operation === 'create'
					? await driveCall(`${DRIVE_API}/upload/drive/v3/files?uploadType=resumable`, {
							method: 'POST',
							headers: { ...headers, 'Content-Type': 'application/json' },
							body: JSON.stringify({
								id: request.fileId,
								name: request.archiveName,
								parents: [request.destinationFolderId],
								mimeType: DRIVE_ZIP_ARCHIVE_MIME_TYPE
							})
						})
					: await driveCall(
							`${DRIVE_API}/upload/drive/v3/files/${encodeURIComponent(request.fileId)}?uploadType=resumable`,
							{
								method: 'PATCH',
								headers: { ...headers, 'Content-Type': 'application/json' },
								body: '{}'
							}
						);
			const location = session.headers.get('Location');
			if (!location) throw new DriveZipError('DRIVE_REQUEST_REJECTED');
			// The chunk is sent without the token: the session URI authenticates it.
			const sent = await driveCall(
				location,
				{
					method: 'PUT',
					headers: {
						'Content-Range': `bytes 0-${archive.size - 1}/${archive.size}`,
						'Content-Length': String(archive.size)
					},
					body: archive.bytes.slice()
				},
				async (failed) => driveFailure(failed.status, await reasonOf(failed))
			);
			const body = (await sent.json().catch(() => null)) as {
				id?: unknown;
				md5Checksum?: unknown;
				size?: unknown;
			} | null;
			if (!body || typeof body.id !== 'string' || typeof body.md5Checksum !== 'string') {
				throw new DriveZipError('DRIVE_REQUEST_REJECTED');
			}
			if (body.md5Checksum !== archive.md5) throw new DriveZipError('ARCHIVE_MISMATCH');
			return {
				fileId: body.id,
				archiveMd5: body.md5Checksum,
				archiveSize: Number(body.size ?? archive.size)
			};
		},

		async cleanup(request: DriveZipCleanupRequest): Promise<void> {
			operations.push('cleanup');
			attempts.delete(request.attemptId);
		}
	};

	return {
		client,
		operations,
		attempts,
		hooks,
		loseAttempts: () => attempts.clear(),
		failNextUpload: (code) => {
			nextUploadFailure = code;
		}
	};
};
