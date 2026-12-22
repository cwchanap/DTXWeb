import { describe, expect, it, vi } from 'vitest';
import {
	DRIVE_ZIP_PUBLISHER_CONTAINER_NAMES,
	driveZipPublisherContainerName,
	driveZipPublisherEnvVars
} from './driveZipPublisher';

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
