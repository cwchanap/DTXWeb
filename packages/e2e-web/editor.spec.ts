import { test, expect, type Page, type Route } from '@playwright/test';
import { PAGES } from './constants';
import { CHART_B_ID, DTX_API_LOCAL_PORT } from './test-config';

const API_URL = `http://localhost:${DTX_API_LOCAL_PORT}`;
// Mirror playwright.config.ts's web-server env: the editor fetches SET.def and
// DTX files from PUBLIC_SIMFILE_BUCKET_URL, defaulting to the base URL.
const BASE_URL = process.env.PLAYWRIGHT_BASE_URL ?? 'http://localhost:5173';
const SIMFILE_BUCKET_URL = (process.env.PUBLIC_SIMFILE_BUCKET_URL ?? BASE_URL).replace(/\/$/, '');

const waitForXaDecoder = async (page: Page) => {
	await page.waitForFunction(
		() =>
			(window as { __xaDecoderReady?: boolean; __xaDecoderError?: string })
				.__xaDecoderReady === true ||
			(window as { __xaDecoderReady?: boolean; __xaDecoderError?: string }).__xaDecoderError,
		{ timeout: 30000 }
	);

	const error = await page.evaluate(
		() => (window as { __xaDecoderError?: string }).__xaDecoderError
	);
	expect(error).toBeFalsy();

	const ready = await page.evaluate(
		() => (window as { __xaDecoderReady?: boolean }).__xaDecoderReady
	);
	expect(ready).toBe(true);
};

test.describe('Editor page', () => {
	test.describe('Basic Editor Loading', () => {
		test('loads editor page with empty chart', async ({ page }) => {
			await page.goto(PAGES.EDITOR);

			// Wait for page to load
			await page.waitForLoadState('networkidle');
			await page.waitForSelector('html[data-e2e-hydrated="true"]');
			await waitForXaDecoder(page);

			// Check for main editor components
			await expect(page.getByTestId('editor-root')).toBeVisible({ timeout: 15000 });
			await expect(page.getByText('File')).toBeVisible({ timeout: 10000 });
			await expect(page.getByRole('button', { name: 'Editor Tabs' })).toBeVisible({
				timeout: 10000
			});
		});

		test('loads editor page with specific simfile', async ({ page }) => {
			// Under vite dev the editor fetches SET.def and the DTX chart from
			// PUBLIC_SIMFILE_BUCKET_URL. Serve both from local R2 through the
			// Worker so the bytes prove a real remote load.
			const proxyChartFile = async (route: Route) => {
				const file = new URL(route.request().url()).pathname.split('/').pop() ?? '';
				const response = await route.fetch({
					url: `${API_URL}/local-r2/${CHART_B_ID}/${file}`
				});
				await route.fulfill({ response });
			};
			// The app concatenates the raw env value; cover both normalized and
			// double-slash request paths when that value has a trailing slash.
			for (const routeBase of [SIMFILE_BUCKET_URL, `${SIMFILE_BUCKET_URL}/`]) {
				await page.route(`${routeBase}/${CHART_B_ID}/*`, proxyChartFile);
			}

			await page.goto(PAGES.EDITOR_WITH_SIMFILE(String(CHART_B_ID)));

			// Wait for page to load
			await page.waitForLoadState('networkidle');
			await page.waitForSelector('html[data-e2e-hydrated="true"]');
			await waitForXaDecoder(page);

			// Check for main editor components
			await expect(page.getByTestId('editor-root')).toBeVisible({ timeout: 15000 });
			await expect(page.getByRole('button', { name: 'Editor Tabs' })).toBeVisible({
				timeout: 10000
			});

			// Only a loaded simfile shows Switch Difficulty (the unloaded editor
			// shell renders the File/Workspace menus instead).
			const switchDifficulty = page.getByRole('button', { name: 'Switch Difficulty' });
			await expect(switchDifficulty).toBeVisible({ timeout: 15000 });
			await expect(page.getByText('Failed to load chart')).toHaveCount(0);

			// The loaded chart has one BASIC level and it is selected.
			await switchDifficulty.click();
			const basicLevel = page.getByRole('button', { name: /BASIC/ });
			await expect(basicLevel).toBeVisible();
			await expect(basicLevel).toBeDisabled();
			await expect(basicLevel).toContainText('Current');
			await expect(page.getByText('Failed to load chart')).toHaveCount(0);
		});
	});
});
