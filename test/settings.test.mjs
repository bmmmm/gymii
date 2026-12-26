// Logic-level test for the Settings "Sync" card (M1, docs/sync-plan.md):
// the demo gym never gets one, turning sync on shows the sync code exactly
// once, a malformed code becomes a readable line instead of an uncaught
// rejection, and turning sync off drops the credentials but not the data.
// The network is stubbed at `fetch` (the real js/sync.js runs, WebCrypto
// included) — stubbing the module would only pin the test against itself.
// Run with: node test/settings.test.mjs
import './helpers/localstorage.mjs'; // FIRST: installs the stub
import { strict as assert } from 'node:assert';

// --- the fake blob server (docs/sync-protocol.md): 404 until the first PUT ---

const server = { blob: null, revision: 0, mode: null };
const response = (status, body, revision) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: {
    get: (n) => (n.toLowerCase() === 'etag' && revision != null ? `"${revision}"` : null),
  },
  json: async () => JSON.parse(JSON.stringify(body)),
});
globalThis.fetch = async (url, opts = {}) => {
  if (server.mode === 'offline') throw new TypeError('fetch failed');
  const method = opts.method ?? 'GET';
  // M3 token API — armed by setting server.tokens ([{token, hash, ...}])
  if (server.tokens && url.includes('/v1/tokens')) {
    if (method === 'GET') {
      const auth = opts.headers?.Authorization ?? '';
      return response(200, server.tokens.map(({ token, ...rest }) => ({
        ...rest, self: auth === `Bearer ${token}`,
      })));
    }
    if (method === 'POST') {
      const n = server.tokens.length + 1;
      const t = {
        token: `minted-${n}`,
        hash: '0'.repeat(60) + String(n).padStart(4, '0'),
        mintedAt: '2026-08-31T00:00:00Z',
        name: JSON.parse(opts.body || '{}').name ?? '',
      };
      server.tokens.push(t);
      const { token, ...rest } = t;
      return response(201, { token, ...rest });
    }
    if (method === 'PATCH') {
      if (server.noRename) return response(405); // a server older than the route
      const hit = server.tokens.find((t) => t.hash === url.split('/v1/tokens/')[1]);
      if (!hit) return response(404);
      hit.name = String(JSON.parse(opts.body).name).trim();
      const { token: _t, ...rest } = hit;
      return response(200, { ...rest, self: (opts.headers?.Authorization ?? '') === `Bearer ${hit.token}` });
    }
    if (method === 'DELETE') {
      const hash = url.split('/v1/tokens/')[1];
      const idx = server.tokens.findIndex((t) => t.hash === hash);
      if (idx === -1) return response(404);
      if (server.tokens.length === 1) return response(409);
      server.tokens.splice(idx, 1);
      return response(204);
    }
  }
  if (server.tokens && method === 'GET' && url.endsWith('/v1/gyms')) {
    return response(200, [...(server.blob
      ? [{ gymId: server.blob.gymId, revision: server.revision, updatedAt: 'x' }] : []), ...(server.foreign ?? [])]);
  }
  if (method === 'GET') {
    return server.blob ? response(200, server.blob, server.revision) : response(404);
  }
  if (method === 'PUT') {
    server.blob = JSON.parse(opts.body);
    server.revision += 1;
    return response(200, null, server.revision);
  }
  return response(405);
};

// The clipboard is a permission, not a given — both outcomes are UI states.
let clipboard = { text: null, fail: false };
Object.defineProperty(globalThis.navigator, 'clipboard', {
  configurable: true,
  value: {
    writeText: async (t) => {
      if (clipboard.fail) throw new Error('blocked');
      clipboard.text = t;
    },
  },
});

const store = await import(new URL('../app/js/store.js', import.meta.url).href);
const { renderSettings, setPendingPairCode, pairCodeFrom } = await import(new URL('../app/js/settings.js', import.meta.url).href);

// --- DOM stubs: stable per selector, stateful classList for the two-tap ---
// The stub answers EVERY selector, rendered or not (AGENTS.md), so every
// assertion below is against the rendered HTML or an element's own state.

const classListStub = () => {
  const set = new Set();
  return {
    add: (c) => set.add(c), remove: (c) => set.delete(c),
    toggle: () => {}, contains: (c) => set.has(c),
  };
};
const stubEl = () => {
  // memoised like root's, so a handler attached to a nested element is
  // still there when the test looks the element up again
  const kids = new Map();
  return {
    innerHTML: '', value: '', textContent: '', disabled: false, dataset: {}, listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; },
    querySelector(sel) {
      if (!kids.has(sel)) kids.set(sel, stubEl());
      return kids.get(sel);
    },
    querySelectorAll: () => [],
    classList: classListStub(),
  };
};
const byId = new Map();
const root = {
  innerHTML: '',
  querySelector(sel) {
    if (!byId.has(sel)) byId.set(sel, stubEl());
    return byId.get(sel);
  },
  querySelectorAll: () => [],
};

// --- fixture: one real gym with a machine and a workout worth keeping ---

const layout = store.newLayout('Home gym');
layout.machines.push({
  id: 'm1', num: 1, label: 'Chest press', x: 0, y: 0, w: 4, h: 3, settingsFields: [], muscles: ['Chest'],
});
store.saveLayout(layout);
store.saveWorkouts([{
  id: 'w1',
  startedAt: 1000,
  finishedAt: 2000,
  entries: [{
    machineId: 'm1', num: 1, label: 'Chest press', settings: {}, sets: [{ reps: 10, weight: 40 }],
  }],
}]);
const realId = store.getGyms().activeId;

// --- the demo gym never syncs (sync-plan decision 10) ---

const demoId = store.createGym('Demo', { demo: true }); // createGym also activates it
renderSettings(root);
assert.ok(!root.innerHTML.includes('<h2>Sync</h2>'),
  'the demo gym gets no Sync card at all');
assert.ok(root.innerHTML.includes('<h2>Templates &amp; data</h2>'),
  'the rest of Settings still renders for the demo gym');
assert.equal(store.getSyncConfig(demoId), null);

store.setActiveGym(realId);
renderSettings(root);
assert.ok(root.innerHTML.includes('<h2>Sync</h2>'), 'a real gym gets the card');

