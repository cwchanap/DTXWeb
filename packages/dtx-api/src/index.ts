import { yoga } from './schema';
import { healthz } from './rest/healthz';
import { routeUpload } from './rest/upload';
import { routeSetDef } from './rest/setDef';
import { routeLocalR2 } from './rest/localR2';
import { handlePreflight, withCors } from './lib/cors';
import { createAuth } from './auth/auth';
import { ALLOWED_DRIVE_SCOPES, DRIVE_READONLY_SCOPE } from './auth/driveToken';
import type { Env } from './env';

export { BgmTranscoderContainer } from './containers/bgmTranscoder';
export { DriveZipPublisherContainer } from './containers/driveZipPublisher';
export { GenerateBgmM4aWorkflow } from './workflows/generateBgmM4a';
export { PublishDriveZipWorkflow } from './workflows/publishDriveZip';

const setDefPattern = /^\/simfiles\/([^/]+)\/set\.def$/;
// Local-only R2 passthrough. `toPublicR2Url` encodes each path segment, so the
// key is recovered by decoding each segment and rejoining with `/`.
const localR2Pattern = /^\/local-r2\/(.+)$/;

const methodNotAllowed = (allow: string) =>
	new Response('Method Not Allowed', { status: 405, headers: { Allow: allow } });

const internalError = () =>
	new Response(JSON.stringify({ error: 'Internal Server Error' }), {
		status: 500,
		headers: { 'content-type': 'application/json' }
	});

/**
 * Server-side Drive-consent gate (HPA-1191), enforced in BOTH flag states:
 * only the explicit link-social action may request Drive scopes —
 * read-only, or read-only plus drive.file — and only while the
 * isolated-environment gate is on (default off everywhere; enabled only
 * after the credential reset is verified — see runbook). Ordinary
 * sign-in/social stays identity-only in both states, and broader Drive
 * scopes are never allowed through this surface. Identity-only
 * link/sign-in is unaffected.
 */
const DRIVE_CONSENT_PATHS = new Set(['/api/auth/link-social', '/api/auth/sign-in/social']);

const forbidden = (error: string) =>
	new Response(JSON.stringify({ error }), {
		status: 403,
		headers: { 'content-type': 'application/json' }
	});

const driveConsentGateResponse = async (request: Request, env: Env): Promise<Response | null> => {
	const { pathname } = new URL(request.url);
	if (request.method !== 'POST' || !DRIVE_CONSENT_PATHS.has(pathname)) return null;
	let body: { scopes?: unknown; additionalParams?: unknown; idToken?: unknown };
	try {
		body = (await request.clone().json()) as typeof body;
	} catch {
		return null;
	}
	if (!body || typeof body !== 'object') return null;
	// Pinned BA spreads caller additionalParams after the provider's
	// include_granted_scopes default, so a client could re-enable folding
	// prior (possibly broader) grants into an identity-only or read-only
	// flow. The provider sets includeGrantedScopes:false; reject overrides
	// here regardless of the requested scopes. Never echo supplied values.
	const additionalParams = body.additionalParams;
	if (
		additionalParams &&
		typeof additionalParams === 'object' &&
		!Array.isArray(additionalParams)
	) {
		for (const [key, value] of Object.entries(additionalParams)) {
			if (
				key.toLowerCase() === 'include_granted_scopes' &&
				(value === true ||
					(typeof value === 'string' && /^(true|1|yes)$/i.test(value.trim())))
			) {
				return forbidden('Including previously granted scopes is not allowed.');
			}
		}
	}
	// BA's direct idToken branch persists caller-supplied access/refresh
	// tokens without updating the stored scope, so scope metadata could
	// attest to a grant those tokens do not carry. Supported flows are
	// browser authorization-code redirect and desktop device auth; no
	// caller uses direct tokens. Reject supplied credentials on both
	// paths (never echo/log them).
	const idToken = body.idToken;
	if (idToken && typeof idToken === 'object' && !Array.isArray(idToken)) {
		const candidate = idToken as { accessToken?: unknown; refreshToken?: unknown };
		if ('accessToken' in candidate || 'refreshToken' in candidate) {
			return forbidden('Direct ID-token credential linking is not allowed.');
		}
	}
	const { scopes } = body;
	if (!Array.isArray(scopes)) return null;
	// Callers can smuggle scopes as one space-joined string
	// ("openid https://www.googleapis.com/auth/drive.readonly") which BA
	// joins verbatim into the authorization scope — normalize first.
	const driveTokens = scopes.flatMap((scope) =>
		typeof scope === 'string'
			? scope
					.split(/[\s,]+/)
					.filter((token) => token.startsWith('https://www.googleapis.com/auth/drive'))
			: []
	);
	if (driveTokens.length === 0) return null;
	const enabled = env.DRIVE_BACKUP_CONSENT_ENABLED === 'true';
	const isExplicitLink = pathname === '/api/auth/link-social';
	const allowed =
		enabled &&
		isExplicitLink &&
		driveTokens.includes(DRIVE_READONLY_SCOPE) &&
		driveTokens.every((token) => ALLOWED_DRIVE_SCOPES.has(token));
	if (allowed) return null;
	return forbidden(
		enabled
			? 'Only explicit linking may request Drive access: read-only, optionally with drive.file.'
			: 'Drive backup access is not enabled in this environment.'
	);
};

