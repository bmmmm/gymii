// Protocol-level tests for js/sync.js (M1): the wire contract from
// docs/sync-protocol.md against a stubbed fetch, a REAL WebCrypto
// encrypt->decrypt roundtrip (the test decrypts what the client pushed with
// its own independent implementation), the 409 loop, unit normalization at
// the wire, and the promise that sync credentials never enter a backup.
// Run with: node test/sync.test.mjs
import { mem, useStore, failWritesAfter } from './helpers/localstorage.mjs'; // FIRST: installs the stub
import { strict as assert } from 'node:assert';

// Two devices, one process: the store keeps no state of its own beyond
// localStorage, so pointing the stub at another Map IS another device.
// `mem` is an ESM live binding, so the seeding below always writes into
// whichever device useDevice() switched to last — same as the local `let`
// this replaced.
const devices = { A: new Map(), B: new Map() };
const useDevice = (d) => useStore(devices[d]);
useDevice('A');

// A stand-in `window` that only collects listeners, installed BEFORE sync.js
// loads: its `storage` subscription runs at module load (block 22 fires it
// as another tab's write would). Node has no `window` of its own.
const windowListeners = new Map();
globalThis.window = {
  addEventListener: (type, fn) => windowListeners.set(type, [...(windowListeners.get(type) ?? []), fn]),
};
const fireWindow = (type, e) => (windowListeners.get(type) ?? []).forEach((fn) => fn(e));

const store = await import(new URL('../app/js/store.js', import.meta.url).href);
const sync = await import(new URL('../app/js/sync.js', import.meta.url).href);

// --- an independent implementation of the crypto half of the contract ---
const PBKDF2_ITERATIONS = 600000;
const b64 = (bytes) => Buffer.from(bytes).toString('base64');
const unb64 = (s) => new Uint8Array(Buffer.from(s, 'base64'));
const keys = new Map();

function keyFor(pass, salt) {
  const ck = `${salt} ${pass}`;
  if (!keys.has(ck)) {
    keys.set(ck, globalThis.crypto.subtle
      .importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey'])
      .then((base) => globalThis.crypto.subtle.deriveKey(
        {
          name: 'PBKDF2', salt: unb64(salt), iterations: PBKDF2_ITERATIONS, hash: 'SHA-256',
        },
        base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
      )));
  }
  return keys.get(ck);
}

async function decryptBlob(envelope, pass) {
  const key = await keyFor(pass, envelope.salt);
  const plain = await globalThis.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: unb64(envelope.iv) }, key, unb64(envelope.ciphertext));
  return JSON.parse(new TextDecoder().decode(plain));
}

async function encryptBlob(payload, pass, salt, gymId) {
  const key = await keyFor(pass, salt);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(payload)));
  return {
    v: 1, gymId, salt, iv: b64(iv), ciphertext: b64(new Uint8Array(ct)),
  };
}

// --- the fake blob server ---
const lower = (headers = {}) => Object.fromEntries(
  Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));

const response = (status, body, revision) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: {
    get: (n) => (n.toLowerCase() === 'etag' && revision != null ? `"${revision}"` : null),
  },
  json: async () => {
    if (body == null) throw new Error('no body');
    return JSON.parse(JSON.stringify(body));
  },
});

function fakeServer(initial = {}) {
  const s = {
    blob: null,
    revision: 0,
    log: [],
    mode: null,
    ignoreIfNoneMatch: false,
    hook: null,
    // set `tokens` ([{token, hash, mintedAt, name}]) to arm the M3 token
    // API plus real bearer checking; null keeps the M1/M2 behavior
    tokens: null,
    gymsList: null, // override for GET /v1/gyms (discovery listing)
    // record a token's first sighting the way the server does: AFTER the
    // answer, so the request that causes it never sees it
    sightings: false,
    ...initial,
  };
  const handle = async (url, opts = {}) => {
    const method = opts.method ?? 'GET';
    const headers = lower(opts.headers);
    s.log.push({ url, method, headers, body: opts.body });
    if (s.mode === 'offline') throw new TypeError('fetch failed');
    if (s.mode === 'auth') return response(401);
    if (s.mode === 'boom') return response(500);
    if (s.tokens) {
      const holder = s.tokens.find((t) => headers.authorization === `Bearer ${t.token}`);
      if (!holder) return response(401);
      if (url.includes('/v1/tokens')) {
        if (method === 'GET') {
          return response(200, s.tokens.map(({ token, ...rest }) => ({
            ...rest, self: token === holder.token,
          })));
        }
        if (method === 'POST') {
          const body = JSON.parse(opts.body || '{}');
          // a running count: after a revoke, length + 1 would hand out a
          // token (and hash) that is still live
          s.minted = (s.minted ?? s.tokens.length) + 1;
          const n = s.minted;
          const t = {
            token: `minted-${n}`,
            hash: '0'.repeat(60) + String(n).padStart(4, '0'),
            mintedAt: `2026-08-31T00:0${n}:00Z`,
            name: body.name ?? '',
          };
          s.tokens.push(t);
          const { token, ...rest } = t;
          return response(201, { token, ...rest });
        }
        if (method === 'PATCH') {
          if (s.noRename) return response(405); // a server older than the route
          const hit = s.tokens.find((t) => t.hash === url.split('/v1/tokens/')[1]);
          if (!hit) return response(404);
          hit.name = String(JSON.parse(opts.body).name).trim();
          const { token: _t, ...rest } = hit;
          return response(200, { ...rest, self: headers.authorization === `Bearer ${hit.token}` });
        }
        if (method === 'DELETE') {
          const hash = url.split('/v1/tokens/')[1];
          const idx = s.tokens.findIndex((t) => t.hash === hash);
          if (idx === -1) return response(404);
          if (s.tokens.length === 1) return response(409);
          s.tokens.splice(idx, 1);
          return response(204);
        }
      }
      if (method === 'GET' && url.endsWith('/v1/gyms')) {
        return response(200, s.gymsList
          ?? (s.blob ? [{ gymId: s.blob.gymId, revision: s.revision, updatedAt: 'x' }] : []));
      }
    }
    if (method === 'GET') {
      if (!s.blob) return response(404);
      if (!s.ignoreIfNoneMatch && headers['if-none-match'] === `"${s.revision}"`) {
        return response(304, null, s.revision);
      }
      return response(200, s.blob, s.revision);
    }
    if (method === 'PUT') {
      if (s.hook) { const h = s.hook; s.hook = null; await h(s); }
      if (s.mode === 'conflict' || headers['if-match'] !== `"${s.revision}"`) {
        return response(409, null, s.revision);
      }
      s.blob = JSON.parse(opts.body);
      s.revision += 1;
      return response(200, null, s.revision);
    }
    if (method === 'DELETE') {
      s.blob = null;
      s.revision = 0; // the server forgets the revision (protocol: restart at 1)
      return response(204);
    }
    return response(405);
  };
  globalThis.fetch = async (url, opts = {}) => {
    const res = await handle(url, opts);
    if (s.sightings && s.tokens) {
      const holder = s.tokens.find((t) => lower(opts.headers).authorization === `Bearer ${t.token}`);
      if (holder && !holder.lastSeenAt) holder.lastSeenAt = '2026-11-05T10:00:00Z';
    }
    return res;
  };
  return s;
}

const methods = (srv) => srv.log.map((r) => r.method);

// --- device A: a gym with a layout, a workout and a plan ---
const gid = 'gymshared0000001'; // both devices sync the SAME gym id (M1)
const seedRegistry = (name = 'Home gym') => {
  mem.set('gymii.gyms', JSON.stringify({
    v: 1, list: [{ id: gid, name, updatedAt: 100 }], activeId: gid,
  }));
};

const workout = (id, at, weight = 40) => ({
  id,
  startedAt: at,
  finishedAt: at + 1000,
  updatedAt: at,
  entries: [{
    machineId: 'm1', num: 1, label: 'Chest press', settings: {}, sets: [{ reps: 10, weight }],
  }],
});

useDevice('A');
seedRegistry();
const layout = store.newLayout('Home layout');
layout.machines.push({
  id: 'm1', num: 1, label: 'Chest press', x: 0, y: 0, w: 4, h: 3, settingsFields: [], muscles: ['Chest'],
});
store.saveLayout(layout);
store.saveWorkouts([workout('wA', 1000)]);
store.savePlans([{
  id: 'pA', name: 'Push', createdAt: 500, updatedAt: 500, items: [{ machineId: 'm1' }],
}]);

// --- 1. enableSync: first push claims revision 0 ---
let srv = fakeServer();
const first = await sync.enableSync(gid, { server: 'http://sync.local/', token: 'tok-1' });
assert.equal(first.sync.status, 'synced', '1: first sync succeeds');
assert.deepEqual(methods(srv), ['GET', 'PUT'], '1: GET then PUT');
assert.equal(srv.log[0].url, 'http://sync.local/v1/gyms/gymshared0000001', '1: /v1/gyms/{id}');
assert.equal(srv.log[0].headers.authorization, 'Bearer tok-1', '1: bearer token on the GET');
assert.equal(srv.log[0].headers['if-none-match'], undefined, '1: no revision yet, nothing to revalidate');
assert.equal(srv.log[1].headers.authorization, 'Bearer tok-1', '1: bearer token on the PUT');
assert.equal(srv.log[1].headers['if-match'], '"0"', '1: "0" is the first push');
assert.equal(srv.revision, 1, '1: the server bumped the revision');

// the envelope is exactly what the protocol specs, and it is opaque
assert.deepEqual(Object.keys(srv.blob).sort(), ['ciphertext', 'gymId', 'iv', 'salt', 'v']);
assert.equal(srv.blob.v, 1);
assert.equal(srv.blob.gymId, gid);
assert.equal(unb64(srv.blob.iv).length, 12, '1: 12-byte IV');
assert.equal(unb64(srv.blob.salt).length, 16, '1: 16-byte per-gym salt');
assert.equal(srv.log[1].body.includes('Chest press'), false, '1: no plaintext on the wire');