// Display: True black is a device-local chip — saved, never stamped
{
  assert.ok(/id="theme-chips"[\s\S]*?class="chip sel"\s+data-theme="dark"/.test(root.innerHTML), 'Dark is the default');
  const stamp = store.getSettings().updatedAt;
  byId.get('#theme-chips').listeners.click({ target: { closest: () => ({ dataset: { theme: 'black' } }) } });
  assert.equal(store.getSettings().theme, 'black', 'a tap picks True black');
  assert.equal(store.getSettings().updatedAt, stamp, 'device-local: the shared settings stamp does not move');
  assert.ok(/class="chip sel"\s+data-theme="black" aria-pressed="true">True black/.test(root.innerHTML), 'and the chip shows it');
  byId.get('#theme-chips').listeners.click({ target: { closest: () => ({ dataset: { theme: 'dark' } }) } });
  assert.equal(store.getSettings().theme, 'dark');
}

// the weight step is a decimal text field: type=number turned "2,5" into 25
{
  assert.ok(/id="weight-step" type="text" inputmode="decimal"[^>]*data-kind="decimal"/.test(root.innerHTML),
    'the weight step takes a comma');
  const keep = store.getSettings().weightStep;
  const stepChange = (value) => {
    const target = { value, dataset: {} };
    byId.get('#weight-step').listeners.change({ target });
    return target.value;
  };
  assert.equal(stepChange('2,5'), 2.5, 'a comma is the decimal mark');
  assert.equal(store.getSettings().weightStep, 2.5, 'and 2.5 is what is stored');
  assert.equal(stepChange('abc'), 2.5, 'unreadable text keeps the step it had');
  {
    const target = { value: '', dataset: { prevValue: '2.5' } }; // armed, emptied, left
    byId.get('#weight-step').listeners.change({ target });
    assert.equal(store.getSettings().weightStep, 2.5, 'an armed field left empty keeps its step');
  }
  assert.equal(stepChange('0'), 0.5, 'a typed 0 lands on the minimum');
  store.saveSettings({ ...store.getSettings(), weightStep: keep });
  renderSettings(root);
}

// each Settings stepper sits beside its label, never inside it (a tap on the
// text would press "−"), and its buttons say what they change
{
  assert.ok(!/<label[^>]*>(?:(?!<\/label>)[\s\S])*class="stepper"/.test(root.innerHTML),
    'no label wraps a stepper');
  for (const name of ['rest timer (seconds)', 'sets per exercise', 'weight step (kg)']) {
    assert.ok(root.innerHTML.includes(`aria-label="Decrease ${name}"`)
      && root.innerHTML.includes(`aria-label="Increase ${name}"`), `${name}: both buttons are named`);
  }
}

// "Sets per exercise": the default set goal (store's setGoalFor reads it
// last), a whole number from 1 up, next to the rest timer
{
  assert.ok(/id="rest-seconds"[\s\S]*?id="default-sets" type="number" inputmode="numeric" value="3"/.test(root.innerHTML),
    'the stepper follows the rest timer and shows the default of 3');
  const keep = store.getSettings().defaultSets;
  const setsChange = (value, dataset = {}) => {
    const target = { value, dataset };
    byId.get('#default-sets').listeners.change({ target });
    return target.value;
  };
  assert.equal(setsChange('4'), 4);
  assert.equal(store.getSettings().defaultSets, 4, 'a change is saved');
  assert.equal(setsChange('2.6'), 3, 'rounded to a whole number');
  assert.equal(store.getSettings().defaultSets, 3);
  assert.equal(setsChange('0'), 1, 'a typed 0 lands on the minimum');
  assert.equal(setsChange('abc'), 1, 'unreadable text keeps the value it had');
  assert.equal(setsChange('', { prevValue: '5' }), 5, 'an armed field left empty means the value it showed');
  assert.equal(store.getSettings().defaultSets, 5);
  store.saveSettings({ ...store.getSettings(), defaultSets: keep });
  renderSettings(root);
}
assert.ok(root.innerHTML.includes('Turn on sync'), 'and it starts in the unconfigured state');
assert.ok(!root.innerHTML.includes('class="synccode"'),
  'no key on screen before there is one');
assert.match(root.innerHTML, /there is no recovery/,
  'the intro says plainly that a lost code cannot be recovered');
assert.ok(!root.innerHTML.includes('only key to this gym'),
  'the warning that belongs beside the code is not on an empty form');

// --- the footnote stays true now that sync exists ---

assert.ok(root.innerHTML.includes('unless you turn on sync'),
  'the footnote qualifies the local-only claim');
assert.ok(!root.innerHTML.includes('in this browser only'),
  'the unconditional "browser only" claim is gone');

// --- and it says which build is installed ---
// The date is matched by shape, not by value: pinning the literal would turn
// every deploy's bump into a failing test instead of a passing one.
assert.match(root.innerHTML, /Version \d{4}-\d{2}-\d{2}/,
  'Settings names the installed version');

// --- pairing: a malformed code is a message, never an uncaught rejection ---

const pairBtn = root.querySelector('#sync-pair');
root.querySelector('#sync-code').value = '   ';
await pairBtn.listeners.click();
assert.match(root.querySelector('#sync-msg').textContent, /Paste the sync code/,
  'an empty field asks for the code instead of calling the module');

root.querySelector('#sync-code').value = 'gymii-sync:v0:nope';
await pairBtn.listeners.click();
assert.match(root.querySelector('#sync-msg').textContent, /not a gymii sync code/,
  'bad-code surfaces as readable copy');
assert.equal(pairBtn.disabled, false, 'the button is usable again after the failure');
assert.equal(store.getSyncConfig(realId), null, 'a bad code configures nothing');
assert.ok(!root.innerHTML.includes('class="synccode"'), 'and mints no key');

