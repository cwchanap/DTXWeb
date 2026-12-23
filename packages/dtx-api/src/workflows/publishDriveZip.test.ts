import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../env';
import { DrivePublicationFailure, type PublishDriveZipPayload } from '../services/drivePublication';
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';

const { prepareMock, verifyMock, recordMock } = vi.hoisted(() => ({
	prepareMock: vi.fn(),
	verifyMock: vi.fn(),
	recordMock: vi.fn()
}));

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
	class WorkflowEntrypoint<EnvType = unknown> {
		protected ctx: ExecutionContext;
		protected env: EnvType;
		constructor(ctx: ExecutionContext, env: EnvType) {
			this.ctx = ctx;
			this.env = env;
		}
	}
	return { WorkerEntrypoint, DurableObject, WorkflowEntrypoint };
});

vi.mock('../services/drivePublication', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../services/drivePublication')>();
	return {
		...actual,
		prepareAndUpload: prepareMock,
		verifyAndBind: verifyMock,
		recordDrivePublicationFailure: recordMock
	};
});

const { PublishDriveZipWorkflow, PUBLISH_PREPARE_STEP_CONFIG, PUBLISH_VERIFY_STEP_CONFIG } =
	await import('./publishDriveZip');

const payload: PublishDriveZipPayload = { jobId: 'job-1', simfileId: 7, userId: 'owner-1' };

type StepCall = {
	name: string;
	config: { retries?: { limit: number }; timeout?: number } | undefined;
};

/**
 * What `run()` receives when a step's last attempt throws. The runtime hands it over as a
 * plain Error whose message starts with the original name, so the original class is lost.
 */
const acrossStepBoundary = (error: unknown): Error => {
	const original = error as Error;
	return new Error(`${original.name}: ${original.message}`);
};

/**
 * Runs step bodies the way the Workflow runtime does: a body is retried up to
 * `retries.limit` times, and each attempt receives its 1-based attempt number. When the
 * retries run out, the error crosses the step boundary as a plain Error (see
 * `acrossStepBoundary`). A step named in `timedOutSteps` times out before its body runs,
 * so the runtime throws to the Workflow without a result. `thrown` keeps every error a
 * body attempt raised, as the Workflow would store it.
 */
const makeStep = (timedOutSteps: readonly string[] = []) => {
	const calls: StepCall[] = [];
	const thrown: unknown[] = [];
	const step = {
		do: vi.fn(
			async (
				name: string,
				configOrBody: unknown,
				maybeBody?: (ctx: { attempt: number }) => Promise<unknown>
			) => {
				const hasConfig = typeof configOrBody !== 'function';
				const config = (hasConfig ? configOrBody : undefined) as StepCall['config'];
				const body = (hasConfig ? maybeBody : configOrBody) as (ctx: {
					attempt: number;
				}) => Promise<unknown>;
				calls.push({ name, config });
				if (timedOutSteps.includes(name)) throw new Error('Step timed out');
				const limit = config?.retries?.limit ?? 0;
				for (let attempt = 1; ; attempt += 1) {
					try {
						return await body({ attempt });
					} catch (error) {
						thrown.push(error);
						if (attempt > limit) throw acrossStepBoundary(error);
					}
				}
			}
		),
		sleep: vi.fn(),
		sleepUntil: vi.fn(),
		waitForEvent: vi.fn()
	};
	return { step: step as unknown as WorkflowStep, calls, thrown };
};

const env = { DRIVE_ZIP_PUBLISHER: {} } as unknown as Env;

const runWorkflow = (eventPayload: unknown = payload, timedOutSteps: readonly string[] = []) => {
	const { step, calls, thrown } = makeStep(timedOutSteps);
	const workflow = new PublishDriveZipWorkflow(
		{ waitUntil: vi.fn(), passThroughOnException: vi.fn() } as unknown as ExecutionContext,
		env
	);
	const event = {
		payload: eventPayload,
		timestamp: new Date('2026-12-22T00:00:00.000Z'),
		instanceId: 'job-1'
	} as WorkflowEvent<PublishDriveZipPayload>;
	return { result: workflow.run(event, step), calls, thrown };
};

beforeEach(() => {
	prepareMock.mockReset();
	verifyMock.mockReset();
	recordMock.mockReset();
	recordMock.mockResolvedValue(true);
});

