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
	// portal. Content exists only while open, plus a brief close transition. All seeded
	// charts are owned by the test user, so /app/chart shows five cards. That is why the
	// Edit/Delete menu items are selected page-level (NOT scoped to the card): scoping to
	// the card would miss the portaled content. The test opens one popover at a time, so the
	// page-level selectors stay unambiguous.

	test('reads an owner-only unpublished chart only while authenticated', async ({
		page,
		browser
	}) => {
		const graphqlUrl = `http://localhost:${DTX_API_LOCAL_PORT}/graphql`;
		const query = `{ simfile(id: "${CHART_C_ID}") { id title } }`;
		const headers = {
			'content-type': 'application/json',
			Origin: 'http://localhost:5173'
		};

		const authenticatedResponse = await page.request.post(graphqlUrl, {
			headers,
			data: { query }
		});
		expect(authenticatedResponse.ok()).toBe(true);
		const authenticatedBody = (await authenticatedResponse.json()) as {
			data?: { simfile?: { id: string; title: string } | null };
			errors?: { message: string }[];
		};
		expect(authenticatedBody.errors ?? []).toEqual([]);
		expect(authenticatedBody.data?.simfile?.id).toBe('1003');

		const anonymousContext = await browser.newContext({
			storageState: { cookies: [], origins: [] }
		});
		try {
			const anonymousResponse = await anonymousContext.request.post(graphqlUrl, {
				headers,
				data: { query }
			});
			const anonymousBody = (await anonymousResponse.json()) as {
				data?: { simfile: { id: string; title: string } | null };
				errors?: {
					extensions?: { code?: string };
					path?: (string | number)[];
				}[];
			};
			expect(anonymousBody.data?.simfile).toBeNull();
			expect(anonymousBody.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
			expect(anonymousBody.errors?.[0]?.path).toEqual(['simfile']);
		} finally {
			await anonymousContext.close();
		}
	});

	test('list → open detail → edit/save → delete', async ({ page }) => {
		// listSimfiles(MINE)
		await page.goto('/app/chart');
		await page.waitForSelector('html[data-e2e-hydrated="true"]');
		// Card view renders each chart in a ChartListItem whose root has class "music-card".
		// The filter bar also uses "music-card" but lacks the chart title text, so hasText
		// scopes correctly to the chart card.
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
		// ChartListItem's Popover trigger has aria-label "Actions" (EllipsisVertical icon).
		await card.getByRole('button', { name: 'Actions' }).click();
		// The edit link points at /app/chart/${item.id} and has role "menuitem".
		await page.getByRole('menuitem', { name: 'Edit' }).click();
		await expect(page).toHaveURL(new RegExp(`/app/chart/${CHART_A_ID}$`));
		// ChartDetail renders the simfile title as the level-one heading.
		await expect(page.getByRole('heading', { level: 1, name: CHART_A_TITLE })).toBeVisible();

		// updateSimfile — fill the download link field and save.
		// ChartDetail renders the download link input with id "download_link".
		await page.locator('#download_link').fill('https://example.com/e2e-edit');
		// ChartDetail's save button text defaults to "Update".
		await page.getByRole('button', { name: 'Update' }).click();
		// The chart detail page shows a "Simfile updated successfully" toast after saving.
		await expect(page.getByText('Simfile updated successfully')).toBeVisible();

		// deleteSimfile — back to the list, delete chart A via Actions → Delete → confirm.
		await page.goto('/app/chart');
		await page.waitForSelector('html[data-e2e-hydrated="true"]');
		const cardAgain = page.locator('.music-card', { hasText: CHART_A_TITLE });
		// Reopen the same card's Actions popover.
		await cardAgain.getByRole('button', { name: 'Actions' }).click();
		// The destructive menu item renders as a plain button with text "Delete".
		await page.getByRole('button', { name: 'Delete' }).click();
		// The shared Modal wraps the confirmation UI in role="dialog" aria-modal="true".
		// Scope by title: the closing Actions popover can still be in the DOM briefly as
		// an unnamed role=dialog while the modal opens.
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
		// The shared Modal renders confirmText="Delete" as its confirm button.
		await dialog.getByRole('button', { name: 'Delete' }).first().click();

		// ChartList shows a "Chart deleted" toast after successful deletion.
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