// --- pairing a gym that already holds records: it asks first ---
// (merge / keep separate / replace — pairWithCode's `mode`; the logic is
// test/sync.test.mjs § 23, this is the card's half.) The code is a plain
// one by hand: the fake has no blob yet, so a merge pushes the first.
{
  const plainCode = `gymii-sync:v1:${Buffer.from(JSON.stringify({
    server: 'https://sync.example.org', token: 'tok-ui', gymId: 'g-ui', plain: true,
  })).toString('base64url')}`;
  const homeName = store.getGyms().list.find((g) => g.id === realId).name;
  const unpair = (id) => {
    store.saveSyncConfig(id, null);
    store.saveSyncKey(id, null);
  };
  const resetServer = () => { server.blob = null; server.revision = 0; };
  renderSettings(root);
  assert.match(root.innerHTML, /already holds 1 workout and 1 machine/,
    'the choice names what this gym holds');
  assert.match(root.innerHTML, /id="sync-pair-choice" class="field-block" hidden/,
    'and stays folded until Pair is tapped');
  const choice = root.querySelector('#sync-pair-choice');
  choice.hidden = true;
  root.querySelector('#sync-code').value = plainCode;
  await root.querySelector('#sync-pair').listeners.click();
  assert.equal(choice.hidden, false, 'Pair unfolds the choice');
  assert.equal(root.querySelector('#sync-pair-server').textContent,
    'This code joins a gym on https://sync.example.org — unencrypted.', 'naming the server first');
  assert.equal(store.getSyncConfig(realId), null, 'nothing is paired yet');
  assert.equal(server.revision, 0, 'and nothing sent');

  // replace: the first tap only arms, and arms without a re-render
  const replaceBtn = root.querySelector('#sync-pair-replace');
  const before = root.innerHTML;
  assert.equal(replaceBtn.listeners.click(), null, 'one tap does not pair');
  assert.ok(replaceBtn.classList.contains('armed'), 'it arms');
  assert.equal(root.innerHTML, before, 'with the armed node still on screen');
  assert.equal(store.getSyncConfig(realId), null, 'still nothing paired');

  // a refusal answers IN the open choice (the status line is scrolled
  // away), and every way into pairing is usable again
  const choiceButtons = ['#sync-pair', '#sync-pair-merge', '#sync-pair-separate', '#sync-pair-replace']
    .map((sel) => root.querySelector(sel));
  globalThis.document = { createElement: () => ({ click() {} }) };
  try {
    root.querySelector('#sync-msg').textContent = '';
    await replaceBtn.listeners.click(); // armed: the copy is not there yet
  } finally {
    delete globalThis.document;
  }
  assert.equal(root.querySelector('#sync-pair-msg').textContent, 'That gym is no longer on the server.',
    'a refused replace says why, next to the buttons');
  assert.equal(root.querySelector('#sync-msg').textContent, '', 'not in the line above');
  assert.deepEqual(choiceButtons.map((b) => b.disabled), [false, false, false, false],
    'and unlocks every button');
  replaceBtn.classList.remove('armed');

  // merge — while it runs, no other way into pairing takes a tap
  const merging = root.querySelector('#sync-pair-merge').listeners.click();
  assert.deepEqual(choiceButtons.map((b) => b.disabled), [true, true, true, true],
    'a pairing in flight locks all four buttons');
  await merging;
  assert.equal(root.querySelector('#sync-msg').textContent, 'Paired with sync.example.org. Synced.', 'merge pairs');
  assert.equal(store.getSyncConfig(realId).remoteId, 'g-ui', 'onto the code\'s gym');
  assert.equal(server.revision, 1, 'and pushed the merged gym');
  unpair(realId); // the blob stays: the two pairings below read it

  // keep separate: the synced gym is the active one afterwards
  renderSettings(root);
  root.querySelector('#sync-code').value = plainCode;
  await root.querySelector('#sync-pair-separate').listeners.click();
  const sepId = store.getGyms().activeId;
  assert.notEqual(sepId, realId, 'separate pairs a new gym, now active');
  assert.equal(root.querySelector('#sync-msg').textContent,
    `Paired as a new gym — "${homeName}" stays as it was, unsynced. Synced.`);
  assert.equal(store.getSyncConfig(realId), null, 'the old gym stays unsynced');
  assert.ok(store.getWorkouts().some((w) => w.id === 'w1'), 'the new gym holds the synced history');
  unpair(sepId);
  store.deleteGym(sepId);
  store.setActiveGym(realId);

  // replace, second tap: the backup downloads BEFORE anything is asked of
  // the server, and the server's copy (the merge's) is what stays
  const downloads = [];
  globalThis.document = { createElement: () => ({ click() { downloads.push(this.download); } }) };
  try {
    store.saveWorkouts([...store.getWorkouts(), {
      id: 'w-local', startedAt: 5000, finishedAt: 6000, entries: [],
    }]);
    renderSettings(root);
    root.querySelector('#sync-code').value = plainCode;
    const btn = root.querySelector('#sync-pair-replace');
    btn.classList.add('armed');
    await btn.listeners.click();
    assert.deepEqual(downloads, ['gymii-backup.json'], 'replace downloads a backup first');
    assert.match(root.querySelector('#sync-msg').textContent,
      /^Paired — this gym now holds the synced data; the backup downloaded first\. Synced\.$/);
    assert.equal(store.getWorkouts().some((w) => w.id === 'w-local'), false,
      'and the local-only workout is gone');
    assert.ok(store.getWorkouts().some((w) => w.id === 'w1'), 'the server\'s copy is what stays');

    // the copy was there, then the server went quiet: paired, but the
    // message must not claim the synced data arrived
    unpair(realId);
    const held = { layout: store.getLayout(), workouts: store.getWorkouts(), plans: store.getPlans() };
    store.saveWorkouts([...store.getWorkouts(), {
      id: 'w-local2', startedAt: 7000, finishedAt: 8000, entries: [],
    }]);
    renderSettings(root);
    root.querySelector('#sync-code').value = plainCode;
    const realFetch = globalThis.fetch;
    let gets = 0;
    globalThis.fetch = async (url, opts = {}) => {
      if ((opts.method ?? 'GET') === 'GET' && url.includes('/v1/gyms/') && ++gets > 1) {
        throw new TypeError('fetch failed'); // the probe got through, the sync does not
      }
      return realFetch(url, opts);
    };
    try {
      btn.classList.add('armed');
      await btn.listeners.click();
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.match(root.querySelector('#sync-msg').textContent,
      /^Paired — this gym's own records are cleared \(the backup downloaded first\); the synced data arrives with the next sync that works\. Offline/,
      'replace, then offline: the message says what is true');
    assert.equal(store.getWorkouts().length, 0, 'the gym waits empty for its copy');
    assert.ok(store.getSyncConfig(realId), 'paired all the same');
    // what the rest of this file reads: back to the gym before this case
    if (held.layout) store.restoreLayout(held.layout);
    store.saveWorkouts(held.workouts);
    store.savePlans(held.plans);
  } finally {
    delete globalThis.document;
  }
  unpair(realId);
  resetServer();
  renderSettings(root);
}

// --- turning sync on: the code is shown, exactly once ---

root.querySelector('#sync-server').value = 'https://sync.example.org';
root.querySelector('#sync-token').value = 'account-token';
await root.querySelector('#sync-enable').listeners.click();

assert.ok(store.getSyncConfig(realId), 'sync is configured');
assert.equal(server.revision, 1, 'the first blob was pushed');
const codeMatch = /class="synccode">(gymii-sync:v1:[A-Za-z0-9_-]+)</.exec(root.innerHTML);
assert.ok(codeMatch, 'the sync code is rendered verbatim in the monospace block');
assert.ok(root.innerHTML.includes('Copy sync code'), 'with a Copy button');
assert.ok(root.innerHTML.includes('only key to this gym'),
  'and the no-recovery warning right next to it');
assert.equal(root.querySelector('#sync-msg').textContent, 'Sync is on. Synced.');
assert.ok(root.innerHTML.includes('https://sync.example.org'), 'the card names the server');
assert.ok(root.innerHTML.includes('Last sync'), 'and when it last ran');
assert.ok(!root.innerHTML.includes('>never<'), 'which is not "never" after a successful push');

// --- the copy button, both outcomes ---

const copyBtn = root.querySelector('#sync-copy');
await copyBtn.listeners.click();
assert.equal(clipboard.text, codeMatch[1], 'Copy puts the whole code on the clipboard');
// the answer sits under the button, in the code panel: the card's status
// line is above the code, scrolled away on a phone
assert.match(root.querySelector('#sync-code-msg').textContent, /^Sync code copied/);
clipboard = { text: null, fail: true };
await copyBtn.listeners.click();
assert.match(root.querySelector('#sync-code-msg').textContent, /Clipboard blocked/,
  'a blocked clipboard says so instead of failing silently');
// the panel has its own way out (2026-12-17: a shown code stayed until some
// unrelated re-render — the user had to reload to get the card back)
assert.ok(root.innerHTML.includes('id="sync-code-done"'), 'the code panel offers Done');
assert.ok(!root.innerHTML.includes('id="sync-show-code"'), 'while the code is up, Show is not');
{
  const html = root.innerHTML;
  root.querySelector('#sync-code-done').listeners.click();
  assert.ok(!root.innerHTML.includes(codeMatch[1]), 'Done takes the code off the screen');
  assert.ok(root.innerHTML.includes('id="sync-show-code"') && root.innerHTML.includes('id="sync-pair-new"'),
    'and brings both code buttons back');
  root.innerHTML = html; // the next block asserts the once-only mechanism itself
}

// --- exactly once: any later render takes the key back off the screen ---

renderSettings(root);
assert.ok(!root.innerHTML.includes('class="synccode"'),
  'a plain render never reads the key back out of storage');
assert.ok(root.innerHTML.includes('Show sync code'), 'it is reachable behind one extra tap');

root.querySelector('#sync-show-code').listeners.click();
const revealed = /class="synccode">(gymii-sync:v1:[A-Za-z0-9_-]+)</.exec(root.innerHTML);
assert.ok(revealed, 'the extra tap reveals it again');
assert.equal(revealed[1], codeMatch[1], 'and it is the same code');

// --- "Sync now": disabled while running, result into the status line ---

server.mode = 'offline';
const nowBtn = root.querySelector('#sync-now');
nowBtn.disabled = false;
const running = nowBtn.listeners.click();
assert.equal(nowBtn.disabled, true, 'the button is disabled while the round trip runs');
await running;
assert.match(root.querySelector('#sync-msg').textContent, /^Offline/,
  'a dead network reads as offline, not as an error');
assert.ok(root.innerHTML.includes('Last error'), 'the failure is on the card, not only in the line');
server.mode = null;

// --- the server moved: only the address changes, token and history stay ---

root.querySelector('#sync-server-edit').value = 'https://sync.example.org.new';
await root.querySelector('#sync-server-update').listeners.click();
assert.equal(store.getSyncConfig(realId).server, 'https://sync.example.org.new',
  'the stored server address moved');
assert.equal(store.getSyncConfig(realId).token, 'account-token', 'the token stayed put');
assert.match(root.querySelector('#sync-msg').textContent, /^Server updated\. Synced\./,
  'the status line names both the move and the outcome');
assert.ok(root.innerHTML.includes('https://sync.example.org.new'), 'the card shows the new address');

root.querySelector('#sync-server-edit').value = '   ';
await root.querySelector('#sync-server-update').listeners.click();
assert.match(root.querySelector('#sync-msg').textContent, /Enter the new server address/,
  'blanking the field is refused, not silently sent');
assert.equal(store.getSyncConfig(realId).server, 'https://sync.example.org.new',
  'and the working address is untouched');

// --- turning sync off: two taps, credentials only ---

const offBtn = root.querySelector('#sync-off');
offBtn.listeners.click();
assert.match(offBtn.textContent, /your data stays here/,
  'the confirm label says what is NOT deleted');
assert.ok(store.getSyncConfig(realId), 'the first tap only arms');

offBtn.listeners.click();
assert.equal(store.getSyncConfig(realId), null, 'the sync config is gone');
assert.equal(store.getSyncKey(realId), null, 'and so is the key');
assert.equal(store.getWorkouts().length, 1, 'the workout stayed');
assert.equal(store.getLayout().machines.length, 1, 'and so did the floor plan');
assert.ok(root.innerHTML.includes('Turn on sync'), 'the card is back in its unconfigured state');
assert.ok(!root.innerHTML.includes('Sync now'), 'with nothing left to sync');
assert.ok(!root.innerHTML.includes('class="synccode"'), 'and no key on screen');

// --- the unencrypted variant renders only where the browser cannot encrypt ---
// (plain-http docker-net setups: crypto.subtle is missing there, and the
// card must name the trade instead of hiding it — sync-plan decision 15)

server.blob = null;
server.revision = 0;
store.setActiveGym(realId);
const realCrypto = globalThis.crypto;
Object.defineProperty(globalThis, 'crypto', {
  configurable: true,
  value: { getRandomValues: realCrypto.getRandomValues.bind(realCrypto) },
});
try {
  renderSettings(root);
  assert.ok(root.innerHTML.includes('Turn on unencrypted sync'),
    'the insecure page names the trade on the button itself');
  assert.match(root.innerHTML, /refuses to\s+encrypt/, 'and says why encryption is off the table');
  assert.match(root.innerHTML, /travels readably:[^<]*the token on the way/,
    'and that the gym and the token cross the network in the clear, not just sit on the server');

  root.querySelector('#sync-server').value = 'http://box:8639';
  root.querySelector('#sync-token').value = 'tok-plain';
  await root.querySelector('#sync-enable').listeners.click();
  assert.ok(server.blob && !server.blob.ciphertext && server.blob.plain,
    'the pushed envelope is the readable payload, not ciphertext');
  assert.match(root.innerHTML, /Unencrypted — the server stores this gym readably/,
    'the configured card states the mode');
  assert.match(root.innerHTML, /read and change/,
    'the code warning warns about access — there is no key to warn about');
} finally {
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: realCrypto });
}

