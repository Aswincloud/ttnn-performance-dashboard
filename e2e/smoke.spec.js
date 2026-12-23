/**
 * @file e2e/smoke.spec.js
 * @copyright © 2025 Aswin. All rights reserved.
 * @author Aswin
 * @description End-to-end (Playwright) smoke tests for the dashboard.
 */
import { test, expect } from '@playwright/test';

// Block third-party analytics/chat scripts so the tests measure the app itself,
// not flaky external requests.
test.beforeEach(async ({ page }) => {
  await page.route(/googletagmanager\.com|google-analytics\.com|chatwoot|widget/i, (r) =>
    r.abort()
  );
});

test('app mounts and renders real content', async ({ page }) => {
  const resp = await page.goto('/');
  expect(resp?.ok()).toBeTruthy();
  await expect(page).toHaveTitle(/TTNN Eltwise Performance/i);

  // Deterministic proof React actually rendered: #root gains child elements
  // (a blank/failed mount leaves the static <div id="root"></div> empty).
  const root = page.locator('#root');
  await expect(root).toBeVisible();
  await expect
    .poll(async () => (await root.locator(':scope > *').count()), { timeout: 15_000 })
    .toBeGreaterThan(0);

  // A real, user-visible heading is present (not just an empty shell).
  await expect(page.getByRole('heading').first()).toBeVisible();
});

test('no uncaught exceptions from the app on load', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  // Wait for the app to actually render rather than a fixed timeout.
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#root > *').first()).toBeVisible({ timeout: 15_000 });
  expect(pageErrors, 'uncaught exceptions on load').toEqual([]);
});

test('ticking another combo keeps the page and the table filters in place', async ({ page }) => {
  await page.goto('/');
  const search = page.getByRole('searchbox', { name: 'Search operations' });
  await expect(search).toBeVisible({ timeout: 15_000 });
  await search.fill('relu');

  // Hold the next combo's index request so the "reloading" state is observable.
  let release;
  const gate = new Promise((r) => (release = r));
  await page.route('**/data/workflow/index.json', async (route) => {
    await gate;
    await route.continue();
  });

  await page.getByRole('checkbox', { name: /P100a · bf16 · 32²/ }).check();
  // No full-page skeleton: the search box (and what was typed) is still there.
  await expect(search).toBeVisible();
  await expect(search).toHaveValue('relu');
  release();

  // The second combo arrives as an extra sub-row per operation.
  await expect(page.getByText('P100a · bf16 · 32²', { exact: true }).nth(1)).toBeVisible({
    timeout: 15_000,
  });
  await expect(search).toHaveValue('relu');
});

test('alerts dialog is a labelled modal and returns focus on Escape', async ({ page }) => {
  await page.goto('/');
  const opener = page.getByRole('button', { name: 'Subscribe to performance alerts' }).first();
  await opener.click();
  const dialog = page.getByRole('dialog', { name: 'Performance Alerts' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
});

test.describe('viewer far from the dataset time zone', () => {
  test.use({ timezoneId: 'America/Los_Angeles' });

  test('date-range filter matches the day shown in the column header', async ({ page }) => {
    await page.goto('/');
    const latest = page.locator('thead th').last().locator('span[title]');
    await expect(latest).toBeVisible({ timeout: 15_000 });
    const day = await latest.getAttribute('title'); // YYYY-MM-DD

    await page.getByLabel('Date range start').fill(day);
    await page.getByLabel('Date range end').fill(day);
    // Exactly that one day remains (Operation + Trend + 1 date column).
    await expect(page.locator('thead th')).toHaveCount(3);
    await expect(page.locator('thead th').last().locator('span[title]')).toHaveAttribute('title', day);
  });
});

test('column headers sort from the keyboard and keep focus', async ({ page }) => {
  await page.goto('/');
  const header = page.getByRole('columnheader', { name: 'Operation' });
  await expect(header).toBeVisible({ timeout: 15_000 });
  await header.focus();
  await page.keyboard.press('Enter');
  const first = await header.getAttribute('aria-sort');
  expect(['ascending', 'descending']).toContain(first);
  await expect(header).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(header).not.toHaveAttribute('aria-sort', first);
  await expect(header).toBeFocused();
});
