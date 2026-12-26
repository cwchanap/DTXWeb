import { test, expect, type Page, type Route } from '@playwright/test';
import { readFileSync } from 'fs';
import { PAGES } from './constants';
import { CHART_B_ID, CHART_D_ID, DTX_API_LOCAL_PORT } from './test-config';
import { DTXFile, readChartText } from '@dtx/common';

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

// NOTE_IMPORT_ERROR restores session readiness — the failed import is
// dropped and the chart still on screen counts as ready again — so the
// Play-button gate alone cannot prove the new chart drew. Record every
// toast title for the critical window only: install the observer on the
// live document immediately before the triggering action, so unrelated
// startup toasts cannot cause a conservative false failure. The only
// toasts these flows can raise are error or warning ones, so any
// recorded title is a failure.
const recordToastTitles = (page: Page) =>
	page.evaluate(() => {
		const w = window as unknown as { __e2eToastTitles?: string[] };
		w.__e2eToastTitles = [];
		// Baseline the toasts already on screen at install — they predate
		// the action under test. Element identity (not text) so a same-text
		// re-render of a new toast still counts.
		const seen = new Set<Element>(
			Array.from(document.querySelectorAll('[data-testid="toast-title"]'))
		);
		new MutationObserver(() => {
			document.querySelectorAll('[data-testid="toast-title"]').forEach((el) => {
				if (!seen.has(el)) {
					seen.add(el);
					w.__e2eToastTitles?.push(el.textContent ?? '');
				}
			});
		}).observe(document.body, { childList: true, subtree: true });
	});

