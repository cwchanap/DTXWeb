import { Container, getContainer } from '@cloudflare/containers';
import type { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';
import { driveOriginOverride } from '../services/driveOrigin';
import {
	DRIVE_ZIP_ENDPOINTS,
	DRIVE_ZIP_ERROR_STATUS,
	DriveZipError,
	type DriveZipCleanupRequest,
	type DriveZipErrorCode,
	type DriveZipPackageRequest,
	type DriveZipPackageResponse,
	type DriveZipUploadRequest,
	type DriveZipUploadResponse
} from '../../container/drive-zip-publisher/protocol';

/**
 * Two fixed instances. A song always lands on the same one, and a job never creates
 * a new instance name, so idle instances cannot pile up.
 */
export const DRIVE_ZIP_PUBLISHER_CONTAINER_NAMES = [
	'drive-zip-publisher-0',
	'drive-zip-publisher-1'
] as const;

export const driveZipPublisherContainerName = (simfileId: number): string => {
	if (!Number.isSafeInteger(simfileId) || simfileId < 0) {
		throw new RangeError('simfileId must be a non-negative safe integer');
	}
	return DRIVE_ZIP_PUBLISHER_CONTAINER_NAMES[simfileId % 2];
};

/** Only local and E2E configuration sets the origin; otherwise the container calls Google. */
export const driveZipPublisherEnvVars = (
	env: Pick<Env, 'RATE_LIMIT_ENV' | 'DRIVE_ZIP_PUBLISHER_DRIVE_ORIGIN'>
): Record<string, string> => {
	const override = driveOriginOverride(env);
	return override ? { DRIVE_API_ORIGIN: override } : {};
};

export class DriveZipPublisherContainer extends Container<Env> {
	defaultPort = 8080;
	// sleepAfter is an idle window that starts when the last request finishes. The container
	// library renews it while any request is in flight, so a package or upload that runs for
	// the whole 25-minute job deadline is not cut off by it. Live acceptance checks a request
	// longer than this value.
	sleepAfter = '5m';
	enableInternet = true;
	envVars: Record<string, string>;

	constructor(ctx: DurableObject['ctx'], env: Env) {
		super(ctx, env);
		this.envVars = driveZipPublisherEnvVars(env);
	}
}

/** The three container operations the publication job uses. Failures are `DriveZipError`. */
export type DriveZipContainerClient = {
	package(request: DriveZipPackageRequest): Promise<DriveZipPackageResponse>;
	upload(request: DriveZipUploadRequest): Promise<DriveZipUploadResponse>;
	cleanup(request: DriveZipCleanupRequest): Promise<void>;
};

const isErrorCode = (value: unknown): value is DriveZipErrorCode =>
	typeof value === 'string' && Object.hasOwn(DRIVE_ZIP_ERROR_STATUS, value);

/**
 * Reads a container failure body. Only the code and the safe paths are kept.
 * A body that is not one of ours (for example a platform 5xx page) is a transient
 * unavailable container, never a Google response.
 */
const failureFromResponse = async (response: Response): Promise<DriveZipError> => {
	const body = (await response.json().catch(() => null)) as {
		code?: unknown;
		paths?: unknown;
	} | null;
	if (!body || !isErrorCode(body.code)) return new DriveZipError('DRIVE_UNAVAILABLE');
	const paths = Array.isArray(body.paths)
		? body.paths.filter((path): path is string => typeof path === 'string')
		: [];
	return new DriveZipError(body.code, paths);
};

/**
 * Waits for a container call only until the attempt's absolute deadline. The
 * AbortSignal form of this cannot cross the Durable Object RPC boundary, so the
 * Worker stops waiting here and the container stops its own work at the same
 * `deadlineAt`, which it receives in the request body. A call that answers after
 * the timeout has its body cancelled, so the stream is not left open.
 */
const untilDeadline = async (call: Promise<Response>, deadlineAt: number): Promise<Response> => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			// The late answer is cancelled, and a late rejection is handled here too.
			call.then(
				(response) => response.body?.cancel().catch(() => undefined),
				() => undefined
			);
			reject(new DriveZipError('DEADLINE_EXCEEDED'));
		}, deadlineAt - Date.now());
	});
	try {
		return await Promise.race([call, timeout]);
	} finally {
		clearTimeout(timer);
	}
};

/**
 * Container client for one song. A song always uses the same instance, chosen by its ID
 * (see driveZipPublisherContainerName). Request bodies carry the access token: they are
 * never logged, and a failed call reports only the container's code and paths.
 */
export const createDriveZipContainerClient = (
	namespace: DurableObjectNamespace,
	simfileId: number
): DriveZipContainerClient => {
	const stub = (): ReturnType<typeof getContainer> =>
		getContainer(
			namespace as unknown as DurableObjectNamespace<Container>,
			driveZipPublisherContainerName(simfileId)
		);

	const post = async (
		path: string,
		body: unknown,
		deadlineAt: number | undefined
	): Promise<Response> => {
		// Refused before containerFetch: that call would wake the container and send the token.
		if (deadlineAt !== undefined && deadlineAt <= Date.now()) {
			throw new DriveZipError('DEADLINE_EXCEEDED');
		}
		const call = stub().containerFetch(`http://container${path}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body)
		});
		try {
			return deadlineAt === undefined ? await call : await untilDeadline(call, deadlineAt);
		} catch (error) {
			if (error instanceof DriveZipError) throw error;
			throw new DriveZipError('DRIVE_UNAVAILABLE');
		}
	};

	return {
		async package(request) {
			const response = await post(DRIVE_ZIP_ENDPOINTS.package, request, request.deadlineAt);
			if (!response.ok) throw await failureFromResponse(response);
			return (await response.json()) as DriveZipPackageResponse;
		},
		async upload(request) {
			const response = await post(DRIVE_ZIP_ENDPOINTS.upload, request, request.deadlineAt);
			if (!response.ok) throw await failureFromResponse(response);
			return (await response.json()) as DriveZipUploadResponse;
		},
		async cleanup(request) {
			// No deadline here. The job stops waiting after a bounded time (cleanupAttempt), and the
			// container still removes the attempt's files when it reaches the request.
			const response = await post(DRIVE_ZIP_ENDPOINTS.cleanup, request, undefined);
			if (!response.ok && response.status !== 204) {
				throw await failureFromResponse(response);
			}
			await response.body?.cancel();
		}
	};
};
