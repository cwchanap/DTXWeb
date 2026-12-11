import { probeDriveGrant } from '../auth/driveToken';
import { resolveAuthSession } from '../auth/session';
import type { Env } from '../env';

/**
 * Narrow owner-only Task 0 probe (removed once Task 1 driveBackupStatus
 * reuses the same helper). The account id, when supplied, must belong to the
 * session user; the response carries sanitized booleans/status only.
 */
export const routeDriveBackupProbe = async (request: Request, env: Env): Promise<Response> => {
	const session = await resolveAuthSession(request, env);
	if (!session) {
		return new Response(JSON.stringify({ error: 'Unauthorized' }), {
			status: 401,
			headers: { 'content-type': 'application/json' }
		});
	}
	const accountId = new URL(request.url).searchParams.get('accountId') ?? undefined;
	const probe = await probeDriveGrant(env, session.user.id, accountId);
	return new Response(JSON.stringify(probe), {
		status: 200,
		headers: { 'content-type': 'application/json' }
	});
};
