// packages/e2e-web/test-config.ts
//
// Credentials for the local Better Auth e2e user only.
// Never put production or pre-production credentials here.
//
// Set these via environment variables (e.g. GitHub Secrets) for CI.
// When auth env vars are missing, the setup + chromium-auth projects are
// excluded so non-auth tests still pass.

export const TEST_USER_EMAIL: string = process.env.E2E_USER_EMAIL || 'REPLACE_ME_EMAIL';
export const TEST_USER_PASSWORD: string = process.env.E2E_USER_PASSWORD || 'REPLACE_ME_PASSWORD';

/** Fixed Better Auth UUID shared by the local auth and application seed rows. */
export const TEST_USER_ID = '00000000-0000-0000-0000-000000000001';

/** Placeholder sentinel used to detect unset env vars. */
const PLACEHOLDER = (v: string): boolean => v.includes('REPLACE_ME') || v === '';

/**
 * True only when both credential env vars are set to non-placeholder values.
 * Partial configuration would produce confusing mid-test failures, so this is
 * all-or-nothing.
 */
export const isAuthConfigured = !PLACEHOLDER(TEST_USER_EMAIL) && !PLACEHOLDER(TEST_USER_PASSWORD);

/** Fixed seed chart ids (see plan's test-data table). */
export const CHART_A_ID: number = 1001; // owned by test user, unpublished — lifecycle journey
export const CHART_B_ID: number = 1002; // published, has R2 file + Drive URL — external download journey
export const CHART_C_ID: number = 1003; // owned by test user, unpublished — owner-only read proof
export const CHART_D_ID: number = 1004; // published — exact persisted keys: duplicate labels, nested key, missing inventory row
export const CHART_E_ID: number = 1005; // published — Drive URL only, no R2 files or inventory rows
export const CHART_A_TITLE: string = 'E2E Lifecycle Chart';
export const CHART_B_TITLE: string = 'E2E Download Chart';
export const CHART_D_TITLE: string = 'E2E SET.def Chart';
export const CHART_E_TITLE: string = 'E2E Drive Only Chart';
export const CHART_B_DOWNLOAD_URL: string =
	'https://drive.google.com/uc?export=download&id=e2e-both';
export const CHART_E_DOWNLOAD_URL: string =
	'https://drive.google.com/uc?export=download&id=e2e-drive-only';

/** dtx-api local port for the flag-ON leg. */
export const DTX_API_LOCAL_PORT: number = 8787;

/** Public bucket base the e2e API builds chart URLs from. */
export const E2E_SIMFILE_BUCKET_URL = 'https://chart.hapadona.com';
