import { test, expect, type Locator, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import {
	CHART_B_DOWNLOAD_URL,
	CHART_B_ID,
	CHART_B_TITLE,
	CHART_D_ID,
	CHART_D_TITLE,
	CHART_E_DOWNLOAD_URL,
	CHART_E_ID,
	CHART_E_TITLE,
	DTX_API_LOCAL_PORT
} from './test-config';

// anonymous — explicitly no stored auth.
test.use({ storageState: { cookies: [], origins: [] } });

const API_URL = `http://localhost:${DTX_API_LOCAL_PORT}`;
const SCREENSHOT_DIR = path.resolve('test-results', 'hpa-1103');

const cardFor = (page: Page, title: string): Locator =>
	page.locator('.music-card').filter({ hasText: title });

const downloadLinkFor = (card: Locator, view: 'card' | 'table'): Locator =>
	view === 'card'
		? card.getByRole('link', { name: 'Download', exact: true })
		: card.getByRole('link', { name: 'External download link', exact: true });

const previewLinkFor = (card: Locator, id: number): Locator =>
	card.locator(`a[href="/preview/${id}"]`);

test.describe('anonymous blog external downloads', () => {
	test.beforeEach(async ({ context }) => {
		// Block real Google traffic; the popup only needs to navigate.
		await context.route('https://drive.google.com/**', (route) =>
			route.fulfill({ status: 200, body: 'drive-stub' })
		);
	});

	for (const view of ['card', 'table'] as const) {
		test(`${view} view renders external, unavailable and preview states`, async ({ page }) => {
			await page.goto('/blog');
			await page.waitForSelector('html[data-e2e-hydrated="true"]');

			if (view === 'table') {
				await page.getByRole('button', { name: 'Table view' }).click();
				await expect(page.getByRole('button', { name: 'Table view' })).toHaveAttribute(
					'aria-pressed',
					'true'
				);
			}

			const cardB = cardFor(page, CHART_B_TITLE);
			const cardD = cardFor(page, CHART_D_TITLE);
			const cardE = cardFor(page, CHART_E_TITLE);
			await expect(cardB).toBeVisible();
			await expect(cardD).toBeVisible();
			await expect(cardE).toBeVisible();

			// 1005: Drive URL only — Download opens the seeded link, no Preview.
			const driveLinkE = downloadLinkFor(cardE, view);
			await expect(driveLinkE).toBeVisible();
			await expect(driveLinkE).toHaveAttribute('href', CHART_E_DOWNLOAD_URL);
			const popupPromise = page.waitForEvent('popup');
			await driveLinkE.click();
			const popup = await popupPromise;
			await expect(popup).toHaveURL(CHART_E_DOWNLOAD_URL);
			await popup.close();
			await expect(previewLinkFor(cardE, CHART_E_ID)).toHaveCount(0);

			// 1004: R2-only — no external URL, preview still available.
			if (view === 'card') {
				await expect(
					cardD.getByRole('link', { name: 'Download', exact: true })
				).toHaveCount(0);
				await expect(cardD.getByText('Download not available')).toBeVisible();
			} else {
				await expect(
					cardD.getByRole('link', { name: 'External download link', exact: true })
				).toHaveCount(0);
				await expect(
					cardD.locator('[aria-disabled="true"][title="No external link available"]')
				).toBeVisible();
			}
			await expect(previewLinkFor(cardD, CHART_D_ID).first()).toBeVisible();

			// 1002: both the Drive URL and the preview are present.
			const driveLinkB = downloadLinkFor(cardB, view);
			await expect(driveLinkB).toBeVisible();
			await expect(driveLinkB).toHaveAttribute('href', CHART_B_DOWNLOAD_URL);
			await expect(previewLinkFor(cardB, CHART_B_ID).first()).toBeVisible();

			// Bulk selection/download UI is gone in both views.
			await expect(page.getByRole('button', { name: 'Select', exact: true })).toHaveCount(0);
			await expect(page.getByRole('button', { name: /download \(\d+\)/i })).toHaveCount(0);

			// Move the pointer away from the clicked 1005 Download card, then let
			// the 0.3s un-hover transition settle so the screenshot captures the
			// settled state (animations disabled fast-forwards any remaining ones).
			await page.mouse.move(0, 0);
			await page.waitForTimeout(500);
			mkdirSync(SCREENSHOT_DIR, { recursive: true });
			await page.screenshot({
				path: path.join(SCREENSHOT_DIR, `${view}.png`),
				fullPage: true,
				animations: 'disabled'
			});
		});
	}

	test('retired R2 zip download endpoints return 404 while local R2 assets remain served', async ({
		request
	}) => {
		const getRetired = await request.get(`${API_URL}/downloads/1002`);
		expect(getRetired.status()).toBe(404);
		expect(await getRetired.text()).toBe('Not Found');

		for (const url of [`${API_URL}/downloads/bulk`, `${API_URL}/downloads/bulk?validate=1`]) {
			const response = await request.post(url, { data: { ids: [1002] } });
			expect(response.status()).toBe(404);
			expect(await response.text()).toBe('Not Found');
		}

		const asset = await request.get(`${API_URL}/local-r2/1002/song.dtx`);
		expect(asset.status()).toBe(200);
	});
});
