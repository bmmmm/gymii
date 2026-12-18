// Cross-device sync transport (M1). docs/sync-protocol.md is the contract:
// js/merge.js decides WHAT the reconciled state is, this module decides when
// and moves the bytes — GET blob (ETag) → decrypt → merge per kind → apply
// through the BULK writers → encrypt → PUT (If-Match), with the 409 loop as
// the entire conflict protocol. The server is a dumb store for opaque
// blobs; it never sees plaintext and never resolves a conflict beyond
// "your revision is stale".
//
// No DOM here (the module imports cleanly in Node, which is what makes the
// protocol testable) and no localStorage either: js/store.js stays THE data
// layer, sync only ever calls into it.
//
// Envelope note: the inner envelope in docs/sync-protocol.md lists `gym`
// twice — an editing artifact, JSON cannot hold both. `gym` keeps the
// backup meaning (the LAYOUT — the frozen wire field, see exportBackup) and
// the gym's registry entry travels next to it as `gymEntry`.

import {
  isSafeId, getGyms, setActiveGym, createGym, deleteGym, restoreGymEntry, clearGymData,
  getLayout, restoreLayout,
  getWorkouts, saveWorkouts,
  getPlans, savePlans,
  getTombstones, saveTombstones,
  getSettings, restoreSettings, setUnit, convertRecords, convertWeightStep,
  getSyncConfig, saveSyncConfig, getSyncKey, saveSyncKey,
  onStoreChange, getPendingDeletes, savePendingDeletes,
  cleanLayout, cleanWorkout, cleanPlan, cleanSettings,
} from './store.js';
import {
  stamp, mergeWorkouts, mergePlans, mergeLayout, mergeSettings, USER_SETTINGS,
} from './merge.js';

const CODE_PREFIX = 'gymii-sync:v1:';
// OWASP's floor for PBKDF2-SHA256; ~100 ms on a laptop, and the derived key
// is cached per (salt, passphrase) so a sync never pays it twice.
const PBKDF2_ITERATIONS = 600000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
// GET → merge → PUT, and at most two more rounds when someone else pushed
// in between. A third 409 means the server is busier than a personal
// account ever is — report it instead of spinning.
const MAX_ATTEMPTS = 3;

const enc = new TextEncoder();
const dec = new TextDecoder();

// crypto.subtle only exists in secure contexts (https or localhost). On a
// plain-http page — the one-container docker-net setup with no TLS and no
// internal DNS — the browser refuses E2E entirely; the explicit unencrypted
// mode below is what keeps sync possible there (sync-plan decision 15).
// Checked at call time so tests can simulate an insecure context. Exported
// so the Settings card can offer the unencrypted mode exactly where E2E is
// impossible — and never anywhere else.
export const e2eAvailable = () => !!globalThis.crypto?.subtle;

// --- small encodings (browser + Node, no Buffer) ---

function bytesToB64(bytes) {
  let s = '';
  bytes.forEach((b) => { s += String.fromCharCode(b); });
  return btoa(s);
}

function b64ToBytes(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i += 1) out[i] = s.charCodeAt(i);
  return out;
}

const b64url = (b64) => b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (s) => s.replace(/-/g, '+').replace(/_/g, '/');
const randomBytes = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));

// --- the generated passphrase ---
// 32 unambiguous characters (no i/l/o/0), so a byte modulo the alphabet is
// unbiased (256 / 32 = 8). Seven groups of four = 140 bits, printed in
// readable groups because a human copies this by hand at least once.
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz123456789';
const PASS_GROUPS = 7;
const PASS_GROUP_SIZE = 4;

function generatePassphrase() {
  const chars = Array.from(
    randomBytes(PASS_GROUPS * PASS_GROUP_SIZE), (b) => ALPHABET[b % ALPHABET.length]);
  return Array.from({ length: PASS_GROUPS },
    (_, g) => chars.slice(g * PASS_GROUP_SIZE, (g + 1) * PASS_GROUP_SIZE).join('')).join('-');
}

// --- crypto (AES-256-GCM, key from PBKDF2 over passphrase + per-gym salt) ---

const keyCache = new Map();

function aesKey(pass, salt) {
  const cacheKey = `${salt}:${pass}`;
  if (!keyCache.has(cacheKey)) {
    const derived = globalThis.crypto.subtle
      .importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveKey'])
      .then((base) => globalThis.crypto.subtle.deriveKey(
        {
          name: 'PBKDF2', salt: b64ToBytes(salt), iterations: PBKDF2_ITERATIONS, hash: 'SHA-256',
        },
        base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
      ));
    // a failed derivation must not poison the cache
    derived.catch(() => keyCache.delete(cacheKey));
    keyCache.set(cacheKey, derived);
  }
  return keyCache.get(cacheKey);
}

async function encryptPayload(payload, pass, salt, gymId) {
  const key = await aesKey(pass, salt);
  const iv = randomBytes(IV_BYTES); // fresh per encryption, never reused
  const ct = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(payload)));
  return {
    v: 1,
    gymId,
    salt,
    iv: bytesToB64(iv),
    ciphertext: bytesToB64(new Uint8Array(ct)), // GCM's auth tag rides inside
  };
}

async function decryptEnvelope(envelope, pass) {
  const key = await aesKey(pass, envelope.salt);
  const plain = await globalThis.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64ToBytes(envelope.iv) }, key, b64ToBytes(envelope.ciphertext));
  return JSON.parse(dec.decode(plain));
}

// --- sync code: server + token + passphrase + blob id, shown once ---
// M1 shares ONE account token across devices (sync-plan decision 13);
// per-device tokens land with M3's device registry. The per-gym salt is
// deliberately NOT in the code: it lives in the outer envelope, so a paired
// device adopts it from the first blob it pulls. The code DOES carry the
// blob's gymId — a blob is keyed by (account, gymId), and without the id a
// paired device would sync its own gym into a second blob and silently
// never converge. The paired device keeps its LOCAL gym id and maps to the
// blob via `remoteId` in the sync config.

// One builder for every code shape — getSyncCode re-shows this device's
// own credentials, mintPairingCode (M3) wraps a freshly minted token.
// `invite` marks a token minted FOR the redeemer (sync-protocol.md § Invite
// codes): a redeemer that mints its own token (gymii-cli) may revoke it.
// getSyncCode must never set it — its token is this device's live one.
function buildSyncCode({
  server, token, gymId, pass, plain, invite,
}) {
  const body = plain
    ? JSON.stringify({
      server, token, gymId, plain: true, ...(invite ? { invite: true } : {}),
    })
    : JSON.stringify({
      server, token, pass, gymId, ...(invite ? { invite: true } : {}),
    });
  return CODE_PREFIX + b64url(bytesToB64(enc.encode(body)));
}

