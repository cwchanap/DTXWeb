import type { D1Database, R2Bucket, KVNamespace, Workflow } from '@cloudflare/workers-types';
import type { GenerateBgmM4aPayload } from './services/bgmM4a';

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
	PUBLIC_ENABLE_BLOG_DOWNLOAD: 'true' | 'false';
	// HPA-1191 server-side Drive-consent gate. Default off (absent = off) in
	// every environment; enabled only for the authorized isolated env after
	// encrypted writers deploy and the credential reset is verified.
	DRIVE_BACKUP_CONSENT_ENABLED?: 'true' | 'false';
	// HPA-1191 debug-operation gate (probe list/read), SEPARATE from the
	// consent flag above: enabling consent must not enable debug file
	// access. Default off (absent = off) everywhere; enabled only in the
	// authorized isolated env while debugging, per the runbook.
	DRIVE_BACKUP_DEBUG_ENABLED?: 'true' | 'false';
	BGM_M4A_GENERATION_ENABLED?: 'true' | 'false';
	BGM_M4A_WORKFLOW?: Workflow<GenerateBgmM4aPayload>;
	BGM_TRANSCODER?: DurableObjectNamespace;

	// Phase 2 — var (committed to wrangler.jsonc)
	PUBLIC_SIMFILE_BUCKET_URL: string;

	// Phase 2 — secrets (set via `wrangler secret put` per env)
	CLOUDFLARE_ZONE_ID?: string;
	CLOUDFLARE_API_TOKEN?: string;
	MAX_UPLOADS_PER_HOUR?: string;
};
