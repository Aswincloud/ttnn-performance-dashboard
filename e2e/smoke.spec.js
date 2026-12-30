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

// Seed the persisted "Compare" selection before the app boots.
const withCombos = (page, combos) =>
  page.addInitScript((value) => {
    localStorage.setItem('ttnn-dash:v1:combos', value);
  }, JSON.stringify(combos));

test.describe('phone, two combos compared', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('each sub-row names its combo', async ({ page }) => {
    await withCombos(page, ['bf16_32x32', 'p100a_bf16_32x32']);
    await page.goto('/');
    await expect(page.getByRole('columnheader', { name: 'Config' })).toBeVisible({ timeout: 15_000 });
    const firstRows = page.locator('tbody tr');
    await expect(firstRows.nth(0).getByText('N150 · bf16 · 32²')).toBeVisible();
    await expect(firstRows.nth(1).getByText('P100a · bf16 · 32²')).toBeVisible();
    // The combo cell is still a table cell, with a real button inside it.
    await expect(firstRows.nth(1).getByRole('cell').first().getByRole('button', { name: /open trend chart/ })).toBeVisible();
  });
});

test('trend dialog overlays every compared combo and manages focus', async ({ page }) => {
  await withCombos(page, ['bf16_32x32', 'p100a_bf16_32x32']);
  await page.goto('/');
  const opener = page.getByRole('button', { name: /: open trend chart$/ }).nth(1); // first op, P100a sub-row
  await expect(opener).toBeVisible({ timeout: 15_000 });
  await opener.click();

  // The latest-day strip speaks for both combos, not just the first.
  await expect(page.getByText(/Latest day · .* · 2 combos/)).toBeVisible();

  const dialog = page.getByRole('dialog', { name: /performance trend/ });
  await expect(dialog).toBeVisible();
  await expect(dialog).toBeFocused();
  const legend = dialog.getByRole('list', { name: 'Chart legend' });
  await expect(legend.getByRole('listitem')).toHaveText(['N150 · bf16 · 32²', 'P100a · bf16 · 32²']);
  await expect(dialog.locator('.recharts-line')).toHaveCount(2);

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
});

test('charts view only mounts the charts near the viewport', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('thead th').first()).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Charts', exact: true }).click();
  const charts = page.locator('.recharts-surface');
  await expect(charts.first()).toBeVisible();
  const cards = await page.locator('h3').count();
  expect(cards).toBeGreaterThan(50); // one card per operation…
  const mounted = await charts.count();
  expect(mounted).toBeLessThan(20); // …but only a screenful of real charts

  await page.locator('h3').nth(40).scrollIntoViewIfNeeded();
  await expect.poll(() => charts.count()).toBeGreaterThan(mounted);
});

test('a persisted sort on a day that is no longer shown falls back to the name', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      'ttnn-dash:v1:sortConfig',
      JSON.stringify({ key: '2020-01-01', direction: 'desc' })
    );
  });
  await page.goto('/');
  const header = page.getByRole('columnheader', { name: 'Operation' });
  await expect(header).toBeVisible({ timeout: 15_000 });
  await expect(header).toHaveAttribute('aria-sort', 'ascending');
  const names = await page.locator('tbody tr td:first-child span.truncate').allTextContents();
  expect(names.length).toBeGreaterThan(10);
  expect(names).toEqual([...names].sort());
});

test('preferences of an unexpected shape fall back to defaults instead of a blank page', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  await page.addInitScript(() => {
    localStorage.setItem('ttnn-dash:v1:selectedCategories', JSON.stringify('Unary'));
    localStorage.setItem('ttnn-dash:v1:selectedUnit', JSON.stringify('parsecs'));
    localStorage.setItem('ttnn-dash:v1:viewMode', JSON.stringify({ mode: 'table' }));
    localStorage.setItem('ttnn-dash:v1:showAllColumns', JSON.stringify('yes'));
  });
  await page.goto('/');
  await expect(page.getByRole('columnheader', { name: 'Operation' })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'ns', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect(await page.locator('tbody tr').count()).toBeGreaterThan(10);
  expect(pageErrors).toEqual([]);
});

test('a link opens the named combos and operation chart, then leaves the address bar clean', async ({ page }) => {
  // The link wins over what was saved on this device.
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('seeded')) {
      localStorage.setItem('ttnn-dash:v1:combos', JSON.stringify(['fp32_32x32']));
      sessionStorage.setItem('seeded', '1');
    }
  });
  await page.goto('/?combos=bf16_32x32,p100a_bf16_32x32,bogus&op=relu');
  const dialog = page.getByRole('dialog', { name: 'relu performance trend' });
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await expect(dialog.getByRole('list', { name: 'Chart legend' }).getByRole('listitem')).toHaveText([
    'N150 · bf16 · 32²',
    'P100a · bf16 · 32²',
  ]);
  await expect(page.getByRole('checkbox', { name: /N150 · fp32 · 32²/ })).not.toBeChecked();
  expect(new URL(page.url()).search).toBe('');

  // "Copy link" produces the link that leads back here.
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await dialog.getByRole('button', { name: 'Copy link' }).click();
  await expect(dialog.getByText('Link copied')).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(new URL(copied).search).toBe('?combos=bf16_32x32%2Cp100a_bf16_32x32&op=relu');

  // Closing it is final: the chart does not come back, and a reload keeps the
  // combos but does not reopen the chart.
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await page.reload();
  await expect(page.getByRole('checkbox', { name: /P100a · bf16 · 32²/ })).toBeChecked({ timeout: 15_000 });
  await expect(page.getByRole('columnheader', { name: 'Operation' })).toBeVisible({ timeout: 15_000 });
  await expect(dialog).toBeHidden();
});

