import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DriveZipError } from '../../container/drive-zip-publisher/protocol';
import {
	createDriveZipContainerClient,
	DRIVE_ZIP_PUBLISHER_CONTAINER_NAMES,
	driveZipPublisherContainerName,
	driveZipPublisherEnvVars
} from './driveZipPublisher';

const { getContainer } = vi.hoisted(() => ({ getContainer: vi.fn() }));

// The client reaches its container through getContainer, so the tests answer containerFetch directly.
vi.mock('@cloudflare/containers', async (importOriginal) => ({
	...(await importOriginal<typeof import('@cloudflare/containers')>()),
	getContainer
}));

// The container class extends the runtime's DurableObject; the Node test runner has no
// `cloudflare:workers` module, so it is replaced with a plain base class (as index.test.ts does).
vi.mock('cloudflare:workers', () => {
	class WorkerEntrypoint {
		protected ctx: unknown;
		protected env: unknown;
		constructor(ctx: unknown, env: unknown) {
			this.ctx = ctx;
			this.env = env;
		}
	}
	class DurableObject {
		protected ctx: unknown;
		protected env: unknown;
		constructor(ctx: unknown, env: unknown) {
			this.ctx = ctx;
			this.env = env;
		}
	}
	return { WorkerEntrypoint, DurableObject };
});

describe('driveZipPublisherContainerName', () => {
	it('chooses one of the two fixed names by simfile ID parity', () => {
		expect(DRIVE_ZIP_PUBLISHER_CONTAINER_NAMES).toEqual([
			'drive-zip-publisher-0',
			'drive-zip-publisher-1'
		]);
		expect(driveZipPublisherContainerName(1)).toBe('drive-zip-publisher-1');
		expect(driveZipPublisherContainerName(2)).toBe('drive-zip-publisher-0');
		expect(driveZipPublisherContainerName(1001)).toBe(driveZipPublisherContainerName(1));
	});

	it('keeps every song on a container from the fixed pair, however many songs exist', () => {
		const names = new Set(
			Array.from({ length: 500 }, (_, index) => driveZipPublisherContainerName(index + 1))
		);

		expect([...names].sort()).toEqual([...DRIVE_ZIP_PUBLISHER_CONTAINER_NAMES].sort());
	});

	it('refuses an ID that is not a non-negative safe integer', () => {
		expect(() => driveZipPublisherContainerName(-1)).toThrow(RangeError);
		expect(() => driveZipPublisherContainerName(1.5)).toThrow(RangeError);
	});
});

describe('driveZipPublisherEnvVars', () => {
	it('passes the Drive origin to the container only when local E2E configuration sets it', () => {
		expect(
			driveZipPublisherEnvVars({
				RATE_LIMIT_ENV: 'local',
				DRIVE_ZIP_PUBLISHER_DRIVE_ORIGIN: 'http://host.docker.internal:18081'
			})
		).toEqual({ DRIVE_API_ORIGIN: 'http://host.docker.internal:18081' });
	});

	it('sends no origin when the override is unset, so the container calls Google', () => {
		expect(driveZipPublisherEnvVars({ RATE_LIMIT_ENV: 'local' })).toEqual({});
	});

	it.each(['prod', 'pre-prod'] as const)(
		'never passes an override outside local configuration (RATE_LIMIT_ENV %s)',
		(rateLimitEnv) => {
			expect(
				driveZipPublisherEnvVars({
					RATE_LIMIT_ENV: rateLimitEnv,
					DRIVE_ZIP_PUBLISHER_DRIVE_ORIGIN: 'http://host.docker.internal:18081'
				})
			).toEqual({});
		}
	);
});