// the sync code: prefix + base64url({server, token, pass})
const { code } = first;
assert.ok(code.startsWith('gymii-sync:v1:'), '1: sync code prefix');
const parsed = JSON.parse(Buffer.from(code.slice('gymii-sync:v1:'.length), 'base64url').toString());
assert.equal(parsed.server, 'http://sync.local'); // normalized: no trailing slash
assert.equal(parsed.token, 'tok-1');
assert.equal(parsed.gymId, gid, '1: the code carries the blob id — pairing depends on it');
assert.match(parsed.pass, /^[a-z1-9]{4}(-[a-z1-9]{4}){6}$/, '1: ~140 bits in readable groups');
assert.equal(code, sync.getSyncCode(gid), '1: getSyncCode rebuilds the same code');

// real crypto roundtrip: decrypt the pushed blob with an independent impl
const pushed = await decryptBlob(srv.blob, parsed.pass);
assert.equal(pushed.kind, 'sync-gym');
assert.equal(pushed.v, 1);
assert.equal(pushed.workouts[0].id, 'wA');
assert.equal(pushed.plans[0].id, 'pA');
assert.equal(pushed.gym.machines[0].label, 'Chest press', 'the layout rides as the `gym` wire field');
assert.equal(pushed.gymEntry.name, 'Home gym');
assert.equal(pushed.userSettings.unit, 'kg');
assert.equal('timerSound' in pushed.userSettings, false, 'device-scoped settings never leave the device');
assert.equal('keepAwake' in pushed.userSettings, false);

// --- 2. nothing changed ---
// Without local edits a 304 ends the sync: nothing pushed, revision never
// bumps (M2's dirty flag — without it every ambient pull would re-push).
srv.log.length = 0;
const cached = await sync.syncNow(gid);
assert.equal(cached.status, 'synced', '2: 304 counts as synced');
assert.deepEqual(methods(srv), ['GET'], '2: no edits, no push');
assert.equal(srv.log[0].headers['if-none-match'], '"1"', '2: If-None-Match carries the known revision');

// with the dirty flag up (an edit not yet pushed) the 304 still pushes
store.saveSyncConfig(gid, { ...store.getSyncConfig(gid), dirty: true });
srv.log.length = 0;
const dirtySync = await sync.syncNow(gid);
assert.equal(dirtySync.status, 'synced', '2: dirty 304 syncs');
assert.deepEqual(methods(srv), ['GET', 'PUT'], '2: dirty means push');
assert.equal(srv.log[1].headers['if-match'], '"1"', '2: If-Match carries the revision');
assert.equal(store.getSyncConfig(gid).dirty, false, '2: the push lowered the flag');

// a full 200 whose content already matches the merge result pushes nothing
srv.log.length = 0;
srv.ignoreIfNoneMatch = true;
const quiet = await sync.syncNow(gid);
srv.ignoreIfNoneMatch = false;
assert.equal(quiet.status, 'synced', '2: identical state is still "synced"');
assert.deepEqual(methods(srv), ['GET'], '2: nothing to push, nothing pushed');

// --- 3. device B pairs with the code and receives everything ---
useDevice('B');
seedRegistry();
srv.log.length = 0;
const paired = await sync.pairWithCode(gid, code);
assert.equal(paired.sync.status, 'synced', '3: pairing syncs');
assert.deepEqual(methods(srv), ['GET'], '3: a receiving device has nothing to push');
assert.equal(store.getWorkouts().length, 1, "3: A's history arrived");
assert.equal(store.getLayout().machines[0].label, 'Chest press', "3: A's layout arrived");
assert.equal(store.getPlans()[0].id, 'pA', "3: A's plan arrived");
assert.equal(store.getSyncKey(gid).salt, srv.blob.salt, '3: the per-gym salt is adopted from the envelope');
assert.equal(paired.code, code, '3: both devices show the same code');

// --- 3b. a device with its OWN gym id pairs onto the same blob ---
// The code carries the blob's gymId; the local id stays local and the wire
// only ever sees the remote one (config `remoteId`). Without this, pairing
// would write a second blob and silently never converge.
devices.C = new Map();
useDevice('C');
const gidC = 'gymlocalphone001';
mem.set('gymii.gyms', JSON.stringify({
  v: 1, list: [{ id: gidC, name: 'Home gym', updatedAt: 100 }], activeId: gidC,
}));
srv.log.length = 0;
const pairedC = await sync.pairWithCode(gidC, code);
assert.equal(pairedC.sync.status, 'synced', '3b: pairing under a different local id syncs');
assert.ok(srv.log.length > 0 && srv.log.every((r) => r.url.endsWith(`/v1/gyms/${gid}`)),
  '3b: every request addresses the BLOB id, never the local one');
assert.equal(store.getLayout().machines[0].label, 'Chest press', "3b: A's layout arrived");
assert.equal(store.getGyms().activeId, gidC, '3b: the local gym keeps its id');
assert.equal(pairedC.code, code, '3b: the re-shown code still carries the blob id');

// --- 4. the 409 loop actually re-merges ---
useDevice('B');
store.saveWorkouts([...store.getWorkouts(), workout('wB', 2000)]);
const thirdParty = {
  ...pushed,
  workouts: [...pushed.workouts, workout('wC', 3000)],
};
srv.log.length = 0;
srv.hook = async (s) => {
  // another device pushed between our GET and our PUT
  s.blob = await encryptBlob(thirdParty, parsed.pass, s.blob.salt, gid);
  s.revision += 1;
};
const raced = await sync.syncNow(gid);
assert.equal(raced.status, 'synced', '4: the loop resolves the conflict');
assert.deepEqual(methods(srv), ['GET', 'PUT', 'GET', 'PUT'], '4: 409 -> re-GET -> re-PUT');
assert.equal(srv.log[3].headers['if-match'], `"${srv.revision - 1}"`, "4: the retry uses the server's revision");
assert.deepEqual(store.getWorkouts().map((w) => w.id).sort(), ['wA', 'wB', 'wC'],
  '4: the re-merge kept both sides');
const settled = await decryptBlob(srv.blob, parsed.pass);
assert.deepEqual(settled.workouts.map((w) => w.id).sort(), ['wA', 'wB', 'wC'],
  '4: and pushed the union');

// --- 5. a server that only ever conflicts gives up after 3 attempts ---
srv.log.length = 0;
srv.mode = 'conflict';
store.saveWorkouts([...store.getWorkouts(), workout('wD', 4000)]);
const stuck = await sync.syncNow(gid);
srv.mode = null;
assert.equal(stuck.status, 'error', '5: a permanent conflict is an error');
assert.equal(stuck.detail, 'conflict');
assert.equal(methods(srv).length, 6, '5: three GET/PUT rounds, then stop');
assert.equal(sync.getSyncState(gid).lastError, 'conflict', '5: the error is recorded for the UI');

// --- 6. auth, offline, decrypt ---
srv.mode = 'auth';
assert.deepEqual(await sync.syncNow(gid), { status: 'auth', detail: 'HTTP 401' }, '6: 401 is an auth failure');
srv.mode = 'offline';
assert.deepEqual(await sync.syncNow(gid), { status: 'offline' }, '6: a dead network is not an error');
srv.mode = 'boom';
assert.deepEqual(await sync.syncNow(gid), { status: 'error', detail: 'HTTP 500' }, '6: 500 is an error');
srv.mode = null;

const foreign = await encryptBlob(pushed, 'wrong-pass', srv.blob.salt, gid);
const goodBlob = srv.blob;
srv.blob = foreign;
srv.revision += 1;
assert.deepEqual(await sync.syncNow(gid), { status: 'decrypt' }, '6: a blob we cannot open says so');
srv.blob = goodBlob;

// state survives a bad round: the config still knows the server
const state = sync.getSyncState(gid);
assert.equal(state.configured, true);
assert.equal(state.server, 'http://sync.local'); // normalized: no trailing slash
assert.equal(state.lastError, 'decrypt', '6: the last failure is kept');

// --- 7. unit normalization at the wire ---
useDevice('A');
store.setUnit('lbs'); // the device now displays pounds; its data converted
const kgPayload = {
  app: 'gymii',
  kind: 'sync-gym',
  v: 1,
  gym: null,
  workouts: [{
    id: 'wK',
    startedAt: 5000,
    updatedAt: 5000,
    entries: [
      { machineId: 'm1', num: 1, label: 'Chest press', settings: {}, sets: [{ reps: 5, weight: 100 }] },
      { machineId: 'm2', num: 2, label: 'Treadmill', settings: {}, sets: [{ distance: 5000, seconds: 600 }] },
    ],
  }],
  plans: [{
    id: 'pK', name: 'Kg plan', createdAt: 500, updatedAt: 5000, items: [{ machineId: 'm1', target: { sets: 3, reps: 10, weight: 60 } }],
  }],
  tombstones: {
    workouts: [], plans: [], machines: [], shapes: [],
  },
  gymEntry: { id: gid, name: 'Home gym', updatedAt: 100 },
  userSettings: {
    unit: 'kg', weightStep: 2.5, restSeconds: 90, updatedAt: 1000,
  },
};
srv = fakeServer({ revision: 42 });
srv.blob = await encryptBlob(kgPayload, parsed.pass, goodBlob.salt, gid);
assert.equal((await sync.syncNow(gid)).status, 'synced', '7: a kg blob syncs onto an lbs device');
const converted = store.getWorkouts().find((w) => w.id === 'wK');
assert.equal(converted.entries[0].sets[0].weight, store.convertWeight(100, 'lbs'), '7: 100 kg arrived as 220.5 lbs');
assert.equal(converted.entries[0].sets[0].weight, 220.5);
assert.equal(converted.entries[1].sets[0].distance, store.convertDistance(5000, 'lbs'), '7: metres arrived as miles');
assert.equal(converted.entries[1].sets[0].seconds, 600, '7: seconds are unit-less');
assert.equal(store.getPlans().find((p) => p.id === 'pK').items[0].target.weight, 132.5, '7: plan targets convert too');
assert.equal(store.getSettings().unit, 'lbs', '7: the newer local unit held');
const rePushed = await decryptBlob(srv.blob, parsed.pass);
assert.equal(rePushed.userSettings.unit, 'lbs', '7: the winning unit goes back on the wire');
assert.equal(rePushed.workouts.find((w) => w.id === 'wK').entries[0].sets[0].weight, 220.5);