export function getSyncCode(gid) {
  const cfg = getSyncConfig(gid);
  if (!cfg) return null;
  const gymId = cfg.remoteId ?? gid;
  if (cfg.plain) {
    return buildSyncCode({
      server: cfg.server, token: cfg.token, gymId, plain: true,
    });
  }
  const key = getSyncKey(gid);
  if (!key?.pass) return null;
  return buildSyncCode({
    server: cfg.server, token: cfg.token, gymId, pass: key.pass,
  });
}

function parseSyncCode(code) {
  const raw = String(code ?? '').trim();
  if (!raw.startsWith(CODE_PREFIX)) throw new Error('bad-code');
  let data;
  try {
    data = JSON.parse(dec.decode(b64ToBytes(unb64url(raw.slice(CODE_PREFIX.length)))));
  } catch {
    throw new Error('bad-code');
  }
  const {
    server, token, pass, gymId, plain, invite,
  } = data ?? {};
  // The mode rides in the code: a plain code carries no passphrase — there
  // is deliberately no key material that could later pretend to be E2E.
  if (!server || !token || !gymId || (!pass && plain !== true)) throw new Error('bad-code');
  return {
    server: String(server),
    token: String(token),
    pass: pass ? String(pass) : null,
    gymId: String(gymId),
    plain: plain === true,
    invite: invite === true,
  };
}

// What a code says about itself, for the card to show BEFORE anything
// happens (which server it joins) — never its token or its passphrase.
// Throws 'bad-code' exactly where pairWithCode would.
export function describeSyncCode(code) {
  const { server, plain, invite } = parseSyncCode(code);
  return { server, plain, invite };
}

// --- talking to the server ---

class SyncFail extends Error {
  constructor(status, detail) {
    super(detail || status);
    this.status = status;
    this.detail = detail;
  }
}

const blobUrl = (cfg, gid) => `${String(cfg.server).replace(/\/+$/, '')}/v1/gyms/${encodeURIComponent(gid)}`;

// A thrown fetch is a dead network, never a server verdict — the whole
// point of the offline status.
async function request(url, opts) {
  try {
    return await fetch(url, opts);
  } catch {
    throw new SyncFail('offline');
  }
}

function guardAuth(res) {
  if (res.status === 401 || res.status === 403) throw new SyncFail('auth', `HTTP ${res.status}`);
}

