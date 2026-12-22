/**
 * HTTP smoke checks for the publisher server. smoke.sh starts the server (from a built
 * image, or with bun) with DRIVE_API_ORIGIN pointing at the fixture this script runs.
 * Only the HTTP surface is covered here; the logic is covered by the unit tests.
 */
import { createHash } from 'node:crypto';
import JSZip from 'jszip';
import { type FakeDrive, seedFakeDriveFile, startFakeDrive } from './fakeDrive';
import { DRIVE_ZIP_MAX_FILES, type DriveZipErrorBody, type DriveZipFile } from './protocol';

const requireEnv = (name: string): string => {
	const value = process.env[name];
	if (!value) {
		throw new Error(`${name} is required`);
	}
	return value;
};

const SERVER_URL = requireEnv('SMOKE_SERVER_URL');
const FIXTURE_HOST = requireEnv('SMOKE_FIXTURE_HOST');
const FIXTURE_PORT = Number(requireEnv('SMOKE_FIXTURE_PORT'));
const FIXTURE_ORIGIN = requireEnv('SMOKE_DRIVE_ORIGIN');
const TOKEN = 'smoke-token';
const FOLDER_ID = 'smoke-folder-0001';
const encoder = new TextEncoder();

const md5Of = (bytes: Uint8Array): string => createHash('md5').update(bytes).digest('hex');

const expect = (condition: boolean, message: string): void => {
	if (!condition) {
		throw new Error(message);
	}
};

