import type { BetterAuthOptions } from 'better-auth';
import { bearer } from 'better-auth/plugins/bearer';
import { deviceAuthorization, type TimeString } from 'better-auth/plugins/device-authorization';

export type AuthConfig = {
	baseURL: string;
	secret: string;
	deviceAuthorizationExpiresIn?: string;
	webURL: string;
	cookieDomain?: string;
	cookiePrefix: string;
	googleClientId: string;
	googleClientSecret: string;
};

export const createAuthOptions = (config: AuthConfig): BetterAuthOptions => {
	const trustedWebOrigin = new URL(config.webURL).origin;

	return {
		baseURL: config.baseURL,
		secret: config.secret,
		trustedOrigins: [trustedWebOrigin],
		emailAndPassword: {
			enabled: true,
			disableSignUp: true
		},
		// Token-returning HTTP routes stay disabled; trusted server code calls
		// auth.api.getAccessToken({ body: { accountId, userId } }) instead.
		disabledPaths: ['/get-access-token', '/refresh-token'],
		socialProviders: {
			google: {
				clientId: config.googleClientId,
				clientSecret: config.googleClientSecret,
				// Offline access so Google issues a refresh token on consent flows.
				accessType: 'offline',
				disableSignUp: true,
				disableImplicitSignUp: true
			}
		},
		account: {
			// 1.7.29 encrypts access/refresh tokens via setTokenUtil, but writes
			// idToken directly (plaintext). It is not a Drive credential; the
			// one-time credential reset clears legacy idTokens. No custom crypto.
			encryptOAuthTokens: true,
			// Ordinary sign-in must not overwrite/skip backfill of stored tokens.
			updateAccountOnSignIn: false,
			accountLinking: {
				enabled: true,
				disableImplicitLinking: true,
				allowDifferentEmails: false
			}
		},
		advanced: {
			cookiePrefix: config.cookiePrefix,
			crossSubDomainCookies: config.cookieDomain
				? { enabled: true, domain: config.cookieDomain }
				: { enabled: false },
			ipAddress: { ipAddressHeaders: ['cf-connecting-ip'] }
		},
		rateLimit: {
			enabled: true,
			storage: 'database',
			customRules: {
				'/get-session': false
			}
		},
		plugins: [
			deviceAuthorization({
				expiresIn: (config.deviceAuthorizationExpiresIn ?? '30m') as TimeString,
				verificationUri: `${config.webURL}/app/desktop-auth`,
				validateClient: (clientId) => clientId === 'dtx-desktop'
			}),
			bearer()
		]
	};
};