const safeRoute = async (fn: () => Promise<Response>, path: string): Promise<Response> => {
	try {
		return await fn();
	} catch (err) {
		console.error(`Unhandled error in route handler [${path}]:`, err);
		return internalError();
	}
};

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const preflight = handlePreflight(request, env);
		if (preflight) return preflight;

		const url = new URL(request.url);

		if (url.pathname.startsWith('/api/auth/') && ['GET', 'POST'].includes(request.method)) {
			const gated = await driveConsentGateResponse(request, env);
			if (gated) return withCors(gated, request, env);
			const response = await createAuth(env).handler(request);
			return withCors(response, request, env);
		}

		if (url.pathname === '/healthz') {
			return request.method === 'GET'
				? withCors(healthz(request, env), request, env)
				: withCors(methodNotAllowed('GET'), request, env);
		}

		if (url.pathname === '/graphql') {
			// Responses are owner-scoped, and one mutation returns a Drive
			// access token: nothing here may be cached.
			const response = await yoga.fetch(request, { env, ctx });
			const uncached = new Response(response.body, response);
			uncached.headers.set('Cache-Control', 'no-store');
			return withCors(uncached, request, env);
		}

		if (url.pathname === '/upload') {
			if (request.method !== 'POST') return withCors(methodNotAllowed('POST'), request, env);
			return withCors(
				await safeRoute(() => routeUpload(request, env, ctx), url.pathname),
				request,
				env
			);
		}

		const setDefMatch = setDefPattern.exec(url.pathname);
		if (setDefMatch) {
			if (request.method !== 'GET') return withCors(methodNotAllowed('GET'), request, env);
			return withCors(
				await safeRoute(() => routeSetDef(env, setDefMatch[1]), url.pathname),
				request,
				env
			);
		}

		// Local-only R2 passthrough: serves seeded/local-only chart objects so
		// PUBLIC_SIMFILE_BUCKET_URL resolves to the local Miniflare bucket.
		// Never registered in production or pre-production.
		if (env.RATE_LIMIT_ENV === 'local') {
			const localR2Match = localR2Pattern.exec(url.pathname);
			if (localR2Match) {
				if (request.method !== 'GET')
					return withCors(methodNotAllowed('GET'), request, env);
				// Malformed percent-encoding (e.g. `/local-r2/%`) makes
				// `decodeURIComponent` throw `URIError` before `safeRoute` can
				// catch it; treat an undecodable key as a missing object.
				let key: string;
				try {
					key = localR2Match[1]
						.split('/')
						.map((segment) => decodeURIComponent(segment))
						.join('/');
				} catch {
					return withCors(new Response('Not Found', { status: 404 }), request, env);
				}
				return withCors(
					await safeRoute(() => routeLocalR2(env, key), url.pathname),
					request,
					env
				);
			}
		}

		return withCors(new Response('Not Found', { status: 404 }), request, env);
	}
} satisfies ExportedHandler<Env>;
