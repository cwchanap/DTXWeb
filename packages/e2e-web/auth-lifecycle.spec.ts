import { test, expect } from '@playwright/test';
import {
	CHART_A_ID,
	CHART_A_TITLE,
	CHART_C_ID,
	DTX_API_LOCAL_PORT,
	TEST_USER_ID,
	TEST_USER_EMAIL,
	TEST_USER_PASSWORD
} from './test-config';

test.use({ storageState: '.auth/user.json' });

test.describe('authenticated chart lifecycle (dual-path)', () => {
	// This test DELETES chart A as its terminal action. The seed runs once per leg (not
	// per test), so a Playwright retry would find chart A already gone. Disable retries
	// to avoid retry-only failures.
	test.describe.configure({ retries: 0 });
	//
	// NOTE: the Actions menu uses Skeleton's <Popover>, which renders its content in a body
	// portal and only while open. All seeded charts are owned by the test user,
	// so /app/chart shows three cards — but only the OPEN card's menu items exist in the DOM.
	// That is why the Edit/Delete menu items are selected page-level (NOT scoped to the card):
	// scoping to the card would miss the portaled content, and page-level still matches exactly
	// one element because closed popovers render nothing.

	test('downloads an owner-only unpublished chart only while authenticated', async ({
		page,
		browser
	}) => {
		const downloadUrl = `http://localhost:${DTX_API_LOCAL_PORT}/downloads/${CHART_C_ID}`;
		const authenticatedDownload = await page.request.get(downloadUrl, {
			headers: { 'x-forwarded-for': '127.0.0.1' }
		});
		expect(authenticatedDownload.ok()).toBe(true);
		expect(authenticatedDownload.headers()['content-disposition']).toMatch(/\.zip/);

		const anonymousContext = await browser.newContext({
			storageState: { cookies: [], origins: [] }
		});
		try {
			const anonymousDownload = await anonymousContext.request.get(downloadUrl, {
				headers: { 'x-forwarded-for': '127.0.0.1' }
			});
			expect(anonymousDownload.status()).toBe(401);
		} finally {
			await anonymousContext.close();
		}
	});

	test('list → open detail → edit/save → delete', async ({ page }) => {
		// listSimfiles(MINE)
		await page.goto('/app/chart');
		await page.waitForSelector('html[data-e2e-hydrated="true"]');
		// ChartList.svelte:484-510 — card view renders each chart in a ChartListItem; the
		// ChartListItem root element (ChartListItem.svelte:58) has class "music-card".
		// The filter bar also uses "music-card" (ChartList.svelte:241) but lacks the chart
		// title text, so hasText scopes correctly to the chart card.
		const card = page.locator('.music-card', { hasText: CHART_A_TITLE });
		await expect(card).toBeVisible();

		// The retired /game route was removed from both sidebar states.
		const sidebarToggle = page.getByRole('button', { name: 'Toggle sidebar' });
		await expect(page.getByRole('link', { name: 'Play Game' })).toHaveCount(0);
		await sidebarToggle.click();
		await expect(sidebarToggle).toHaveAttribute('aria-expanded', 'false');
		await expect(page.getByRole('link', { name: 'Play Game' })).toHaveCount(0);
		await sidebarToggle.click();
		await expect(sidebarToggle).toHaveAttribute('aria-expanded', 'true');

		// getSimfile — open the detail page via the card Actions → Edit menu item.
		// ChartListItem.svelte:88-96: Popover triggerAriaLabel="Actions" (EllipsisVertical icon)
		await card.getByRole('button', { name: 'Actions' }).click();
		// ChartListItem.svelte:131-150: <a href="/app/chart/${item.id}" role="menuitem">Edit</a>
		await page.getByRole('menuitem', { name: 'Edit' }).click();
		await expect(page).toHaveURL(new RegExp(`/app/chart/${CHART_A_ID}$`));
		// ChartDetail.svelte:96: <h1 ...>{simfile?.title}</h1>
		await expect(page.getByRole('heading', { level: 1, name: CHART_A_TITLE })).toBeVisible();

		// updateSimfile — fill the download link field and save.
		// ChartDetail.svelte:200-206: <input id="download_link" ...>
		await page.locator('#download_link').fill('https://example.com/e2e-edit');
		// ChartDetail.svelte:235-247: <button ...>{saveButtonText}</button>
		// saveButtonText defaults to 'Update' (ChartDetail.svelte:44).
		await page.getByRole('button', { name: 'Update' }).click();
		// routes/(app)/app/chart/[id]/+page.svelte:64-67:
		// toastStore.success({ title: 'Simfile updated successfully', ... })
		await expect(page.getByText('Simfile updated successfully')).toBeVisible();

		// deleteSimfile — back to the list, delete chart A via Actions → Delete → confirm.
		await page.goto('/app/chart');
		await page.waitForSelector('html[data-e2e-hydrated="true"]');
		const cardAgain = page.locator('.music-card', { hasText: CHART_A_TITLE });
		// ChartListItem.svelte:88-96: Popover triggerAriaLabel="Actions"
		await cardAgain.getByRole('button', { name: 'Actions' }).click();
		// ChartListItem.svelte:185-209: <Button variant="menuItem" ...>Delete</Button>
		// variant="menuItem" renders as a plain <button>; text is "Delete".
		await page.getByRole('button', { name: 'Delete' }).click();
		// ChartListItem.svelte:323-364 + Modal.svelte:73-83:
		// <div role="dialog" aria-modal="true" ...> wraps the confirmation UI.
		// Scope by title: the closed Actions popover can stay mounted as an inert
		// unnamed role=dialog while the modal is open.
		const dialog = page.getByRole('dialog', { name: 'Delete Chart' });
		await expect(dialog).toBeVisible();

		// Escape dismisses the confirmation without deleting the chart.
		await dialog.getByRole('button', { name: 'Delete' }).first().focus();
		await page.keyboard.press('Escape');
		await expect(dialog).toHaveCount(0);
		await expect(cardAgain).toBeVisible();

		// Reopen and complete the same destructive confirmation.
		await cardAgain.getByRole('button', { name: 'Actions' }).click();
		await page.getByRole('button', { name: 'Delete' }).click();
		await expect(dialog).toBeVisible();
		// Modal.svelte:119-125: <button type="button">{confirmText}</button>
		// ChartListItem.svelte:328: confirmText="Delete"
		await dialog.getByRole('button', { name: 'Delete' }).first().click();

		// ChartList.svelte:162-165: toastStore.success({ title: 'Chart deleted', ... })
		await expect(page.getByText('Chart deleted')).toBeVisible();
		await expect(page.locator('.music-card', { hasText: CHART_A_TITLE })).toHaveCount(0);
	});
});

