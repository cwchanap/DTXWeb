import { describe, expect, it } from 'vitest';
import type { DriveFetch } from './driveBackup';
import { driveFetchFor } from './driveOrigin';

const DRIVE_URL = 'https://www.googleapis.com/drive/v3/files/abc?fields=id,name';
const UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FIXTURE_ORIGIN = 'http://172.17.0.1:18081';
const LOCAL_OVERRIDE = {
	RATE_LIMIT_ENV: 'local' as const,
	DRIVE_ZIP_PUBLISHER_DRIVE_ORIGIN: FIXTURE_ORIGIN
};

const recordingFetch = () => {
	const calls: string[] = [];
	const fetchImpl: DriveFetch = async (input) => {
		calls.push(input);
		return new Response(null, { status: 200 });
	};
	return { calls, fetchImpl };
};

describe('driveFetchFor', () => {
	it('keeps every Drive and token call on Google when the override is unset', async () => {
		const { calls, fetchImpl } = recordingFetch();
		const drive = driveFetchFor({ RATE_LIMIT_ENV: 'local' }, fetchImpl);

		await drive(DRIVE_URL);
		await drive(UPLOAD_URL);
		await drive(TOKEN_URL);

		expect(calls).toEqual([DRIVE_URL, UPLOAD_URL, TOKEN_URL]);
	});

	it('sends Drive API and token calls to the override origin and keeps path and query', async () => {
		const { calls, fetchImpl } = recordingFetch();
		const drive = driveFetchFor(LOCAL_OVERRIDE, fetchImpl);

		await drive(DRIVE_URL);
		await drive(UPLOAD_URL);
		await drive(TOKEN_URL);

		expect(calls).toEqual([
			`${FIXTURE_ORIGIN}/drive/v3/files/abc?fields=id,name`,
			`${FIXTURE_ORIGIN}/upload/drive/v3/files?uploadType=resumable`,
			`${FIXTURE_ORIGIN}/token`
		]);
	});

	it('leaves other hosts untouched even when the override is set', async () => {
		const { calls, fetchImpl } = recordingFetch();
		const drive = driveFetchFor(LOCAL_OVERRIDE, fetchImpl);

		await drive('https://drive.google.com/uc?id=abc');

		expect(calls).toEqual(['https://drive.google.com/uc?id=abc']);
	});

	it.each(['prod', 'pre-prod'] as const)(
		'ignores the override outside local configuration (RATE_LIMIT_ENV %s)',
		async (rateLimitEnv) => {
			const { calls, fetchImpl } = recordingFetch();
			const drive = driveFetchFor(
				{ RATE_LIMIT_ENV: rateLimitEnv, DRIVE_ZIP_PUBLISHER_DRIVE_ORIGIN: FIXTURE_ORIGIN },
				fetchImpl
			);

			await drive(DRIVE_URL);
			await drive(UPLOAD_URL);
			await drive(TOKEN_URL);

			expect(calls).toEqual([DRIVE_URL, UPLOAD_URL, TOKEN_URL]);
		}
	);

	it('passes the request init through unchanged', async () => {
		const seen: Array<RequestInit | undefined> = [];
		const fetchImpl: DriveFetch = async (_input, init) => {
			seen.push(init);
			return new Response(null, { status: 200 });
		};
		const init = { headers: { Authorization: 'Bearer t' } };
		const drive = driveFetchFor(LOCAL_OVERRIDE, fetchImpl);

		await drive(DRIVE_URL, init);

		expect(seen).toEqual([init]);
	});
});