// ETag is the revision, quoted (and possibly weak). No ETag = revision 0.
function revisionOf(res) {
  const tag = res.headers?.get?.('ETag') ?? res.headers?.get?.('etag');
  const n = parseInt(String(tag ?? '').replace(/^W\//, '').replace(/"/g, ''), 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

async function pull(cfg, gid, knownRev) {
  const headers = { Authorization: `Bearer ${cfg.token}` };
  if (knownRev > 0) headers['If-None-Match'] = `"${knownRev}"`;
  const res = await request(blobUrl(cfg, gid), { method: 'GET', headers });
  guardAuth(res);
  if (res.status === 304) return { kind: 'unchanged' };
  if (res.status === 404) return { kind: 'absent' }; // never pushed
  if (!res.ok) throw new SyncFail('error', `HTTP ${res.status}`);
  let envelope;
  try {
    envelope = await res.json();
  } catch {
    throw new SyncFail('error', 'bad-envelope');
  }
  const encrypted = envelope?.ciphertext && envelope?.iv && envelope?.salt;
  const plain = envelope?.plain && typeof envelope.plain === 'object';
  if (!envelope || envelope.v !== 1 || (!encrypted && !plain)) {
    throw new SyncFail('error', 'bad-envelope');
  }
  return { kind: 'blob', envelope, revision: revisionOf(res) };
}

async function push(cfg, gid, rev, envelope) {
  const res = await request(blobUrl(cfg, gid), {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      'Content-Type': 'application/json',
      'If-Match': `"${rev}"`, // "0" is the first push
    },
    body: JSON.stringify(envelope),
  });
  guardAuth(res);
  // the protocol says 409; a strict HTTP server may answer 412 to a failed
  // If-Match — both mean "you are stale", which is the same loop
  if (res.status === 409 || res.status === 412) return { kind: 'conflict' };
  if (!res.ok) throw new SyncFail('error', `HTTP ${res.status}`);
  return { kind: 'ok', revision: revisionOf(res) || rev + 1 };
}

// --- local state, always for ONE gym ---
// The store's readers and bulk writers address the ACTIVE gym; sync works on
// a named one. Every block below is synchronous, so the swap is never
// observable from outside (no await between switch and restore).
// A gym deleted while its sync was awaiting the server is refused here:
// setActiveGym ignores an unknown id, so `fn` used to run against whatever
// gym WAS active — the dead gym's blob was merged into it, and the union of
// both pushed back to every device paired with the dead one.
function withGym(gid, fn) {
  const { activeId, list } = getGyms();
  if (!list.some((g) => g.id === gid)) throw new SyncFail('error', 'unknown-gym');
  if (activeId === gid) return fn();
  setActiveGym(gid);
  try {
    return fn();
  } finally {
    setActiveGym(activeId);
  }
}

const EMPTY_LAYOUT = { machines: [], shapes: [] };
const EMPTY_TOMBSTONES = {
  workouts: [], plans: [], machines: [], shapes: [],
};

const userSettingsOf = (settings) => {
  const out = { updatedAt: stamp(settings) };
  USER_SETTINGS.forEach((k) => { if (k in settings) out[k] = settings[k]; });
  return out;
};

// Canonical form for "is the merged state already what the server holds?" —
// key order and the order of id-keyed collections are not information.
function canon(value) {
  if (Array.isArray(value)) {
    const items = value.map(canon);
    if (value.every((i) => i && typeof i === 'object' && !Array.isArray(i) && 'id' in i)) {
      items.sort((a, b) => String(a.id).localeCompare(String(b.id)));
    }
    return items;
  }
  if (value && typeof value === 'object') {
    const out = {};
    Object.keys(value).sort().forEach((k) => {
      if (value[k] !== undefined) out[k] = canon(value[k]);
    });
    return out;
  }
  return value;
}

const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

// Unit normalization at the wire (docs/sync-protocol.md § Envelope): stored
// weights and distances are in the DISPLAY unit, so the losing side is
// converted before anything merges. This is the transport's job — merge.js
// compares records, it does not know what a kilogram is. The field-walk is
// store's (convertRecords), shared with setUnit and the backup import.
function normalizeUnits(remote, unit) {
  if (!remote || (remote.userSettings?.unit ?? unit) === unit) return remote;
  const copy = JSON.parse(JSON.stringify(remote));
  convertRecords({ workouts: copy.workouts ?? [], plans: copy.plans ?? [] }, unit);
  copy.userSettings = { ...copy.userSettings, unit };
  if (copy.userSettings.weightStep != null) {
    copy.userSettings.weightStep = convertWeightStep(copy.userSettings.weightStep, unit);
  }
  return copy;
}

// The heart: merge every kind, write the winners back through the bulk
// writers (never the interactive ones — incoming state owns its stamps),
// and hand back the payload that should be on the server.
function reconcile(gid, remote, rid, tally) {
  // reconcile writes through the same bulk writers user actions end in, so
  // the store notifier would echo every sync back into the ambient layer.
  // The flag brackets exactly this SYNCHRONOUS block — a real user edit can
  // only land between awaits, where the flag is down again.
  applying = true;
  try {
    return reconcileInner(gid, remote, rid, tally);
  } finally {
    applying = false;
  }
}

// A peer's blob is untrusted input like any imported file (store.js
// § untrusted input), taken record by record: what fails is dropped, so
// one bad record never stalls the gym's whole sync. A bad layout frame
// takes `localLayout`'s (see cleanLayout). Records dropped are counted into
// `tally.dropped`: the push writes the blob back without them, and the user
// is told (syncNow's detail) instead of finding them gone.
function cleanRemote(remote, localLayout, tally = { dropped: 0 }) {
  if (!remote || typeof remote !== 'object') return remote;
  const out = { ...remote };
  if (remote.userSettings) out.userSettings = cleanSettings(remote.userSettings);
  // a collection that is no list is no collection: `workouts: {}` threw in
  // the merge and ended EVERY sync of the gym in an error, on every device
  const keep = (list, clean) => {
    if (!Array.isArray(list)) {
      // dropped whole — and still dropped: count what it held
      if (list != null) tally.dropped += typeof list === 'object' ? Object.keys(list).length : 1;
      return [];
    }
    const kept = list.map(clean).filter(Boolean);
    tally.dropped += list.length - kept.length;
    return kept;
  };
  out.workouts = keep(remote.workouts, cleanWorkout);
  out.plans = keep(remote.plans, cleanPlan);
  if (remote.gym) out.gym = cleanLayout(remote.gym, localLayout);
  // tombstones as a backup's are taken (store.js mergeTombstones): a safe
  // id and a finite moment, or no tombstone — one without `at` deleted an
  // unstamped local record, a null entry threw
  const tomb = remote.tombstones && typeof remote.tombstones === 'object' ? remote.tombstones : {};
  out.tombstones = Object.fromEntries(Object.keys(EMPTY_TOMBSTONES).map((kind) => [kind,
    (Array.isArray(tomb[kind]) ? tomb[kind] : [])
      .filter((t) => t && isSafeId(t.id) && Number.isFinite(t.at))
      .map((t) => ({ id: t.id, at: t.at }))]));
  if (remote.gymEntry !== undefined) {
    const e = remote.gymEntry;
    if (e && typeof e === 'object' && typeof e.name === 'string'
      && (e.updatedAt == null || Number.isFinite(e.updatedAt))) {
      out.gymEntry = e;
    } else delete out.gymEntry;
  }
  return out;
}

function reconcileInner(gid, raw, rid, tally) {
  return withGym(gid, () => {
    const remote = cleanRemote(raw, getLayout(), tally); // inside withGym: THIS gym's layout
    // 1. settings decide the unit, so they go first
    const before = getSettings();
    const settings = mergeSettings(before, remote?.userSettings ?? {});
    // stamp-driven, not value-driven: adopting a newer remote stamp even
    // when every field already matches is what stops two devices from
    // pushing the same settings back and forth forever
    if (stamp(remote?.userSettings ?? {}) > stamp(before)) {
      const unit = settings.merged.unit ?? before.unit;
      // converts EVERY gym's stored values plus the weight step (unit is
      // global, data is per gym) — the local side is the loser here
      if (unit !== before.unit) setUnit(unit);
      const next = { ...getSettings() };
      USER_SETTINGS.forEach((k) => {
        if (k in settings.merged) next[k] = settings.merged[k];
        else delete next[k];
      });
      // an absent aiPrompt is a reset and wins; an absent `unit` is a
      // malformed blob, and dropping it would leave every stored weight
      // labelled with the default unit
      if (!('unit' in next)) next.unit = unit;
      // verbatim: the remote stamp travels with the record it explains
      restoreSettings({ ...next, updatedAt: stamp(settings.merged) });
    }
    // 2. whatever unit the local side now speaks, the remote must match
    const rem = normalizeUnits(remote, getSettings().unit);

    // 3. merge per kind
    const localTomb = getTombstones();
    const remoteTomb = { ...EMPTY_TOMBSTONES, ...(rem?.tombstones ?? {}) };
    const workouts = mergeWorkouts(
      getWorkouts(), rem?.workouts ?? [], localTomb.workouts, remoteTomb.workouts);
    const plans = mergePlans(
      getPlans(), rem?.plans ?? [], localTomb.plans, remoteTomb.plans);
    const localLayout = getLayout();
    const layout = mergeLayout(
      localLayout ?? EMPTY_LAYOUT, rem?.gym ?? EMPTY_LAYOUT, localTomb, remoteTomb);
    const tombstones = {
      v: 1,
      workouts: workouts.tombstones,
      plans: plans.tombstones,
      machines: layout.tombstones.machines,
      shapes: layout.tombstones.shapes,
    };

    // 4. apply — bulk writers only
    if (workouts.changed) saveWorkouts(workouts.items);
    if (plans.changed) savePlans(plans.items);
    // a layout without a grid is not a layout (both sides empty): writing
    // one would break getLayout's outline healing
    const hasLayout = !!layout.merged.grid;
    if (layout.changed && hasLayout) restoreLayout(layout.merged);
    if (!same(tombstones, localTomb)) saveTombstones(tombstones);

    // 5. the gym's registry entry (name); id is local by definition, the
    // `demo` flag and activeId never travel
    const entry = getGyms().list.find((g) => g.id === gid) ?? { id: gid, name: '' };
    let mergedEntry = entry;
    if (rem?.gymEntry && stamp(rem.gymEntry) > stamp(entry)) {
      mergedEntry = { ...entry, name: rem.gymEntry.name, updatedAt: rem.gymEntry.updatedAt };
      restoreGymEntry(mergedEntry);
    }

    return {
      app: 'gymii',
      kind: 'sync-gym',
      v: 1,
      gym: hasLayout ? layout.merged : null, // wire field: the LAYOUT
      workouts: workouts.items,
      plans: plans.items,
      tombstones: {
        workouts: tombstones.workouts,
        plans: tombstones.plans,
        machines: tombstones.machines,
        shapes: tombstones.shapes,
      },
      // the blob speaks in its OWN id (the key it lives under) — a paired
      // device's local gym id stays local
      gymEntry: { id: rid, name: mergedEntry.name ?? '', updatedAt: stamp(mergedEntry) },
      userSettings: userSettingsOf(getSettings()),
    };
  });
}

// --- the flow ---

async function runSync(gid, cfg, keyMaterial) {
  const plainMode = cfg.plain === true;
  const pass = keyMaterial?.pass;
  // the blob's address on the server — the paired device's local id and the
  // blob id differ, and the wire only ever sees the latter
  const rid = cfg.remoteId ?? gid;
  let rev = cfg.rev ?? 0;
  let salt = keyMaterial?.salt || null;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    // only the first round may be answered with 304: after a 409 our
    // revision is known-stale and the blob is exactly what we need
    // eslint-disable-next-line no-await-in-loop
    const got = await pull(cfg, rid, attempt === 0 ? rev : 0);
    // 304 with no local edits since the last push (the ambient layer's
    // dirty flag, M2): both sides are where they were — done. Without the
    // flag every visibility pull would re-push and bump the revision,
    // making the other devices re-download an unchanged blob forever.
    // Read fresh, not from `cfg`: an edit may have landed during the GET.
    if (got.kind === 'unchanged' && getSyncConfig(gid)?.dirty !== true) {
      return { rev, salt, gen: editGen(gid) };
    }
    let remote = null;
    if (got.kind === 'blob') {
      rev = got.revision;
      // the mode is per blob and travels in the sync code — a client whose
      // config disagrees with the envelope must say so, not guess
      if (plainMode !== !!got.envelope.plain) {
        throw new SyncFail('error', 'mode-mismatch');
      }
      if (plainMode) {
        remote = got.envelope.plain;
      } else {
        salt = got.envelope.salt; // the per-gym salt lives in the envelope
        try {
          // eslint-disable-next-line no-await-in-loop
          remote = await decryptEnvelope(got.envelope, pass);
        } catch {
          throw new SyncFail('decrypt');
        }
      }
    } else if (got.kind === 'absent') {
      rev = 0;
    }
    // a device that paired but never pulled a blob has no salt yet
    if (!plainMode && !salt) salt = bytesToB64(randomBytes(SALT_BYTES));

    const tally = { dropped: 0 }; // per round: a 409 re-merges the same blob afresh
    const payload = reconcile(gid, remote, rid, tally);
    // the edits this payload holds — taken in the same synchronous step, so
    // syncNow can tell an edit made during the push's awaits from these
    const gen = editGen(gid);
    // a 304 with the dirty flag up still lands here: the blob is
    // unchanged but the local side is not, so the edit gets pushed
    if (remote && same(payload, remote)) return { rev, salt, gen, dropped: tally.dropped };

    // eslint-disable-next-line no-await-in-loop
    const envelope = plainMode
      ? { v: 1, gymId: rid, plain: payload }
      : await encryptPayload(payload, pass, salt, rid);
    // eslint-disable-next-line no-await-in-loop
    const put = await push(cfg, rid, rev, envelope);
    if (put.kind === 'ok') return { rev: put.revision, salt, gen, dropped: tally.dropped };
    // 409: someone else pushed. Re-GET, re-merge, re-PUT — that loop IS
    // the conflict protocol.
  }
  throw new SyncFail('error', 'conflict');
}

// --- public API (frozen: the Settings card is built against these) ---

// Everything the UI needs without touching the network.
export function getSyncState(gid) {
  const cfg = getSyncConfig(gid);
  if (!cfg) return { configured: false };
  return {
    configured: true,
    server: cfg.server,
    plain: cfg.plain === true, // unencrypted mode — the card must say so
    pending: cfg.syncPending === true, // offline edits waiting for a retry
    lastSyncAt: cfg.lastSyncAt ?? null,
    lastError: cfg.lastError ?? null,
  };
}

// { status: 'synced' | 'offline' | 'auth' | 'decrypt' | 'error', detail? }
// A 'synced' that dropped invalid remote records carries detail: { dropped }.
// 'synced' covers the nothing-changed case. rev/lastSyncAt/lastError are
// written back so getSyncState can answer without a round trip.
export async function syncNow(gid) {
  const cfg = getSyncConfig(gid);
  if (!cfg) return { status: 'error', detail: 'not-configured' };
  const keyMaterial = getSyncKey(gid);
  // bookkeeping only: a refused write (quota) is already announced by the
  // store's banner, and must not turn the frozen { status } answer into a
  // thrown error the Settings card never expects
  const record = (patch) => {
    try {
      const current = getSyncConfig(gid);
      if (current) saveSyncConfig(gid, { ...current, ...patch });
    } catch { /* store announced it (onWriteError) */ }
  };
  if (!cfg.plain && !keyMaterial?.pass) {
    record({ lastError: 'no-key' });
    return { status: 'error', detail: 'no-key' };
  }
  if (!getGyms().list.some((g) => g.id === gid)) {
    record({ lastError: 'unknown-gym' });
    return { status: 'error', detail: 'unknown-gym' };
  }
  try {
    const { rev, salt, gen, dropped } = await runSync(gid, cfg, keyMaterial);
    if (keyMaterial && salt !== keyMaterial.salt) saveSyncKey(gid, { ...keyMaterial, salt });
    // a completed run means the state it pushed is on the server (or
    // unchanged) — the dirty flag comes down here, but ONLY if no edit
    // landed after that state was taken: one made during the PUT's await is
    // not in the blob, and lowering the flag over it would let the
    // follow-up run's 304 end without ever pushing it
    record({
      rev, lastSyncAt: Date.now(), lastError: null, ...(editGen(gid) === gen ? { dirty: false } : {}),
    });
    notifySyncActivity();
    await retireInvite(gid); // after the card heard: it shows nothing of it
    // records that failed validation never reach the pushed blob: say so
    return dropped ? { status: 'synced', detail: { dropped } } : { status: 'synced' };
  } catch (e) {
    const status = e instanceof SyncFail ? e.status : 'error';
    const detail = (e instanceof SyncFail ? e.detail : e?.message) || undefined;
    record({ lastError: detail || status });
    notifySyncActivity();
    return detail ? { status, detail } : { status };
  }
}

// First device: mint the passphrase and the per-gym salt, then sync once so
// the blob exists. The code is shown ONCE — there is no recovery.
// `plain: true` is the explicit unencrypted mode for a page the browser
// serves without a secure context (plain-http docker-net, no TLS): E2E is
// impossible there, so the server stores readable blobs — the user's own
// server, the user's explicit call. Where crypto works, plain is refused:
// a downgrade must never sit next to working encryption.
// A bare domain means https — the reference deployment fronts the server
// with a real certificate, and the https-served app cannot reach plain
// http anyway (mixed content). An explicit scheme is respected: that is
// what keeps http://localhost and the same-origin docker-net setup working.
function normalizeServerUrl(raw) {
  const trimmed = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

export async function enableSync(gid, { server, token, plain } = {}) {
  const gym = getGyms().list.find((g) => g.id === gid);
  if (!gym) throw new Error('unknown-gym');
  if (gym.demo) throw new Error('demo-gym'); // sync-plan decision 10
  const url = normalizeServerUrl(server);
  const bearer = String(token ?? '').trim();
  if (!url || !bearer) throw new Error('bad-server');
  if (plain === true && e2eAvailable()) throw new Error('crypto-available');
  if (plain !== true && !e2eAvailable()) throw new Error('no-crypto');
  if (plain === true) {
    saveSyncKey(gid, null);
    saveSyncConfig(gid, {
      v: 1,
      server: url,
      token: bearer,
      remoteId: gid,
      plain: true,
      rev: 0,
      lastSyncAt: null,
      lastError: null,
    });
  } else {
    saveSyncKey(gid, { v: 1, pass: generatePassphrase(), salt: bytesToB64(randomBytes(SALT_BYTES)) });
    saveSyncConfig(gid, {
      v: 1, server: url, token: bearer, remoteId: gid, rev: 0, lastSyncAt: null, lastError: null,
    });
  }
  return { code: getSyncCode(gid), sync: await syncNow(gid) };
}

// An invite's token was minted for whoever redeems the code
// (sync-protocol.md § Invite codes), so the browser trades it for a token
// of its own and retires it — the code still on the other screen (a QR, a
// terminal's scrollback) is dead once it paired. This is the FIRST request
// with that token: the server records a sighting only after answering, so
// a `lastSeenAt` on its own entry means someone used the code before. Then
// that device keeps it — this one mints alongside and says so, never
// cutting the other off. A sighting THIS page caused (an earlier try that
// failed further on) is no other device: `askedInvites` remembers the
// invites asked about here. (A reload forgets them; the retry then mints
// alongside and says so — the cautious side.) A server without the token
// API, one that does not track sightings (no `lastSeenAt` on ANY token —
// the inviting device's own is always seen), or an answer this cannot
// read leaves the old way: adopt the code's token as it is. Only a
// refusal is final.
const askedInvites = new Set();

async function inviteEntry(server, token) {
  try {
    const res = await tokenApi({ server, token }, 'GET', '/v1/tokens');
    if (!res.ok) return null;
    const list = await res.json();
    if (!Array.isArray(list) || !list.some((d) => d?.lastSeenAt)) return null;
    const entry = list.find((d) => d?.self === true);
    if (!entry?.hash) return null;
    const seen = !!entry.lastSeenAt && !askedInvites.has(entry.hash);
    askedInvites.add(entry.hash);
    return { ...entry, seen };
  } catch (e) {
    if (e instanceof SyncFail && e.status === 'auth') throw new Error('code-used');
    return null; // offline, or a body that is no list: adopt
  }
}

async function mintOwnToken(server, token, entry) {
  const shared = entry.seen;
  const base = String(entry.name ?? '').trim() || 'Paired device';
  const name = (shared ? `${base} (another device)` : base).slice(0, 64);
  try {
    const res = await tokenApi({ server, token }, 'POST', '/v1/tokens', { name });
    if (res.status !== 201) return null;
    const minted = await res.json();
    if (!minted?.token) return null;
    return { token: String(minted.token), retire: shared ? null : entry.hash, shared };
  } catch (e) {
    if (e instanceof SyncFail && e.status === 'auth') throw new Error('code-used');
    return null;
  }
}

// "Replace" hands this gym to the server's copy, so that copy has to be
// there and readable BEFORE a single local record goes.
async function probeBlob(cfg, gymId, pass, plain) {
  let got;
  try {
    got = await pull(cfg, gymId, 0);
  } catch (e) {
    if (e instanceof SyncFail && e.status === 'auth') throw new Error('code-used');
    if (e instanceof SyncFail && e.status === 'offline') throw new Error('offline');
    throw e;
  }
  if (got.kind !== 'blob') throw new Error('gone');
  if (plain !== !!got.envelope.plain) throw new Error('mode-mismatch');
  if (plain) return;
  try {
    await decryptEnvelope(got.envelope, pass);
  } catch {
    throw new Error('decrypt');
  }
}

// The invite a redeemed pairing still owes the server (`cfg.retire`, its
// hash): retired after a sync that worked — this device's own token is in
// place by then — and tried again after every later one until the server
// says it is gone. Two tokens under one name in the Devices list would
// otherwise invite revoking the wrong one. Never throws: the sync it
// follows already succeeded.
async function retireInvite(gid) {
  const cfg = getSyncConfig(gid);
  if (!cfg?.retire) return;
  try {
    const res = await tokenApi(cfg, 'DELETE', `/v1/tokens/${encodeURIComponent(cfg.retire)}`);
    // 404: already gone; 409 can never succeed (it would be the last token)
    if (!(res.ok || res.status === 404 || res.status === 409)) return;
    const now = getSyncConfig(gid);
    if (now?.retire === cfg.retire) {
      const { retire: _done, ...rest } = now;
      saveSyncConfig(gid, rest);
    }
  } catch { /* offline, or refused: the next sync tries again */ }
}

export const PAIR_MODES = ['merge', 'separate', 'replace'];

// Second device: the code carries server, token, passphrase and the blob's
// gymId; the salt arrives with the first blob. The local gym keeps its own
// id — `remoteId` maps it onto the blob, so pairing binds whichever gym the
// user picked to the shared one. Discovering a fresh device's other gyms
// via GET /v1/gyms is M3.
// `mode` says what becomes of the records this gym already holds:
// - 'merge' (the default): both sides become one history (merge.js);
// - 'separate': the synced gym arrives as ONE MORE gym, active from here,
//   and this one stays exactly as it was, unsynced;
// - 'replace': this gym gives up its own records — no tombstones, so the
//   server's copy loses nothing — and holds what the server has. The card
//   downloads a backup first; this only refuses where the copy is missing
//   or unreadable, before anything local changes.
// → { gid (the gym that syncs now), code, sync, shared? } — `shared`: the
// invite had been used before, and its token stays with that device.
export async function pairWithCode(gid, code, { mode = 'merge' } = {}) {
  const gym = getGyms().list.find((g) => g.id === gid);
  if (!gym) throw new Error('unknown-gym');
  if (gym.demo) throw new Error('demo-gym');
  if (!PAIR_MODES.includes(mode)) throw new Error('bad-mode');
  const {
    server, token: codeToken, pass, gymId, plain, invite,
  } = parseSyncCode(code);
  // The mode was decided when the blob was first enabled and travels in the
  // code: a plain code pairs plain even on a secure page (the blob IS
  // readable — pretending otherwise here would be theater), and an E2E code
  // cannot pair where the browser refuses crypto.
  if (!plain && !e2eAvailable()) throw new Error('no-crypto');
  const entry = invite ? await inviteEntry(server, codeToken) : null;
  if (mode === 'replace') await probeBlob({ server, token: codeToken }, gymId, pass, plain);
  const own = entry ? await mintOwnToken(server, codeToken, entry) : null;
  const token = own?.token ?? codeToken;

  let target = gid;
  let undo = () => {};
  if (mode === 'separate') {
    // the placeholder name lasts one sync — epoch 0, so the blob's wins
    // (the same re-stamp as adoptRemoteGym)
    target = createGym('Synced gym');
    restoreGymEntry({ id: target, name: 'Synced gym', updatedAt: 0 });
    undo = () => {
      deleteGym(target);
      setActiveGym(gid);
    };
  } else if (mode === 'replace') {
    const kept = withGym(gid, () => ({
      layout: getLayout(), workouts: getWorkouts(), plans: getPlans(), tombstones: getTombstones(),
    }));
    clearGymData(gid);
    // the server's name wins too: this gym takes on the synced one whole
    restoreGymEntry({ ...gym, updatedAt: 0 });
    undo = () => withGym(gid, () => {
      if (kept.layout) restoreLayout(kept.layout);
      saveWorkouts(kept.workouts);
      savePlans(kept.plans);
      saveTombstones(kept.tombstones);
      restoreGymEntry(gym);
    });
  }

  const before = { cfg: getSyncConfig(target), key: getSyncKey(target) };
  // `retire`: the invite this device's own token replaces — syncNow
  // retires it after the first sync that works, and keeps trying
  const retire = own?.retire ? { retire: own.retire } : {};
  if (plain) {
    saveSyncKey(target, null);
    saveSyncConfig(target, {
      v: 1,
      server,
      token,
      remoteId: gymId,
      plain: true,
      rev: 0,
      lastSyncAt: null,
      lastError: null,
      ...retire,
    });
  } else {
    saveSyncKey(target, { v: 1, pass, salt: null });
    saveSyncConfig(target, {
      v: 1, server, token, remoteId: gymId, rev: 0, lastSyncAt: null, lastError: null, ...retire,
    });
  }
  const sync = await syncNow(target);
  // A refused token is a dead code — most often an invite another device
  // already redeemed, whose token that device then retired. Keep nothing of
  // it: a config holding a dead token would read as "paired" while every
  // sync fails, so the gym goes back to exactly what it was.
  if (sync.status === 'auth') {
    saveSyncConfig(target, before.cfg);
    saveSyncKey(target, before.key);
    undo();
    throw new Error('code-used');
  }
  return { gid: target, code: getSyncCode(target), sync, ...(own?.shared ? { shared: true } : {}) };
}

// Turning sync off drops the credentials, never the data.
export function disableSync(gid) {
  const key = getSyncKey(gid);
  if (key) keyCache.delete(`${key.salt}:${key.pass}`);
  saveSyncConfig(gid, null);
  saveSyncKey(gid, null);
  clearDebounce(gid);
}

// The server moved — a self-hosted address is not forever. Only `server`
// changes; the token and (where this gym is encrypted) the key are exactly
// what already worked and stay untouched. A fresh sync against the new
// address both proves it and catches up on anything the old address missed.
export async function updateSyncServer(gid, server) {
  const cfg = getSyncConfig(gid);
  if (!cfg) throw new Error('not-configured');
  const url = normalizeServerUrl(server);
  if (!url) throw new Error('empty-server');
  if (url !== cfg.server) saveSyncConfig(gid, { ...cfg, server: url });
  return { server: url, sync: await syncNow(gid) };
}

// --- ambient sync (M2) ---
// Sync without a button: edits debounce into a push, coming into view
// throttles into a pull, finishing a workout pushes immediately, offline
// outcomes set `syncPending` and replay on the next trigger or `online`
// event. Everything funnels through ambientSync(): one sync in flight per
// gym EVER — a trigger landing mid-run sets `again` instead of racing, and
// the run repeats once after finishing. Across tabs the Web Locks API
// picks one winner (both tabs share localStorage, so the loser loses
// nothing); without the API (Node, old browsers) the guard is a no-op.

const AMBIENT = {
  // 8 s of quiet after the last edit — long enough to swallow a burst of
  // logging, short enough that the phone is still unlocked when it fires
  editDebounceMs: 8000,
  // pulls (visible / workout start) at most once a minute
  pullThrottleMs: 60000,
};

let applying = false;
let ambientWired = false;
// One debounce PER GYM: a single timer let an edit in gym B cancel gym A's
// pending push — A stayed dirty until it was the active gym again, since
// every other trigger syncs the active gym only.
const debounceTimers = new Map(); // gid -> timeout
const clearDebounce = (gid) => {
  clearTimeout(debounceTimers.get(gid));
  debounceTimers.delete(gid);
};
let lastPullAt = 0;
const inFlight = new Map(); // gid -> { again }

// The dirty flag is raised by ANY interactive write, subscribed at module
// load — a manual "Sync now" must see local edits even in a session where
// the ambient wiring never ran. reconcile's echoes through the bulk
// writers are filtered by the same `applying` flag that guards the
// ambient debounce.
// Next to the flag, a per-gym EDIT GENERATION in module state counts every
// such write: runSync reports the generation its pushed state was taken at,
// and syncNow lowers the flag only if it is still current — an edit made
// while the PUT was in flight raised a flag that must survive the run.
// The counter is module state, so per tab — and the Web Lock serializes
// syncs, not edits. Another tab's edit during this tab's push is caught by
// the `storage` event, which the browser fires in every OTHER tab of the
// origin on each localStorage write: no extra write per edit, the write
// the edit made anyway is the signal. That tab's own subscription raised
// the shared flag already; bumping the generation here is what keeps
// syncNow from lowering it over the edit. Mirrors the store notifier: a
// gym part a notifying writer stores counts for that gym, the gym-less
// keys (settings, registry) for the active one; the sync
// bookkeeping (`sync`, `synckey`, the pending-deletes queue) never counts
// — syncNow's own records would read as edits — and neither does
// `active`, whose writer does not notify.
const edits = new Map(); // gid -> generation
const editGen = (gid) => edits.get(gid) ?? 0;
const bumpEdit = (gid) => { if (gid) edits.set(gid, editGen(gid) + 1); };
const EDIT_PARTS = new Set(['layout', 'workouts', 'plans', 'tombstones']);
const EDIT_GLOBAL = new Set(['gymii.settings', 'gymii.gyms']);
onStoreChange(() => {
  if (applying) return;
  const { activeId } = getGyms();
  bumpEdit(activeId);
  const cfg = getSyncConfig(activeId);
  if (cfg && cfg.dirty !== true) saveSyncConfig(activeId, { ...cfg, dirty: true });
});
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', (e) => {
    const { key } = e;
    if (e.storageArea && e.storageArea !== globalThis.localStorage) return;
    if (key == null) return; // a clear(): no config left for a run to lower anything in
    if (EDIT_GLOBAL.has(key)) {
      // a removed registry is self-healed by the tab that removed it —
      // getGyms() here would race it with a write of its own
      if (e.newValue != null) bumpEdit(getGyms().activeId);
      return;
    }
    const m = /^gymii\.([^.]+)\.([^.]+)$/.exec(key);
    if (m && EDIT_PARTS.has(m[2])) bumpEdit(m[1]);
  });
}

