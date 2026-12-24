import type { D1Database, R2Bucket, KVNamespace, Workflow } from '@cloudflare/workers-types';
import type { GenerateBgmM4aPayload } from './services/bgmM4a';
import type { PublishDriveZipPayload } from './services/drivePublication';

export type Env = {
	DB: D1Database;
	DTXFILE_BUCKET: R2Bucket;
	RATE_LIMIT_API: KVNamespace;
	BETTER_AUTH_URL: string;
	BETTER_AUTH_SECRET: string;
	BETTER_AUTH_DEVICE_CODE_EXPIRES_IN?: string;
	DTX_WEB_URL: string;
	AUTH_COOKIE_DOMAIN?: string;
	AUTH_COOKIE_PREFIX: string;
	GOOGLE_AUTH_CLIENT_ID: string;
	GOOGLE_AUTH_CLIENT_SECRET: string;
	RATE_LIMIT_ENV: 'local' | 'prod' | 'pre-prod';
	GRAPHIQL: 'true' | 'false';
	CORS_ALLOWED_ORIGINS: string;
	// HPA-1191 server-side Drive-consent gate. Default off (absent = off) in
	// every environment; enabled only for the authorized isolated env after
	// encrypted writers deploy and the credential reset is verified.
	DRIVE_BACKUP_CONSENT_ENABLED?: 'true' | 'false';
	// Pre-prod live-gate only: allows first-time Google sign-up.
	// Email/password sign-up stays disabled. Default off (absent = off)
	// everywhere; production never sets it.
	BETTER_AUTH_ALLOW_SIGN_UP?: 'true' | 'false';
	BGM_M4A_GENERATION_ENABLED?: 'true' | 'false';
	BGM_M4A_WORKFLOW?: Workflow<GenerateBgmM4aPayload>;
	BGM_TRANSCODER?: DurableObjectNamespace;
	DRIVE_ZIP_PUBLISHER?: DurableObjectNamespace;
	PUBLISH_DRIVE_ZIP_WORKFLOW?: Workflow<PublishDriveZipPayload>;
	// Local and E2E configuration only: points the publisher container at a Drive fixture.
	// Unset everywhere else, so the container calls Google's API.
	DRIVE_ZIP_PUBLISHER_DRIVE_ORIGIN?: string;

	// Phase 2 — var (committed to wrangler.jsonc)
	PUBLIC_SIMFILE_BUCKET_URL: string;

	// Phase 2 — secrets (set via `wrangler secret put` per env)
	CLOUDFLARE_ZONE_ID?: string;
	CLOUDFLARE_API_TOKEN?: string;
	MAX_UPLOADS_PER_HOUR?: string;
};
