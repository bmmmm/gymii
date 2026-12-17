import { test, expect } from '@playwright/test';
import { seedDemoGym, ROUTES, findOverflow, measure } from './fixtures.mjs';

// The desktop window (style.css, "desktop window"): from 960px the tabbar
// is a rail and a view with `.cols` sets its cards side by side. The
// project emulates a phone, so each test states its own window.
const DESK = { width: 1280, height: 800 };
const BELOW = { width: 900, height: 800 }; // one step under the breakpoint

const box = (page, sel) => page.locator(sel).first().boundingBox();

test('a desktop window gets the rail, and no route scrolls sideways', async ({ page }) => {
  await page.setViewportSize(DESK);
  await seedDemoGym(page);
  const rail = await box(page, '#tabbar');
  expect(rail.x, 'the rail sits on the left edge').toBe(0);
  expect(rail.height, 'and runs the whole height').toBe(DESK.height);
  expect(rail.width).toBeLessThan(260);
  for (const route of ROUTES) {
    await page.goto(`/#${route}`);
    await expect(page.locator('#view h1, #view .tile')).not.toHaveCount(0);
    expect(await page.evaluate(findOverflow), `route #${route} overflows`).toBeNull();
    const view = await box(page, '#view > :first-child');
    expect(view.x, `#${route} starts right of the rail`).toBeGreaterThanOrEqual(rail.width);
    const { small, tiny } = await page.evaluate(measure);
    expect(small, `undersized targets on #${route}`).toEqual([]);
    expect(tiny, `undersized fields on #${route}`).toEqual([]);
  }
});

test('cards sit side by side on a desktop and stack below the breakpoint', async ({ page }) => {
  await page.setViewportSize(DESK);
  await seedDemoGym(page);
  await page.goto('/#history');
  let week = await box(page, '#week-card');
  let progress = await box(page, '#progress-card');
  expect(progress.y, 'same row').toBe(week.y);
  expect(progress.x, 'second column').toBeGreaterThan(week.x + week.width);

  await page.setViewportSize(BELOW);
  week = await box(page, '#week-card');
  progress = await box(page, '#progress-card');
  expect(progress.x, 'one column').toBe(week.x);
  expect(progress.y, 'in source order').toBeGreaterThanOrEqual(week.y + week.height);
  const bar = await box(page, '#tabbar');
  expect(bar.y + bar.height, 'the tabbar is back at the bottom').toBe(BELOW.height);
  expect(bar.width).toBe(BELOW.width);
});

test('the Train hub fills a desktop window and stays tiles-only below it', async ({ page }) => {
  await page.setViewportSize(DESK);
  await seedDemoGym(page);
  await page.goto('/#train');
  const desk = page.locator('.hub-desk');
  await expect(desk).toBeVisible();
  const grid = await box(page, '.tile-grid');
  const plans = await box(page, '.hub-desk .card');
  expect(plans.y, 'under the tiles').toBeGreaterThanOrEqual(grid.y + grid.height);
  await expect(desk.locator('.hub-recent')).not.toHaveCount(0);

  await page.setViewportSize(BELOW);
  await expect(desk, 'a phone keeps the tiles alone').toBeHidden();

  await page.setViewportSize(DESK);
  await desk.locator('#hub-all-workouts').click();
  await expect(page).toHaveURL(/#history$/);
  await page.goto('/#train');
  await desk.locator('.plan-start').first().click();
  await expect(desk, 'a plan starts straight from the hub').toHaveCount(0);
});

test('a workout on a desktop: the exercises beside the form, and the keys work', async ({ page }) => {
  await page.setViewportSize(DESK);
  await seedDemoGym(page);
  await page.goto('/#train');
  await page.locator('.hub-desk .plan-start').first().click();
  const form = await box(page, '.next-set');
  const side = await box(page, '.log-side');
  expect(side.x, 'the exercises sit right of the form').toBeGreaterThanOrEqual(form.x + form.width);
  await expect(page.locator('.log-side .plan-row.here'), 'the block being logged is marked').toHaveCount(1);
  expect(await page.evaluate(findOverflow)).toBeNull();

  // ↑ is the field's own +, Enter logs the set, Escape closes and goes back
  const weight = page.locator('#set-weight');
  await weight.focus();
  const before = Number(await weight.getAttribute('placeholder').then((p) => p.replace(/[()]/g, '')));
  await page.keyboard.press('ArrowUp');
  expect(Number(await weight.inputValue())).toBeGreaterThan(before);
  await page.keyboard.press('Enter');
  await expect(page.locator('#sets-list .set-row')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(page.locator('.overlay'), 'Escape closes the rest overlay').toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('#view h1'), 'and then goes back').toHaveText('Workout');

  // a row of the side column opens that exercise
  await page.locator('.plan-row').nth(1).click();
  await expect(page.locator('.log-side .plan-row.here')).toHaveAttribute('data-i', '1');

  await page.setViewportSize(BELOW);
  await expect(page.locator('.log-side'), 'a phone keeps the form alone').toBeHidden();
});

test('the rail carries the Gym, the phone tabbar does not', async ({ page }) => {
  await page.setViewportSize(DESK);
  await seedDemoGym(page);
  const gym = page.locator('#tabbar a[data-tab="gym"]');
  await gym.click();
  await expect(page).toHaveURL(/#gym$/);
  await expect(gym).toHaveAttribute('aria-current', 'page');
  // a narrow screen keeps the wide column's left edge
  const wide = await box(page, '#view h1');
  await page.goto('/#train');
  await page.locator('#hub-plans').click();
  const narrow = await box(page, '#view h1');
  expect(Math.abs(narrow.x - wide.x), 'one left edge for every screen').toBeLessThanOrEqual(1);
  await page.setViewportSize(BELOW);
  await expect(gym).toBeHidden();
});

test('the floor plan editor keeps the rail and puts the item card beside the plan', async ({ page }) => {
  await page.setViewportSize(DESK);
  await seedDemoGym(page);
  await page.goto('/#gym');
  await page.locator('#map-open').click();
  await expect(page.locator('#tabbar'), 'a rail costs the plan no height').toBeVisible();
  const floor = await box(page, 'svg.floor');
  const props = await box(page, '#props');
  expect(props.x, 'the card is right of the plan').toBeGreaterThanOrEqual(floor.x + floor.width);
  expect(floor.y + floor.height, 'the plan fits the window').toBeLessThanOrEqual(DESK.height);
  expect(await page.evaluate(findOverflow)).toBeNull();
});