test('a link with nothing valid in it is ignored', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  await page.goto('/?combos=nope&op=%3Cimg%20src%3Dx%3E&q=relu');
  const search = page.getByRole('searchbox', { name: 'Search operations' });
  await expect(search).toHaveValue('relu', { timeout: 15_000 });
  await expect(page.getByRole('checkbox', { name: /N150 · bf16 · 32²/ })).toBeChecked();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test('Tab stays inside an open dialog', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Subscribe to performance alerts' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Performance Alerts' });
  await expect(dialog).toBeFocused();
  const inside = () => dialog.evaluate((el) => el.contains(document.activeElement));

  // Backwards from the top wraps to the last control…
  await page.keyboard.press('Shift+Tab');
  await expect(dialog.getByRole('button', { name: 'Subscribe to alerts' })).toBeFocused();
  // …forwards from the last wraps to the first…
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', { name: 'Close' })).toBeFocused();
  // …and a full lap never lands on the page behind.
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press('Tab');
    expect(await inside()).toBe(true);
  }
});

test('Escape closes the category and export menus and returns focus', async ({ page }) => {
  await page.goto('/');
  const filter = page.getByRole('button', { name: /Filter Categories/ });
  await expect(filter).toBeVisible({ timeout: 15_000 });
  await filter.click();
  await expect(filter).toHaveAttribute('aria-expanded', 'true');
  await page.getByRole('checkbox', { name: 'Ternary', exact: true }).focus();
  await page.keyboard.press('Escape');
  await expect(filter).toHaveAttribute('aria-expanded', 'false');
  await expect(filter).toBeFocused();

  const exportButton = page.getByRole('button', { name: /Export CSV/ });
  await exportButton.click();
  await expect(page.getByText('Latest Day Only')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByText('Latest Day Only')).toBeHidden();
});

test('a missed nightly run is called out, with the combo and the date', async ({ page }) => {
  // Pin the clock relative to the newest result in the data, so the test does
  // not depend on how old the checked-in data is when CI runs.
  const index = await (await page.request.get('/data/workflow/index.json')).json();
  const measured = index.combos.bf16_32x32.files[0].measurement_date;
  const day = measured.slice(0, 10);
  const HOUR = 3_600_000;

  await page.clock.setFixedTime(new Date(Date.parse(measured) + 6 * HOUR));
  await page.goto('/');
  await expect(page.getByRole('columnheader', { name: 'Operation' })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(/No new result for/)).toHaveCount(0);

  // Same data, read five days later.
  await page.clock.setFixedTime(new Date(Date.parse(measured) + 5 * 24 * HOUR));
  await page.reload();
  await expect(page.getByText(`No new result for N150 · bf16 · 32² since ${day}`)).toBeVisible({
    timeout: 15_000,
  });
});

test('a render crash shows a recovery screen, not a blank page', async ({ page }) => {
  // A result file with a row the dashboard cannot read.
  await page.route('**/data/latest/latest_bf16_32x32.json', (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ metadata: { measurement_date: '2026-01-01T00:00:00' }, results: [null] }),
    })
  );
  await page.goto('/');
  const alert = page.getByRole('alert');
  await expect(alert.getByRole('heading', { name: 'Something went wrong' })).toBeVisible({ timeout: 15_000 });
  await expect(alert.getByRole('button', { name: 'Reload', exact: true })).toBeVisible();
  await expect(alert.getByRole('button', { name: 'Reset saved view and reload' })).toBeVisible();
});

for (const width of [1024, 1280]) {
  test.describe(`laptop width ${width}px`, () => {
    test.use({ viewport: { width, height: 800 } });

    test('the table controls stay inside their card and the page does not scroll sideways', async ({ page }) => {
      await page.goto('/');
      const last = page.getByRole('button', { name: 'Degraded', exact: true });
      await expect(last).toBeVisible({ timeout: 15_000 });
      const { buttonRight, cardRight, pageOverflows } = await last.evaluate((button) => ({
        buttonRight: button.getBoundingClientRect().right,
        cardRight: button.closest('.card').getBoundingClientRect().right,
        pageOverflows: document.documentElement.scrollWidth > window.innerWidth,
      }));
      expect(buttonRight).toBeLessThanOrEqual(cardRight);
      expect(pageOverflows).toBe(false);
    });
  });
}
