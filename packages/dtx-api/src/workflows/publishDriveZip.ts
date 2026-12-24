import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { z } from 'zod';
import type { Env } from '../env';
import { createDriveZipContainerClient } from '../containers/driveZipPublisher';
import { driveFetchFor } from '../services/driveOrigin';
import {
	DRIVE_PUBLICATION_ATTEMPT_MS,
	DrivePublicationFailure,
	prepareAndUpload,
	recordDrivePublicationFailure,
	verifyAndBind,
	type DrivePublicationDeps,
	type DrivePublicationErrorCode,
	type DrivePublicationJobRef,
	type PublishDriveZipPayload
} from '../services/drivePublication';

/** Retries of each step. The final attempt is `limit + 1`. */
const PUBLISH_STEP_RETRY_LIMIT = 2;
const PUBLISH_STEP_FINAL_ATTEMPT = PUBLISH_STEP_RETRY_LIMIT + 1;
const PUBLISH_STEP_RETRY_DELAY_MS = 30 * 1000;
const PUBLISH_STEP_BACKOFF = 'exponential' as const;

/**
 * The prepare step's timeout exceeds its absolute container deadline (25 min), so the
 * deadline ends the attempt first and its failure is recorded.
 */
export const PUBLISH_PREPARE_STEP_TIMEOUT_MS = DRIVE_PUBLICATION_ATTEMPT_MS + 5 * 60 * 1000;
/** Every step has a 30-minute limit. */
export const PUBLISH_VERIFY_STEP_TIMEOUT_MS = 30 * 60 * 1000;

const retries = {
	limit: PUBLISH_STEP_RETRY_LIMIT,
	delay: PUBLISH_STEP_RETRY_DELAY_MS,
	backoff: PUBLISH_STEP_BACKOFF
} as const;

export const PUBLISH_PREPARE_STEP_CONFIG = {
	retries,
	timeout: PUBLISH_PREPARE_STEP_TIMEOUT_MS
} as const;

export const PUBLISH_VERIFY_STEP_CONFIG = {
	retries,
	timeout: PUBLISH_VERIFY_STEP_TIMEOUT_MS
} as const;

/** The record of a job's failure. Only this write is retried, never the step that failed. */
export const PUBLISH_RECORD_STEP_CONFIG = { retries } as const;

/** Workflow input: the job identity and nothing else. Tokens and file lists never enter the payload. */
export const publishDriveZipPayloadSchema = z.object({
	jobId: z.string().min(1),
	simfileId: z.number().int().nonnegative(),
	userId: z.string().min(1)
});

/**
 * The code for a job that no longer holds its row. A step returns a stopped outcome for it,
 * so nothing is recorded.
 */
const JOB_NOT_ACTIVE = 'JOB_NOT_ACTIVE';

export type PublishDriveZipResult =
	| { status: 'published' }
	| { status: 'failed'; errorCode: DrivePublicationErrorCode | 'INTERNAL_ERROR' }
	/** The row belongs to another job or is gone. Nothing was recorded. */
	| { status: 'stopped' };

/**
 * Records a job failure. A D1 error message includes its bound parameters, which can hold
 * credentials, so a failed write is rethrown as its code only.
 */
const recordFailure = async (
	env: Env,
	ref: DrivePublicationJobRef,
	code: DrivePublicationErrorCode,
	paths: readonly string[] = []
): Promise<boolean> => {
	try {
		return await recordDrivePublicationFailure(env, ref, { code, paths });
	} catch {
		throw new Error(code);
	}
};

/**
 * A job failure a step returns as data instead of throwing. `run` records it in a step of its
 * own, so a failed write is retried without repeating the work. Plain data is what the
 * Workflow stores as the step's result.
 */
type JobFailureOutcome = { failure: { code: DrivePublicationErrorCode; paths: string[] } };

/** A job that no longer holds its row, returned as data like a failure. Nothing is recorded. */
type JobStoppedOutcome = { stopped: true };

/** Where the two steps ended: published, a job that no longer holds its row, or a failure to record. */
type StepsOutcome =
	| { kind: 'published' }
	| { kind: 'stopped' }
	| { kind: 'failed'; failure: JobFailureOutcome['failure'] };

/**
 * Runs one step body. A permanent failure, or any failure on the final attempt, is returned
 * as a JobFailureOutcome for `run` to record. A job that no longer holds its row is returned
 * as a JobStoppedOutcome. A retryable or unclassified failure before the final attempt is
 * rethrown so the step retries. The Workflow stores each thrown error's message, so only the
 * code is thrown. Both outcomes are returned as data, because an error thrown inside a step
 * reaches `run` as a plain Error, not as its class.
 */