// the other direction: a NEWER remote unit converts the local side
const kgWins = {
  ...rePushed,
  userSettings: { ...rePushed.userSettings, unit: 'kg', weightStep: 2.5, updatedAt: Date.now() + 60000 },
};
srv.blob = await encryptBlob(kgWins, parsed.pass, goodBlob.salt, gid);
srv.revision += 1;
assert.equal((await sync.syncNow(gid)).status, 'synced', '7: the reverse direction syncs');
assert.equal(store.getSettings().unit, 'kg', '7: the newer remote unit won');
assert.equal(store.getSettings().weightStep, 2.5, '7: and brought its weight step');
assert.equal(store.getWorkouts().find((w) => w.id === 'wK').entries[0].sets[0].weight, 100,
  '7: local data converted back to kg');
assert.equal(store.getWorkouts().find((w) => w.id === 'wA').entries[0].sets[0].weight, 40,
  '7: including data that never left this device');

// --- 8. tombstones travel and are applied through the bulk writers ---
const withDelete = {
  ...(await decryptBlob(srv.blob, parsed.pass)),
  tombstones: {
    workouts: [{ id: 'wA', at: Date.now() }], plans: [{ id: 'pA', at: Date.now() }], machines: [], shapes: [],
  },
};
srv.blob = await encryptBlob(withDelete, parsed.pass, goodBlob.salt, gid);
srv.revision += 1;
assert.equal((await sync.syncNow(gid)).status, 'synced', '8: a delete syncs');
assert.equal(store.getWorkouts().some((w) => w.id === 'wA'), false, '8: the remote delete removed the workout');
assert.equal(store.getPlans().some((p) => p.id === 'pA'), false, '8: and the plan');
assert.equal(store.getTombstones().workouts.some((t) => t.id === 'wA'), true, '8: the tombstone was stored locally');
assert.equal(store.getWorkouts().some((w) => w.id === 'wK'), true, '8: untouched records stay');

// --- 9. sync credentials never enter a backup ---
const backup = store.exportBackup();
const asFile = JSON.stringify(backup);
assert.equal('sync' in backup, false, '9: no sync config field');
assert.equal('synckey' in backup, false, '9: no key field');
assert.equal(asFile.includes(parsed.pass), false, '9: the passphrase is not in a backup');
assert.equal(asFile.includes('tok-1'), false, '9: the server token is not in a backup');
assert.equal(asFile.includes(store.getSyncKey(gid).salt), false, '9: not even the salt');
assert.ok(store.getSyncConfig(gid), '9: while the config itself is very much there');

// --- 10. bad input, the demo gym, and the reachable states ---
await assert.rejects(() => sync.pairWithCode(gid, 'nope'), /bad-code/, '10: no prefix');
await assert.rejects(() => sync.pairWithCode(gid, 'gymii-sync:v1:@@@@'), /bad-code/, '10: not base64');
await assert.rejects(
  () => sync.pairWithCode(gid, `gymii-sync:v1:${Buffer.from(JSON.stringify({ server: 'x' })).toString('base64url')}`),
  /bad-code/, '10: fields missing');
await assert.rejects(
  () => sync.pairWithCode(gid, `gymii-sync:v1:${Buffer.from(JSON.stringify({ server: 'x', token: 't', pass: 'p' })).toString('base64url')}`),
  /bad-code/, '10: incomplete payload',
);
const demoId = store.createGym('Demo', { demo: true });
store.setActiveGym(gid);
await assert.rejects(() => sync.enableSync(demoId, { server: 'http://x', token: 't' }), /demo-gym/,
  '10: the demo gym never syncs');
await assert.rejects(() => sync.pairWithCode(demoId, code), /demo-gym/);
assert.deepEqual(sync.getSyncState(demoId), { configured: false }, '10: and stays unconfigured');
assert.equal(sync.getSyncCode(demoId), null);
assert.deepEqual(await sync.syncNow(demoId), { status: 'error', detail: 'not-configured' });

const live = sync.getSyncState(gid);
assert.equal(live.configured, true);
assert.ok(live.lastSyncAt > 0, '10: a successful sync is dated');
assert.equal(live.lastError, null, '10: and clears the last error');

// --- 11. deleteGym and clearAll take the credentials with them ---
const otherId = store.createGym('Other');
store.saveSyncConfig(otherId, {
  server: 'http://x', token: 't', rev: 3, lastSyncAt: 1, lastError: null,
});
store.saveSyncKey(otherId, { pass: 'a-b', salt: b64(new Uint8Array(16)) });
assert.ok(store.getSyncConfig(otherId) && store.getSyncKey(otherId));
assert.equal(store.deleteGym(otherId), true);
assert.equal(store.getSyncConfig(otherId), null, '11: deleteGym drops the sync config');
assert.equal(store.getSyncKey(otherId), null, '11: and the key');

// disabling sync keeps the data and only drops the credentials
const before = store.getWorkouts().length;
sync.disableSync(gid);
assert.deepEqual(sync.getSyncState(gid), { configured: false }, '11: disabled');
assert.equal(sync.getSyncCode(gid), null);
assert.equal(store.getSyncKey(gid), null);
assert.equal(store.getWorkouts().length, before, '11: local data untouched');

store.saveSyncConfig(gid, { server: 'http://x', token: 't' });
store.saveSyncKey(gid, { pass: 'x-y', salt: b64(new Uint8Array(16)) });
store.clearAll();
assert.equal(store.getSyncConfig(gid), null, '11: clearAll wipes the sync config');
assert.equal(store.getSyncKey(gid), null, '11: clearAll wipes the key');

// --- 12. a bare domain means https; an explicit scheme is respected ---
// The reference deployment fronts the server with a real certificate, and
// the https-served app cannot fetch plain http anyway (mixed content) — so
// the field takes just the domain. http://localhost stays possible for dev
// and same-origin setups by typing the scheme out.
devices.E = new Map();
useDevice('E');
seedRegistry();
srv = fakeServer();
await sync.enableSync(gid, { server: 'sync.example.org/', token: 'tok-12' });
assert.ok(srv.log[0].url.startsWith('https://sync.example.org/v1/gyms/'),
  '12: bare domain got https:// and lost its trailing slash');
assert.equal(sync.getSyncState(gid).server, 'https://sync.example.org',
  '12: the normalized form is what the config stores');
sync.disableSync(gid);
srv.log.length = 0;
await sync.enableSync(gid, { server: 'http://localhost:8639', token: 'tok-12' });
assert.ok(srv.log[0].url.startsWith('http://localhost:8639/v1/gyms/'),
  '12: an explicit scheme is respected');
await assert.rejects(() => sync.enableSync(gid, { server: '   ', token: 'tok-12' }),
  /bad-server/, '12: whitespace is not a server');

// --- 13. the explicit unencrypted mode (plain-http docker-net setups) ---
// crypto.subtle only exists in secure contexts; on a plain-http page the
// browser refuses E2E. The mode is explicit on both ends: never silently
// unencrypted, never a downgrade where crypto works, and the envelope/code
// both say what they are.
const realCrypto = globalThis.crypto;
const insecureContext = () => Object.defineProperty(globalThis, 'crypto', {
  configurable: true,
  value: { getRandomValues: realCrypto.getRandomValues.bind(realCrypto) },
});
const secureContext = () => Object.defineProperty(globalThis, 'crypto', {
  configurable: true, value: realCrypto,
});

devices.F = new Map();
useDevice('F');
seedRegistry();
store.savePlans([{
  id: 'pF', name: 'Visible plan', createdAt: 500, updatedAt: 500, items: [],
}]);
srv = fakeServer();
assert.equal(sync.e2eAvailable(), true, '13: secure context detected');
await assert.rejects(() => sync.enableSync(gid, { server: 'http://box:8639', token: 't', plain: true }),
  /crypto-available/, '13: no downgrade next to working crypto');

insecureContext();
try {
  assert.equal(sync.e2eAvailable(), false, '13: insecure context detected');
  await assert.rejects(() => sync.enableSync(gid, { server: 'http://box:8639', token: 't' }),
    /no-crypto/, '13: nothing goes unencrypted silently');
  const plainEnable = await sync.enableSync(gid, {
    server: 'http://box:8639', token: 'tok-13', plain: true,
  });
  assert.equal(plainEnable.sync.status, 'synced', '13: plain enable syncs');
  assert.equal(srv.blob.ciphertext, undefined, '13: no ciphertext in the plain envelope');
  assert.equal(srv.blob.plain.kind, 'sync-gym', '13: the payload rides readably');
  assert.ok(srv.log.some((r) => String(r.body).includes('Visible plan')),
    '13: readable on the wire — that is the stated trade');
  const parsedPlain = JSON.parse(
    Buffer.from(plainEnable.code.slice('gymii-sync:v1:'.length), 'base64url').toString());
  assert.equal(parsedPlain.plain, true, '13: the code names the mode');
  assert.equal(parsedPlain.pass, undefined, '13: and carries no passphrase');
  assert.equal(sync.getSyncState(gid).plain, true, '13: state reports the mode');
  assert.equal(store.getSyncKey(gid), null, '13: no key material is stored');

  // an E2E code cannot pair where the browser refuses crypto
  await assert.rejects(() => sync.pairWithCode(gid, code), /no-crypto/,
    '13: an encrypted gym needs a secure context');

  // a second insecure device pairs with the plain code and receives data
  devices.G = new Map();
  useDevice('G');
  seedRegistry();
  const pairedPlain = await sync.pairWithCode(gid, plainEnable.code);
  assert.equal(pairedPlain.sync.status, 'synced', '13: plain pairing syncs');
  assert.ok(store.getPlans().some((p) => p.name === 'Visible plan'), "13: F's plan arrived on G");

  // a client whose mode disagrees with the blob says so instead of guessing
  srv.blob = {
    v: 1, gymId: gid, salt: 'c2FsdA==', iv: 'aXYxMjM0NTY3OA==', ciphertext: 'Y3Q=',
  };
  srv.revision += 1;
  const mismatch = await sync.syncNow(gid);
  assert.equal(mismatch.status, 'error', '13: mode mismatch is an error');
  assert.equal(mismatch.detail, 'mode-mismatch');
} finally {
  secureContext();
}