async function withTabLock(fn) {
  const locks = globalThis.navigator?.locks;
  if (!locks?.request) return fn();
  return locks.request('gymii-sync', { ifAvailable: true }, async (lock) => {
    if (!lock) return null; // another tab holds it and syncs the same storage
    return fn();
  });
}

async function ambientSync(gid) {
  if (!gid || !getSyncConfig(gid)) return;
  const running = inFlight.get(gid);
  if (running) { running.again = true; return; }
  const state = { again: false };
  inFlight.set(gid, state);
  try {
    await withTabLock(async () => {
      const r = await syncNow(gid);
      const cfg = getSyncConfig(gid);
      if (cfg) {
        if (r.status === 'offline' && cfg.syncPending !== true) {
          saveSyncConfig(gid, { ...cfg, syncPending: true });
        } else if (r.status === 'synced' && cfg.syncPending) {
          saveSyncConfig(gid, { ...cfg, syncPending: false });
        }
      }
      if (r.status === 'synced') await flushPendingDeletes();
    });
  } finally {
    inFlight.delete(gid);
  }
  if (state.again) await ambientSync(gid);
}

// deleteGym queued these while the config was still readable; 2xx and 404
// both mean "gone". HTTP failures retry a few times (a revoked token never
// succeeds — the cap is what stops it); a dead network keeps the entry
// without counting, the queue itself is capped in the store.
const sameDelete = (a, b) => a.server === b.server && a.token === b.token
  && a.remoteId === b.remoteId;
