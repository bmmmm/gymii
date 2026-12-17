// Pairing end to end with REAL QR codes: device A turns sync on and shows
// "Pair another device" — the QR the app itself draws, screenshotted as
// pixels — and device B pairs from that picture, once the way a phone's
// camera app does it (the decoded #pair= link opens gymii) and once with
// the in-app scanner filming it. Neither path may need a Pair tap. The
// server is a fake with the real token semantics (invites, self,
// lastSeenAt recorded after the answer, retire), shared by both devices.
import { test, expect } from '@playwright/test';
import { watchForFailures } from './fixtures.mjs';

const SERVER = 'https://sync.example.org';

function fakeServer() {
  const state = { tokens: new Map(), blobs: new Map(), n: 0 };
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, If-Match, If-None-Match, Content-Type',
    'Access-Control-Allow-Methods': 'GET, PUT, POST, PATCH, DELETE, OPTIONS',
    'Access-Control-Expose-Headers': 'ETag',
  };
  const mint = (name, kind) => {
    state.n += 1;
    const token = `tok-${state.n}`;
    state.tokens.set(token, {
      hash: String(state.n).padStart(64, '0'), name, kind, mintedAt: new Date().toISOString(),
    });
    return token;
  };
  state.adminToken = mint('first phone');
  const json = (route, status, body, extra = {}) => route.fulfill({
    status, headers: { ...cors, 'Content-Type': 'application/json', ...extra }, body: JSON.stringify(body),
  });
  const handler = async (route) => {
    const req = route.request();
    const method = req.method();
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const auth = String(req.headers().authorization ?? '').replace(/^Bearer /, '');
    const me = state.tokens.get(auth);
    if (!me) return json(route, 401, { error: 'a valid bearer token is required' });
    const seen = () => { me.lastSeenAt = new Date().toISOString(); };
    const path = new URL(req.url()).pathname;
    try {
      if (path === '/v1/tokens' && method === 'GET') {
        return await json(route, 200, [...state.tokens.entries()].map(([t, d]) => ({
          ...d, self: t === auth,
        })));
      }
      if (path === '/v1/tokens' && method === 'POST') {
        const body = JSON.parse(req.postData() || '{}');
        return await json(route, 201, { token: mint(body.name, body.kind) });
      }
      if (path.startsWith('/v1/tokens/') && method === 'PATCH') {
        const hash = decodeURIComponent(path.slice('/v1/tokens/'.length));
        const hit = [...state.tokens.entries()].find(([, d]) => d.hash === hash);
        if (!hit) return await route.fulfill({ status: 404, headers: cors });
        hit[1].name = String(JSON.parse(req.postData()).name).trim();
        return await json(route, 200, { ...hit[1], self: hit[0] === auth });
      }
      if (path.startsWith('/v1/tokens/') && method === 'DELETE') {
        const hash = decodeURIComponent(path.slice('/v1/tokens/'.length));
        const hit = [...state.tokens.entries()].find(([, d]) => d.hash === hash);
        if (!hit) return await route.fulfill({ status: 404, headers: cors });
        state.tokens.delete(hit[0]);
        return await route.fulfill({ status: 204, headers: cors });
      }
      const id = path.match(/^\/v1\/gyms\/([A-Za-z0-9_-]+)$/)?.[1];
      if (id && method === 'GET') {
        const blob = state.blobs.get(id);
        if (!blob) return await route.fulfill({ status: 404, headers: cors, body: '{}' });
        return await route.fulfill({
          status: 200, headers: { ...cors, 'Content-Type': 'application/json', ETag: `"${blob.rev}"` }, body: blob.body,
        });
      }
      if (id && method === 'PUT') {
        const have = state.blobs.get(id)?.rev ?? 0;
        if (String(req.headers()['if-match']) !== `"${have}"`) {
          return await json(route, 409, { error: 'stale' }, { ETag: `"${have}"` });
        }
        state.blobs.set(id, { rev: have + 1, body: req.postData() });
        return await json(route, 200, { gymId: id, revision: have + 1, updatedAt: new Date().toISOString() },
          { ETag: `"${have + 1}"` });
      }
      if (path === '/v1/gyms' && method === 'GET') {
        return await json(route, 200, [...state.blobs.entries()].map(([gymId, b]) => ({
          gymId, revision: b.rev, updatedAt: new Date().toISOString(),
        })));
      }
      return await json(route, 404, { error: 'nope' });
    } finally {
      seen(); // after the answer, like gymii-sync
    }
  };
  return { state, handler };
}