// --- M3: pair-another-device (QR), devices list, discovery, #pair handoff ---

// fresh E2E setup with the token API armed
store.setActiveGym(realId);
store.saveSyncConfig(realId, null);
store.saveSyncKey(realId, null);
server.blob = null;
server.revision = 0;
server.tokens = [{
  token: 'tok-m3', hash: 'b'.repeat(64), mintedAt: '2026-08-30T00:00:00Z', name: 'first',
}];
renderSettings(root);
root.querySelector('#sync-server').value = 'sync.example.org';
root.querySelector('#sync-token').value = 'tok-m3';
await root.querySelector('#sync-enable').listeners.click();
assert.ok(root.innerHTML.includes('Pair another device'), 'm3: configured card offers pairing');
assert.ok(root.innerHTML.includes('Other gyms on this server'), 'm3: and discovery');

// minting shows QR + code once; the code carries the FRESH token
await root.querySelector('#sync-pair-new').listeners.click();
assert.ok(root.innerHTML.includes('sync-qr') && root.innerHTML.includes('<svg'),
  'm3: the pairing code renders as a QR');
const mintedCode = JSON.parse(Buffer.from(
  root.innerHTML.match(/gymii-sync:v1:([A-Za-z0-9_-]+)/)[1], 'base64url').toString());