// The dock fields update before the session's queued scene import is
// acknowledged, so a screenshot taken right after them can be blank or
// stale. PreviewTab's Play button is enabled only once the session
// reports the chart drawn (Editor scene acknowledged the import); round-
// trip through that tab for the readiness signal, then return to Main
// so the capture shows the asserted dock fields. Finally fail on any
// recorded toast — an import error restores readiness over the stale
// chart, which the gate cannot distinguish from a successful draw.
const waitForDrawnChart = async (page: Page) => {
	await page.getByRole('button', { name: 'Preview', exact: true }).click();
	await expect(page.locator('#preview-button')).toBeEnabled({ timeout: 15000 });
	await page.getByRole('button', { name: 'Main', exact: true }).click();
	await expect(page.locator('#game-container canvas')).toBeVisible({ timeout: 15000 });
	const toastTitles = await page.evaluate(
		() => (window as { __e2eToastTitles?: string[] }).__e2eToastTitles
	);
	expect(toastTitles).toEqual([]);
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

	test.describe('Editor session', () => {
		// Full editor boot + hydration + difficulty switch/import + readiness
		// gate + 1920x1280 capture legitimately exceeds the 30s default on
		// slower hosts.
		test.slow();
		// The dock only sits beside the canvas at the 2xl breakpoint
		// (1536px); the default 1280×720 viewport stacks the 600px dock
		// above it and crops the grid out of the capture. The Phaser canvas
		// is a fixed 960×1080 starting ~86px down (measured), so the
		// viewport must also clear y≈1166 for the lane footer to be in
		// frame — 1280 leaves margin below the canvas.
		test.use({ viewport: { width: 1920, height: 1280 } });

		test('switches difficulty on a multi-level remote chart', async ({ page }) => {
			// Chart D's seeded R2 objects carry #DLEVEL 40 (basic.dtx) and 60
			// (maniac.dtx); fulfil its SET.def with a two-slot layout so the
			// session's level ordering and difficulty switch are exercised.
			const setDef =
				'#TITLE E2E Multi Level\n#L1LABEL BASIC\n#L1FILE basic.dtx\n#L3LABEL MANIAC\n#L3FILE maniac.dtx';
			const proxyChartFile = async (route: Route) => {
				const file = new URL(route.request().url()).pathname.split('/').pop() ?? '';
				const response = await route.fetch({
					url: `${API_URL}/local-r2/${CHART_D_ID}/${file}`
				});
				await route.fulfill({ response });
			};
			// The app concatenates the raw env value; cover both normalized and
			// double-slash request paths when that value has a trailing slash.
			for (const routeBase of [SIMFILE_BUCKET_URL, `${SIMFILE_BUCKET_URL}/`]) {
				await page.route(`${routeBase}/${CHART_D_ID}/set.def`, (route) =>
					route.fulfill({ body: setDef, contentType: 'text/plain' })
				);
				await page.route(`${routeBase}/${CHART_D_ID}/*.dtx`, proxyChartFile);
			}

			await page.goto(PAGES.EDITOR_WITH_SIMFILE(String(CHART_D_ID)));

			await page.waitForLoadState('networkidle');
			await page.waitForSelector('html[data-e2e-hydrated="true"]');
			await waitForXaDecoder(page);
			await expect(page.getByTestId('editor-root')).toBeVisible({ timeout: 15000 });

			// The highest SET.def slot opens first: MANIAC (maniac.dtx, #DLEVEL 60).
			const levelInput = page.locator('#level-input');
			await expect(levelInput).toHaveValue('60', { timeout: 15000 });

			const switchDifficulty = page.getByRole('button', { name: 'Switch Difficulty' });
			await expect(switchDifficulty).toBeVisible({ timeout: 15000 });
			await switchDifficulty.click();

			// MANIAC is the open level: disabled and marked Current.
			const maniacLevel = page.getByRole('button', { name: /MANIAC/ });
			await expect(maniacLevel).toBeVisible();
			await expect(maniacLevel).toBeDisabled();
			await expect(maniacLevel).toContainText('Current');

			await recordToastTitles(page);
			await page.getByRole('button', { name: /BASIC/ }).click();
			await expect(levelInput).toHaveValue('40');

			// Reopen the modal: BASIC is now the Current level.
			await switchDifficulty.click();
			const basicLevel = page.getByRole('button', { name: /BASIC/ });
			await expect(basicLevel).toBeDisabled();
			await expect(basicLevel).toContainText('Current');
			await expect(page.getByText('Failed to load chart')).toHaveCount(0);

			// Leave the modal closed for the screenshot.
			await page.getByRole('button', { name: 'Cancel' }).click();
			await expect(basicLevel).toBeHidden();

			await waitForDrawnChart(page);
			await page.screenshot({ path: 'test-results/hpa-1042/web-editor-switched.png' });
		});

		test('imports a local DTX file', async ({ page }) => {
			await page.goto(PAGES.EDITOR);

			await page.waitForLoadState('networkidle');
			await page.waitForSelector('html[data-e2e-hydrated="true"]');
			await waitForXaDecoder(page);
			await expect(page.getByTestId('editor-root')).toBeVisible({ timeout: 15000 });

			// File → Import File opens a native picker; hand it the fixture.
			// The popover portals to <body> while (game)/+layout wraps content in
			// `relative z-10`, so pointer clicks on its items land on the page
			// underneath, and zag-js focus management can steal keyboard focus
			// back to the first item mid-press (pre-existing bugs). A DOM click()
			// reaches the same handler without depending on either.
			await page.getByRole('button', { name: 'File', exact: true }).click();
			const chooserPromise = page.waitForEvent('filechooser');
			await page
				.getByRole('button', { name: 'Import File' })
				.evaluate((element: HTMLElement) => element.click());
			const chooser = await chooserPromise;
			await recordToastTitles(page);
			await chooser.setFiles('fixtures/test-sample.dtx');

			await expect(page.locator('#title-input')).toHaveValue('Test Sample Song', {
				timeout: 15000
			});
			// A local import has no SimFile: no difficulty picker, no error modal.
			await expect(page.getByRole('button', { name: 'Switch Difficulty' })).toHaveCount(0);
			await expect(page.getByText('Import Error')).toHaveCount(0);

			await waitForDrawnChart(page);
			await page.screenshot({ path: 'test-results/hpa-1042/web-editor-imported.png' });
		});
	});

	// HPA-744: the shared reader/encoder round-trip. Import goes through
	// readChartText (BOM, strict UTF-8, Shift-JIS); Export File goes through
	// the lossless writer and encodeChartText, so an unedited Shift-JIS chart
	// must come back byte-identical and an added sound must land as a new
	// #WAV line next to the untouched original.
	test.describe('Editor import/export round-trip', () => {
		// Full editor boot + hydration + canvas draw exceeds the 30s default.
		test.slow();
		test.use({ viewport: { width: 1920, height: 1280 } });

		const importChart = async (page: Page, fixturePath: string, expectedTitle: string) => {
			await page.getByRole('button', { name: 'File', exact: true }).click();
			const chooserPromise = page.waitForEvent('filechooser');
			await page
				.getByRole('button', { name: 'Import File' })
				.evaluate((element: HTMLElement) => element.click());
			const chooser = await chooserPromise;
			await recordToastTitles(page);
			await chooser.setFiles(fixturePath);
			// The title input carrying THIS fixture's title is the completed-
			// import transition: the two fixtures have different titles, so a
			// second import that silently kept the first chart cannot pass.
			await expect(page.locator('#title-input')).toHaveValue(expectedTitle, {
				timeout: 15000
			});
		};

		const exportChart = async (page: Page): Promise<string> => {
			await page.getByRole('button', { name: 'File', exact: true }).click();
			const downloadPromise = page.waitForEvent('download');
			await page
				.getByRole('button', { name: 'Export File' })
				.evaluate((element: HTMLElement) => element.click());
			const download = await downloadPromise;
			expect(download.suggestedFilename()).toMatch(/\.dtx$/);
			return readFileSync((await download.path())!).toString('binary');
		};

		test('imports Shift-JIS and UTF-8 charts and shows the Japanese title', async ({
			page
		}) => {
			await page.goto(PAGES.EDITOR);
			await page.waitForLoadState('networkidle');
			await page.waitForSelector('html[data-e2e-hydrated="true"]');
			await waitForXaDecoder(page);
			await expect(page.getByTestId('editor-root')).toBeVisible({ timeout: 15000 });

			await importChart(page, 'fixtures/shift-jis.dtx', 'ロストワード');
			// The first import is fully drawn before the second one starts, so
			// each title assertion observes its own import's outcome; toast
			// monitoring is re-installed per import and asserted by
			// waitForDrawnChart below.
			await waitForDrawnChart(page);
			await importChart(page, 'fixtures/utf8-japanese.dtx', 'もうひとつの譜面');

			await waitForDrawnChart(page);
		});

		test('exports an imported Shift-JIS chart byte-identical without edits', async ({
			page
		}) => {
			await page.goto(PAGES.EDITOR);
			await page.waitForLoadState('networkidle');
			await page.waitForSelector('html[data-e2e-hydrated="true"]');
			await waitForXaDecoder(page);
			await expect(page.getByTestId('editor-root')).toBeVisible({ timeout: 15000 });

			await importChart(page, 'fixtures/shift-jis.dtx', 'ロストワード');
			await waitForDrawnChart(page);

			// The bar-length line is a real channel-02 directive (I9): the
			// reader's parsed map must carry it before any byte comparison,
			// so the round trip cannot pass vacuously. The fixture is decoded
			// with the REAL chart reader, not Node's utf-8 — the file is
			// Shift-JIS and its title would garble otherwise.
			const fixtureBytes = readFileSync('fixtures/shift-jis.dtx');
			const { text: fixtureText } = readChartText(
				fixtureBytes.buffer.slice(
					fixtureBytes.byteOffset,
					fixtureBytes.byteOffset + fixtureBytes.byteLength
				)
			);
			const fixtureDtx = new DTXFile(fixtureText);
			fixtureDtx.parseFromText(fixtureText);
			expect([...fixtureDtx.parseMeasureLengths()]).toEqual([[2, 2]]);

			const exported = await exportChart(page);
			const original = readFileSync('fixtures/shift-jis.dtx');
			expect(exported.length).toBe(original.length);
			expect(Buffer.compare(Buffer.from(exported, 'binary'), original)).toBe(0);
		});

		test('exports a chart with a sound added in the Sound tab and the new sound line is in the file', async ({
			page
		}) => {
			await page.goto(PAGES.EDITOR);
			await page.waitForLoadState('networkidle');
			await page.waitForSelector('html[data-e2e-hydrated="true"]');
			await waitForXaDecoder(page);
			await expect(page.getByTestId('editor-root')).toBeVisible({ timeout: 15000 });

			await importChart(page, 'fixtures/shift-jis.dtx', 'ロストワード');
			await waitForDrawnChart(page);

			// The Sound tab's New Sound takes the first free number (02) and
			// expands its row, which carries the file input for a chip with no
			// file. The parsed 01 chip keeps its authored line untouched.
			await page.getByRole('button', { name: 'Sound', exact: true }).click();
			await page.getByRole('button', { name: 'New Sound' }).click();
			await page
				.locator('tr', { hasText: '02' })
				.locator('input[type="file"]')
				.setInputFiles('fixtures/kick.wav');

			const exported = await exportChart(page);
			const text = new TextDecoder('shift-jis').decode(Buffer.from(exported, 'binary'));
			expect(text).toContain('#WAV02: kick.wav');
			// The original sound line — spelling, label and pan — survives.
			expect(text).toContain('#WAV01: kick.wav ; Kick Drum');
			expect(text).toContain('#PAN01: -50');
		});
	});
});