async function flushPendingDeletes() {
  const queue = getPendingDeletes();
  if (!queue.length) return;
  const keep = [];
  for (const entry of queue) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const res = await fetch(blobUrl(entry, entry.remoteId),
        { method: 'DELETE', headers: { Authorization: `Bearer ${entry.token}` } });
      if (!res.ok && res.status !== 404 && (entry.tries ?? 0) + 1 < 5) {
        keep.push({ ...entry, tries: (entry.tries ?? 0) + 1 });
      }
    } catch {
      keep.push(entry);
    }
  }
  // the queue may have grown while the requests were out (another gym
  // deleted meanwhile): writing back the snapshot alone dropped that entry,
  // and its blob stayed on the server for good
  const added = getPendingDeletes().filter((e) => !queue.some((q) => sameDelete(q, e)));
  savePendingDeletes([...keep, ...added]);
}

// The triggers are exported so train.js and the tests call policies, not
// fake DOM events. A debounce of 0 runs synchronously into the returned
// promise — that is what makes the ambient tests awaitable.
export function ambientEdited() {
  if (applying) return null; // reconcile echoing through the bulk writers
  const { activeId } = getGyms();
  if (!getSyncConfig(activeId)) return null;
  if (AMBIENT.editDebounceMs <= 0) return ambientSync(activeId);
  clearDebounce(activeId);
  debounceTimers.set(activeId, setTimeout(() => {
    debounceTimers.delete(activeId);
    ambientSync(activeId);
  }, AMBIENT.editDebounceMs));
  return null;
}