// the mode follows the blob: a plain code pairs plain even on a secure page
devices.H = new Map();
useDevice('H');
seedRegistry();
srv = fakeServer();
const plainCode = `gymii-sync:v1:${Buffer.from(JSON.stringify({
  server: 'http://box:8639', token: 'tok-13', gymId: gid, plain: true,
})).toString('base64url')}`;
const pairedSecure = await sync.pairWithCode(gid, plainCode);
assert.equal(pairedSecure.sync.status, 'synced', '13: plain code pairs on a secure page too');
assert.equal(sync.getSyncState(gid).plain, true, '13: and stays honestly plain');

// --- 14. ambient sync (M2): coalescing, suppression, offline, deletes ---
const puts = () => methods(srv).filter((m) => m === 'PUT').length;
devices.M = new Map();
useDevice('M');
seedRegistry();
srv = fakeServer();
await sync.initAmbientSync({ editDebounceMs: 0, pullThrottleMs: 0 });
const enabledM = await sync.enableSync(gid, { server: 'http://sync.local', token: 'tok-14' });
assert.equal(enabledM.sync.status, 'synced', '14: setup');
const passM = JSON.parse(
  Buffer.from(enabledM.code.slice('gymii-sync:v1:'.length), 'base64url').toString()).pass;

// a burst of edits coalesces: the run in flight absorbs later triggers
// into ONE follow-up instead of racing (debounce 0 = every edit fires)
srv.log.length = 0;
store.savePlan({ id: 'pm1', name: 'Burst 1', items: [] });
store.savePlan({ id: 'pm2', name: 'Burst 2', items: [] });
store.savePlan({ id: 'pm3', name: 'Burst 3', items: [] });
await sync.ambientSettled();
assert.ok(puts() >= 1 && puts() <= 2, `14: burst coalesced into <=2 pushes, got ${puts()}`);
const afterBurst = await decryptBlob(srv.blob, passM);
assert.equal(afterBurst.plans.length, 3, '14: every edit of the burst arrived');

// suppression: applying a pull must not echo into another push
devices.N = new Map();
useDevice('N');
seedRegistry();
srv.log.length = 0;
await sync.pairWithCode(gid, enabledM.code);
await sync.ambientSettled();
assert.equal(puts(), 0, "14: applying M's data on N triggered no echo push");
assert.equal(store.getPlans().length, 3, '14: and the data landed');

// idle visible: GET only, the revision never bumps
srv.log.length = 0;
const revBefore = srv.revision;
await sync.ambientVisible();
await sync.ambientSettled();
assert.deepEqual(methods(srv), ['GET'], '14: idle pull pushes nothing');
assert.equal(srv.revision, revBefore, '14: revision untouched');

// pull throttle: the visible above just stamped lastPull — with a real
// window set, the next visible makes no request at all
sync.initAmbientSync({ pullThrottleMs: 60000 }); // retune only, no re-wire
srv.log.length = 0;
await sync.ambientVisible();
await sync.ambientSettled();
assert.equal(srv.log.length, 0, '14: a visible inside the window is throttled');
sync.initAmbientSync({ pullThrottleMs: 0 });

// offline edit -> pending flag; back online -> replayed and cleared
srv.mode = 'offline';
store.savePlan({ id: 'pn1', name: 'Offline edit', items: [] });
await sync.ambientSettled();
assert.equal(sync.getSyncState(gid).pending, true, '14: offline edit is pending');
srv.mode = null;
await sync.ambientOnline();
await sync.ambientSettled();
assert.equal(sync.getSyncState(gid).pending, false, '14: replay cleared the flag');
assert.equal((await decryptBlob(srv.blob, passM)).plans.length, 4, '14: the offline edit arrived');

// a held cross-tab lock skips the run entirely
Object.defineProperty(globalThis.navigator, 'locks', {
  configurable: true,
  value: { request: async (_name, _opts, cb) => cb(null) }, // lock is taken
});
srv.log.length = 0;
await sync.ambientFinished();
await sync.ambientSettled();
assert.equal(srv.log.length, 0, '14: the losing tab makes no requests');
delete globalThis.navigator.locks;

// deleting the gym queues the server blob's DELETE and drains it
store.createGym('Keeper'); // deleteGym refuses to remove the last gym
assert.equal(store.deleteGym(gid), true, '14: gym deleted locally');
assert.equal(store.getPendingDeletes().length, 1, '14: blob delete queued');
assert.equal(store.getPendingDeletes()[0].remoteId, gid, '14: under the blob id');
srv.log.length = 0;
await sync.ambientOnline();
await sync.ambientSettled();
assert.ok(methods(srv).includes('DELETE'), '14: the queued DELETE went out');
assert.equal(store.getPendingDeletes().length, 0, '14: and left the queue');
assert.equal(srv.blob, null, '14: the blob is gone from the server');

// --- 15. devices & discovery (M3): per-device tokens, adopt-a-blob ---
devices.P = new Map();
useDevice('P');
seedRegistry();
srv = fakeServer({
  tokens: [{
    token: 'tok-15', hash: 'a'.repeat(64), mintedAt: '2026-08-31T00:00:00Z', name: 'first',
  }],
});
let activity = 0;
const offActivity = sync.onSyncActivity(() => { activity += 1; });
const en15 = await sync.enableSync(gid, { server: 'http://sync.local', token: 'tok-15' });
assert.equal(en15.sync.status, 'synced', '15: setup');
assert.ok(activity >= 1, '15: sync activity notified');
store.savePlan({ id: 'p15', name: 'Device plan', items: [] });
await sync.ambientSettled();

const devicesP = await sync.listDevices(gid);
assert.equal(devicesP.length, 1, '15: one device');
assert.equal(devicesP[0].self, true, '15: marked as this device');
assert.equal(devicesP[0].name, 'first');

// pairing mints a FRESH token — this device's own never leaves it
const minted = await sync.mintPairingCode(gid, 'phone');
const parsed15 = JSON.parse(
  Buffer.from(minted.code.slice('gymii-sync:v1:'.length), 'base64url').toString());
assert.equal(parsed15.token, 'minted-2', '15: the code carries the fresh token');
assert.notEqual(parsed15.token, 'tok-15', '15: never the minting device\'s own');
assert.ok(parsed15.pass, '15: passphrase rides along (E2E gym)');

devices.Q = new Map();
useDevice('Q');
seedRegistry();
const pairedQ = await sync.pairWithCode(gid, minted.code);
assert.equal(pairedQ.sync.status, 'synced', '15: fresh token pairs');
assert.ok(store.getPlans().some((p) => p.name === 'Device plan'), '15: data arrived on Q');
const devicesQ = await sync.listDevices(gid);
assert.equal(devicesQ.length, 2, '15: both devices listed');
assert.equal(devicesQ.find((d) => d.self)?.name, 'phone', '15: self follows the requester');

// a rename lives on the server: Q names itself, P reads the name
const qHash = devicesQ.find((d) => d.self).hash;
const renamed = await sync.renameDevice(gid, qHash, '  Gym\nphone ');
assert.equal(renamed.name, 'Gym phone', '15: the name is cleaned before it is sent');
useDevice('P');
assert.equal((await sync.listDevices(gid)).find((d) => d.hash === qHash).name, 'Gym phone',
  '15: the other device reads the new name');
await assert.rejects(() => sync.renameDevice(gid, 'f'.repeat(64), 'x'), /unknown-device/,
  '15: a device that is gone says so');
await assert.rejects(() => sync.renameDevice(gid, qHash, 'x'.repeat(65)), /bad-name/,
  '15: an over-long name never leaves the device');
srv.noRename = true;
await assert.rejects(() => sync.renameDevice(gid, qHash, 'x'), /rename-unsupported/,
  '15: a server older than the route is named as such');
srv.noRename = false;

// revoking Q's token from P cuts Q off — and only Q
await sync.revokeDevice(gid, devicesQ.find((d) => d.self).hash);
useDevice('Q');
const cut = await sync.syncNow(gid);
assert.equal(cut.status, 'auth', '15: revoked device gets 401');
useDevice('P');
assert.equal((await sync.syncNow(gid)).status, 'synced', '15: the other device keeps syncing');

// the last token refuses to die (lockout guard)
await assert.rejects(() => sync.revokeDevice(gid, 'a'.repeat(64)), /last-token/,
  '15: the last token is protected');

// discovery: the account's other blobs, minus what is already mapped
srv.gymsList = [
  { gymId: gid, revision: srv.revision, updatedAt: 'x' },
  { gymId: 'otherblob0000001', revision: 3, updatedAt: 'y' },
];
const found = await sync.listRemoteGyms(gid);
assert.deepEqual(found.map((b) => b.gymId), ['otherblob0000001'],
  '15: only unmapped blobs are listed');

// adopt a PLAIN blob: one tap, no key needed
const gymCountBefore = store.getGyms().list.length;
const keepBlob = { blob: srv.blob, revision: srv.revision };
srv.blob = {
  v: 1,
  gymId: 'otherblob0000001',
  plain: {
    app: 'gymii',
    kind: 'sync-gym',
    v: 1,
    gym: null,
    workouts: [],
    plans: [{
      id: 'padopt', name: 'Adopted plan', createdAt: 5, updatedAt: 5, items: [],
    }],
    tombstones: {
      workouts: [], plans: [], machines: [], shapes: [],
    },
    gymEntry: { id: 'otherblob0000001', name: 'Garage gym', updatedAt: 7 },
    userSettings: { unit: 'kg', updatedAt: 0 },
  },
};
srv.revision = 3;
const adopted = await sync.adoptRemoteGym(gid, 'otherblob0000001', null);
assert.equal(adopted.sync.status, 'synced', '15: plain blob adopts without a key');
assert.equal(store.getGyms().list.length, gymCountBefore + 1, '15: a new local gym exists');
useDevice('P'); // adoption switched activeId to the new gym — stay explicit
store.setActiveGym(adopted.gid);
assert.ok(store.getPlans().some((p) => p.name === 'Adopted plan'), '15: its data arrived');
assert.equal(store.getGyms().list.find((g) => g.id === adopted.gid).name, 'Garage gym',
  '15: the real name arrived with the first pull');
