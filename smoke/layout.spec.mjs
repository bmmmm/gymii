import { test, expect } from '@playwright/test';
import {
  seedDemoGym, startWorkoutAt, ROUTES, findOverflow, measure,
} from './fixtures.mjs';

const NARROW = { width: 320, height: 640 }; // the smallest phone still in use

// Scenario 4.
test('no route scrolls sideways at 320px', async ({ page }) => {
  await page.setViewportSize(NARROW);
  await seedDemoGym(page);
  for (const route of ROUTES) {
    await page.goto(`/#${route}`);
    await expect(page.locator('#view h1, #view .tile')).not.toHaveCount(0);
    expect(await page.evaluate(findOverflow), `route #${route} overflows`).toBeNull();
  }
});

// Scenario 5. Exactly this regression — 48×43 on undo/redo, 65×43 on
// "+ Set" — was found by hand last round. The value of the test is that a
// third exception has to be entered in measure() (fixtures.mjs) DELIBERATELY.
test('every touch target is 44px and every field 16px', async ({ page }) => {
  await page.setViewportSize(NARROW);
  await seedDemoGym(page);
  for (const route of ROUTES) {
    await page.goto(`/#${route}`);
    await expect(page.locator('#view h1, #view .tile')).not.toHaveCount(0);
    const { small, tiny } = await page.evaluate(measure);
    expect(small, `undersized touch targets on #${route}`).toEqual([]);
    expect(tiny, `fields iOS would zoom into on #${route}`).toEqual([]);
  }
});

// The logging screen is where the thumb spends the workout, and it is not
// a route — only a started workout gets you there.
test('the logging screen holds the same rules', async ({ page }) => {
  await page.setViewportSize(NARROW);
  await seedDemoGym(page);
  await startWorkoutAt(page, 1);
  expect(await page.evaluate(findOverflow), 'the log screen overflows').toBeNull();
  const { small, tiny } = await page.evaluate(measure);
  expect(small, 'undersized touch targets on the log screen').toEqual([]);
  expect(tiny, 'fields iOS would zoom into on the log screen').toEqual([]);
});

// findOverflow cannot see this one: #view clips sideways, so a control
// pushed past its edge is simply cut off. The machine's actions once shared
// a row with its name, and a long name ("Abdominal crunch") pushed 🏁 out.
test('the log screen keeps its actions on screen, armed too, and follows the lead after the goal', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await seedDemoGym(page);
  // one set at #11 first: an open stop, so #10 has a Next to hand the lead
  // to (a free workout without a habit has none — its set form keeps leading)
  await startWorkoutAt(page, 11);
  await page.locator('#log-set').click();
  await page.locator('.overlay').click({ position: { x: 5, y: 5 } });
  await page.locator('#change-machine').click();
  await page.locator('.pick-num').fill('10');
  await page.locator('.pick-go').click();
  await expect(page.locator('.machine-head')).toContainText('Abdominal crunch');
  const onScreen = async (sel, bottom = 568) => {
    const box = await page.locator(sel).boundingBox();
    expect(box.x, `${sel} starts on screen`).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, `${sel} ends on screen`).toBeLessThanOrEqual(320);
    expect(box.y, `${sel} is below the top`).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height, `${sel} is above ${bottom}`).toBeLessThanOrEqual(bottom);
  };
  for (const sel of ['#edit-machine', '#locate-current', '#log-finish']) await onScreen(sel);
  await page.locator('#log-finish').click(); // armed: a word, not a glyph
  await expect(page.locator('#log-finish')).toHaveText('Save?'); // a set is logged: finishing saves
  await onScreen('#log-finish');
  expect(await page.evaluate(() => document.querySelector('#view').scrollLeft)).toBe(0);
  // let the guard lapse rather than tap it away: a second tap would finish
  await expect(page.locator('#log-finish')).toHaveText('🏁', { timeout: 6000 });

  // the goal's last set hands the lead to Next — and the view goes with it,
  // above the tabbar, through the rest screen's close as well
  const tabbarTop = (await page.locator('#tabbar').boundingBox()).y;
  for (let i = 0; i < 3; i += 1) {
    await page.locator('#log-set').click();
    await page.locator('.overlay').click({ position: { x: 5, y: 5 } });
    await expect(page.locator('.overlay')).toHaveCount(0);
  }
  await expect(page.locator('#next-machine')).toHaveClass(/btn-primary/);
  await onScreen('#next-machine', tabbarTop);
});