export function ambientVisible() {
  const now = Date.now();
  if (AMBIENT.pullThrottleMs > 0 && now - lastPullAt < AMBIENT.pullThrottleMs) return null;
  lastPullAt = now;
  return ambientSync(getGyms().activeId);
}

// Same policy as becoming visible: freshen before the workout, never block it.
export const ambientWorkoutStart = () => ambientVisible();

export function ambientFinished() {
  const { activeId } = getGyms();
  clearDebounce(activeId); // the finish push covers this gym's pending edits
  return ambientSync(activeId);
}

export async function ambientOnline() {
  // the queue must drain even when no gym has a config anymore (the last
  // synced gym may be exactly what was deleted)
  await ambientSync(getGyms().activeId);
  await flushPendingDeletes();
}

// Waits until no ambient run is in flight — the tests' (and a future UI's)
// way to observe "the dust settled" without reaching into module state.
export async function ambientSettled() {
  // eslint-disable-next-line no-await-in-loop
  while (inFlight.size) await new Promise((resolve) => { setTimeout(resolve, 0); });
}

export function initAmbientSync({ editDebounceMs, pullThrottleMs } = {}) {
  if (editDebounceMs != null) AMBIENT.editDebounceMs = editDebounceMs;
  if (pullThrottleMs != null) AMBIENT.pullThrottleMs = pullThrottleMs;
  if (ambientWired) return undefined; // re-calls may retune, never re-wire
  ambientWired = true;
  onStoreChange(() => ambientEdited());
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') ambientVisible();
    });
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('online', () => ambientOnline());
  }
  return ambientOnline(); // initial kick: sync the active gym, drain the queue
}