assert.equal(store.getSyncConfig(adopted.gid).plain, true, '15: mode followed the blob');
store.setActiveGym(gid);

// adopting an ENCRYPTED blob needs that gym's own passphrase — and a wrong
// one leaves no local trace
const encPayload = { ...srv.blob.plain, gymEntry: { id: 'encblob000000001', name: 'Enc gym', updatedAt: 7 } };
const encSalt = b64(globalThis.crypto.getRandomValues(new Uint8Array(16)));
srv.blob = await encryptBlob(encPayload, 'right-pass', encSalt, 'encblob000000001');
srv.revision = 4;
await assert.rejects(() => sync.adoptRemoteGym(gid, 'encblob000000001', null), /need-pass/,
  '15: encrypted blob demands the passphrase');
const before15 = store.getGyms().list.length;
await assert.rejects(() => sync.adoptRemoteGym(gid, 'encblob000000001', 'wrong-pass'), /decrypt/,
  '15: wrong passphrase is refused');
assert.equal(store.getGyms().list.length, before15, '15: and leaves nothing behind');
const adoptedEnc = await sync.adoptRemoteGym(gid, 'encblob000000001', 'right-pass');
assert.equal(adoptedEnc.sync.status, 'synced', '15: right passphrase adopts');
assert.equal(store.getSyncKey(adoptedEnc.gid).pass, 'right-pass', '15: key stored for the new gym');

// health aggregates worst-of across configured gyms
assert.deepEqual(sync.syncHealth(), { state: 'ok' }, '15: all quiet');
store.saveSyncConfig(adoptedEnc.gid, {
  ...store.getSyncConfig(adoptedEnc.gid), syncPending: true,
});
assert.deepEqual(sync.syncHealth(), { state: 'pending' }, '15: pending surfaces');
store.saveSyncConfig(adopted.gid, {
  ...store.getSyncConfig(adopted.gid), lastError: 'HTTP 500',
});
assert.deepEqual(sync.syncHealth(), { state: 'error' }, '15: error beats pending');
offActivity();
srv.blob = keepBlob.blob;
srv.revision = keepBlob.revision;

// --- 16. updateSyncServer: the address moves, the token and key don't ---
// The domain-migration path — a self-hosted server can change its address
// (e.g. gymii-sync moving to a new subdomain) and a device must be able
// to follow it without minting a fresh token or losing its E2E key.
devices.R = new Map();
useDevice('R');
seedRegistry();
srv = fakeServer();
const en16 = await sync.enableSync(gid, { server: 'https://old.example.org', token: 'tok-16' });
assert.equal(en16.sync.status, 'synced', '16: setup');
const keyBefore16 = store.getSyncKey(gid);

const moved = await sync.updateSyncServer(gid, 'new.example.org');
assert.equal(moved.server, 'https://new.example.org', '16: bare domain still gets https');
assert.equal(moved.sync.status, 'synced', '16: the new address answers');
assert.equal(sync.getSyncState(gid).server, 'https://new.example.org', '16: config now points there');
assert.equal(store.getSyncConfig(gid).token, 'tok-16', '16: the token is untouched');
assert.deepEqual(store.getSyncKey(gid), keyBefore16, '16: and so is the E2E key');

await assert.rejects(() => sync.updateSyncServer(gid, '   '), /empty-server/,
  '16: blanking the address is refused');
assert.equal(store.getSyncConfig(gid).server, 'https://new.example.org',
  '16: and leaves the working address in place');

sync.disableSync(gid);
await assert.rejects(() => sync.updateSyncServer(gid, 'sync.example.org'), /not-configured/,
  '16: nothing to move once sync is off');

// --- 17. invite codes and device health (sync-protocol.md § Invite codes, § Kind) ---
// A code minted for ANOTHER device says so (`invite: true`) — a redeemer
// that mints its own token (gymii-cli) may revoke it. A device's own code
// never does: its token is that device's live credential.
const codeBody = (c) => JSON.parse(Buffer.from(c.slice('gymii-sync:v1:'.length), 'base64url').toString());
devices.S = new Map();
useDevice('S');
seedRegistry();
srv = fakeServer({
  tokens: [{
    token: 'tok-17',
    hash: 'c'.repeat(64),
    mintedAt: '2026-09-01T00:00:00Z',
    name: 'mac-mini',
    lastSeenAt: '2026-09-30T10:00:00Z',
    kind: 'backup',
  }],
});
assert.equal((await sync.enableSync(gid, { server: 'http://sync.local', token: 'tok-17' })).sync.status,
  'synced', '17: setup');
assert.equal('invite' in codeBody(sync.getSyncCode(gid)), false, "17: a device's own code carries no invite");
const invite17 = codeBody((await sync.mintPairingCode(gid, 'phone')).code);
assert.equal(invite17.invite, true, '17: a minted pairing code is an invite');
assert.ok(invite17.pass, '17: and still the E2E code it was');

// lastSeenAt and kind reach the caller untouched; absent stays absent
const list17 = await sync.listDevices(gid);
const mac17 = list17.find((d) => d.hash === 'c'.repeat(64));
assert.equal(mac17.lastSeenAt, '2026-09-30T10:00:00Z', '17: lastSeenAt passes through');
assert.equal(mac17.kind, 'backup', '17: kind passes through');
const phone17 = list17.find((d) => d.name === 'phone');
assert.equal('lastSeenAt' in phone17 || 'kind' in phone17, false, '17: nothing invented for a fresh token');

// the browser adopts the code's token, so it parses past the flag — and
// once paired, the token is ITS own: its re-shown code is no invite
devices.T = new Map();
useDevice('T');
seedRegistry();
const pairedT = await sync.pairWithCode(gid, `gymii-sync:v1:${Buffer.from(JSON.stringify(invite17)).toString('base64url')}`);
assert.equal(pairedT.sync.status, 'synced', '17: an invite code pairs like any code');
assert.equal('invite' in store.getSyncConfig(gid), false, '17: the flag is not stored');
assert.equal('invite' in codeBody(sync.getSyncCode(gid)), false, '17: the redeemed token re-shows as an own code');

// the plain shape carries the flag the same way
insecureContext();
try {
  devices.U = new Map();
  useDevice('U');
  seedRegistry();
  srv = fakeServer({
    tokens: [{
      token: 'tok-17p', hash: 'd'.repeat(64), mintedAt: '2026-09-01T00:00:00Z', name: 'box',
    }],
  });
  await sync.enableSync(gid, { server: 'http://box:8639', token: 'tok-17p', plain: true });
  const ownPlain = codeBody(sync.getSyncCode(gid));
  assert.equal(ownPlain.plain, true, '17: plain own code');
  assert.equal('invite' in ownPlain, false, '17: plain own code carries no invite');
  const invitePlain = codeBody((await sync.mintPairingCode(gid, 'tablet')).code);
  assert.equal(invitePlain.invite, true, '17: a plain pairing code is an invite');
  assert.equal(invitePlain.plain, true, '17: and stays plain');
  assert.equal(invitePlain.pass, undefined, '17: with no passphrase');
} finally {
  secureContext();
}

// 18 — a code whose token the server refuses (an invite another device
// already redeemed and retired) pairs nothing: no dead config is left behind
devices.V = new Map();
useDevice('V');
seedRegistry();
srv = fakeServer({
  tokens: [{
    token: 'tok-live', hash: 'e'.repeat(64), mintedAt: '2026-09-01T00:00:00Z', name: 'phone',
  }],
});
const code18 = (token) => `gymii-sync:v1:${Buffer.from(JSON.stringify({
  server: 'http://box:8639', token, pass: 'used-code-pass', gymId: 'g18', invite: true,
})).toString('base64url')}`;
await assert.rejects(() => sync.pairWithCode(gid, code18('tok-retired')), /code-used/,
  '18: a refused code says so');
assert.equal(store.getSyncConfig(gid), null, '18: no config with a dead token');
assert.equal(store.getSyncKey(gid), null, '18: no key from a dead code');
const ok18 = await sync.pairWithCode(gid, code18('tok-live'));
assert.equal(ok18.sync.status, 'synced', '18: a live code still pairs after a refused one');