describe('createDriveZipContainerClient', () => {
	const MD5 = 'd41d8cd98f00b204e9800998ecf8427e';
	const containerFetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
	const client = createDriveZipContainerClient({} as DurableObjectNamespace, 1);
	const packageRequest = (deadlineAt = Date.now() + 60_000) => ({
		attemptId: 'attempt-0001',
		accessToken: 'token',
		deadlineAt,
		files: []
	});
	const uploadRequest = (deadlineAt = Date.now() + 60_000) => ({
		attemptId: 'attempt-0001',
		accessToken: 'token',
		deadlineAt,
		operation: 'update' as const,
		fileId: 'file-0001',
		archiveMd5: MD5,
		archiveSize: 10
	});

	const failureOf = async (promise: Promise<unknown>): Promise<DriveZipError> => {
		try {
			await promise;
		} catch (error) {
			if (error instanceof DriveZipError) return error;
			throw error;
		}
		throw new Error('expected a DriveZipError');
	};

	beforeEach(() => {
		containerFetch.mockReset();
		getContainer.mockReturnValue({ containerFetch });
	});

	it('returns the answers of package, upload and cleanup', async () => {
		containerFetch
			.mockResolvedValueOnce(Response.json({ archiveMd5: MD5, archiveSize: 10 }))
			.mockResolvedValueOnce(
				Response.json({ fileId: 'file-0001', archiveMd5: MD5, archiveSize: 10 })
			)
			.mockResolvedValueOnce(new Response(null, { status: 204 }));

		await expect(client.package(packageRequest())).resolves.toEqual({
			archiveMd5: MD5,
			archiveSize: 10
		});
		await expect(client.upload(uploadRequest())).resolves.toEqual({
			fileId: 'file-0001',
			archiveMd5: MD5,
			archiveSize: 10
		});
		await expect(client.cleanup({ attemptId: 'attempt-0001' })).resolves.toBeUndefined();
		expect(containerFetch.mock.calls.map(([url]) => url)).toEqual([
			'http://container/package',
			'http://container/upload',
			'http://container/cleanup'
		]);
	});

	it("keeps the code and the safe paths of the container's own error body", async () => {
		containerFetch.mockResolvedValueOnce(
			Response.json({ code: 'SOURCE_NOT_FOUND', paths: ['Song/kick.wav'] }, { status: 422 })
		);

		const failure = await failureOf(client.package(packageRequest()));

		expect(failure.code).toBe('SOURCE_NOT_FOUND');
		expect(failure.paths).toEqual(['Song/kick.wav']);
	});

	it('maps a platform error page that is not the container body to DRIVE_UNAVAILABLE', async () => {
		containerFetch.mockResolvedValueOnce(
			new Response('<html>Bad Gateway</html>', {
				status: 502,
				headers: { 'Content-Type': 'text/html' }
			})
		);

		expect((await failureOf(client.package(packageRequest()))).code).toBe('DRIVE_UNAVAILABLE');
	});

	it('maps a container call that fails in transport to DRIVE_UNAVAILABLE', async () => {
		containerFetch.mockRejectedValueOnce(new TypeError('fetch failed'));

		expect((await failureOf(client.upload(uploadRequest()))).code).toBe('DRIVE_UNAVAILABLE');
	});

	it('refuses an expired deadline before the container is called', async () => {
		const failure = await failureOf(client.package(packageRequest(Date.now() - 1)));

		expect(failure.code).toBe('DEADLINE_EXCEEDED');
		expect(containerFetch).not.toHaveBeenCalled();
	});

	it('stops waiting at the deadline and cancels the body of a call that answers later', async () => {
		let answer!: (response: Response) => void;
		containerFetch.mockReturnValueOnce(
			new Promise<Response>((resolve) => {
				answer = resolve;
			})
		);

		const failure = await failureOf(client.upload(uploadRequest(Date.now() + 20)));
		let cancelled = false;
		answer(
			new Response(
				new ReadableStream({
					cancel: () => {
						cancelled = true;
					}
				})
			)
		);

		expect(failure.code).toBe('DEADLINE_EXCEEDED');
		await vi.waitFor(() => expect(cancelled).toBe(true));
	});
});