// Device A: a gym with one logged workout, sync on, "Pair another device".
// Returns the QR exactly as A's screen shows it, as PNG bytes.
async function deviceAShowsQr(browser, server) {
  const ctx = await browser.newContext();
  await ctx.route(`${SERVER}/**`, server.handler);
  const a = await ctx.newPage();
  await a.goto('/#settings');
  await a.evaluate(async () => {
    const store = await import('/js/store.js');
    store.saveWorkouts([{ id: 'w_a', date: '2026-12-01', startedAt: Date.parse('2026-12-01T10:00:00Z'), entries: [] }]);
  });
  await a.reload();
  await a.locator('#sync-server').fill(SERVER);
  await a.locator('#sync-token').fill(server.state.adminToken);
  await a.locator('#sync-enable').click();
  await expect(a.locator('#sync-now')).toBeVisible();
  await a.reload(); // the once-shown own code goes; the card offers pairing
  await a.locator('#sync-pair-new').click();
  const qr = a.locator('.sync-qr');
  await expect(qr).toBeVisible();
  return { ctx, a, png: await qr.screenshot() };
}

// Decodes a picture with the app's own decoder, inside a page.
const decodePng = (page, png) => page.evaluate(async (b64) => {
  const { decodeQr } = await import('/js/qrscan.js');
  // createImageBitmap: the app's CSP keeps data: URLs out of <img>
  const img = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0))]));
  const pad = 40;
  const c = document.createElement('canvas');
  c.width = img.width + 2 * pad;
  c.height = img.height + 2 * pad;
  const g = c.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(img, pad, pad);
  return decodeQr(g.getImageData(0, 0, c.width, c.height));
}, png.toString('base64'));

// The other device: fresh storage, the same fake server.
async function deviceB(browser, server) {
  const ctx = await browser.newContext();
  await ctx.route(`${SERVER}/**`, server.handler);
  return { ctx, b: await ctx.newPage() };
}

const pairedWithAs = async (b) => {
  await expect(b.locator('#sync-now')).toBeVisible();
  await expect(b.locator('#sync-msg')).toContainText('Paired with sync.example.org.');
  // A's workout arrived: the merge ran, nothing tapped but the scan
  const n = await b.evaluate(async () => (await import('/js/store.js')).getWorkouts().length);
  expect(n, "A's workout synced over").toBe(1);
};