assert.equal(mintedCode.token, 'minted-2', 'm3: the QR code carries the fresh token');
renderSettings(root);
assert.ok(!root.innerHTML.includes('sync-qr'), 'm3: shown once — the next render clears it');

// devices list marks this device and loads on Refresh
await root.querySelector('#sync-devices-refresh').listeners.click();
const devicesHtml = root.querySelector('#sync-devices-body').innerHTML;
assert.ok(devicesHtml.includes('first <span class="device-badge">This device</span>'), 'm3: self is marked');
assert.ok(devicesHtml.includes('data-device-edit'), 'm3: every device gets its Edit');
assert.ok(!devicesHtml.includes('data-revoke'), 'm3: Revoke is not on the row — it waits behind Edit');

// --- rename a device, for every device at once (PATCH /v1/tokens/{hash}) ---
{
  const body = root.querySelector('#sync-devices-body');
  const msg = () => root.querySelector('#sync-devices-msg').textContent;
  const tap = (attr, dataset = {}) => body.listeners.click({
    target: { closest: (sel) => (sel === `[${attr}]` ? { dataset, classList: body.classList } : null) },
  });
  const other = server.tokens.find((t) => t.token === 'minted-2');
  // Edit unfolds the row: the name field, Save/Cancel, and Revoke — for a
  // device that is not this one
  await tap('data-device-edit', { deviceEdit: other.hash });
  assert.ok(body.innerHTML.includes('id="sync-device-name"'), 'rename: Edit unfolds the name field');
  assert.ok(body.innerHTML.includes(`data-revoke="${other.hash}"`), 'rename: and Revoke, behind it');
  assert.match(body.innerHTML, /id="sync-device-name"[^>]*maxlength="64"/, 'rename: capped like the server caps');
  // a full re-render keeps the form open — the tab re-renders on most taps
  renderSettings(root);
  assert.ok(root.innerHTML.includes('id="sync-device-name"'), 'rename: the open form survives a re-render');
  // Cancel folds it, nothing sent
  await tap('data-device-cancel');
  assert.ok(!body.innerHTML.includes('id="sync-device-name"'), 'rename: Cancel folds the form');
  assert.equal(other.name.startsWith('Paired '), true, 'rename: and nothing was sent');
  // this device has no Revoke in its form
  await tap('data-device-edit', { deviceEdit: 'b'.repeat(64) });
  assert.ok(!body.innerHTML.includes('data-revoke'), 'rename: this device cannot revoke itself here');
  // Save sends the name; the list shows the SERVER's answer
  root.querySelector('#sync-device-name').value = '  Phone  ';
  await tap('data-device-save', { deviceSave: 'b'.repeat(64) });
  assert.equal(server.tokens[0].name, 'Phone', 'rename: the server holds the new name');
  assert.ok(body.innerHTML.includes('Phone <span class="device-badge">This device</span>'), 'rename: the list shows it');
  assert.ok(!body.innerHTML.includes('id="sync-device-name"'), 'rename: and the form folds');
  assert.match(msg(), /Renamed to "Phone"/, 'rename: said so next to the list');
  // an unchanged name sends nothing
  server.noRename = true;
  await tap('data-device-edit', { deviceEdit: 'b'.repeat(64) });
  root.querySelector('#sync-device-name').value = 'Phone';
  await tap('data-device-save', { deviceSave: 'b'.repeat(64) });
  assert.ok(!body.innerHTML.includes('id="sync-device-name"'), 'rename: an unchanged name just folds');
  // a server older than the route: said plainly, the form stays for a retry
  await tap('data-device-edit', { deviceEdit: 'b'.repeat(64) });
  root.querySelector('#sync-device-name').value = 'Tablet';
  await tap('data-device-save', { deviceSave: 'b'.repeat(64) });
  assert.match(msg(), /too old to rename/, 'rename: an old server is named as the reason');
  assert.ok(body.innerHTML.includes('id="sync-device-name"'), 'rename: and the form stays open');
  server.noRename = false;
  // Enter in the field saves
  root.querySelector('#sync-device-name').value = 'first';
  await body.listeners.keydown({ key: 'Enter', target: { id: 'sync-device-name' } });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(server.tokens[0].name, 'first', 'rename: Enter saves');
  // Revoke behind Edit: two taps, then the device is gone
  await tap('data-device-edit', { deviceEdit: other.hash });
  const revokeTarget = { dataset: { revoke: other.hash }, classList: (() => {
    const set = new Set();
    return { add: (c) => set.add(c), remove: (c) => set.delete(c), contains: (c) => set.has(c) };
  })(), textContent: '', disabled: false };
  const tapRevoke = () => body.listeners.click({
    target: { closest: (sel) => (sel === '[data-revoke]' ? revokeTarget : null) },
  });
  await tapRevoke();
  assert.ok(server.tokens.some((t) => t.hash === other.hash), 'revoke: the first tap only arms');
  assert.equal(revokeTarget.textContent, 'Tap again to revoke');
  await tapRevoke();
  assert.ok(!server.tokens.some((t) => t.hash === other.hash), 'revoke: the second tap revokes');
  assert.match(msg(), /Device revoked/);
}
// the overview stands on the card by itself: a re-render paints it from the
// cached answer, no tap, no fold — and says how many there are
root.querySelector('#sync-devices-body').innerHTML = '';
renderSettings(root);
assert.ok(root.innerHTML.includes('id="sync-devices"') && !root.innerHTML.includes('<details id="sync-devices"'),
  'the device list is no fold');
await new Promise((r) => setTimeout(r, 0));
assert.ok(root.querySelector('#sync-devices-body').innerHTML.includes('first <span class="device-badge">This device</span>'),
  'a re-render shows the connected devices without a tap');
assert.match(root.querySelector('#sync-devices-body').innerHTML, /\d+ devices? on this account/,
  'with a count');

