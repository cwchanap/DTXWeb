import type { Env } from '../env';
import type { DriveFetch } from './driveBackup';

/** Google's Drive API origin. Drive metadata, listing, media and upload calls use it. */
export const GOOGLE_DRIVE_API_ORIGIN = 'https://www.googleapis.com';
/** Google's OAuth host. A Drive grant is refreshed at its token endpoint. */
export const GOOGLE_OAUTH_ORIGIN = 'https://oauth2.googleapis.com';

/**
 * The Drive origin override in DRIVE_ZIP_PUBLISHER_DRIVE_ORIGIN, honoured only when the
 * environment is local (RATE_LIMIT_ENV 'local'). wrangler.jsonc sets keep_vars, so a
 * dashboard-set var survives deploys; outside local configuration the override is ignored and
 * tokens can only reach Google. Only the derived local and E2E configuration sets it.
 */
export const driveOriginOverride = (
	env: Pick<Env, 'RATE_LIMIT_ENV' | 'DRIVE_ZIP_PUBLISHER_DRIVE_ORIGIN'>
): string | undefined => {
	if (env.RATE_LIMIT_ENV !== 'local') return undefined;
	return env.DRIVE_ZIP_PUBLISHER_DRIVE_ORIGIN || undefined;
};

/**
 * Wraps a Drive fetch so that Google's Drive API and OAuth token calls go to the override
 * origin (see driveOriginOverride). Without an override the wrapper changes nothing.
 */
export const driveFetchFor = (
	env: Pick<Env, 'RATE_LIMIT_ENV' | 'DRIVE_ZIP_PUBLISHER_DRIVE_ORIGIN'>,
	fetchImpl: DriveFetch = (input, init) => fetch(input, init)
): DriveFetch => {
	const override = driveOriginOverride(env);
	if (!override) return fetchImpl;
	const target = new URL(override).origin;
	return (input, init) => {
		const url = new URL(input);
		if (url.origin !== GOOGLE_DRIVE_API_ORIGIN && url.origin !== GOOGLE_OAUTH_ORIGIN) {
			return fetchImpl(input, init);
		}
		return fetchImpl(`${target}${url.pathname}${url.search}`, init);
	};
};