// 19 — a peer's blob is untrusted input like any imported file (store.js
// § untrusted input; the render half is test/untrusted.test.mjs): what
// fails is dropped record by record, and the rest of the sync goes through
devices.U = new Map();
useDevice('U');
seedRegistry();
srv = fakeServer();
insecureContext(); // plain mode: the test writes the peer's payload by hand
try {
  const X = '"><img src=x onerror=alert(1)>';
  await sync.enableSync(gid, { server: 'http://box:8639', token: 'tok-19', plain: true });
  const before = store.getSettings();
  const peer = srv.blob.plain;
  peer.workouts = [
    workout('w-ok', 5000),
    { ...workout('w-bad', 6000), id: `w-bad${X}` },
    { id: 'w-hollow', startedAt: 6500 }, // no entries: dropped, never a crash
    {
      ...workout('w-num', 7000),
      entries: [{ machineId: 'm9', num: `9${X}`, label: 'Row', settings: {}, sets: [{ reps: 10, weight: `4${X}` }] }],
    },
  ];
  peer.plans = [
    { id: 'p-ok', name: 'Ok', updatedAt: 5000, items: [{ machineId: null, name: 'Row', num: `2${X}` }] },
    { id: `p-bad${X}`, name: 'Bad', updatedAt: 5000, items: [] },
  ];
  peer.gym = {
    v: 1,
    name: 'Peer',
    grid: { w: 60, h: 40 },
    updatedAt: 5000,
    shapes: [{ id: 'z-ok', kind: 'rect', x: 1, y: 1, w: 2, h: 2 },
      { id: 'z-bad', kind: 'rect', x: 1, y: 1, w: 2, h: 2, color: `red${X}` }],
    machines: [
      { id: 'm9', num: 9, label: 'Ok', x: 1, y: 1, w: 3, h: 3, settingsFields: [] },
      { id: `m-bad${X}`, num: 8, label: 'Bad id', x: 5, y: 5, w: 3, h: 3, settingsFields: [] },
      { id: 'm7', num: `7${X}`, label: 'Bad num', x: 9, y: 9, w: 3, h: 3, settingsFields: [] },
    ],
  };
  peer.userSettings = {
    ...peer.userSettings, unit: `lbs${X}`, restSeconds: `30${X}`, weightStep: 5, updatedAt: Date.now() + 60000,
  };
  srv.revision += 1;
  const res19 = await sync.syncNow(gid);
  assert.equal(res19.status, 'synced', '19: a blob with bad records still syncs');
  assert.deepEqual(store.getWorkouts().map((w) => w.id).sort(), ['w-num', 'w-ok'],
    '19: a workout with a bad id is dropped, the rest arrives');
  assert.deepEqual(store.getWorkouts().find((w) => w.id === 'w-num').entries[0],
    { machineId: 'm9', label: 'Row', settings: {}, sets: [{ reps: 10 }] },
    '19: numbers that are no numbers are dropped');
  assert.deepEqual(store.getPlans().map((p) => p.id), ['p-ok'], '19: a plan with a bad id is dropped');
  assert.equal('num' in store.getPlans()[0].items[0], false, '19: a plan item num is repaired');
  assert.deepEqual(store.getLayout().machines.map((m) => m.id), ['m9'],
    '19: machines with a bad id or num are dropped, the good one arrives');
  assert.deepEqual(store.getLayout().shapes.map((s) => s.id), ['z-ok'], '19: a shape with a bad color is dropped');
  const after = store.getSettings();
  assert.equal(after.unit, before.unit, '19: a unit that is neither kg nor lbs is refused');
  assert.equal(after.restSeconds, 90, '19: a rest that is no number is refused');
  assert.equal(after.weightStep, 5, '19: the sound settings of the same blob still apply');

  // a frame (grid) that fails takes the local one — and the push back
  // carries that frame with every good machine, never an empty layout
  const ownOutline = [{ x: 0, y: 0 }, { x: 70, y: 0 }, { x: 70, y: 30 }, { x: 40, y: 50 }, { x: 0, y: 50 }];
  store.saveLayout({ ...store.getLayout(), grid: { w: 70, h: 50 }, outline: ownOutline });
  assert.equal((await sync.syncNow(gid)).status, 'synced', '19: the local grid is pushed');
  const peer2 = JSON.parse(JSON.stringify(srv.blob.plain));
  peer2.gym = { ...peer2.gym, grid: { w: `80${X}`, h: 40 }, updatedAt: Date.now() + 60000 };
  srv.blob = { ...srv.blob, plain: peer2 };
  srv.revision += 1;
  assert.equal((await sync.syncNow(gid)).status, 'synced', '19: a bad frame still syncs');
  assert.deepEqual(store.getLayout().grid, { w: 70, h: 50 }, '19: the local grid stays');
  assert.deepEqual(store.getLayout().outline, ownOutline, '19: and so does the local outline');
  assert.deepEqual(srv.blob.plain.gym?.grid, { w: 70, h: 50 }, '19: and is what the server gets back');
  assert.deepEqual(srv.blob.plain.gym.machines.map((m) => m.id), ['m9'], '19: with the machines');

  // a device with no layout yet takes a fresh frame instead of dropping
  // the peer's machines (and then emptying the server's layout)
  mem.delete(`gymii.${gid}.layout`);
  assert.equal(store.getLayout(), null, '19: this device has no layout now');
  const peer3 = JSON.parse(JSON.stringify(srv.blob.plain));
  peer3.gym = { ...peer3.gym, grid: { w: `80${X}`, h: 40 }, updatedAt: Date.now() + 120000 };
  srv.blob = { ...srv.blob, plain: peer3 };
  srv.revision += 1;
  assert.equal((await sync.syncNow(gid)).status, 'synced', '19: a bad frame syncs on a fresh device');
  assert.deepEqual(store.getLayout()?.machines.map((m) => m.id), ['m9'], '19: the good machine arrives');
  assert.deepEqual(store.getLayout().grid, store.newLayout().grid, '19: in a fresh frame');
  assert.deepEqual(srv.blob.plain.gym?.machines.map((m) => m.id), ['m9'], '19: the server keeps it');

  // a local frame stored before the checks is no fallback either
  mem.set(`gymii.${gid}.layout`, JSON.stringify({
    ...store.getLayout(), grid: { w: `90${X}`, h: 40 }, updatedAt: 1,
  }));
  const peer4 = JSON.parse(JSON.stringify(srv.blob.plain));
  peer4.gym = { ...peer4.gym, grid: { w: `80${X}`, h: 40 }, updatedAt: Date.now() + 180000 };
  srv.blob = { ...srv.blob, plain: peer4 };
  srv.revision += 1;
  assert.equal((await sync.syncNow(gid)).status, 'synced', '19: two bad frames still sync');
  assert.deepEqual(store.getLayout().grid, store.newLayout().grid, '19: a bad local frame is no fallback');
} finally {
  secureContext();
}

// 19b — what the cleaning drops is COUNTED: the push writes the blob back
// without those records, so a bare 'synced' hid a loss
const srvAfter19 = srv;
devices.W = new Map();
useDevice('W');
seedRegistry();
srv = fakeServer();
insecureContext();
try {
  await sync.enableSync(gid, {
    server: 'http://box:8639', plain: true,
    token: 'fake'
  });
  const clean19b = await sync.syncNow(gid);
  assert.deepEqual(clean19b, { status: 'synced' }, '19b: nothing dropped, nothing reported');
  srv.blob.plain.workouts = [workout('w-fine', 5000), { id: 'w-hollow', startedAt: 6500 }];
  srv.revision += 1;
  const res19b = await sync.syncNow(gid);
  assert.equal(res19b.status, 'synced', '19b: a blob with an invalid record still syncs');
  assert.deepEqual(res19b.detail, { dropped: 1 }, '19b: the dropped record is reported');
  assert.deepEqual(store.getWorkouts().map((w) => w.id), ['w-fine'], '19b: the valid one arrived');
  // a collection that is no list is dropped whole, and its records are counted too
  srv.blob.plain.workouts = { a: workout('w-a', 7000), b: workout('w-b', 7500) };
  srv.blob.plain.plans = 'none';
  srv.revision += 1;
  const res19c = await sync.syncNow(gid);
  assert.equal(res19c.status, 'synced', '19c: a blob with junk collections still syncs');
  assert.deepEqual(res19c.detail, { dropped: 3 }, '19c: two records in an object and a string plan list are counted');
  delete srv.blob.plain.plans; // an absent collection holds nothing: not a drop
  srv.blob.plain.workouts = null;
  srv.revision += 1;
  assert.deepEqual(await sync.syncNow(gid), { status: 'synced' }, '19c: absent or null collections count nothing');
} finally {
  secureContext();
  srv = srvAfter19; // the blocks below carry on with block 19's device and server
  useDevice('U');
}

// --- device-local settings never ride the shared stamp ---
// A stale device taps a History range chip AFTER another device changed
// the weight step: before, that tap re-stamped every setting and the stale
// weight step won the merge.
{
  const merge = await import(new URL('../app/js/merge.js', import.meta.url).href);
  const realNow = Date.now;
  let clock = 1_900_000_000_000;
  Date.now = () => clock;
  try {
    store.saveSettings({ ...store.getSettings(), weightStep: 2.5 });
    const stale = store.getSettings().updatedAt;
    assert.equal(stale, clock, 'a user setting stamps');
    const remote = { ...store.getSettings(), weightStep: 5, updatedAt: clock + 1000 }; // the other device
    clock += 2000;
    store.saveSettings({ ...store.getSettings(), historyRange: '4w', historyMetric: 'volume' });
    assert.equal(store.getSettings().updatedAt, stale, 'a device-local key saves under the stamp it had');
    assert.equal(store.getSettings().historyRange, '4w', 'and is saved all the same');
    assert.equal(merge.mergeSettings(store.getSettings(), remote).merged.weightStep, 5,
      'so the newer weight step from the other device wins the merge');
    const changed = { unit: 'lbs', weightStep: 7.5, restSeconds: 120, defaultSets: 4, aiPrompt: 'Mine.' };
    for (const k of merge.USER_SETTINGS) {
      clock += 1000;
      store.saveSettings({ ...store.getSettings(), [k]: changed[k] });
      assert.equal(store.getSettings().updatedAt, clock, `${k} is a user setting: it still stamps`);
    }
    store.saveSettings({ ...store.getSettings(), unit: 'kg', aiPrompt: undefined });
  } finally {
    Date.now = realNow;
  }
}