// discovery: nothing foreign on the server → says so honestly
const discoverEl = root.querySelector('#sync-discover');
discoverEl.open = true;
await discoverEl.listeners.toggle();
assert.ok(root.querySelector('#sync-discover-body').innerHTML.includes('already on this device'),
  'm3: an all-known server reads as done, not empty');

// discovery: a gym id is the SERVER's — escaped into the selectors that find
// its row again (cssStr), or a quote in it makes querySelector throw. The
// body stub parses like a browser would: an unescaped `"` inside the
// attribute value is a SyntaxError.
{
  const evil = 'x"] , [y';
  server.foreign = [{ gymId: evil, revision: 1, updatedAt: '2026-10-01' }];
  const seen = [];
  const passRow = { hidden: true };
  const adoptBtn = { dataset: { adopt: evil }, disabled: false, listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; } };
  const body = { innerHTML: '',
    querySelector(sel) {
      seen.push(sel);
      const value = sel.match(/^\[data-blob="((?:[^"\\]|\\.)*)"\] \[data-pass(-row)?\]$/);
      if (!value) throw new SyntaxError(`'${sel}' is not a valid selector`);
      return sel.endsWith('[data-pass-row]') ? passRow : { value: '' };
    },
    querySelectorAll: (sel) => (sel === '[data-adopt]' ? [adoptBtn] : []) };
  byId.set('#sync-discover-body', body);
  await discoverEl.listeners.toggle();
  assert.ok(body.innerHTML.includes('data-adopt="x&quot;] , [y"'), 'the foreign gym is listed');
  await adoptBtn.listeners.click(); // an E2E blob without a pass: unfold the key row
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(passRow.hidden, false, `the key row of exactly that blob unfolds — ${seen.join(' | ')}`);
  server.foreign = null;
  byId.delete('#sync-discover-body');
}

// #pair handoff: configured gym says why it cannot pair; unconfigured prefills
setPendingPairCode('gymii-sync:v1:handoff');
renderSettings(root);
assert.ok(root.querySelector('#sync-msg').textContent.includes('already syncs'),
  'm3: a configured gym explains instead of failing');
store.saveSyncConfig(realId, null);
store.saveSyncKey(realId, null);
setPendingPairCode('gymii-sync:v1:handoff');
renderSettings(root);
assert.equal(root.querySelector('#sync-code').value, 'gymii-sync:v1:handoff',
  'm3: an unconfigured gym prefills the pairing field');
assert.notEqual(root.querySelector('#sync-msg').textContent, 'Sync code received — pairing…',
  'm3: and pairs at once — this junk code ends in Pair\'s own refusal, not a waiting line');
assert.ok(!store.getSyncConfig(realId), 'a refused code leaves the gym unpaired');
assert.ok(!root.innerHTML.includes('id="sync-handover"'),
  'no hand-over card where navigator.standalone is absent (Node, Android, desktop)');

// #pair handoff in an Apple browser tab: the camera opened Safari, whose
// storage is NOT the Home Screen app's — the card hands the code over
Object.defineProperty(globalThis.navigator, 'standalone', { configurable: true, value: false });
setPendingPairCode('gymii-sync:v1:<handover>');
renderSettings(root);
assert.ok(root.innerHTML.includes('id="sync-handover"'), 'an Apple tab shows the hand-over card');
assert.ok(root.innerHTML.includes('gymii-sync:v1:&lt;handover&gt;'),
  'with the code on screen, escaped — the fallback when the clipboard is refused');
assert.equal(root.querySelector('#sync-code').value, 'gymii-sync:v1:<handover>',
  'and the tab itself can still pair: the field is prefilled as before');
assert.ok(root.querySelector('#sync-msg').textContent.includes('tap Pair'),
  'but an Apple tab never pairs by itself — that would redeem an invite meant for the Home Screen app');
clipboard = { text: null, fail: false };
await root.querySelector('#sync-handover-copy').listeners.click();
assert.equal(clipboard.text, 'gymii-sync:v1:<handover>', 'Copy puts exactly the scanned code on the clipboard');
assert.ok(root.querySelector('#sync-handover-msg').textContent.includes('Home Screen'),
  'and says where to paste it');
clipboard.fail = true;
await root.querySelector('#sync-handover-copy').listeners.click();
assert.ok(root.querySelector('#sync-handover-msg').textContent.includes('by hand'),
  'a refused clipboard points at the code on screen');
clipboard.fail = false;
renderSettings(root);
assert.ok(!root.innerHTML.includes('id="sync-handover"'), 'the card lives one render, like the code it carries');
Object.defineProperty(globalThis.navigator, 'standalone', { configurable: true, value: true });
setPendingPairCode('gymii-sync:v1:handoff');
renderSettings(root);
assert.ok(!root.innerHTML.includes('id="sync-handover"'),
  'the Home Screen app itself never sends anyone elsewhere');
delete globalThis.navigator.standalone;

// --- the pairing scanner: the device that pairs reads the QR itself ---
// Only the parts Node can reach: the button's presence, the camera's
// refusals, and what counts as a sync code. The camera loop itself runs in
// smoke/scan.spec.mjs, on Chromium's fake camera.
assert.ok(!root.innerHTML.includes('id="sync-scan"'),
  'no Scan button without navigator.mediaDevices — Node, or a page without HTTPS');
let camera = null; // the DOMException name getUserMedia rejects with
Object.defineProperty(globalThis.navigator, 'mediaDevices', {
  configurable: true,
  value: { getUserMedia: async () => { throw Object.assign(new Error('camera'), { name: camera }); } },
});
renderSettings(root);
assert.ok(root.innerHTML.includes('id="sync-scan"'), 'a Scan button where the browser offers a camera');
assert.ok(/<video[^>]*playsinline/.test(root.innerHTML),
  'an inline video: iOS would take it fullscreen otherwise');
for (const [name, says] of [['NotAllowedError', 'refused'], ['NotReadableError', 'busy'], ['NotFoundError', 'No camera']]) {
  camera = name;
  root.querySelector('#sync-msg').textContent = '';
  await root.querySelector('#sync-scan').listeners.click();
  assert.ok(root.querySelector('#sync-msg').textContent.includes(says), `${name} says why, in words`);
  assert.equal(root.querySelector('#sync-scanner').hidden, true, `${name}: the panel folds again`);
  assert.equal(root.querySelector('#sync-scan').hidden, false, `${name}: and the Scan button is back`);
}
assert.equal(root.querySelector('#sync-code').value, 'gymii-sync:v1:handoff', 'a failed scan leaves the field alone');
delete globalThis.navigator.mediaDevices;