// --- devices & discovery (M3) ---
// Per-device tokens over the server's /v1/tokens API: pairing mints a
// FRESH named token for the next device (so revoking one device never cuts
// off the others), the Devices card lists and revokes them, and discovery
// lists the account's other blobs — adoptable directly when plain, or by
// typing that gym's own passphrase (the passphrase is per gym, docs/
// sync-plan.md; without it an encrypted blob is honestly unreadable).

const syncActivityListeners = new Set();

// Fired after every syncNow outcome (ambient runs included) — the Settings
// tab badge feeds on this.
export function onSyncActivity(fn) {
  syncActivityListeners.add(fn);
  return () => syncActivityListeners.delete(fn);
}

function notifySyncActivity() {
  syncActivityListeners.forEach((fn) => {
    try { fn(); } catch { /* a listener must never break a sync */ }
  });
}

// Worst state across every configured gym: 'error' beats 'pending' beats
// 'ok'. Gyms without a sync config do not count.
export function syncHealth() {
  let state = 'ok';
  getGyms().list.forEach((g) => {
    const cfg = getSyncConfig(g.id);
    if (!cfg) return;
    if (cfg.lastError) state = 'error';
    else if (cfg.syncPending === true && state !== 'error') state = 'pending';
  });
  return { state };
}