describe('PublishDriveZipWorkflow step structure', () => {
	it('runs prepare-and-upload, then verify-and-bind, with the configured retries', async () => {
		prepareMock.mockResolvedValue({ status: 'uploaded' });
		verifyMock.mockResolvedValue({ status: 'published' });

		const { result, calls } = runWorkflow();

		await expect(result).resolves.toEqual({ status: 'published' });
		expect(calls.map((call) => call.name)).toEqual(['prepare and upload', 'verify and bind']);
		expect(calls[0].config).toEqual(PUBLISH_PREPARE_STEP_CONFIG);
		expect(calls[1].config).toEqual(PUBLISH_VERIFY_STEP_CONFIG);
		expect(calls[0].config?.retries).toMatchObject({ limit: 2, backoff: 'exponential' });
	});

	it('gives both steps the 30-minute limit from the spec', async () => {
		prepareMock.mockResolvedValue({ status: 'uploaded' });
		verifyMock.mockResolvedValue({ status: 'published' });

		const { result, calls } = runWorkflow();
		await result;

		expect(calls.map((call) => call.config?.timeout)).toEqual([30 * 60 * 1000, 30 * 60 * 1000]);
	});

	it('rejects an invalid payload before any step runs', async () => {
		const { result, calls } = runWorkflow({ jobId: '', simfileId: 7, userId: 'owner-1' });

		await expect(result).rejects.toThrow();
		expect(calls).toEqual([]);
		expect(prepareMock).not.toHaveBeenCalled();
	});

	it('retries only the verify step when the bind step fails, and never repeats the upload', async () => {
		prepareMock.mockResolvedValue({ status: 'uploaded' });
		verifyMock
			.mockRejectedValueOnce(new DrivePublicationFailure('DRIVE_UNAVAILABLE'))
			.mockResolvedValueOnce({ status: 'published' });

		const { result } = runWorkflow();

		await expect(result).resolves.toEqual({ status: 'published' });
		expect(prepareMock).toHaveBeenCalledTimes(1);
		expect(verifyMock).toHaveBeenCalledTimes(2);
		expect(recordMock).not.toHaveBeenCalled();
	});
});