// --- 20. an edit made while the push is in flight is pushed after all ---
// syncNow lowered the dirty flag once runSync returned — over an edit that
// landed during the PUT's await and is not in the blob. The follow-up run
// (the ambient `again`) then got a 304 with the flag down and never pushed.
{
  await sync.ambientSettled(); // the settings block's edits fired runs of their own
  devices.R = new Map();
  useDevice('R');
  seedRegistry();
  srv = fakeServer();
  sync.initAmbientSync({ editDebounceMs: 0, pullThrottleMs: 0 }); // wired by 14; retune only
  const enabledR = await sync.enableSync(gid, { server: 'http://sync.local', token: 'tok-20' });
  assert.equal(enabledR.sync.status, 'synced', '20: setup');
  const passR = JSON.parse(
    Buffer.from(enabledR.code.slice('gymii-sync:v1:'.length), 'base64url').toString()).pass;
  srv.hook = () => { store.savePlan({ id: 'mid-push', name: 'Made during the PUT', items: [] }); };
  store.savePlan({ id: 'before-push', name: 'Before', items: [] });
  await sync.ambientSettled();
  const ids = (await decryptBlob(srv.blob, passR)).plans.map((p) => p.id).sort();
  assert.deepEqual(ids, ['before-push', 'mid-push'], '20: the mid-push edit reached the server');
  assert.equal(store.getSyncConfig(gid).dirty, false, '20: and only then did the flag come down');

  // a manual Sync now sees it the same way: the flag survives the run
  srv.hook = () => { store.savePlan({ id: 'mid-manual', name: 'During a manual sync', items: [] }); };
  sync.initAmbientSync({ editDebounceMs: 60000 }); // the edit must not start its own run
  store.saveSyncConfig(gid, { ...store.getSyncConfig(gid), dirty: true });
  assert.equal((await sync.syncNow(gid)).status, 'synced', '20: manual sync');
  assert.equal(store.getSyncConfig(gid).dirty, true, '20: an edit during the PUT keeps the flag up');
  srv.log.length = 0;
  assert.equal((await sync.syncNow(gid)).status, 'synced', '20: the next run');
  assert.deepEqual(methods(srv), ['GET', 'PUT'], '20: a 304 with the flag up pushes');
  assert.ok((await decryptBlob(srv.blob, passR)).plans.some((p) => p.id === 'mid-manual'), '20: and it arrived');
  sync.initAmbientSync({ editDebounceMs: 0 });
  await sync.ambientFinished(); // the debounced timer from the hook's edit, run now and cancelled

  // --- 21. a refused bookkeeping write never turns { status } into a throw ---
  srv.mode = 'offline';
  failWritesAfter(0);
  let outcome;
  try {
    outcome = await sync.syncNow(gid);
  } finally {
    failWritesAfter(Infinity);
    srv.mode = null;
  }
  assert.deepEqual(outcome, { status: 'offline' }, '21: quota while recording the error: still an answer');
  await sync.ambientSettled();

  // --- 22. another TAB's edit while this tab's push is in flight ---
  // The generation is per tab: a second tab's write raised the shared flag
  // through its own subscription, but this tab's counter never moved, so
  // syncNow lowered the flag over an edit its blob does not carry. The
  // browser's `storage` event (fired here by hand, as in every other tab)
  // is what moves it now.
  sync.initAmbientSync({ editDebounceMs: 60000 }); // nothing below may start a run of its own
  const plansKey = `gymii.${gid}.plans`;
  const otherTabWrites = (key, value) => {
    localStorage.setItem(key, value);
    store.saveSyncConfig(gid, { ...store.getSyncConfig(gid), dirty: true }); // that tab's subscription
    fireWindow('storage', { key, newValue: value });
  };
  const runWithFlagUp = async (hook) => {
    srv.hook = hook;
    store.saveSyncConfig(gid, { ...store.getSyncConfig(gid), dirty: true });
    srv.log.length = 0;
    assert.equal((await sync.syncNow(gid)).status, 'synced', '22: setup run');
    assert.deepEqual(methods(srv), ['GET', 'PUT'], '22: the run pushed');
  };
  await runWithFlagUp(() => otherTabWrites(plansKey,
    JSON.stringify([...store.getPlans(), { id: 'other-tab', name: 'Made in another tab', items: [] }])));
  assert.equal(store.getSyncConfig(gid).dirty, true, "22: another tab's edit during the PUT keeps the flag up");
  srv.log.length = 0;
  assert.equal((await sync.syncNow(gid)).status, 'synced', '22: the next run');
  assert.deepEqual(methods(srv), ['GET', 'PUT'], '22: pushes it');
  assert.ok((await decryptBlob(srv.blob, passR)).plans.some((p) => p.id === 'other-tab'), '22: and it arrived');
  assert.equal(store.getSyncConfig(gid).dirty, false, '22: then the flag comes down');

  // settings are gym-less: they count for the active gym, like the notifier
  await runWithFlagUp(() => otherTabWrites('gymii.settings',
    JSON.stringify({ ...store.getSettings(), defaultSets: 5 })));
  assert.equal(store.getSyncConfig(gid).dirty, true, '22: a settings write in another tab counts too');
  await sync.syncNow(gid);

  // the bookkeeping is no edit: the other tab's sync records, its queue and
  // an in-progress workout (whose writer does not notify) lower nothing
  await runWithFlagUp(() => {
    fireWindow('storage', { key: `gymii.${gid}.sync`, newValue: '{}' });
    fireWindow('storage', { key: `gymii.${gid}.synckey`, newValue: '{}' });
    fireWindow('storage', { key: 'gymii.sync.pendingDeletes', newValue: '[]' });
    fireWindow('storage', { key: `gymii.${gid}.active`, newValue: '{}' });
    fireWindow('storage', { key: 'gymii.other-gym.plans', newValue: '[]' }); // another gym's edit
    fireWindow('storage', { key: null, newValue: null }); // a clear()
  });
  assert.equal(store.getSyncConfig(gid).dirty, false, '22: sync bookkeeping and other gyms do not count');
  sync.initAmbientSync({ editDebounceMs: 0 });
}