function requireConfig(gid) {
  const cfg = getSyncConfig(gid);
  if (!cfg) throw new Error('not-configured');
  return cfg;
}

async function tokenApi(cfg, method, path, body) {
  const url = `${String(cfg.server).replace(/\/+$/, '')}${path}`;
  const res = await request(url, {
    method,
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  guardAuth(res);
  return res;
}

// → [{hash, mintedAt, name, self, lastSeenAt?, kind?}] — passed through as
// the server sent it. `self` is marked by the server (a plain-mode client
// has no crypto to hash its own token); `lastSeenAt` is absent for a token
// never seen, `kind` absent for an ordinary device (sync-protocol.md).
export async function listDevices(gid) {
  const cfg = requireConfig(gid);
  const res = await tokenApi(cfg, 'GET', '/v1/tokens');
  if (!res.ok) throw new SyncFail('error', `HTTP ${res.status}`);
  const list = await res.json();
  if (!Array.isArray(list)) throw new SyncFail('error', 'bad-response');
  return list;
}

// Mints a fresh named token and wraps it in a sync code for the NEXT
// device — this device's own token never leaves this device.
export async function mintPairingCode(gid, name) {
  const cfg = requireConfig(gid);
  const res = await tokenApi(cfg, 'POST', '/v1/tokens', { name: String(name ?? '').trim() });
  if (res.status !== 201) throw new SyncFail('error', `HTTP ${res.status}`);
  const minted = await res.json();
  if (!minted?.token) throw new SyncFail('error', 'bad-response');
  const gymId = cfg.remoteId ?? gid;
  if (cfg.plain) {
    return {
      code: buildSyncCode({
        server: cfg.server, token: minted.token, gymId, plain: true, invite: true,
      }),
    };
  }
  const key = getSyncKey(gid);
  if (!key?.pass) throw new Error('no-key');
  return {
    code: buildSyncCode({
      server: cfg.server, token: minted.token, gymId, pass: key.pass, invite: true,
    }),
  };
}

export async function revokeDevice(gid, hash) {
  const cfg = requireConfig(gid);
  const res = await tokenApi(cfg, 'DELETE', `/v1/tokens/${encodeURIComponent(hash)}`);
  if (res.status === 404) throw new Error('unknown-device');
  if (res.status === 409) throw new Error('last-token');
  if (!res.ok && res.status !== 204) throw new SyncFail('error', `HTTP ${res.status}`);
}

// Renames a device for every device at once: the name lives on the server,
// next to the token it labels (PATCH /v1/tokens/{hash}, sync-protocol.md),
// so each device list shows it with its next load. → the renamed entry as
// the server now holds it (the server trims and caps the name, so ITS
// answer is what gets painted). A server older than the route answers 405.
export const DEVICE_NAME_MAX = 64;
export async function renameDevice(gid, hash, name) {
  const cfg = requireConfig(gid);
  const clean = String(name ?? '').replace(/[\r\n]+/g, ' ').trim();
  if ([...clean].length > DEVICE_NAME_MAX) throw new Error('bad-name');
  const res = await tokenApi(cfg, 'PATCH', `/v1/tokens/${encodeURIComponent(hash)}`, { name: clean });
  if (res.status === 404) throw new Error('unknown-device');
  if (res.status === 405 || res.status === 501) throw new Error('rename-unsupported');
  if (res.status === 400 || res.status === 413) throw new Error('bad-name');
  if (!res.ok) throw new SyncFail('error', `HTTP ${res.status}`);
  const entry = await res.json();
  if (!entry || typeof entry !== 'object' || entry.hash !== hash) throw new SyncFail('error', 'bad-response');
  return entry;
}

// The account's blobs that no local gym maps to yet (via remoteId).
export async function listRemoteGyms(gid) {
  const cfg = requireConfig(gid);
  const res = await tokenApi(cfg, 'GET', '/v1/gyms');
  if (!res.ok) throw new SyncFail('error', `HTTP ${res.status}`);
  const list = await res.json();
  if (!Array.isArray(list)) throw new SyncFail('error', 'bad-response');
  const known = new Set();
  getGyms().list.forEach((g) => {
    const c = getSyncConfig(g.id);
    if (c) known.add(c.remoteId ?? g.id);
  });
  return list.filter((b) => !known.has(b.gymId));
}

// Adopt one of those blobs as a new local gym. The probe runs BEFORE any
// local state exists: a wrong passphrase leaves nothing behind. The mode
// follows the blob (plain adopts without a pass), same rule as pairing.
export async function adoptRemoteGym(gid, remoteGymId, pass) {
  const cfg = requireConfig(gid);
  const got = await pull(cfg, remoteGymId, 0);
  if (got.kind !== 'blob') throw new Error('gone');
  const isPlain = !!got.envelope.plain;
  if (!isPlain) {
    if (!pass) throw new Error('need-pass');
    if (!e2eAvailable()) throw new Error('no-crypto');
    try {
      await decryptEnvelope(got.envelope, String(pass).trim());
    } catch {
      throw new Error('decrypt');
    }
  }
  // the placeholder name lasts exactly one sync: the first pull applies
  // the blob's gymEntry through restoreGymEntry. createGym stamps NOW,
  // which would make the placeholder beat the blob's real name in the
  // LWW merge (and push it back out!) — re-stamp it to epoch 0 so any
  // remote name wins.
  const newGid = createGym('Synced gym');
  restoreGymEntry({ id: newGid, name: 'Synced gym', updatedAt: 0 });
  if (isPlain) {
    saveSyncKey(newGid, null);
    saveSyncConfig(newGid, {
      v: 1,
      server: cfg.server,
      token: cfg.token,
      remoteId: remoteGymId,
      plain: true,
      rev: 0,
      lastSyncAt: null,
      lastError: null,
    });
  } else {
    saveSyncKey(newGid, { v: 1, pass: String(pass).trim(), salt: null });
    saveSyncConfig(newGid, {
      v: 1,
      server: cfg.server,
      token: cfg.token,
      remoteId: remoteGymId,
      rev: 0,
      lastSyncAt: null,
      lastError: null,
    });
  }
  return { gid: newGid, sync: await syncNow(newGid) };
}