assert.equal(pairCodeFrom('gymii-sync:v1:abc'), 'gymii-sync:v1:abc', 'a bare code is the code');
assert.equal(pairCodeFrom('  gymii-sync:v1:abc\n'), 'gymii-sync:v1:abc', 'trimmed');
assert.equal(pairCodeFrom(`https://example.org/gymii/#pair=${encodeURIComponent('gymii-sync:v1:a+b/c')}`),
  'gymii-sync:v1:a+b/c', 'a pairing link gives up its code, unescaped');
assert.equal(pairCodeFrom('https://example.org/#pair=%E0'), null, 'a malformed escape is no code');
assert.equal(pairCodeFrom('https://example.org/#pair=https%3A%2F%2Fevil.example'), null,
  'a link whose fragment is not a sync code is no code');
assert.equal(pairCodeFrom('WIFI:S:gym;T:WPA;P:secret;;'), null, 'some other QR in view is no code');
assert.equal(pairCodeFrom(''), null, 'nor is nothing');

// --- the Storage card ---
// A microtask flush: the card paints synchronously from the last known
// answer, then repaints once the Storage API has replied.
const settled = () => new Promise((r) => setTimeout(r, 0));
const storageBody = () => root.querySelector('#storage-body').innerHTML;

// 1. a browser without the API at all — Node is one, and so is a locked-down
//    private window. The card still renders, and Settings survives.
renderSettings(root);
await settled();
assert.ok(root.innerHTML.includes('<h2>Storage</h2>'), 'the card is there');
assert.match(storageBody(), /gymii is using <strong>\d+/,
  'and leads with the one number the localStorage limit actually applies to');
assert.ok(storageBody().includes('Home Screen'),
  'with no API to ask, the honest advice is the only thing said');
assert.ok(!storageBody().includes('id="storage-persist"'),
  'and no button that could not do anything');
assert.ok(root.innerHTML.includes('<h2>Templates &amp; data</h2>'),
  'the rest of Settings is untouched by a browser that cannot answer');

const installStorage = (value) => Object.defineProperty(globalThis.navigator, 'storage', {
  configurable: true, value,
});

// 2. already persistent: report it, and do not offer a button for it
installStorage({ persisted: async () => true, persist: async () => true });
renderSettings(root);
await settled();
assert.ok(storageBody().includes('marked the data as persistent'), 'it says so');
assert.ok(!storageBody().includes('id="storage-persist"'), 'and asks for nothing');
assert.ok(storageBody().includes('backup'),
  'persistent is not the same as backed up, and the copy says which');

// 3. not persistent: the ask, the reason, and the whole-origin figure beside
//    gymii's own — neither number alone tells the truth
installStorage({
  persisted: async () => false,
  persist: async () => false,
  estimate: async () => ({ usage: 3 * 1048576, quota: 2 * 1073741824 }),
});
renderSettings(root);
await settled();
assert.ok(storageBody().includes('id="storage-persist"'), 'the ask is offered');
assert.ok(storageBody().includes('seven days'), 'with the concrete reason, once');
assert.ok(storageBody().includes('3.0 MB') && storageBody().includes('2.0 GB'),
  "the browser's own estimate stands beside gymii's count");

// 4. a browser that refuses says so — a button that silently does nothing
//    would be worse than none
await root.querySelector('#storage-body').querySelector('#storage-persist').listeners.click();
assert.ok(storageBody().includes('did not grant it'), 'the refusal is reported');
assert.ok(storageBody().includes('id="storage-persist"'),
  'and the button stays, because a later attempt can still succeed');

