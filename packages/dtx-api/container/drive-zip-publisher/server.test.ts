import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type FakeDrive, seedFakeDriveFile, startFakeDrive } from './fakeDrive';
import type { DriveZipFile, DriveZipPackageResponse } from './protocol';

const TOKEN = 'test-token';
// Bun's default idle timeout is 10 seconds and it checks every 4 seconds, so a stall of 16
// seconds always outlasts an idle check. The caller receives no bytes until the archive is
// complete, so the request is idle for this whole stall.
const DRIVE_STALL_MS = 16_000;

let drive: FakeDrive;
let server: Bun.Subprocess;
let serverUrl: string;
let workRoot: string;

const freePort = (): number => {
	const probe = Bun.serve({ port: 0, fetch: () => new Response('') });
	const port = probe.port;
	probe.stop(true);
	if (port === undefined) throw new Error('probe server reported no port');
	return port;
};

const waitForReady = async (): Promise<void> => {
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		try {
			// GET is refused with 405: the route exists and the server is listening.
			const response = await fetch(`${serverUrl}/package`);
			if (response.status === 405) return;
		} catch {
			// Not listening yet.
		}
		await Bun.sleep(100);
	}
	throw new Error(`server at ${serverUrl} did not become ready`);
};

beforeAll(async () => {
	drive = startFakeDrive({ token: TOKEN });
	workRoot = await mkdtemp(join(tmpdir(), 'drive-zip-server-'));
	serverUrl = `http://127.0.0.1:${freePort()}`;
	server = Bun.spawn([process.execPath, 'server.ts'], {
		cwd: import.meta.dir,
		env: {
			...process.env,
			PORT: new URL(serverUrl).port,
			DRIVE_API_ORIGIN: drive.origin,
			DRIVE_ZIP_WORK_ROOT: workRoot
		},
		stdout: 'ignore',
		stderr: 'inherit'
	});
	await waitForReady();
});

afterAll(async () => {
	server.kill();
	await server.exited;
	drive.stop();
	await rm(workRoot, { recursive: true, force: true });
});

describe('server entry point', () => {
	it('keeps a package request open while Drive stalls longer than the default idle timeout', async () => {
		const bytes = new TextEncoder().encode('#TITLE: stalled\n');
		seedFakeDriveFile(drive, { id: 'stalled-file', bytes });
		drive.delays.downloadMs = DRIVE_STALL_MS;
		const file: DriveZipFile = {
			driveFileId: 'stalled-file',
			path: 'stalled.dtx',
			size: bytes.byteLength,
			md5: createHash('md5').update(bytes).digest('hex'),
			version: 'v1'
		};

		const response = await fetch(`${serverUrl}/package`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				attemptId: 'stall-attempt',
				deadlineAt: Date.now() + 60_000,
				accessToken: TOKEN,
				files: [file]
			})
		});

		expect(response.status).toBe(200);
		const body = (await response.json()) as DriveZipPackageResponse;
		expect(body.archiveSize).toBeGreaterThan(0);
	}, 40_000);

	it('keeps a cleanup request open while it waits in the queue behind a stalled package', async () => {
		const bytes = new TextEncoder().encode('#TITLE: queued\n');
		seedFakeDriveFile(drive, { id: 'queued-file', bytes });
		drive.delays.downloadMs = DRIVE_STALL_MS;
		const file: DriveZipFile = {
			driveFileId: 'queued-file',
			path: 'queued.dtx',
			size: bytes.byteLength,
			md5: createHash('md5').update(bytes).digest('hex'),
			version: 'v1'
		};

		const packaging = fetch(`${serverUrl}/package`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				attemptId: 'queued-attempt',
				deadlineAt: Date.now() + 60_000,
				accessToken: TOKEN,
				files: [file]
			})
		});
		await Bun.sleep(500);

		// Cleanup does no I/O while it waits for the lock, so it is idle for the whole stall.
		const cleanup = await fetch(`${serverUrl}/cleanup`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ attemptId: 'queued-attempt' })
		});

		expect(cleanup.status).toBe(204);
		expect((await packaging).status).toBe(200);
	}, 40_000);
});
