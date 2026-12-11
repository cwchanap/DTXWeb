import { probeDriveGrant, runWithDriveToken, type DriveOpResult } from '../auth/driveToken';
import { resolveAuthSession } from '../auth/session';
import {
	listAllDriveChildFolders,
	readDriveFileText,
	type DriveFileSummary
} from '../services/driveBackup';
import type { Env } from '../env';

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' }
	});

const MAX_PROBE_PAGES = 20;
const MAX_READ_CHARS = 8192;

const parseMaxPages = (raw: string | null): number => {
	const parsed = Number.parseInt(raw ?? '', 10);
	if (!Number.isFinite(parsed) || parsed < 1) return 5;
	return Math.min(parsed, MAX_PROBE_PAGES);
};

/**
 * Narrow owner-only Task 0 gate probe (Task 1 reuses the trusted token
 * path and removes/replaces this debug route). Session-derived owner
 * only; responses are sanitized (no token material ever).
 *
 * - No operation params: grant status booleans (`probeDriveGrant`).
 * - `?listFolderId=<id>&maxPages=<n>`: bounded child-folder listing via
 *   `listAllDriveChildFolders` (cap clamped; page-cap overflow surfaces
 *   as `unavailable`, never partial-ok).
 * - `?readFileId=<id>`: small file-text read (`alt=media`, truncated).
 *
 * Operation results: `ok` | `setup-required` | `reconnect-required` |
 * `unavailable`, using the same live-validation + single-refresh-retry
 * classification as the status probe.
 */
export const routeDriveBackupProbe = async (request: Request, env: Env): Promise<Response> => {
	const session = await resolveAuthSession(request, env);
	if (!session) return json({ error: 'Unauthorized' }, 401);

	const params = new URL(request.url).searchParams;
	const accountId = params.get('accountId') ?? undefined;
	const listFolderId = params.get('listFolderId');
	const readFileId = params.get('readFileId');
	if (listFolderId && readFileId) {
		return json({ error: 'Specify only one of listFolderId or readFileId.' }, 400);
	}

	if (listFolderId) {
		const maxPages = parseMaxPages(params.get('maxPages'));
		const run = await runWithDriveToken(
			env,
			session.user.id,
			accountId,
			{},
			async (token): Promise<DriveOpResult<DriveFileSummary[]>> => {
				const listed = await listAllDriveChildFolders(token, listFolderId, fetch, maxPages);
				return listed.kind === 'ok'
					? { kind: 'ok', value: listed.files }
					: { kind: listed.kind };
			}
		);
		if (run.kind === 'ok') {
			const files: DriveFileSummary[] = run.value;
			return json({
				operation: 'list',
				result: 'ok',
				complete: true,
				files: files.map(({ id, name, mimeType, trashed }) => ({
					id,
					name,
					mimeType,
					trashed
				}))
			});
		}
		return json({
			operation: 'list',
			result: run.kind === 'setup-required' ? 'setup-required' : run.kind
		});
	}

	if (readFileId) {
		const run = await runWithDriveToken(
			env,
			session.user.id,
			accountId,
			{},
			async (token): Promise<DriveOpResult<string>> => {
				const read = await readDriveFileText(token, readFileId, fetch);
				return read.kind === 'ok' ? { kind: 'ok', value: read.text } : { kind: read.kind };
			}
		);
		if (run.kind === 'ok') {
			return json({
				operation: 'read',
				result: 'ok',
				text: run.value.slice(0, MAX_READ_CHARS),
				truncated: run.value.length > MAX_READ_CHARS
			});
		}
		return json({ operation: 'read', result: run.kind });
	}

	const probe = await probeDriveGrant(env, session.user.id, accountId);
	return json(probe);
};