// --- device health: the devices list says when each was seen, and a quiet
//     BACKUP device earns one line on the card (sync-protocol.md § Kind) ---
// The clock is ours: every case below moves it past the 10-minute cache.
// The line lands asynchronously in #sync-backup-hint (handler-written, so
// asserted on that element — see docs/testing.md), while a later render
// prints it from the cache into root.innerHTML.
const realNow = Date.now;
let clock = realNow() + 3600000; // clear of every slot earlier renders claimed
Date.now = () => clock;
const DAY = 86400000;
const MIN = 60000;
const iso = (ms) => new Date(ms).toISOString();
let tokenGets = 0;
const baseFetch = globalThis.fetch;
globalThis.fetch = (url, opts = {}) => {
  if (url.includes('/v1/tokens') && (opts.method ?? 'GET') === 'GET') tokenGets += 1;
  return baseFetch(url, opts);
};
const hintEl = () => root.querySelector('#sync-backup-hint');
const self = () => ({
  token: 'tok-h', hash: 'e'.repeat(64), mintedAt: iso(clock - 30 * DAY), name: 'phone', lastSeenAt: iso(clock),
});
const backup = (extra) => ({
  token: 'tok-b', hash: 'f'.repeat(64), name: 'mac-mini', kind: 'backup', mintedAt: iso(clock - 30 * DAY), ...extra,
});
// one case: the next cache window, a render, the answer landed
const hintFor = async (others) => {
  clock += 11 * MIN;
  server.tokens = [self(), ...others()];
  hintEl().innerHTML = 'stale';
  renderSettings(root);
  await settled();
  return hintEl().innerHTML;
};
store.setActiveGym(realId);
store.saveSyncConfig(realId, { server: 'https://sync.example.org', token: 'tok-h' });
try {
  assert.equal(await hintFor(() => [backup({ lastSeenAt: iso(clock - 2.9 * DAY) })]), '',
    'health: a backup seen 2.9 days ago is fine');
  assert.equal(await hintFor(() => [backup({ lastSeenAt: iso(clock - 3.1 * DAY) })]),
    '<p class="hint">Check the backup on mac-mini — last seen 3 days ago.</p>',
    'health: past 3 days the card names the device and when it was last seen');
  assert.equal(await hintFor(() => [backup({ mintedAt: iso(clock - 5 * DAY) })]),
    '<p class="hint">Check the backup on mac-mini — paired 5 days ago, never seen since.</p>',
    'health: never seen counts from the pairing');
  assert.equal(await hintFor(() => [backup({ mintedAt: iso(clock - 1 * DAY) })]), '',
    'health: a backup paired yesterday has not missed anything yet');
  assert.equal(await hintFor(() => [backup({ name: '', lastSeenAt: iso(clock - 4 * DAY) })]),
    '<p class="hint">Check your backup device — last seen 4 days ago.</p>',
    'health: an unnamed backup still gets its line');
  assert.equal(await hintFor(() => [backup({ mintedAt: undefined })]), '',
    'health: no date at all is no reason to alarm');
  assert.equal(await hintFor(() => [{
    token: 'tok-o', hash: '1'.repeat(64), name: 'old tablet', mintedAt: iso(clock - 90 * DAY),
    lastSeenAt: iso(clock - 60 * DAY),
  }]), '', 'health: an ordinary device may rest for weeks');
  assert.equal(await hintFor(() => [
    backup({ lastSeenAt: iso(clock - 4 * DAY) }),
    backup({
      token: 'tok-b2', hash: '2'.repeat(64), name: 'nas', lastSeenAt: iso(clock - 9 * DAY),
    }),
  ]), '<p class="hint">Check the backup on nas — last seen 9 days ago.</p>',
  'health: one line, and it names the stalest backup');

  // the cache: re-renders inside the window neither refetch nor lose the line
  const gets = tokenGets;
  renderSettings(root);
  renderSettings(root);
  await settled();
  assert.equal(tokenGets, gets, 'health: re-renders inside 10 minutes do not refetch');
  assert.ok(root.innerHTML.includes('Check the backup on nas'), 'health: the line survives a re-render');
  clock += 11 * MIN;
  renderSettings(root);
  renderSettings(root); // inside the same round trip
  await settled();
  assert.equal(tokenGets, gets + 1, 'health: past the window one render refetches — once');

  // a failed fetch says nothing (the card reports sync errors itself)
  clock += 11 * MIN;
  server.mode = 'offline';
  renderSettings(root);
  await settled();
  server.mode = null;
  assert.equal(hintEl().innerHTML, '', 'health: an unreachable server shows no line');

  // the devices list: kind and last seen after the name
  server.tokens = [self(), backup({ lastSeenAt: iso(clock - 3.1 * DAY) }), {
    token: 'tok-n', hash: '3'.repeat(64), name: 'tablet', mintedAt: iso(clock - DAY),
  }, {
    token: 'tok-p', hash: '4'.repeat(64), name: 'Paired Wed 30 Sep 2026', mintedAt: iso(clock - DAY),
  }, {
    token: 'tok-d', hash: '5'.repeat(64), name: 'undated',
  }];
  const devEl = root.querySelector('#sync-devices-refresh');
  await devEl.listeners.click();
  const devHtml = root.querySelector('#sync-devices-body').innerHTML;
  assert.match(devHtml, /phone <span class="device-badge">This device<\/span><\/span>\s*<span class="muted">seen just now</, 'health: self, seen now');
  assert.match(devHtml, /mac-mini · backup<\/span>\s*<span class="muted">seen 3 days ago</, 'health: the backup is labelled');
  assert.match(devHtml, new RegExp(`tablet<\\/span>\\s*<span class="muted">paired ${iso(clock - DAY).slice(0, 10)} · not seen yet<`),
    'health: a token never seen says so — and keeps its mint date, the one fact an unnamed row has');
  assert.match(devHtml, /Paired Wed 30 Sep 2026<\/span>\s*<span class="muted">not seen yet</,
    'health: a name the app minted already carries the date — the row does not repeat it');
  assert.match(devHtml, /undated<\/span>\s*<span class="muted">not seen yet</,
    'health: no mint date, no "paired undefined"');
  assert.equal(hintEl().innerHTML,
    '<p class="hint">Check the backup on mac-mini — last seen 3 days ago.</p>',
    'health: refreshing the list refreshes the line from the same answer');
  server.tokens = [self()]; // the backup got revoked
  await devEl.listeners.click();
  assert.equal(hintEl().innerHTML, '', 'health: a revoked backup takes its line along');

  // an answer that lands after a gym switch stays out of the other card
  clock += 11 * MIN;
  server.tokens = [self(), backup({ lastSeenAt: iso(clock - 5 * DAY) })];
  hintEl().innerHTML = 'untouched';
  renderSettings(root);
  const otherId = store.createGym('Other gym'); // activates it
  await settled();
  assert.equal(hintEl().innerHTML, 'untouched', 'health: a late answer never paints another gym');
  store.setActiveGym(realId);
  store.deleteGym(otherId);

  // the same for the devices list: opened on this gym, answered on another
  renderSettings(root);
  await settled();
  hintEl().innerHTML = 'untouched';
  const listing = root.querySelector('#sync-devices-refresh').listeners.click();
  const otherId2 = store.createGym('Other gym'); // activates it
  await listing;
  assert.equal(hintEl().innerHTML, 'untouched', 'health: a late device list never paints another gym');
  store.setActiveGym(realId);
  store.deleteGym(otherId2);

  // sync turned off while a request is out: its answer must not come back
  // as the cached line of a later setup (maybe another account)
  const cfgH = { server: 'https://sync.example.org', token: 'tok-h' };
  const turnOff = () => {
    const btn = root.querySelector('#sync-off');
    btn.classList.remove('armed');
    btn.listeners.click();
    btn.listeners.click();
  };
  clock += 11 * MIN;
  server.tokens = [self(), backup({ lastSeenAt: iso(clock - 5 * DAY) })];
  renderSettings(root); // the background refresh goes out
  turnOff();
  store.saveSyncConfig(realId, cfgH);
  server.tokens = [self()];
  await settled(); // ... and lands after the turn-off
  renderSettings(root);
  assert.ok(!root.innerHTML.includes('Check the backup'),
    'health: a refresh answered after sync off is dropped');
  await settled();
  server.tokens = [self(), backup({ lastSeenAt: iso(clock - 5 * DAY) })];
  const listing2 = root.querySelector('#sync-devices-refresh').listeners.click(); // the list goes out
  turnOff();
  store.saveSyncConfig(realId, cfgH);
  server.tokens = [self()];
  await listing2;
  renderSettings(root);
  assert.ok(!root.innerHTML.includes('Check the backup'),
    'health: a device list answered after sync off is dropped too');
  await settled();

  // an unconfigured card asks nothing; turning sync off forgets the answer
  const getsOff = tokenGets;
  store.saveSyncConfig(realId, null);
  renderSettings(root);
  await settled();
  assert.equal(tokenGets, getsOff, 'health: no sync, no request');
  store.saveSyncConfig(realId, { server: 'https://sync.example.org', token: 'tok-h' });
  renderSettings(root);
  await settled();
  const offBtn2 = root.querySelector('#sync-off');
  offBtn2.textContent = '';
  offBtn2.classList.remove('armed');
  offBtn2.listeners.click();
  offBtn2.listeners.click();
  store.saveSyncConfig(realId, { server: 'https://sync.example.org', token: 'tok-h' });
  const getsOn = tokenGets;
  renderSettings(root);
  await settled();
  assert.equal(tokenGets, getsOn + 1, 'health: a fresh setup asks again, inside the window too');
} finally {
  Date.now = realNow;
  globalThis.fetch = baseFetch;
}

console.log('settings sync card: all assertions passed');