test.describe('Better Auth web lifecycle', () => {
	test.describe.configure({ retries: 0 });

	test.describe('anonymous browser lifecycle', () => {
		test.use({ storageState: { cookies: [], origins: [] } });

		test('logs in with the seeded password and reaches the app', async ({ page }) => {
			await page.goto('/login');
			await page.locator('#email').fill(TEST_USER_EMAIL);
			await page.locator('#password').fill(TEST_USER_PASSWORD);
			await page.getByRole('button', { name: 'Login' }).click();
			await page.waitForURL('**/app');
			await expect(page).toHaveURL(/\/app$/);
		});

		test('redirects an anonymous request for /app to login with its safe next path', async ({
			page
		}) => {
			await page.goto('/app/score?from=guard');
			await page.waitForURL('**/login?next=*');
			const redirectedUrl = new URL(page.url());
			expect(redirectedUrl.pathname).toBe('/login');
			expect(redirectedUrl.searchParams.get('next')).toBe('/app/score?from=guard');
		});
	});

	test('redirects an invalid Better Auth session to login', async ({ page }) => {
		const sessionCookies = (await page.context().cookies()).filter((cookie) =>
			cookie.name.includes('session')
		);
		expect(sessionCookies.length).toBeGreaterThan(0);
		await page.context().clearCookies();
		await page
			.context()
			.addCookies(
				sessionCookies.map((cookie) => ({ ...cookie, value: 'invalid-session-token' }))
			);

		await page.goto('/app?from=invalid-session');
		await page.waitForURL('**/login?next=*');
		const redirectedUrl = new URL(page.url());
		expect(redirectedUrl.searchParams.get('next')).toBe('/app?from=invalid-session');
	});

	test('logs out without revoking the baseline authenticated session', async ({
		browser,
		page
	}) => {
		const baselineContext = await browser.newContext({
			storageState: { cookies: await page.context().cookies(), origins: [] }
		});
		const baselinePage = await baselineContext.newPage();
		try {
			const baselineCookie = (await baselineContext.cookies()).find((cookie) =>
				cookie.name.includes('session')
			);
			expect(baselineCookie).toBeDefined();
			const baselineSession = await baselinePage.request.get(
				`http://localhost:${DTX_API_LOCAL_PORT}/api/auth/get-session`,
				{ headers: { Origin: 'http://localhost:5173' } }
			);
			expect((await baselineSession.json()).user.id).toBe(TEST_USER_ID);

			await page.context().clearCookies();
			await page.goto('/login');
			await page.locator('#email').fill(TEST_USER_EMAIL);
			await page.locator('#password').fill(TEST_USER_PASSWORD);
			await page.getByRole('button', { name: 'Login' }).click();
			await page.waitForURL('**/app');
			await page.waitForSelector('html[data-e2e-hydrated="true"]');
			const logoutCookie = (await page.context().cookies()).find((cookie) =>
				cookie.name.includes('session')
			);
			expect(logoutCookie).toBeDefined();
			expect(logoutCookie?.value).not.toBe(baselineCookie?.value);

			const signOutResponse = page.waitForResponse((response) =>
				response.url().includes('/api/auth/sign-out')
			);
			await page.getByRole('button', { name: 'Logout' }).click();
			expect((await signOutResponse).ok()).toBe(true);
			await page.waitForURL('**/login*');
			expect(new URL(page.url()).pathname).toBe('/login');

			const baselineAfterLogout = await baselinePage.request.get(
				`http://localhost:${DTX_API_LOCAL_PORT}/api/auth/get-session`,
				{ headers: { Origin: 'http://localhost:5173' } }
			);
			expect((await baselineAfterLogout.json()).user.id).toBe(TEST_USER_ID);
		} finally {
			await baselineContext.close();
		}

		const sessionResponse = await page.request.get(
			`http://localhost:${DTX_API_LOCAL_PORT}/api/auth/get-session`,
			{ headers: { Origin: 'http://localhost:5173' } }
		);
		expect(sessionResponse.ok()).toBe(true);
		expect(await sessionResponse.json()).toBeNull();
	});
});
