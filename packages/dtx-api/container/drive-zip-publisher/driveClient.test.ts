import { describe, expect, it } from 'bun:test';
import { failureFor } from './driveClient';
import { DriveZipError, type DriveZipErrorCode } from './protocol';

const GOOGLE_MARKER = 'GOOGLE-RESPONSE-BODY-MUST-NOT-LEAK';

const googleResponse = (status: number, reason?: string): Response =>
	new Response(
		JSON.stringify({
			error: {
				code: status,
				message: GOOGLE_MARKER,
				errors: reason ? [{ reason, message: GOOGLE_MARKER }] : []
			}
		}),
		{ status, headers: { 'Content-Type': 'application/json' } }
	);

const codeOf = async (response: Response): Promise<DriveZipErrorCode> => {
	const error = await failureFor(response, ['song/main.dtx'], 'SOURCE_NOT_FOUND');
	expect(error).toBeInstanceOf(DriveZipError);
	return error.code;
};

describe('failureFor', () => {
	it('maps 401 to DRIVE_UNAUTHORIZED, which the Workflow can answer by refreshing the token', async () => {
		expect(await codeOf(new Response(null, { status: 401 }))).toBe('DRIVE_UNAUTHORIZED');
	});

	it('maps a 403 for a missing file permission or scope to DRIVE_ACCESS_DENIED', async () => {
		expect(await codeOf(googleResponse(403, 'insufficientFilePermissions'))).toBe(
			'DRIVE_ACCESS_DENIED'
		);
		expect(await codeOf(googleResponse(403, 'insufficientScopes'))).toBe('DRIVE_ACCESS_DENIED');
	});

	it('maps a 403 for an archive this app is not authorized for to DRIVE_ACCESS_DENIED', async () => {
		expect(await codeOf(googleResponse(403, 'appNotAuthorizedToFile'))).toBe(
			'DRIVE_ACCESS_DENIED'
		);
	});

	it('maps a 403 for a full Drive to DRIVE_STORAGE_QUOTA_EXCEEDED, not an authorization failure', async () => {
		expect(await codeOf(googleResponse(403, 'storageQuotaExceeded'))).toBe(
			'DRIVE_STORAGE_QUOTA_EXCEEDED'
		);
	});

	it('treats a rate limit and any other 403 as transient, with the retryable DRIVE_UNAVAILABLE', async () => {
		expect(await codeOf(googleResponse(403, 'rateLimitExceeded'))).toBe('DRIVE_UNAVAILABLE');
		expect(await codeOf(googleResponse(403, 'userRateLimitExceeded'))).toBe(
			'DRIVE_UNAVAILABLE'
		);
		expect(await codeOf(new Response('<html>403</html>', { status: 403 }))).toBe(
			'DRIVE_UNAVAILABLE'
		);
	});

	it('maps 429 and 5xx to DRIVE_UNAVAILABLE and 404 to the not-found code of the call', async () => {
		expect(await codeOf(new Response(null, { status: 429 }))).toBe('DRIVE_UNAVAILABLE');
		expect(await codeOf(new Response(null, { status: 500 }))).toBe('DRIVE_UNAVAILABLE');
		expect(await codeOf(new Response(null, { status: 503 }))).toBe('DRIVE_UNAVAILABLE');
		expect(await codeOf(new Response(null, { status: 404 }))).toBe('SOURCE_NOT_FOUND');
		expect(await codeOf(new Response(null, { status: 409 }))).toBe('DRIVE_CONFLICT');
	});

	it('never carries the Google body into the error, and keeps only the safe path', async () => {
		const error = await failureFor(
			googleResponse(403, 'rateLimitExceeded'),
			['song/main.dtx'],
			'SOURCE_NOT_FOUND'
		);

		expect(error.paths).toEqual(['song/main.dtx']);
		expect(JSON.stringify(error)).not.toContain(GOOGLE_MARKER);
		expect(error.message).not.toContain(GOOGLE_MARKER);
	});
});