const guardStep = async <T>(
	attempt: number,
	body: () => Promise<T>
): Promise<T | JobFailureOutcome | JobStoppedOutcome> => {
	try {
		return await body();
	} catch (error) {
		if (error instanceof DrivePublicationFailure && error.code === JOB_NOT_ACTIVE) {
			return { stopped: true };
		}
		const failureCode: DrivePublicationErrorCode =
			error instanceof DrivePublicationFailure ? error.code : 'INTERNAL_ERROR';
		// An unclassified error (a D1 or network failure) may clear on a later attempt, so it is
		// retried like a transient code and recorded only on the last one.
		const retryable = error instanceof DrivePublicationFailure ? error.retryable : true;
		if (retryable && attempt < PUBLISH_STEP_FINAL_ATTEMPT) throw new Error(failureCode);
		// Only the error name is logged: a message, token or response body must never reach the logs.
		if (!(error instanceof DrivePublicationFailure)) {
			console.error(
				'Drive ZIP publication failed with an unclassified error',
				error instanceof Error ? error.name : ''
			);
		}
		return {
			failure: {
				code: failureCode,
				paths: error instanceof DrivePublicationFailure ? [...error.paths] : []
			}
		};
	}
};

/** Dependencies of one run: the container for this song, the Drive fetch, and the clock. */
const dependenciesFor = (env: Env, simfileId: number): DrivePublicationDeps => {
	if (!env.DRIVE_ZIP_PUBLISHER) {
		throw new DrivePublicationFailure('CONTAINER_UNAVAILABLE');
	}
	return {
		env,
		fetchImpl: driveFetchFor(env),
		container: createDriveZipContainerClient(env.DRIVE_ZIP_PUBLISHER, simfileId),
		now: () => Date.now(),
		newAttemptId: () => crypto.randomUUID()
	};
};

/**
 * Publishes a song's archive: prepare and upload, then verify and bind. Each step is
 * durable, and the container's work directory is removed in the prepare step's
 * `finally`. A lost Workflow instance is marked JOB_LOST by the API reconciliation.
 */
export class PublishDriveZipWorkflow extends WorkflowEntrypoint<Env, PublishDriveZipPayload> {
	async run(
		event: WorkflowEvent<PublishDriveZipPayload>,
		step: WorkflowStep
	): Promise<PublishDriveZipResult> {
		const payload = publishDriveZipPayloadSchema.parse(event.payload);
		const ref: DrivePublicationJobRef = {
			jobId: payload.jobId,
			simfileId: payload.simfileId,
			userId: payload.userId
		};
		const outcome = await this.runSteps(step, ref);
		if (outcome.kind === 'published') return { status: 'published' };
		if (outcome.kind === 'stopped') return { status: 'stopped' };
		// Every recorded failure goes through this one step, so only the write is retried.
		const { code, paths } = outcome.failure;
		const recorded = await step.do('record failure', PUBLISH_RECORD_STEP_CONFIG, () =>
			recordFailure(this.env, ref, code, paths)
		);
		return recorded ? { status: 'failed', errorCode: code } : { status: 'stopped' };
	}

	/**
	 * Runs the two steps. A step that returns a failure ends the run with it, and a step that
	 * returns a stopped outcome ends it without a record. A step that throws (timed out, or out
	 * of retries) is an INTERNAL_ERROR. Nothing is recorded here.
	 */
	private async runSteps(step: WorkflowStep, ref: DrivePublicationJobRef): Promise<StepsOutcome> {
		try {
			const prepared = await step.do(
				'prepare and upload',
				PUBLISH_PREPARE_STEP_CONFIG,
				async (ctx) =>
					guardStep(ctx.attempt, () =>
						prepareAndUpload(dependenciesFor(this.env, ref.simfileId), ref)
					)
			);
			if ('stopped' in prepared) return { kind: 'stopped' };
			if ('failure' in prepared) return { kind: 'failed', failure: prepared.failure };
			const verified = await step.do(
				'verify and bind',
				PUBLISH_VERIFY_STEP_CONFIG,
				async (ctx) =>
					guardStep(ctx.attempt, () =>
						verifyAndBind(dependenciesFor(this.env, ref.simfileId), ref)
					)
			);
			if ('stopped' in verified) return { kind: 'stopped' };
			if ('failure' in verified) return { kind: 'failed', failure: verified.failure };
			return { kind: 'published' };
		} catch {
			// A step that timed out, or whose retries ran out, never reached its own record.
			return { kind: 'failed', failure: { code: 'INTERNAL_ERROR', paths: [] } };
		}
	}
}