const post = (path: string, body: unknown): Promise<Response> =>
	fetch(`${SERVER_URL}${path}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: typeof body === 'string' ? body : JSON.stringify(body)
	});

const expectError = async (response: Response, status: number, code: string, paths?: string[]) => {
	const text = await response.text();
	expect(response.status === status, `expected HTTP ${status}, got ${response.status}: ${text}`);
	const body = JSON.parse(text) as DriveZipErrorBody;
	expect(body.code === code, `expected ${code}, got ${body.code}`);
	if (paths) {
		expect(
			JSON.stringify(body.paths) === JSON.stringify(paths),
			`unexpected paths ${body.paths}`
		);
	}
	expect(!text.includes(TOKEN), 'the error body echoed the access token');
};

const seed = (drive: FakeDrive, id: string, path: string, text: string): DriveZipFile => {
	const bytes = encoder.encode(text);
	seedFakeDriveFile(drive, { id, bytes });
	return { driveFileId: id, path, size: bytes.byteLength, md5: md5Of(bytes), version: 'v1' };
};

const packageBody = (
	attemptId: string,
	files: DriveZipFile[],
	deadlineAt = Date.now() + 120_000
) => ({
	attemptId,
	deadlineAt,
	accessToken: TOKEN,
	files
});

const waitForServer = async (): Promise<void> => {
	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline) {
		try {
			// GET is refused with 405: the route exists and the server is listening.
			const response = await fetch(`${SERVER_URL}/package`);
			if (response.status === 405) {
				return;
			}
		} catch {
			// Not listening yet.
		}
		await Bun.sleep(200);
	}
	throw new Error(`server at ${SERVER_URL} did not become ready`);
};

const drive = startFakeDrive({
	token: TOKEN,
	hostname: FIXTURE_HOST,
	port: FIXTURE_PORT,
	origin: FIXTURE_ORIGIN
});

let failed = false;
const check = async (name: string, run: () => Promise<void>) => {
	try {
		await run();
		console.log(`ok - ${name}`);
	} catch (error) {
		failed = true;
		console.error(
			`not ok - ${name}: ${error instanceof Error ? error.message : String(error)}`
		);
	}
};

try {
	await waitForServer();

	await check('answers 400 to a body without a file list', async () => {
		await expectError(
			await post('/package', { attemptId: 'smoke-bad-0001' }),
			400,
			'INVALID_REQUEST'
		);
	});

	await check('packages nested and Japanese entries and creates them on Drive', async () => {
		const files = [
			seed(drive, 'smoke-chart-0001', 'main.dtx', '#TITLE smoke\n'),
			seed(drive, 'smoke-chart-0002', '譜面/曲 その2.dtx', '#TITLE 曲\n'),
			seed(drive, 'smoke-sound-0001', 'サウンド/bass.wav', 'wave-bytes')
		];
		const packaged = await post('/package', packageBody('smoke-attempt-01', files));
		expect(packaged.status === 200, `package returned HTTP ${packaged.status}`);
		const digest = (await packaged.json()) as { archiveMd5: string; archiveSize: number };

		const created = await post('/upload', {
			attemptId: 'smoke-attempt-01',
			deadlineAt: Date.now() + 120_000,
			accessToken: TOKEN,
			fileId: 'smoke-archive-0001',
			archiveMd5: digest.archiveMd5,
			archiveSize: digest.archiveSize,
			operation: 'create',
			archiveName: 'smoke 曲.zip',
			destinationFolderId: FOLDER_ID
		});
		expect(created.status === 200, `upload returned HTTP ${created.status}`);

		const stored = drive.files.get('smoke-archive-0001');
		expect(stored !== undefined, 'Drive did not store the archive');
		expect(
			md5Of(stored?.bytes ?? new Uint8Array()) === digest.archiveMd5,
			'stored MD5 differs'
		);
		const zip = await JSZip.loadAsync(stored?.bytes ?? new Uint8Array());
		expect(
			(await zip.file('譜面/曲 その2.dtx')?.async('string')) === '#TITLE 曲\n',
			'Japanese entry content differs'
		);
	});

	await check('reports a source MD5 mismatch with the failing path', async () => {
		const good = seed(drive, 'smoke-good-0001', 'good.dtx', 'good');
		const damaged = {
			...seed(drive, 'smoke-damaged-01', 'damaged.dtx', 'bad'),
			md5: 'e'.repeat(32)
		};
		await expectError(
			await post('/package', packageBody('smoke-attempt-02', [good, damaged])),
			422,
			'SOURCE_MD5_MISMATCH',
			['damaged.dtx']
		);
	});

	await check('refuses more than 2,000 files before calling Drive', async () => {
		const requestsBefore = drive.requests.length;
		const files = Array.from({ length: DRIVE_ZIP_MAX_FILES + 1 }, (_, index) => ({
			driveFileId: `smoke-many-${index}`,
			path: `chart-${index}.dtx`,
			size: 1,
			md5: 'f'.repeat(32),
			version: 'v1'
		}));
		await expectError(
			await post('/package', packageBody('smoke-attempt-03', files)),
			422,
			'TOO_MANY_FILES'
		);
		expect(drive.requests.length === requestsBefore, 'Drive was called for a refused request');
	});

	await check('refuses a request whose deadline has passed', async () => {
		const file = seed(drive, 'smoke-late-00001', 'late.dtx', 'late');
		await expectError(
			await post('/package', packageBody('smoke-attempt-04', [file], Date.now() - 1)),
			408,
			'DEADLINE_EXCEEDED'
		);
	});

	await check('replaces a bound archive in place', async () => {
		const file = seed(drive, 'smoke-update-0001', 'update.dtx', 'update me');
		const packaged = (await (
			await post('/package', packageBody('smoke-attempt-05', [file]))
		).json()) as { archiveMd5: string; archiveSize: number };
		const updated = await post('/upload', {
			attemptId: 'smoke-attempt-05',
			deadlineAt: Date.now() + 120_000,
			accessToken: TOKEN,
			fileId: 'smoke-archive-0001',
			archiveMd5: packaged.archiveMd5,
			archiveSize: packaged.archiveSize,
			operation: 'update'
		});
		expect(updated.status === 200, `update returned HTTP ${updated.status}`);
		expect(
			md5Of(drive.files.get('smoke-archive-0001')?.bytes ?? new Uint8Array()) ===
				packaged.archiveMd5,
			'updated MD5 differs'
		);
	});

	await check(
		'removes an attempt on cleanup, after which its upload finds no archive',
		async () => {
			const cleaned = await post('/cleanup', { attemptId: 'smoke-attempt-05' });
			expect(cleaned.status === 204, `cleanup returned HTTP ${cleaned.status}`);
			await expectError(
				await post('/upload', {
					attemptId: 'smoke-attempt-05',
					deadlineAt: Date.now() + 120_000,
					accessToken: TOKEN,
					fileId: 'smoke-archive-0001',
					archiveMd5: 'a'.repeat(32),
					archiveSize: 22,
					operation: 'update'
				}),
				404,
				'ARCHIVE_NOT_FOUND'
			);
		}
	);
} finally {
	drive.stop();
}

process.exit(failed ? 1 : 0);
