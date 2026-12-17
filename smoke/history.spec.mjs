import { test, expect } from '@playwright/test';
import { seedDemoGym, findOverflow, measure } from './fixtures.mjs';

// History on the demo gym: twelve weeks of bars, machine chips, a stamped
// last month (so there are routes), at the smallest phone width in use.
test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await seedDemoGym(page);
  await page.goto('/#history');
  await page.locator('#week-chart svg').waitFor();
});

test('a machine row opens the progress chart for that machine, a second tap closes it', async ({ page }) => {
  const row = page.locator('#machine-chips .prog-row').nth(1);
  const name = (await row.locator('.pr-name').textContent()).trim();
  await row.click();
  await expect(row).toHaveAttribute('aria-expanded', 'true');
  await expect.poll(() => page.locator('#chart svg').getAttribute('aria-label')).toContain(name);
  await expect(page.locator('#machine-chips .prog-detail')).toHaveCount(1);
  await row.click();
  await expect(page.locator('#machine-chips .prog-detail')).toHaveCount(0);
  await expect(row).toHaveAttribute('aria-expanded', 'false');
});

test('a bar picks its week: title, number and list follow', async ({ page }) => {
  await page.locator('#week-chart .c-bar').nth(8).click();
  await expect(page.locator('#week-title')).toHaveText(/^Week of /);
  await page.locator('#week-tiles [data-metric="workouts"]').click();
  const n = Number(await page.locator('#week-hero .hero-value b').textContent());
  expect(n, 'the demo trains in that week — an empty one would prove nothing').toBeGreaterThan(0);
  await expect(page.locator('#week-list details.workout')).toHaveCount(n);
});

test('the Workouts screen holds 44px targets, 16px fields, no sideways scroll', async ({ page }) => {
  await page.locator('#open-workouts').click();
  await expect(page.locator('#view h1')).toHaveText('Workouts');
  expect(await page.evaluate(findOverflow), 'the Workouts screen overflows').toBeNull();
  const { small, tiny } = await page.evaluate(measure);
  expect(small, 'undersized touch targets on the Workouts screen').toEqual([]);
  expect(tiny, 'fields iOS would zoom into on the Workouts screen').toEqual([]);
});

// No other spec opens the editor, so measure() never saw its controls —
// the machine ✕ (.entry-del) sat at 26x21 unnoticed.
test('the workout editor holds 44px targets, 16px fields, no sideways scroll', async ({ page }) => {
  await page.locator('#open-workouts').click();
  const first = page.locator('#workout-list details.workout').first();
  await first.locator('summary').click();
  await first.locator('.edit-w').click();
  await expect(page.locator('#workout-list .entry-del').first()).toBeVisible();
  expect(await page.evaluate(findOverflow), 'the editor overflows').toBeNull();
  const { small, tiny } = await page.evaluate(measure);
  expect(small, 'undersized touch targets in the workout editor').toEqual([]);
  expect(tiny, 'fields iOS would zoom into in the workout editor').toEqual([]);
});

test('one period switch drives the bars; the overview holds 44px targets and no sideways scroll', async ({ page }) => {
  await expect(page.locator('#week-chart .c-bar')).toHaveCount(12);
  await page.locator('#range-chips [data-range="4w"]').click();
  await expect(page.locator('#week-chart .c-bar')).toHaveCount(4);
  await expect(page.locator('#range-chips [data-range="4w"]')).toBeFocused();
  await page.locator('#path-toggle').click(); // measured with the fold open
  await expect(page.locator('#path-map .path-leg')).not.toHaveCount(0);
  expect(await page.evaluate(findOverflow), 'the overview overflows').toBeNull();
  const { small, tiny } = await page.evaluate(measure);
  expect(small, 'undersized touch targets on the overview').toEqual([]);
  expect(tiny, 'fields iOS would zoom into on the overview').toEqual([]);
});

test('a row of the Workouts card opens that workout', async ({ page }) => {
  const row = page.locator('#recent-list .recent-row').nth(1);
  await row.click();
  await expect(page.locator('#view h1')).toHaveText('Workouts');
  await expect(page.locator('#workout-list details.workout[open]')).toHaveCount(1);
});

test('the walking-paths card is a fold and draws the latest route once opened', async ({ page }) => {
  await expect(page.locator('#path-map')).toHaveCount(0);
  await page.locator('#path-toggle').click();
  await expect(page.locator('#path-toggle')).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#path-chips .chip.sel')).toHaveText(/^[A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2}$/);
  await expect(page.locator('#path-map .path-leg')).not.toHaveCount(0);
});