// True black (Settings → Display): the chip flips html[data-theme], the
// choice survives a reload (device-local setting, applied before the first
// render), and every route keeps the same layout rules in it.
test('True black switches the theme and every route still holds the rules', async ({ page }) => {
  await page.setViewportSize(NARROW);
  await seedDemoGym(page);
  await page.goto('/#settings');
  await page.locator('#theme-chips .chip[data-theme="black"]').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'black');
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgb(0, 0, 0)');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'black');
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#000000');
  for (const route of ROUTES) {
    await page.goto(`/#${route}`);
    await expect(page.locator('#view h1, #view .tile')).not.toHaveCount(0);
    expect(await page.evaluate(findOverflow), `route #${route} overflows in True black`).toBeNull();
    const { small, tiny } = await page.evaluate(measure);
    expect(small, `undersized touch targets on #${route} in True black`).toEqual([]);
    expect(tiny, `fields iOS would zoom into on #${route} in True black`).toEqual([]);
  }
  await page.goto('/#settings');
  await page.locator('#theme-chips .chip[data-theme="dark"]').click();
  await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'black');
});

// First paint: js/theme-boot.js (a classic script in <head>) stamps the theme
// BEFORE the deferred app.js module exists. Proof by subtraction — app.js is
// aborted, so nothing but the boot script can have set the attribute.
test('True black is on <html> without app.js, the default theme stays untouched', async ({ page }) => {
  await page.route('**/js/app.js', (route) => route.abort());
  const seed = (theme) => page.addInitScript((t) => {
    try { localStorage.setItem('gymii.settings', JSON.stringify({ theme: t })); } catch { /* about:blank */ }
  }, theme);
  await seed('black');
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'black');
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#000000');
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgb(0, 0, 0)');

  // a stored default theme is a no-op (this init script runs after the first
  // and overwrites it before the page's own scripts)
  await seed('dark');
  await page.goto('/?default');
  await expect(page.locator('html')).not.toHaveAttribute('data-theme', /.*/);
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#0f1216');
});

// 🎲 in the machine picker: a 44px chip that fills the number and says
// why — and starts nothing (the start stays the action button's job).
test('the picker\'s 🎲 suggests a machine and starts nothing', async ({ page }) => {
  await page.setViewportSize(NARROW);
  await seedDemoGym(page);
  await page.locator('#hub-start').click();
  await page.locator('.pick-surprise').click();
  await expect(page.locator('.pick-num')).toHaveValue(/^\d+$/);
  await expect(page.locator('.pick-err')).toHaveText(/^🎲 #\d+ /);
  expect(await page.evaluate(() => Object.keys(localStorage).some((k) => k.endsWith('.active')
    && localStorage.getItem(k) !== 'null')), 'no workout was started').toBe(false);
  expect(await page.evaluate(findOverflow), 'the start screen overflows').toBeNull();
  const { small, tiny } = await page.evaluate(measure);
  expect(small, 'undersized touch targets on the start screen').toEqual([]);
  expect(tiny, 'fields iOS would zoom into on the start screen').toEqual([]);
});

// An assisted machine (the demo's #17): the log screen speaks assist, its
// Goal chips are 44px and a tap says the goal on the machine.
test('the assisted log screen holds the rules and its goal chips work', async ({ page }) => {
  await page.setViewportSize(NARROW);
  await seedDemoGym(page);
  await startWorkoutAt(page, 17);
  await expect(page.locator('.next-set .label').first()).toHaveText('Assist');
  await expect(page.locator('#assist-goal .chip.sel')).toHaveText('Less assist');
  expect(await page.evaluate(findOverflow), 'the assisted log screen overflows').toBeNull();
  const { small, tiny } = await page.evaluate(measure);
  expect(small, 'undersized touch targets on the assisted log screen').toEqual([]);
  expect(tiny, 'fields iOS would zoom into on the assisted log screen').toEqual([]);
  await page.locator('#assist-goal .chip[data-goal="endurance"]').click();
  await expect(page.locator('#assist-goal .chip.sel')).toHaveText('More reps');
  expect(await page.evaluate(async () => {
    const store = await import('/js/store.js');
    return store.getLayout().machines.find((m) => m.num === 17).assistGoal;
  })).toBe('endurance');
});