// --- 23. pairing, the second time round: invites retire, the gym decides ---
// (sync-protocol.md § Invite codes; pairWithCode's `mode`.) The browser
// trades an invite's token for its own and retires the invite, so a code
// left on a screen is dead once it paired — unless someone had used it
// before, which the server's sighting tells (`self.lastSeenAt`). And a gym
// that already holds records says what becomes of them: merge, a separate
// gym, or replaced by the server's copy (without a single tombstone).
{
  sync.initAmbientSync({ editDebounceMs: 60000 }); // no run may start on its own
  const encode = (body) => `gymii-sync:v1:${Buffer.from(JSON.stringify(body)).toString('base64url')}`;
  const bearerOf = (r) => r.headers.authorization?.replace('Bearer ', '');
  const ids = (list) => list.map((x) => x.id).sort();

  // the inviting device: one workout on the server
  devices.I = new Map();
  useDevice('I');
  seedRegistry('Studio');
  // named after every phone here (seedRegistry stamps 100): the gym name is
  // last-writer-wins, and this test is about the synced name arriving
  store.restoreGymEntry({ id: gid, name: 'Studio', updatedAt: 200 });
  store.saveWorkouts([workout('w-studio', 3000)]);
  srv = fakeServer({
    sightings: true,
    tokens: [{
      token: 'tok-23', hash: 'f'.repeat(64), mintedAt: '2026-09-01T00:00:00Z', name: 'mac', lastSeenAt: '2026-11-01T00:00:00Z',
    }],
  });
  assert.equal((await sync.enableSync(gid, { server: 'http://box:8639', token: 'tok-23' })).sync.status, 'synced', '23: setup');
  const passI = store.getSyncKey(gid).pass;
  const invite = async (name) => {
    useDevice('I');
    const { code } = await sync.mintPairingCode(gid, name);
    return { code, token: JSON.parse(Buffer.from(code.slice(14), 'base64url').toString()).token };
  };
  const OWN = sync.getSyncCode(gid); // the inviting device's own code (no invite)
  const fresh = (name, records = []) => {
    devices[name] = new Map();
    useDevice(name);
    seedRegistry('Phone gym');
    if (records.length) store.saveWorkouts(records);
  };

  // a) merge, with an invite: the FIRST request asks about the token, then
  // this device mints its own and retires the invite once it is in place
  const inv = await invite('iphone');
  fresh('J', [workout('w-phone', 4000)]);
  srv.log.length = 0;
  const a = await sync.pairWithCode(gid, inv.code);
  assert.equal(a.sync.status, 'synced', '23a: an invite pairs');
  assert.equal(a.gid, gid, '23a: merge keeps the gym it was asked to pair');
  assert.equal('shared' in a, false, '23a: a fresh invite is no shared one');
  assert.deepEqual([srv.log[0].method, srv.log[0].url.endsWith('/v1/tokens'), bearerOf(srv.log[0])],
    ['GET', true, inv.token], '23a: the invite token\'s first request is the token list');
  const ownJ = store.getSyncConfig(gid).token;
  assert.notEqual(ownJ, inv.token, '23a: the device syncs with a token of its own');
  assert.ok(srv.log.filter((r) => r.url.includes('/v1/gyms/')).every((r) => bearerOf(r) === ownJ),
    '23a: the invite token never touches a blob');
  assert.equal(srv.tokens.some((t) => t.token === inv.token), false, '23a: the invite is retired');
  assert.equal(srv.tokens.find((t) => t.token === ownJ).name, 'iphone', '23a: under the name the invite carried');
  assert.deepEqual(ids(store.getWorkouts()), ['w-phone', 'w-studio'], '23a: merge — one history');
  fresh('J2');
  await assert.rejects(() => sync.pairWithCode(gid, inv.code), /code-used/,
    '23a: the same code, scanned again, is dead');
  assert.equal(store.getSyncConfig(gid), null, '23a: and pairs nothing');

  // b) a second redeemer finds the invite seen: it mints alongside, leaves
  // the token to whoever holds it, and says so
  const inv2 = await invite('tablet');
  srv.tokens.find((t) => t.token === inv2.token).lastSeenAt = '2026-11-05T09:00:00Z';
  fresh('K');
  const b = await sync.pairWithCode(gid, inv2.code);
  assert.equal(b.sync.status, 'synced', '23b: it still pairs');
  assert.equal(b.shared, true, '23b: and says the code had been used');
  assert.ok(srv.tokens.some((t) => t.token === inv2.token), '23b: the other device keeps its token');
  assert.equal(srv.tokens.find((t) => t.token === store.getSyncConfig(gid).token).name,
    'tablet (another device)', '23b: the new token is told apart by name');

  // c) a server without the token API: the code's token is adopted as before
  const kept = srv.tokens;
  srv.tokens = null; // M1/M2 behavior — GET /v1/tokens is no list
  fresh('L');
  const c = await sync.pairWithCode(gid, encode({
    server: 'http://box:8639', token: 'tok-23', pass: passI, gymId: gid, invite: true,
  }));
  assert.equal(c.sync.status, 'synced', '23c: pairs');
  assert.equal(store.getSyncConfig(gid).token, 'tok-23', '23c: by adopting the code\'s token');
  srv.tokens = kept;

  // d) keep separate: the synced gym arrives next to this one
  fresh('M', [workout('w-mine', 5000)]);
  const d = await sync.pairWithCode(gid, OWN, { mode: 'separate' });
  useDevice('M');
  assert.equal(d.sync.status, 'synced', '23d: pairs');
  assert.notEqual(d.gid, gid, '23d: into a gym of its own');
  assert.equal(store.getGyms().activeId, d.gid, '23d: which is the active one now');
  assert.equal(store.getGyms().list.find((g) => g.id === d.gid).name, 'Studio', '23d: under the synced name');
  assert.deepEqual(ids(store.getWorkouts()), ['w-phone', 'w-studio'], '23d: holding the synced history');
  assert.equal(store.getSyncConfig(gid), null, '23d: the old gym stays unsynced');
  store.setActiveGym(gid);
  assert.deepEqual(ids(store.getWorkouts()), ['w-mine'], '23d: and exactly as it was');
  assert.equal(store.getGyms().list.find((g) => g.id === gid).name, 'Phone gym', '23d: name included');
  const onServer = async () => ids((await decryptBlob(srv.blob, passI)).workouts);
  assert.equal((await onServer()).includes('w-mine'), false, '23d: none of it reached the server');
  // a dead code takes its new gym back with it
  fresh('M2', [workout('w-mine', 5000)]);
  await assert.rejects(() => sync.pairWithCode(gid, encode({
    server: 'http://box:8639', token: 'tok-dead', pass: passI, gymId: gid,
  }), { mode: 'separate' }), /code-used/, '23d: a refused code');
  assert.deepEqual(store.getGyms().list.map((g) => g.id), [gid], '23d: leaves no gym behind');
  assert.equal(store.getGyms().activeId, gid, '23d: and the old one active');

  // e) replace: the server's copy, whole — and not one tombstone on the way
  const replaceable = () => {
    fresh('N', [workout('w-gone', 6000)]);
    store.savePlans([{ id: 'p-gone', name: 'Old plan', updatedAt: 6000, items: [] }]);
    store.saveTombstones({ workouts: [{ id: 'w-studio', at: 9e12 }] }); // a delete waiting to travel
    store.saveActive({ id: 'w-running', startedAt: 7000, entries: [] });
  };
  const untouched = (what) => {
    assert.deepEqual(ids(store.getWorkouts()), ['w-gone'], `23e: ${what} — workouts untouched`);
    assert.deepEqual(ids(store.getPlans()), ['p-gone'], `23e: ${what} — plans untouched`);
    assert.equal(store.getTombstones().workouts.length, 1, `23e: ${what} — tombstones untouched`);
    assert.equal(store.getSyncConfig(gid), null, `23e: ${what} — nothing configured`);
  };
  replaceable();
  await assert.rejects(() => sync.pairWithCode(gid, encode({
    server: 'http://box:8639', token: 'tok-23', pass: 'not-the-pass', gymId: gid,
  }), { mode: 'replace' }), /decrypt/, '23e: a copy this cannot read is refused');
  untouched('a wrong passphrase');
  const blob23 = srv.blob;
  srv.blob = null; // the fake holds one blob: this is "not on the server"
  await assert.rejects(() => sync.pairWithCode(gid, OWN, { mode: 'replace' }), /gone/,
    '23e: so is a copy that is not there');
  srv.blob = blob23;
  untouched('a missing blob');
  srv.mode = 'offline';
  await assert.rejects(() => sync.pairWithCode(gid, OWN, { mode: 'replace' }), /offline/,
    '23e: and a server out of reach');
  srv.mode = null;
  useDevice('N');
  untouched('offline');
  // the probe passes, then the token is refused: everything comes back
  const baseFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const res = await baseFetch(url, opts);
    if (url.includes('/v1/gyms/')) srv.mode = 'auth'; // after the probe's GET
    return res;
  };
  try {
    await assert.rejects(() => sync.pairWithCode(gid, OWN, { mode: 'replace' }), /code-used/,
      '23e: a refusal after the probe');
  } finally {
    globalThis.fetch = baseFetch;
    srv.mode = null;
  }
  useDevice('N');
  untouched('a refusal after the probe');
  assert.equal(store.getGyms().list.find((g) => g.id === gid).name, 'Phone gym', '23e: the name came back too');

  const e = await sync.pairWithCode(gid, OWN, { mode: 'replace' });
  useDevice('N');
  assert.equal(e.sync.status, 'synced', '23e: replace pairs');
  assert.equal(e.gid, gid, '23e: in place');
  assert.deepEqual(ids(store.getWorkouts()), ['w-phone', 'w-studio'], '23e: the server\'s history, whole');
  assert.deepEqual(store.getPlans(), [], '23e: and nothing of the old plans');
  assert.deepEqual(store.getTombstones().workouts, [], '23e: no tombstone made, the waiting one dropped');
  assert.deepEqual(await onServer(), ['w-phone', 'w-studio'], '23e: the server lost nothing');
  assert.equal(store.getActive()?.id, 'w-running', '23e: the workout in progress stays');
  assert.equal(store.getGyms().list.find((g) => g.id === gid).name, 'Studio', '23e: the synced name wins');

  // f) a retry is no second device: the first try's own request left the
  // sighting (it failed further on — here, the copy was missing)
  const inv3 = await invite('watch');
  fresh('P', [workout('w-p', 8000)]);
  srv.blob = null;
  await assert.rejects(() => sync.pairWithCode(gid, inv3.code, { mode: 'replace' }), /gone/, '23f: setup');
  srv.blob = blob23;
  assert.ok(srv.tokens.find((t) => t.token === inv3.token).lastSeenAt, '23f: the first try was sighted');
  const f = await sync.pairWithCode(gid, inv3.code, { mode: 'replace' });
  assert.equal(f.sync.status, 'synced', '23f: the retry pairs');
  assert.equal('shared' in f, false, '23f: and does not call its own sighting another device');
  assert.equal(srv.tokens.some((t) => t.token === inv3.token), false, '23f: the invite is retired');
  assert.equal(srv.tokens.find((t) => t.token === store.getSyncConfig(gid).token).name, 'watch',
    '23f: under the plain name');

  // g) the invite's retirement survives a failed DELETE: owed in the config,
  // retried after the next sync that works, never sent along with a code
  const inv4 = await invite('ipad');
  const hash4 = srv.tokens.find((t) => t.token === inv4.token).hash;
  fresh('Q');
  const plainFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (opts?.method === 'DELETE') throw new TypeError('fetch failed');
    return plainFetch(url, opts);
  };
  let g;
  try {
    g = await sync.pairWithCode(gid, inv4.code);
  } finally {
    globalThis.fetch = plainFetch;
  }
  assert.equal(g.sync.status, 'synced', '23g: pairs although the DELETE failed');
  assert.ok(srv.tokens.some((t) => t.token === inv4.token), '23g: the invite is still there');
  assert.equal(store.getSyncConfig(gid).retire, hash4, '23g: and owed');
  assert.equal(JSON.parse(Buffer.from(g.code.slice(14), 'base64url').toString()).retire, undefined,
    '23g: the debt stays out of the code');
  assert.equal((await sync.syncNow(gid)).status, 'synced', '23g: the next sync');
  assert.equal(srv.tokens.some((t) => t.token === inv4.token), false, '23g: retires it');
  assert.equal('retire' in store.getSyncConfig(gid), false, '23g: and the debt is paid');
  store.saveSyncConfig(gid, { ...store.getSyncConfig(gid), retire: 'e'.repeat(64) });
  await sync.syncNow(gid);
  assert.equal('retire' in store.getSyncConfig(gid), false, '23g: one already revoked (404) is paid too');

  // h) a server that lists tokens but records no sightings cannot tell a
  // fresh invite from a used one: the code's token is adopted, never retired
  // — a device of an older build may hold it already
  srv.sightings = false;
  srv.tokens.forEach((t) => { delete t.lastSeenAt; });
  const inv5 = await invite('laptop');
  fresh('R');
  srv.log.length = 0;
  const h = await sync.pairWithCode(gid, inv5.code);
  assert.equal(h.sync.status, 'synced', '23h: pairs');
  assert.equal(store.getSyncConfig(gid).token, inv5.token, '23h: on the code\'s token');
  assert.equal(srv.log.some((r) => r.method === 'POST' || r.method === 'DELETE'), false,
    '23h: minting and retiring nothing');
  assert.ok(srv.tokens.some((t) => t.token === inv5.token), '23h: the invite stays');

  await assert.rejects(() => sync.pairWithCode(gid, OWN, { mode: 'twice' }), /bad-mode/,
    '23: an unknown mode is refused');
  sync.initAmbientSync({ editDebounceMs: 0 });
}

// --- 24. one debounce per gym ---
// A single timer: an edit in gym B cancelled gym A's pending push, and A
// stayed dirty until it was the active gym again (every other trigger syncs
// the active gym only).
{
  await sync.ambientSettled();
  devices.T = new Map();
  useDevice('T');
  seedRegistry();
  const cfg = (id) => store.saveSyncConfig(id, {
    v: 1, server: 'http://sync.local', token: 't', remoteId: id, plain: true, rev: 0, lastSyncAt: null, lastError: null,
  });
  cfg(gid);
  const gidB = store.createGym('Second'); // becomes the active gym
  cfg(gidB);
  srv = fakeServer({ mode: 'offline' }); // every run is logged, nothing is merged
  sync.initAmbientSync({ editDebounceMs: 20 });
  store.setActiveGym(gid);
  store.savePlan({ id: 'in-a', name: 'Edited in A', items: [] });
  store.setActiveGym(gidB);
  store.savePlan({ id: 'in-b', name: 'Edited in B', items: [] });
  await new Promise((r) => { setTimeout(r, 60); });
  await sync.ambientSettled();
  const asked = (id) => srv.log.some((r) => r.url.endsWith(`/v1/gyms/${id}`));
  assert.ok(asked(gidB), '24: the gym edited last syncs');
  assert.ok(asked(gid), '24: and the edit in the other gym kept its own push');
  // the finish push covers ITS gym's pending edits, never another gym's
  srv.log.length = 0;
  store.setActiveGym(gid);
  store.savePlan({ id: 'in-a2', name: 'Again in A', items: [] });
  store.setActiveGym(gidB);
  await sync.ambientFinished();
  await new Promise((r) => { setTimeout(r, 60); });
  await sync.ambientSettled();
  assert.ok(asked(gid), '24: finishing a workout in B leaves A\'s push pending');
  sync.initAmbientSync({ editDebounceMs: 0 });
}

console.log('sync client: all assertions passed');