describe('PublishDriveZipWorkflow failure recording', () => {
	it('does not retry a permanent failure, and records its code and paths once', async () => {
		prepareMock.mockRejectedValue(
			new DrivePublicationFailure('PERMISSION_REQUIRED', ['Song/chart.dtx'])
		);

		const { result } = runWorkflow();

		await expect(result).resolves.toEqual({
			status: 'failed',
			errorCode: 'PERMISSION_REQUIRED'
		});
		expect(prepareMock).toHaveBeenCalledTimes(1);
		expect(verifyMock).not.toHaveBeenCalled();
		expect(recordMock).toHaveBeenCalledTimes(1);
		expect(recordMock).toHaveBeenCalledWith(
			env,
			{ jobId: 'job-1', simfileId: 7, userId: 'owner-1' },
			{ code: 'PERMISSION_REQUIRED', paths: ['Song/chart.dtx'] }
		);
	});

	it('re-runs only the record write when its first attempt fails for a permanent failure', async () => {
		prepareMock.mockRejectedValue(
			new DrivePublicationFailure('PERMISSION_REQUIRED', ['Song/chart.dtx'])
		);
		recordMock.mockRejectedValueOnce(new Error('D1 unavailable')).mockResolvedValueOnce(true);

		const { result, calls } = runWorkflow();

		await expect(result).resolves.toEqual({
			status: 'failed',
			errorCode: 'PERMISSION_REQUIRED'
		});
		expect(prepareMock).toHaveBeenCalledTimes(1);
		expect(calls.map((call) => call.name)).toEqual(['prepare and upload', 'record failure']);
		expect(recordMock).toHaveBeenCalledTimes(2);
		for (const call of recordMock.mock.calls) {
			expect(call[2]).toEqual({ code: 'PERMISSION_REQUIRED', paths: ['Song/chart.dtx'] });
		}
	});

	it('keeps the original code and paths when the record write fails on the final attempt', async () => {
		prepareMock.mockRejectedValue(
			new DrivePublicationFailure('DRIVE_UNAVAILABLE', ['Song/chart.dtx'])
		);
		recordMock.mockRejectedValueOnce(new Error('D1 unavailable')).mockResolvedValueOnce(true);

		const { result } = runWorkflow();

		await expect(result).resolves.toEqual({ status: 'failed', errorCode: 'DRIVE_UNAVAILABLE' });
		expect(prepareMock).toHaveBeenCalledTimes(3);
		expect(recordMock).toHaveBeenCalledTimes(2);
		for (const call of recordMock.mock.calls) {
			expect(call[2]).toEqual({ code: 'DRIVE_UNAVAILABLE', paths: ['Song/chart.dtx'] });
		}
	});

	it('retries a retryable failure up to the final attempt, then records it once', async () => {
		prepareMock.mockRejectedValue(new DrivePublicationFailure('DRIVE_UNAVAILABLE'));

		const { result } = runWorkflow();

		await expect(result).resolves.toEqual({ status: 'failed', errorCode: 'DRIVE_UNAVAILABLE' });
		expect(prepareMock).toHaveBeenCalledTimes(3);
		expect(recordMock).toHaveBeenCalledTimes(1);
	});

	it('does not record a retryable failure that a later attempt recovers from', async () => {
		prepareMock
			.mockRejectedValueOnce(new DrivePublicationFailure('CONTAINER_UNAVAILABLE'))
			.mockResolvedValueOnce({ status: 'uploaded' });
		verifyMock.mockResolvedValue({ status: 'published' });

		const { result } = runWorkflow();

		await expect(result).resolves.toEqual({ status: 'published' });
		expect(prepareMock).toHaveBeenCalledTimes(2);
		expect(recordMock).not.toHaveBeenCalled();
	});

	it('stops without recording when the job no longer holds its row', async () => {
		prepareMock.mockRejectedValue(new DrivePublicationFailure('JOB_NOT_ACTIVE'));

		const { result, calls } = runWorkflow();

		await expect(result).resolves.toEqual({ status: 'stopped' });
		expect(calls.map((call) => call.name)).toEqual(['prepare and upload']);
		expect(prepareMock).toHaveBeenCalledTimes(1);
		expect(verifyMock).not.toHaveBeenCalled();
		expect(recordMock).not.toHaveBeenCalled();
	});

	it('retries an unexpected error (for example a D1 outage) and records INTERNAL_ERROR at the last attempt', async () => {
		prepareMock.mockRejectedValue(new Error('D1 unavailable'));

		const { result } = runWorkflow();

		await expect(result).resolves.toEqual({ status: 'failed', errorCode: 'INTERNAL_ERROR' });
		expect(prepareMock).toHaveBeenCalledTimes(3);
		expect(recordMock).toHaveBeenCalledTimes(1);
		expect(recordMock.mock.calls[0][2]).toEqual({ code: 'INTERNAL_ERROR', paths: [] });
	});

	it('records a permanent verify failure and does not run the step again', async () => {
		prepareMock.mockResolvedValue({ status: 'uploaded' });
		verifyMock.mockRejectedValue(new DrivePublicationFailure('ARCHIVE_NOT_PUBLIC'));

		const { result } = runWorkflow();

		await expect(result).resolves.toEqual({
			status: 'failed',
			errorCode: 'ARCHIVE_NOT_PUBLIC'
		});
		expect(verifyMock).toHaveBeenCalledTimes(1);
		expect(recordMock).toHaveBeenCalledTimes(1);
	});

	it('stores only the code of an unexpected error, never its message', async () => {
		const secret = 'ya29.id-token-value';
		prepareMock.mockRejectedValue(
			new Error(`insert into drive_publications values ('${secret}')`)
		);

		const { result, thrown } = runWorkflow();

		await expect(result).resolves.toEqual({ status: 'failed', errorCode: 'INTERNAL_ERROR' });
		// The final attempt returns its failure as data instead of throwing.
		expect(thrown.map((error) => (error as Error).message)).toEqual([
			'INTERNAL_ERROR',
			'INTERNAL_ERROR'
		]);
	});

	it('logs only the error name when an unexpected error becomes INTERNAL_ERROR', async () => {
		const secret = 'ya29.token-value';
		prepareMock.mockRejectedValue(new TypeError(`bad row ${secret}`));
		const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

		const { result } = runWorkflow();

		await expect(result).resolves.toEqual({ status: 'failed', errorCode: 'INTERNAL_ERROR' });
		expect(logged).toHaveBeenCalledWith(
			'Drive ZIP publication failed with an unclassified error',
			'TypeError'
		);
		expect(JSON.stringify(logged.mock.calls)).not.toContain(secret);
		logged.mockRestore();
	});

	it('records FAILED from its own step when a step times out', async () => {
		const { result, calls } = runWorkflow(payload, ['prepare and upload']);

		await expect(result).resolves.toEqual({ status: 'failed', errorCode: 'INTERNAL_ERROR' });
		expect(calls.map((call) => call.name)).toEqual(['prepare and upload', 'record failure']);
		expect(prepareMock).not.toHaveBeenCalled();
		expect(verifyMock).not.toHaveBeenCalled();
		expect(recordMock).toHaveBeenCalledTimes(1);
		expect(recordMock.mock.calls[0][2]).toEqual({ code: 'INTERNAL_ERROR', paths: [] });
	});

	it('stops without a result when a timed-out job no longer holds its row', async () => {
		prepareMock.mockResolvedValue({ status: 'uploaded' });
		recordMock.mockResolvedValue(false);

		const { result } = runWorkflow(payload, ['verify and bind']);

		await expect(result).resolves.toEqual({ status: 'stopped' });
		expect(recordMock).toHaveBeenCalledTimes(1);
	});
});