test("camera app: A's QR opens gymii on B, which pairs without a tap", async ({ browser }) => {
  const server = fakeServer();
  const { ctx: ca, a, png } = await deviceAShowsQr(browser, server);
  const { ctx: cb, b } = await deviceB(browser, server);
  const { consoleErrors } = watchForFailures(b);
  await b.goto('/');
  const link = await decodePng(b, png);
  expect(link, 'the QR on A carries a pairing link').toMatch(/#pair=gymii-sync%3Av1%3A/);
  // the camera app opens the link: same origin as this test server
  await b.goto(`/${link.slice(link.indexOf('#'))}`);
  await pairedWithAs(b);
  await expect(b).toHaveURL(/#settings$/); // the credential left the URL
  // the overview on B: both devices, without a tap; the invite was retired
  // which one am I holding: badged, and first whatever the server's order
  await expect(b.locator('.device.self .device-badge')).toHaveText('This device');
  await expect(b.locator('.device').first()).toHaveClass(/\bself\b/);
  await expect(b.locator('.device.self')).toHaveCount(1);
  await expect(b.locator('#sync-devices-body')).toContainText('first phone');
  await expect(b.locator('#sync-devices-body')).toContainText('2 devices on this account');
  // A still shows the pairing code — "Done" is its way out (it used to stay
  // until a reload): the code leaves, both code buttons return, and the
  // list is asked again, so the device that just paired is on it
  await expect(a.locator('#sync-pair-new')).toHaveCount(0);
  await a.locator('#sync-copy').click();
  await a.locator('#sync-code-done').click();
  await expect(a.locator('#sync-code-out')).toHaveCount(0);
  await expect(a.locator('#sync-pair-new')).toBeInViewport();
  await expect(a.locator('#sync-show-code')).toBeVisible();
  await expect(a.locator('#sync-devices-body')).toContainText('2 devices on this account');
  // B names itself; the name lives on the server, so A reads it too
  await b.locator('.device.self').getByRole('button', { name: /^Edit/ }).click();
  await expect(b.locator('#sync-device-name')).toBeFocused();
  await b.locator('#sync-device-name').fill('Gym phone');
  await b.locator('#sync-device-name').press('Enter');
  await expect(b.locator('#sync-devices-body')).toContainText('Gym phone This device');
  await expect(b.locator('#sync-device-name')).toHaveCount(0);
  await a.locator('#sync-devices-refresh').click();
  await expect(a.locator('#sync-devices-body')).toContainText('Gym phone');
  // Revoke waits behind Edit, two taps — never for the device itself
  await expect(a.locator('[data-revoke]')).toHaveCount(0);
  await a.locator('.device', { hasText: 'Gym phone' }).getByRole('button', { name: /^Edit/ }).click();
  await a.getByRole('button', { name: 'Phone', exact: true }).click(); // a chip fills the field
  await expect(a.locator('#sync-device-name')).toHaveValue('Phone');
  await a.locator('[data-revoke]').click();
  await expect(a.locator('#sync-devices-body')).toContainText('2 devices on this account');
  await a.locator('[data-revoke]').click();
  await expect(a.locator('#sync-devices-body')).toContainText('1 device on this account');
  expect(consoleErrors.filter((e) => !e.includes('status of 404'))).toEqual([]);
  await ca.close();
  await cb.close();
});

test("in-app scanner: B films A's QR and pairs without a tap", async ({ browser }) => {
  const server = fakeServer();
  const { ctx: ca, png } = await deviceAShowsQr(browser, server);
  const { ctx: cb, b } = await deviceB(browser, server);
  await b.goto('/#settings');
  // the camera films A's screen: the screenshot, on a dark desk
  await b.evaluate(async (b64) => {
    const img = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0))]));
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 480;
    const ctx = canvas.getContext('2d');
    const side = Math.min(400, img.width);
    const draw = () => {
      ctx.fillStyle = '#333';
      ctx.fillRect(0, 0, 640, 480);
      ctx.fillStyle = '#fff';
      ctx.fillRect((640 - side) / 2 - 20, (480 - side) / 2 - 20, side + 40, side + 40);
      ctx.drawImage(img, (640 - side) / 2, (480 - side) / 2, side, side);
      requestAnimationFrame(draw);
    };
    draw();
    navigator.mediaDevices.getUserMedia = async () => canvas.captureStream(15);
  }, png.toString('base64'));
  await b.locator('#sync-scan').click();
  await pairedWithAs(b);
  await ca.close();
  await cb.close();
});

test('Paste sync code: one tap from the clipboard to paired', async ({ browser }) => {
  const server = fakeServer();
  const { ctx: ca, a } = await deviceAShowsQr(browser, server);
  const code = await a.locator('#sync-code-out').textContent();
  const { ctx: cb, b } = await deviceB(browser, server);
  await b.goto('/#settings');
  await b.evaluate((c) => { navigator.clipboard.readText = async () => c; }, code);
  await b.locator('#sync-paste').click();
  await pairedWithAs(b);
  await ca.close();
  await cb.close();
});
