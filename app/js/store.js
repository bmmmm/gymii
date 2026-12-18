// All localStorage access lives here. Keys are versioned via a `v` field
// inside each object so future schema migrations have something to check.

import { sameSeries } from './stats.js'; // stats.js imports nothing: no cycle
import { USER_SETTINGS } from './merge.js'; // so does merge.js
import { freeSpot } from './geometry.js'; // pure, imports nothing
import { dayKey, planDueDay } from './weekday.js'; // pure, imports nothing
import { planFromImport } from './plantext.js'; // imports store back: call-time only

const KEYS = {
  gyms: 'gymii.gyms',
  settings: 'gymii.settings',
};

// Layout, workouts and the active workout are stored per gym ("one gym,
// one history"); settings stay global.
const scopedKey = (gid, part) => `gymii.${gid}.${part}`;

// Everything a gym owns — deleting the gym (or the whole install) must take
// all of it, sync credentials included.
const GYM_PARTS = ['layout', 'workouts', 'active', 'plans', 'tombstones', 'sync', 'synckey'];

function read(key, fallback) {
  let raw = null;
  try {
    raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    // the key exists but is no JSON: move it aside (announced there) and
    // carry on with the fallback
    if (raw) try { quarantine(key, raw); } catch { /* announced, original kept */ }
    return fallback;
  }
}

// A copy lives and dies with the key it was taken from.
function dropCopies(key) {
  copyKeys(key).forEach((k) => localStorage.removeItem(k));
}

// An unparsable value used to read as "nothing there", and the next save
// wrote a fresh value over the only copy of what was left of it. Now it is
// MOVED: the original key goes, the same raw string lands under
// <key>.corrupt (a timestamped key when one exists — never over an earlier
// copy). The key is then simply absent, so reads come back empty and no
// write can overwrite anything; and the move needs no spare quota, the
// freed bytes are exactly what the copy takes. The sync credentials stay
// out: a copy under a key GYM_PARTS does not list would outlive a gym's
// deletion and the factory reset.
const NO_QUARANTINE = /\.(sync|synckey)$|^gymii\.sync\./;
const COPY_KEY = /^gymii\..*\.corrupt(\.\d+)?$/;
const copyKeys = (key) => {
  const found = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const k = localStorage.key(i) ?? '';
    if (k === `${key}.corrupt` || (k.startsWith(`${key}.corrupt.`) && /^\d+$/.test(k.slice(key.length + 9)))) found.push(k);
  }
  return found;
};
const isUnparsable = (raw) => {
  try { JSON.parse(raw); return false; } catch { return true; }
};
// Throws when the copy cannot be written: the original is put back first
// (its bytes are free again), and the failure is announced.
function quarantine(key, raw) {
  if (NO_QUARANTINE.test(key)) return;
  const copies = copyKeys(key);
  let copy = null; // an identical copy exists already: only the original goes
  if (!copies.some((c) => localStorage.getItem(c) === raw)) {
    copy = `${key}.corrupt`;
    if (copies.includes(copy)) {
      let at = Date.now();
      while (localStorage.getItem(`${copy}.${at}`) != null) at += 1;
      copy = `${copy}.${at}`;
    }
  }
  localStorage.removeItem(key);
  if (copy) {
    try {
      localStorage.setItem(copy, raw);
    } catch (err) {
      try { localStorage.setItem(key, raw); } catch { /* nothing left to do: the error below says so */ }
      announceWriteError({ key, name: err?.name || 'Error' });
      throw err;
    }
  }
  announceWriteError({ key, name: 'Corrupt' });
}

// A refused write (quota exhausted, private-mode storage disabled) must
// never look like a successful one, so this both ANNOUNCES the failure and
// rethrows it: swallowing it would let every caller carry on as if the
// value were on disk — touched() would hand the sync layer a state that is
// nowhere, and finishWorkout would tidy up after a workout it never saved.
// No retry, no queue, no second store: the app says it out loud instead.
function write(key, value) {
  // a write without a prior read (import, setUnit, sync) must not replace an
  // unparsable value either: it is moved aside first, or the write is refused
  const old = NO_QUARANTINE.test(key) ? null : localStorage.getItem(key);
  if (old && isUnparsable(old)) quarantine(key, old);
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (err) {
    announceWriteError({ key, name: err?.name || 'Error' });
    throw err;
  }
  announceWriteError(null); // whatever went wrong before is over
}

/**
 * Startup: a value set aside by an earlier session is still lost to the
 * screens, and a reload must not make the notice go away.
 */
export function announceQuarantined() {
  for (let i = 0; i < localStorage.length; i += 1) {
    if (COPY_KEY.test(localStorage.key(i) ?? '')) {
      announceWriteError({ name: 'Corrupt' });
      return;
    }
  }
}

// --- write failures (quota, private mode) ---
// The twin of onStoreChange below, deliberately kept apart from it:
// "something changed" and "nothing was saved" are opposite facts and reach
// different parts of the UI. Only the TRANSITION is announced, so a run of
// failing writes raises one banner, not one per logged set.
const writeErrorListeners = new Set();
let writeError = null; // what the banner shows: a failure, else the notice
let failure = null; // the last refused write
let corruptNotice = null; // a value was set aside: no write clears it

export function onWriteError(fn) {
  writeErrorListeners.add(fn);
  return () => writeErrorListeners.delete(fn);
}

/**
 * The last write failure, or null once a write succeeded again — and a
 * `Corrupt` notice while a value is set aside and nothing failed since.
 */
export const getWriteError = () => writeError;

function announceWriteError(err) {
  // the two facts live apart, so a good write of one key ends a failure
  // but never the notice about another key's set-aside value
  if (err?.name === 'Corrupt') corruptNotice = err;
  else failure = err;
  const next = failure ?? corruptNotice;
  if (!next && !writeError) return; // the common case: nothing to say
  if (next === writeError) return;
  writeError = next;
  writeErrorListeners.forEach((fn) => {
    try { fn(next); } catch { /* a listener must never break a write */ }
  });
}

// --- change notification (M2 ambient sync) ---
// Interactive writers announce "something changed" so the sync layer can
// debounce a push. Deliberately at the BULK-writer level: every interactive
// path ends in one (savePlan → savePlans, finishWorkout → saveWorkouts, the
// editor → saveLayout, imports too — which SHOULD push). The restore* twins
// never notify: they exist for applying synced state, and announcing that
// would echo a sync back into a sync.
const changeListeners = new Set();

export function onStoreChange(fn) {
  changeListeners.add(fn);
  return () => changeListeners.delete(fn);
}

function touched() {
  changeListeners.forEach((fn) => {
    try { fn(); } catch { /* a listener must never break a write */ }
  });
}

// 16 chars of crypto-quality randomness (~82 bits) — enough that two
// devices minting ids offline can never realistically collide. Legacy
// 8-char Math.random() ids stay valid forever: every consumer compares
// ids opaquely. Deliberately NO device prefix — ids travel into AI
// exports and community template PRs, where a stable per-device marker
// would be a quiet fingerprint. (The slight modulo bias is irrelevant
// at id scales.)
export const uid = () => Array.from(
  crypto.getRandomValues(new Uint8Array(16)), (b) => (b % 36).toString(36)).join('');

// --- gyms ---
// gymii.gyms = { v:1, list:[{id,name}], activeId }. A gym is the CONTAINER:
// its own layout, workouts, plans and history, all under gymii.<id>.<part>.
// Created lazily.
//
// Two historical shapes migrate on first access, newest first:
//   1. the profile era — gymii.profiles, and a `gym` part per id (the name
//      `gym` then meant the layout)
//   2. a pre-profile install — top-level gymii.gym|workouts|active
// Both move raw strings (no parse, no reshape) and drop the old keys, so an
// older app version left open in another tab cannot diverge from them.

// Parts move FIRST, the registry last: the registry key is the commit
// signal, so a crash mid-migration replays harmlessly on the next access
// instead of orphaning a layout under a key nothing reads any more.
function migrateProfileEra() {
  const raw = localStorage.getItem('gymii.profiles');
  if (raw == null) return; // never a profile install, or already migrated
  try {
    JSON.parse(raw).list.forEach(({ id }) => {
      const old = localStorage.getItem(scopedKey(id, 'gym'));
      if (old != null && localStorage.getItem(scopedKey(id, 'layout')) == null) {
        localStorage.setItem(scopedKey(id, 'layout'), old);
      }
      localStorage.removeItem(scopedKey(id, 'gym'));
    });
  } catch { /* unreadable registry: it lands below, where ensureGyms rebuilds it */ }
  // Only ever INTO an empty slot. A tab still running a profile-era build
  // finds no gymii.profiles and mints a fresh one-gym registry there — taken
  // over, that replaced the live registry and orphaned every real gym.
  if (localStorage.getItem(KEYS.gyms) == null) localStorage.setItem(KEYS.gyms, raw);
  localStorage.removeItem('gymii.profiles');
}

// The pre-profile move, one part at a time (copy, then drop the old key —
// a full storage has no room for both copies of everything). What makes it
// replayable is the id: it is written down BEFORE the first part moves, so
// a start after a refused write (quota) carries on under the same gym.
// With a fresh id per attempt, the parts already moved stayed behind under
// a gym no registry listed — the layout or the whole history gone, an empty
// "My gym" in their place.
const MIGRATING_KEY = 'gymii.migrating';
const LEGACY_PARTS = [['gym', 'layout'], ['workouts', 'workouts'], ['active', 'active']];
const migratingId = () => {
  const id = localStorage.getItem(MIGRATING_KEY);
  return id && /^[a-z0-9]{1,32}$/.test(id) ? id : null;
};

// The gyms a lost registry left behind, found by the keys they own. read()
// has set the raw registry aside by now; minting a fresh gym instead left
// every old workout under a key nothing listed.
function gymsFromKeys() {
  const found = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const m = /^gymii\.([a-z0-9]{1,32})\.(workouts|layout)$/.exec(localStorage.key(i) ?? '');
    if (m && !found.includes(m[1])) found.push(m[1]);
  }
  return found.map((id) => {
    let name = 'My gym';
    try { name = JSON.parse(localStorage.getItem(scopedKey(id, 'layout'))).name || name; } catch { /* keep default */ }
    return { id, name };
  });
}

function ensureGyms() {
  migrateProfileEra();
  const stored = localStorage.getItem(KEYS.gyms);
  let gyms = read(KEYS.gyms, null);
  if (gyms) return gyms;
  if (stored) { // there, yet read() got nothing: unparsable, now set aside
    const list = gymsFromKeys();
    if (list.length) {
      gyms = { v: 1, list, activeId: list[0].id };
      write(KEYS.gyms, gyms);
      return gyms;
    }
  }
  const resumed = migratingId();
  const id = resumed ?? uid();
  // pre-profile top-level keys; the one called 'gym' back then is the layout
  const legacy = LEGACY_PARTS.filter(([from]) => localStorage.getItem(`gymii.${from}`) != null);
  if (legacy.length && !resumed) localStorage.setItem(MIGRATING_KEY, id);
  legacy.forEach(([from, to]) => {
    localStorage.setItem(scopedKey(id, to), localStorage.getItem(`gymii.${from}`));
    localStorage.removeItem(`gymii.${from}`);
  });
  // read where it lives NOW: on a replay the legacy key is long gone
  let name = 'My gym';
  const layout = localStorage.getItem(scopedKey(id, 'layout'));
  if (layout) {
    try { name = JSON.parse(layout).name || name; } catch { /* keep default */ }
  }
  gyms = { v: 1, list: [{ id, name }], activeId: id };
  write(KEYS.gyms, gyms);
  localStorage.removeItem(MIGRATING_KEY); // the registry is the commit signal
  return gyms;
}

const activeGymId = () => ensureGyms().activeId;

export function getGyms() {
  return ensureGyms();
}

// Creates a gym and makes it active. It starts without a layout; the Gym
// screen auto-creates one on first visit. `extra` lets a caller stamp
// identity onto the gym (demo.js marks its gym `demo: true` — names are
// user-editable and must never be an identity).
export function createGym(name, extra = {}) {
  const gyms = ensureGyms();
  const id = uid();
  gyms.list.push({
    id, name: String(name || '').trim() || 'New gym', updatedAt: Date.now(), ...extra,
  });
  gyms.activeId = id;
  write(KEYS.gyms, gyms);
  touched();
  return id;
}

export function renameGym(id, name) {
  const gyms = ensureGyms();
  const g = gyms.list.find((x) => x.id === id);
  const trimmed = String(name || '').trim();
  if (!g || !trimmed) return;
  g.name = trimmed;
  g.updatedAt = Date.now();
  write(KEYS.gyms, gyms);
  touched();
}

// Bulk twin of renameGym (same split as restoreLayout/saveLayout): writes a
// registry entry VERBATIM, stamp included. Sync applies a remote rename
// through this — re-stamping it with Date.now() would forge a newer edit
// and could beat a genuinely newer rename on the device it came from.
export function restoreGymEntry(entry) {
  if (!entry?.id) return;
  const gyms = ensureGyms();
  const idx = gyms.list.findIndex((g) => g.id === entry.id);
  if (idx === -1) gyms.list.push(entry);
  else gyms.list[idx] = { ...gyms.list[idx], ...entry };
  write(KEYS.gyms, gyms);
}

export function setActiveGym(id) {
  const gyms = ensureGyms();
  if (!gyms.list.some((g) => g.id === id)) return;
  gyms.activeId = id;
  write(KEYS.gyms, gyms);
}

// Refuses to delete the last remaining gym (returns false) — except the
// demo gym: Settings promises it can always be removed, so as the sole
// survivor it takes the registry with it and the next access self-heals
// into a fresh default (same recovery clearAll relies on).
// Deleting the active gym switches to the first remaining one.
export function deleteGym(id) {
  const gyms = ensureGyms();
  const gym = gyms.list.find((g) => g.id === id);
  if (!gym) return false;
  if (gyms.list.length <= 1 && !gym.demo) return false;
  gyms.list = gyms.list.filter((g) => g.id !== id);
  // registry-level tombstone: a gym deleted here must not come back from
  // another device's copy (its scoped keys are dropped wholesale, so no
  // finer-grained tombstones are needed inside a dead gym)
  gyms.deleted = [
    ...(gyms.deleted ?? []).filter((t) => t.id !== id), { id, at: Date.now() }];
  if (!gyms.list.length) {
    // demo-only survivor takes the registry (and its tombstones) with it —
    // the next access self-heals into a fresh default, same as clearAll
    localStorage.removeItem(KEYS.gyms);
  } else {
    if (gyms.activeId === id) gyms.activeId = gyms.list[0].id;
    write(KEYS.gyms, gyms);
  }
  // The server blob must go too (M2) — READ the sync config before the
  // sweep wipes it, queue the delete after. Deletion does not propagate to
  // other devices (documented: a paired device that still wants the gym
  // re-pushes it); this is server hygiene, not consensus.
  // The sweep comes first because removeItem cannot fail and the queue
  // write can: a refused write (a full origin is exactly when a gym gets
  // deleted) used to leave the gym's workouts and its sync passphrase behind
  // under keys nothing lists any more — not even clearAll.
  const syncCfg = getSyncConfig(id);
  GYM_PARTS.forEach((part) => {
    localStorage.removeItem(scopedKey(id, part));
    dropCopies(scopedKey(id, part)); // its quarantined values too
  });
  try {
    if (syncCfg?.server) {
      savePendingDeletes([...getPendingDeletes(), {
        server: syncCfg.server, token: syncCfg.token, remoteId: syncCfg.remoteId ?? id, tries: 0,
      }]);
    }
  } finally {
    touched();
  }
  return true;
}

// Empties one gym's synced records — layout, workouts, plans and their
// tombstones — WITHOUT a tombstone for anything it drops: pairing with
// "replace" (sync.js) hands the gym to the server's copy, and a tombstone
// here would reach that server as a delete of records it still holds. The
// registry entry, the workout in progress and the sync bookkeeping stay.
export function clearGymData(gid) {
  ['layout', 'workouts', 'plans', 'tombstones'].forEach((part) => localStorage.removeItem(scopedKey(gid, part)));
  touched();
}

// --- tombstones (sync groundwork) ---
// A delete must leave a trace or a future merge with another device would
// resurrect the record from the other side's copy. Sidecar lists — never
// in-object flags — so every existing read function keeps its contract
// (getWorkouts/getPlans never return dead items). Pruning is a transport
// concern (TTL), not handled here.

const emptyTombstones = () => ({ v: 1, workouts: [], plans: [], machines: [], shapes: [] });

export function getTombstones() {
  return { ...emptyTombstones(), ...read(scopedKey(activeGymId(), 'tombstones'), {}) };
}

export function saveTombstones(tombstones) {
  write(scopedKey(activeGymId(), 'tombstones'),
    { ...emptyTombstones(), ...tombstones });
}

// Union by id, the later `at` wins — merge.js's rule, for a backup's
// tombstones landing on local ones (importData). `incoming` is untrusted:
// an entry without a safe id and a finite `at` is no tombstone.
const TOMBSTONE_KINDS = ['workouts', 'plans', 'machines', 'shapes'];
function mergeTombstones(local, incoming) {
  const out = { ...emptyTombstones(), ...local };
  TOMBSTONE_KINDS.forEach((kind) => {
    const theirs = Array.isArray(incoming?.[kind]) ? incoming[kind] : [];
    const at = new Map(out[kind].map((t) => [t.id, t.at]));
    theirs.forEach((t) => {
      if (!t || !isSafeId(t.id) || !Number.isFinite(t.at)) return;
      at.set(t.id, Math.max(at.get(t.id) ?? -Infinity, t.at));
    });
    out[kind] = [...at].map(([id, a]) => ({ id, at: a }));
  });
  return out;
}

function addTombstone(kind, id, at = Date.now()) {
  const t = getTombstones();
  t[kind] = [...t[kind].filter((x) => x.id !== id), { id, at }];
  saveTombstones(t);
}

// Canonical pick lists — selectable chips beat free text (fewer typos).
// Muscles come grouped by body region: the machine card renders one chip
// row per region (eighteen flat chips were a wall nobody could scan), the
// list editor's muscle dropdown uses the same groups as optgroups, and
// suggestWorkoutNames() below reads its region names off the same table —
// ONE source, so a muscle can never sit in two regions.
export const MUSCLE_REGIONS = [
  { label: 'Chest', muscles: ['Chest'] },
  { label: 'Back', muscles: ['Upper back', 'Lower back', 'Lats', 'Traps'] },
  { label: 'Shoulders', muscles: ['Shoulders'] },
  { label: 'Arms', muscles: ['Biceps', 'Triceps', 'Forearms'] },
  { label: 'Core', muscles: ['Abs', 'Obliques'] },
  { label: 'Legs', muscles: ['Quads', 'Hamstrings', 'Glutes', 'Calves', 'Adductors', 'Abductors'] },
  { label: 'Full body', muscles: ['Full body'] },
];
export const MUSCLE_GROUPS = MUSCLE_REGIONS.flatMap((r) => r.muscles);

export const ZONE_LABELS = [
  'Machines', 'Free weights', 'Cardio', 'Functional', 'Stretching',
  'Turf', 'Entrance', 'Changing room',
];

// Manufacturers you actually read off the frame in a commercial gym, plus
// the free-weight names for racks and bars. A pick list, not a taxonomy:
// anything missing is typed in and becomes a chip of its own, exactly like
// COMMON_SETTINGS. Kept short — a list nobody can scan is a text field with
// extra steps.
export const MACHINE_BRANDS = [
  'Technogym', 'Life Fitness', 'Matrix', 'Precor', 'Cybex', 'Hammer Strength',
  'Nautilus', 'gym80', 'Panatta', 'Hoist', 'Body-Solid', 'Keiser',
  'Concept2', 'Eleiko', 'Rogue', 'Milon', 'Schnell', 'Woodway', 'StairMaster',
];

// A gym mostly has ONE brand of machines, so the brand lives on the gym
// (`layout.meta.brand` — inside meta, so template/backup/sync carry it the
// way they carry the address) and a machine's own `brand` is the exception
// for the odd rower or rack. Absent on the machine = "the gym's". Every
// consumer that shows or exports a brand resolves it through here.
export const machineBrand = (layout, machine) => machine?.brand || layout?.meta?.brand || '';

// A machine's OWN brand, or '' when it follows the gym — the editors show a
// machine that carries the gym's brand by name exactly like one that
// carries none (an imported template lists it per machine; the two are the
// same fact). The field itself is left alone: deleting copies on a gym-brand
// change would sync as two separate parts (meta is one LWW blob, machines
// merge per id) and a lost race would strip every machine of its brand.
export const ownBrand = (layout, machine) => {
  const b = machine?.brand || '';
  return b && b !== (layout?.meta?.brand || '') ? b : '';
};

// Sets (or, with '', clears) the gym's brand. Touches no machine — see
// ownBrand. Mutates in place; the caller saves.
export function setGymBrand(layout, brand) {
  const v = (brand || '').trim();
  layout.meta = { ...(layout.meta || {}) };
  if (v) layout.meta.brand = v;
  else delete layout.meta.brand;
  return layout;
}

// Typed brand text onto the spelling already in use: the pick list, plus
// whatever `extra` names the caller knows (the gym's brand, the brands on
// its machines). Case-insensitive, so "cybex" becomes the Cybex chip and
// never a second chip that toggles the first — the chips-over-free-text
// rule holds for what the free text produces, too. Unknown text comes back
// trimmed, as typed.
export function matchBrand(text, extra = []) {
  const v = (text || '').trim();
  const q = v.toLowerCase();
  return [...extra, ...MACHINE_BRANDS].find((b) => b && b.toLowerCase() === q) ?? v;
}

// Stacking order for map shapes, as a pick list rather than a free number:
// three named layers are what someone arranging a floor plan actually
// thinks in, and they stay scannable as chips. Stored as `z` on the shape
// (absent = 0 = Normal), so the value is already a number if a finer
// ordering ever becomes necessary — no migration needed. It has to be a
// FIELD and not the array order: merge.js's mergeById returns its items in
// unspecified order, so a stack kept as array order would not survive the
// first sync between two devices.
export const MAP_LAYERS = [
  { z: -1, label: 'Background' },
  { z: 0, label: 'Normal' },
  { z: 1, label: 'On top' },
];

export const COMMON_SETTINGS = [
  'Seat', 'Seat angle', 'Back pad', 'Chest pad', 'Thigh pad', 'Shin pad',
  'Ankle pad', 'Arm pads', 'Pad height', 'Pulley height', 'Handle position',
  'Foot plate',
];

// Grips a machine can offer (machine.grips, chips in the gym editor). A
// grip is part of what was lifted — a rope and a V-bar on one cable tower
// carry different loads — so prefill and charts run per grip.
export const COMMON_GRIPS = [
  'Rope', 'V-bar', 'Straight bar', 'EZ bar', 'Single handle',
  'Wide grip', 'Close grip', 'Neutral grip', 'Underhand',
];

// --- layout template ---

export function getLayout() {
  const layout = read(scopedKey(activeGymId(), 'layout'), null);
  if (layout && !Array.isArray(layout.outline)) layout.outline = defaultOutline(layout.grid); // pre-outline layouts
  if (layout && !layout.meta) layout.meta = {}; // pre-meta layouts
  // heal machines from hand-edited/AI-produced imports — a missing
  // settingsFields would otherwise throw across Train and Gym
  layout?.machines.forEach((m) => {
    if (!Array.isArray(m.settingsFields)) m.settingsFields = [];
    if (!Array.isArray(m.muscles)) m.muscles = [];
  });
  return layout;
}

// Interactive save — the single choke point every editing surface (gym,
// train's quick start, create-on-miss, plan binding) already flows through.
// Diffs against the previously stored layout: a changed or new machine/shape
// gets `updatedAt` stamped, a vanished id gets a tombstone, and the
// structural rest (name/grid/meta/outline) carries one layout-level stamp.
// Bulk restore (imports, sync apply) must NOT re-diff or re-stamp — the
// incoming state owns its stamps — and uses restoreLayout below instead; the
// same interactive/bulk split saveWorkouts and savePlans get for free.
export function saveLayout(layout) {
  const key = scopedKey(activeGymId(), 'layout');
  const prev = read(key, null);
  const now = Date.now();
  const gone = [];
  ['machines', 'shapes'].forEach((coll) => {
    const before = new Map((prev?.[coll] ?? []).map((i) => [i.id, i]));
    (layout[coll] ?? []).forEach((item) => {
      const was = before.get(item.id);
      before.delete(item.id);
      if (!was || JSON.stringify(was) !== JSON.stringify(item)) item.updatedAt = now;
      else if (was.updatedAt != null) item.updatedAt = was.updatedAt;
    });
    before.forEach((_, id) => gone.push({ coll, id }));
  });
  const structural = ['name', 'grid', 'meta', 'outline'];
  if (!prev || structural.some((f) => JSON.stringify(prev[f]) !== JSON.stringify(layout[f]))) {
    layout.updatedAt = now;
  } else if (prev.updatedAt != null) {
    layout.updatedAt = prev.updatedAt;
  }
  write(key, layout);
  if (gone.length) {
    const t = getTombstones();
    gone.forEach(({ coll, id }) => {
      t[coll] = [...t[coll].filter((x) => x.id !== id), { id, at: now }];
    });
    saveTombstones(t);
  }
  touched();
}

export function restoreLayout(layout) {
  write(scopedKey(activeGymId(), 'layout'), layout);
}

export function defaultOutline(grid) {
  return [
    { x: 0, y: 0 },
    { x: grid.w, y: 0 },
    { x: grid.w, y: grid.h },
    { x: 0, y: grid.h },
  ];
}

// Appends a machine to the layout. Quick start and the picker's
// create-on-miss use this, so a layout can grow without ever opening the
// gym — arranging is optional. The preferred spot is a row of five from
// the top left; freeSpot moves it off anything already standing there (a
// plain modulo stacked new machines onto occupied cells).
export function addMachine(layout, num, label) {
  const n = layout.machines.length;
  const pos = freeSpot(layout,
    Math.round(2 + (n % 5) * 5) % Math.max(1, layout.grid.w - 4),
    Math.round(2 + Math.floor(n / 5) * 4) % Math.max(1, layout.grid.h - 3), 4, 3);
  const machine = {
    id: uid(), num, label, x: pos.x, y: pos.y,
    w: 4, h: 3, settingsFields: [], muscles: [], docUrl: '',
  };
  layout.machines.push(machine);
  return machine;
}

// Resolves a machine number to a machine, CREATING it when the layout does not
// know that number — the layout grows out of the plan (or the note) instead of
// gating it. The new machine takes the item's own name, so it never lands
// as a nameless "Machine 14"; the note already said what kind of machine
// this is ("20min" reads as cardio), and a machine born here inherits that,
// or its target would be dropped as the wrong shape the moment it binds.
// Persists NOTHING: every caller keeps its own saveLayout timing (and its own
// newLayout, when there is no layout yet).
export function bindOrCreateMachine(layout, num, name, target = null) {
  const existing = layout.machines.find((m) => m.num === num);
  if (existing) return existing;
  const machine = addMachine(layout, num, name || `Machine ${num}`);
  if (target?.distance != null) machine.cardio = true;
  return machine;
}

// The next free machine number: one past the highest, so a gap left by a
// deleted machine is never silently re-used under another name.
export const nextNum = (layout) =>
  (layout?.machines ?? []).reduce((mx, m) => Math.max(mx, m.num), 0) + 1;

// bindOrCreateMachine for a TAP: reads the layout from storage right here
// and saves it right away. A screen's render-time layout is a delete
// command once an ambient pull has landed under it — saveLayout tombstones
// every id the given layout lacks, so a machine that synced in after the
// render would die on both devices (and #9 would gain a second #9).
export function ensureMachine(num, name, target = null) {
  const layout = getLayout() ?? newLayout();
  const machine = bindOrCreateMachine(layout, num, name, target);
  saveLayout(layout);
  return { layout, machine };
}

// Teaches a machine exercises and grips it does not list yet — read in the
// tap like ensureMachine, never through a render closure. Returns the fresh
// machine (null when it is gone); saves only when something was added.
export function addMachineVariant(machineId, { exercises = [], grips = [] } = {}) {
  const layout = getLayout();
  const machine = layout?.machines.find((m) => m.id === machineId) ?? null;
  if (!machine) return null;
  let changed = false;
  [['exercises', exercises], ['grips', grips]].forEach(([field, wanted]) => {
    const add = [...new Set(wanted)].filter((x) => x && !(machine[field] ?? []).includes(x));
    if (!add.length) return;
    machine[field] = [...(machine[field] ?? []), ...add];
    changed = true;
  });
  if (changed) saveLayout(layout);
  return machine;
}

// Binds items[i] (a workout slot or a plan item) to `machine`. A second
// line on one machine is a second EXERCISE there, or the two would be one
// slot twice over (Next pointing at itself, both rows "✓ 3/3" after three
// sets, the second target lost on the next start): the item keeps its own
// exercise part ("#2 Dumbbells: Curls"), else takes its name — and when the
// machine had no exercises yet, its whole-machine siblings take the
// machine's label. EXCEPT at a machine already trained whole (`trainedWhole`
// — sets without an exercise in history or this workout): relabelling would
// cut those sets off the sibling's slot, its tally and every later prefill,
// so there the line stays a whole-machine slot. A grip the item names
// stays, and the machine learns it. Returns what the machine has to learn
// ({ exercises, grips }, for addMachineVariant); writes nothing itself.
export function bindItemTo(items, i, machine, name, { trainedWhole = false } = {}) {
  const item = items[i];
  const siblings = items.filter((p, j) => j !== i && p.machineId === machine.id);
  const fresh = !(machine.exercises ?? []).length;
  const whole = siblings.filter((p) => !p.exercise);
  const keepWhole = fresh && trainedWhole && whole.length > 0;
  const sameAsLabel = String(name).trim().toLowerCase() === String(machine.label).trim().toLowerCase();
  const exercise = keepWhole ? null
    : item.exercise ?? (siblings.length && !sameAsLabel ? name : null);
  item.machineId = machine.id;
  const learn = { exercises: [], grips: item.grip ? [item.grip] : [] };
  if (!exercise) { item.exercise = null; return learn; }
  item.exercise = exercise;
  learn.exercises.push(exercise);
  if (fresh && whole.length) {
    whole.forEach((p) => { p.exercise = machine.label; });
    learn.exercises.unshift(machine.label);
  }
  return learn;
}

// Whether a machine has sets logged WITHOUT an exercise — in history, or in
// the given entries (a running workout's). bindItemTo's `trainedWhole`.
export const machineTrainedWhole = (machineId, entries = []) =>
  [...getWorkouts().flatMap((w) => w.entries), ...entries]
    .some((e) => e.machineId === machineId && !e.exercise && e.sets.length);

export function newLayout(name = 'My layout') {
  const grid = { w: 60, h: 40 };
  return {
    v: 1, name, grid,
    meta: { address: '', postcode: '', city: '', country: '' },
    outline: defaultOutline(grid),
    shapes: [], machines: [],
  };
}

// --- workout history ---

export function getWorkouts() {
  return read(scopedKey(activeGymId(), 'workouts'), []);
}

// Chronological order is an INVARIANT of this list: "repeat last workout"
// reads the tail, lastEntryFor walks it backwards, and history renders it
// reversed. Logging a workout after the fact or editing a workout's date
// would otherwise silently misplace it, so sorting happens here — once,
// for every writer — instead of at each call site.
export function saveWorkouts(list) {
  write(scopedKey(activeGymId(), 'workouts'),
    list.slice().sort((a, b) => a.startedAt - b.startedAt));
  touched();
}

// Deletes a workout by id; no-op if unknown.
export function deleteWorkout(id) {
  const list = getWorkouts();
  if (!list.some((w) => w.id === id)) return;
  addTombstone('workouts', id);
  saveWorkouts(list.filter((w) => w.id !== id));
}

// Replaces a workout's fields by id (inline history edits). Entries with
// zero sets are dropped, mirroring finishWorkout(); if none remain the
// whole workout is removed. Returns the updated workout, or null.
export function updateWorkout(patch) {
  const list = getWorkouts();
  const idx = list.findIndex((w) => w.id === patch.id);
  if (idx === -1) return null;
  const entries = patch.entries.filter((e) => e.sets.length);
  if (!entries.length) {
    // editing away the last set IS a delete — tombstoned like one
    addTombstone('workouts', patch.id);
    list.splice(idx, 1);
    saveWorkouts(list);
    return null;
  }
  const next = { ...list[idx], ...patch, entries, updatedAt: Date.now() };
  // a spread merge can't express key removal — an emptied locker or name
  // would otherwise silently resurrect from the stored workout
  if (!patch.locker) delete next.locker;
  if (!patch.name) delete next.name;
  list[idx] = next;
  saveWorkouts(list);
  return next;
}

// Most recent entry with at least one set for this machine — and, at
// multi-exercise machines, for this exercise (null matches entries logged
// without one). Returns null if nothing matches. `anyGrip`: a machine whose
// grips were all cleared still has its gripped history — with no gripless
// entry, the newest entry of (machine, exercise) under any grip seeds it.
export function lastEntryFor(machineId, exercise = null, grip = null, { anyGrip = false } = {}) {
  return lastEntryIn(getWorkouts(), machineId, exercise, grip, { anyGrip });
}

// lastEntryFor over a list the caller already read — the log screen parses
// the history once per render instead of once per lookup.
export function lastEntryIn(workouts, machineId, exercise = null, grip = null, { anyGrip = false } = {}) {
  const sel = { machineId, exercise, grip };
  for (let i = workouts.length - 1; i >= 0; i--) {
    const entry = workouts[i].entries.find((e) => sameSeries(e, sel) && e.sets.length);
    if (entry) return entry;
  }
  if (!anyGrip || grip != null) return null;
  return newestAnyGrip(workouts, machineId, exercise);
}

// The newest entry with sets at (machine, exercise), under any grip.
function newestAnyGrip(workouts, machineId, exercise) {
  for (let i = workouts.length - 1; i >= 0; i--) {
    const entry = workouts[i].entries.find((e) => e.machineId === machineId
      && (e.exercise ?? null) === (exercise ?? null) && e.sets.length);
    if (entry) return entry;
  }
  return null;
}

// The grip last trained at (machine, exercise), whatever it was — the log
// screen's default when no plan slot names one. null when none was.
export function lastGripFor(machineId, exercise = null) {
  return lastGripIn(getWorkouts(), machineId, exercise);
}
export function lastGripIn(workouts, machineId, exercise = null) {
  return newestAnyGrip(workouts, machineId, exercise)?.grip ?? null;
}

// --- assisted machines (counterweight: less assist = stronger) ---
// `machine.assisted: true` — a set is {reps, weight} where weight is the
// ASSISTANCE, so setUnit converts it like any weight. `machine.assistGoal`
// is what the user said they train for there: 'strength' (less assist) or
// 'endurance' (more reps at the same assist); absent = not said, and
// stats.js's assistGoal() observes it from the history instead.
export const ASSIST_GOALS = ['strength', 'endurance'];

// Says (or, with null, unsays) the goal at one machine — read and written
// in the tap, so a machine that synced in meanwhile is not tombstoned by a
// render-time copy of the layout.
export function setAssistGoal(machineId, goal) {
  const layout = getLayout();
  const m = layout?.machines.find((x) => x.id === machineId);
  if (!m) return;
  if (ASSIST_GOALS.includes(goal)) m.assistGoal = goal;
  else delete m.assistGoal;
  saveLayout(layout);
}

// --- set goals ---
// How many sets a visit to a machine (or one of its exercises) is meant to
// hold: `machine.exerciseSets[exercise]` → `machine.targetSets` →
// `settings.defaultSets` → 3, as a whole number from 1 up. THE one
// resolution — train.js counts a slot done against it, the gym editor and
// the log screen's "Keep N sets" write through setTargetSets below. A
// cardio machine has NO set goal (null): a bout is one set, never a tally.
// Both machine fields are optional and absent when unset; `exerciseSets`
// is locker-style (absent when empty, an exercise removed from the machine
// takes its entry with it — the gym editor prunes it).
const wholeFrom = (v) => (Number.isFinite(v) && v >= 1 ? Math.round(v) : null);
export function setGoalFor(machine, exercise = null, settings = null) {
  if (!machine || machine.cardio) return null;
  return (exercise ? wholeFrom(machine.exerciseSets?.[exercise]) : null)
    ?? wholeFrom(machine.targetSets) ?? wholeFrom(settings?.defaultSets) ?? 3;
}

// Writes the goal for a machine (exercise null) or for one of its
// exercises onto the layout read IN THE TAP (the setAssistGoal pattern —
// a render-time layout would be a delete command after an ambient pull).
// `null` (or anything not a whole number ≥ 1) deletes; an emptied
// `exerciseSets` goes with it.
export function setTargetSets(machineId, exercise, n) {
  const layout = getLayout();
  const m = layout?.machines.find((x) => x.id === machineId);
  if (!m) return;
  const v = wholeFrom(n);
  if (exercise) {
    const goals = { ...(m.exerciseSets ?? {}) };
    if (v) goals[exercise] = v; else delete goals[exercise];
    if (Object.keys(goals).length) m.exerciseSets = goals; else delete m.exerciseSets;
  } else if (v) m.targetSets = v;
  else delete m.targetSets;
  saveLayout(layout);
}

// A fresh history entry for this machine. num/label, the type flags and the
// exercise are SNAPSHOTTED here — history, the editor, the chart and the AI
// export read the entry, never the live machine, so a machine renamed or
// retyped later leaves logged workouts readable. Flags are absent unless
// true (strength carries neither). `settings` starts empty: what belongs in
// it depends on the caller (the log screen prefills from the last workout,
// the demo data from its own snapshots).
export function newEntry(machine, exercise = null, sets = [], grip = null) {
  return {
    machineId: machine.id,
    num: machine.num,
    label: machine.label,
    ...(machine.cardio ? { cardio: true } : {}),
    ...(machine.bodyweight ? { bodyweight: true } : {}),
    ...(machine.assisted ? { assisted: true } : {}),
    ...(exercise ? { exercise } : {}),
    ...(grip ? { grip } : {}),
    settings: {},
    sets,
  };
}

// --- workout plans ---
// A plan is an explicitly saved routine: ordered slots plus an optional
// per-slot target. Starting one feeds it straight into the guided flow
// (train.js startWorkoutFrom), so plans and repeats share one execution
// path. Shape:
//   { id, name, items: [{ machineId?, name?, num?, exercise|null,
//     target?: {sets,reps,weight} | {distance,seconds} }] }
// INVARIANT: an item carries a machineId (bound — it knows which machine)
// or a name (unbound — it knows the movement but not the machine yet), or
// both. Unbound items are what lets a plan exist before the layout does: a
// trainer's note is typed in, and each item binds to a machine the first
// time it is trained (train.js renderBind). `num` on an unbound item is a
// hint from the source note, not a binding — it prefills the bind prompt.
// A bound item's type comes from its machine; an unbound one's from the
// shape of its target (distance/seconds = cardio).

export function getPlans() {
  return read(scopedKey(activeGymId(), 'plans'), []);
}

export function savePlans(list) {
  write(scopedKey(activeGymId(), 'plans'), list);
  touched();
}

// Upserts by id so the builder saves new and edited plans alike. A plan
// stamps `createdAt` the first time it is stored: weekday tracking must
// not report the Monday before a plan existed as a missed one. Plans from
// before this (and from backups) carry none and count as always-there.
// The same goes for a WEEKDAY: `daysAt` is when the plan last gained one,
// so Monday added on a Thursday is not this week's missed Monday. One stamp
// for the whole list — only the most recent due day is ever judged.
export function savePlan(plan) {
  const list = getPlans();
  const idx = list.findIndex((p) => p.id === plan.id);
  plan.updatedAt = Date.now(); // every save, unlike createdAt's first-write-only
  if (idx !== -1 && (plan.days ?? []).some((d) => !(list[idx].days ?? []).includes(d))) {
    plan.daysAt = plan.updatedAt;
  }
  if (idx === -1) list.push({ createdAt: Date.now(), ...plan });
  else list[idx] = plan;
  savePlans(list);
  return plan;
}

export function deletePlan(id) {
  const list = getPlans();
  if (!list.some((p) => p.id === id)) return;
  addTombstone('plans', id);
  savePlans(list.filter((p) => p.id !== id));
}

// --- weekday plans (the date maths lives in weekday.js) ---

// Marks this cycle's due day as deliberately skipped — it stops being
// outstanding until that weekday comes round again. Locker-style: the key
// disappears when there is nothing to skip.
export function skipPlanDay(planId, now = Date.now()) {
  const plan = getPlans().find((p) => p.id === planId);
  const due = plan ? planDueDay(plan, now) : null;
  if (!due) return null;
  plan.skippedOn = dayKey(due);
  savePlan(plan);
  return plan;
}

// --- active (in-progress) workout, saved after every set for crash safety ---

export function getActive() {
  return read(scopedKey(activeGymId(), 'active'), null);
}

export function saveActive(workout) {
  write(scopedKey(activeGymId(), 'active'), workout);
}

export function clearActive() {
  localStorage.removeItem(scopedKey(activeGymId(), 'active'));
}

// THE one way to change which machine's log screen is current. Visits are
// per MACHINE: a new exercise on the same machine moves no visit. A visit is
// `{machineId, in, out, busy?}` — `in` when its log screen became current,
// `out` when it stopped (next switch, overview, machine deleted, finish).
// `busy` names the plan's next machine that was skipped for this one.
// NEVER give a visit an `id`: sync's canon() sorts arrays whose items all
// carry one before it compares, so a changed ORDER — the walking route —
// would look like no change at all. Mutates `active`.
// `grip`: undefined leaves the grip unresolved (the log screen picks one:
// the slot's, else the last one trained); null is a deliberate "no grip".
// `slot`: the plan index of the very block meant (an overview row, a line
// just bound) — the triple alone cannot say which of two TWINS that is.
// Kept as `active.chosenSlot`; every switch without one forgets it, and
// finishWorkout's allow-list never copies it out.
export function switchMachine(active, machineId, exercise = null, { busy = null, now = Date.now(), grip, slot = null } = {}) {
  const next = machineId ?? null;
  if ((active.currentMachineId ?? null) !== next) {
    const visits = active.visits ?? [];
    const open = visits[visits.length - 1];
    if (open && open.out == null) open.out = now;
    if (next) active.visits = [...visits, { machineId: next, in: now, ...(busy ? { busy } : {}) }];
  }
  active.currentMachineId = next;
  active.currentExercise = exercise; // the default already maps undefined to null
  if (grip === undefined) delete active.currentGrip;
  else active.currentGrip = grip;
  if (slot == null) delete active.chosenSlot;
  else active.chosenSlot = slot;
  return active;
}

// A visit shorter than this was a tap through, not a stop — unless it
// carries `busy`, which is a signal of its own however short the stay, or
// a set was logged there during it (a burst-logger's stop is still a stop).
const MIN_VISIT_MS = 15000;

// The visits a finished workout keeps: the open one closed at `now`, tap
// throughs dropped; undefined when nothing is left (absent, never empty).
// `entries` (the workout's) rescue a short visit with a set stamped at
// that machine inside it — without them the machine fell out of the route,
// and stamped sets cannot fill the gap: visits win whenever any exist.
// Pure — never touches the input (closed visits come back by reference).
export function closeVisits(visits, now, entries = []) {
  if (!Array.isArray(visits)) return undefined;
  const loggedIn = (v) => entries.some((e) => e.machineId === v.machineId
    && e.sets.some((st) => Number.isFinite(st.at) && st.at >= v.in && st.at <= v.out));
  const kept = visits
    .map((v) => (v.out == null ? { ...v, out: now } : v))
    .filter((v) => v.busy || v.out - v.in >= MIN_VISIT_MS || loggedIn(v));
  return kept.length ? kept : undefined;
}

// The workout's newest `at`-stamped set and its entry ({ entry, set }, or
// null), over the entries `keep` admits. A tie goes to the LATER one in
// entry/set order (>=) — the set logged last when two share a millisecond.
// ONE rule for the rest overlay's "Reps left?" and the set rateLastSet rates.
export function newestStampedSet(active, keep = () => true) {
  let best = null;
  active?.entries.forEach((e) => keep(e) && e.sets.forEach((st) => {
    if (Number.isFinite(st.at) && (!best || st.at >= best.set.at)) best = { entry: e, set: st };
  }));
  return best;
}

// Rates the newest stamped strength/bodyweight set with reps in reserve
// (0..3, 3 = "3 or more"); the same value again clears it. Cardio sets and
// sets without `at` are never rated. Returns the set, or null.
export function rateLastSet(active, rir) {
  if (![0, 1, 2, 3].includes(rir)) return null;
  // the entry's flag is the type (train re-flags an entry only while it is
  // empty, so its sets never mix), as in ai.js and history.js
  const newest = newestStampedSet(active, (e) => !e.cardio)?.set;
  if (!newest) return null;
  if (newest.rir === rir) delete newest.rir;
  else newest.rir = rir;
  return newest;
}

// Moves a workout in time by `delta` ms — every timestamp it carries, so the
// gaps between them (rest, time per machine) survive a date edit. The sync
// stamp `updatedAt` is not a moment of the workout and stays. Mutates `w`.
export function shiftWorkout(w, delta) {
  w.startedAt += delta;
  if (Number.isFinite(w.finishedAt)) w.finishedAt += delta;
  w.entries.forEach((e) => e.sets.forEach((s) => {
    if (Number.isFinite(s.at)) s.at += delta;
  }));
  w.visits?.forEach((v) => {
    if (Number.isFinite(v.in)) v.in += delta;
    if (Number.isFinite(v.out)) v.out += delta;
  });
  return w;
}

// Moves the active workout into history; entries without sets are dropped.
// `now` is when it finished — the moment, not necessarily the call: Minimal
// mode closes a workout left open for hours at the time of its LAST set
// (minimal.js), so History does not read a 9-hour workout. The open visit
// closes then too. `updatedAt` stays the WRITE's stamp: it is sync's clock,
// not a moment of the workout (see shiftWorkout).
export function finishWorkout(active, { now = Date.now() } = {}) {
  const entries = active.entries.filter((e) => e.sets.length);
  if (!entries.length) {
    clearActive();
    return null;
  }
  const visits = closeVisits(active.visits, now, entries);
  const workout = {
    id: active.id,
    startedAt: active.startedAt,
    finishedAt: now,
    updatedAt: Date.now(),
    entries,
    ...(visits ? { visits } : {}),
    ...(active.locker ? { locker: active.locker } : {}),
    ...(active.name ? { name: active.name } : {}),
    // which plan this came from — lets weekday tracking ask "was this plan
    // trained?" exactly, instead of inferring it from a matching name
    ...(active.planId ? { planId: active.planId } : {}),
  };
  const list = getWorkouts();
  list.push(workout);
  saveWorkouts(list);
  // INVARIANT: history first, the active workout last. clearActive() is a
  // removeItem and cannot fail; saveWorkouts() can. The other order deletes
  // a finished workout that never reached history — the same rule the gym
  // migrations follow ("parts move FIRST, the registry last").
  clearActive();
  return workout;
}

// --- settings ---

// `keepAwake` names the SCOPE of the screen wake lock: 'break' (the rest
// timer only, default), 'workout' (the whole workout — costs battery, so
// never the default) or 'off'. `timerDim` is when the rest screen dims
// itself: '10s' (default), 'now' or 'off'.
export function getSettings() {
  const settings = {
    v: 1, restSeconds: 90, weightStep: 2.5, unit: 'kg', mapColors: 'custom', pickerMap: 'hidden',
    timerSound: 'double', keepAwake: 'break', timerDim: '10s', defaultSets: 3,
    ...read(KEYS.settings, {}),
  };
  // keepAwake was a boolean before it grew a scope — migrate stored ones
  // lazily (true meant "during the break", false meant "never")
  if (settings.keepAwake === true) settings.keepAwake = 'break';
  else if (settings.keepAwake === false) settings.keepAwake = 'off';
  return settings;
}

// Distances pair with the weight unit: meters in metric, miles in imperial.
export const distUnit = (settings) => (settings.unit === 'kg' ? 'm' : 'mi');
// The distance a cardio bout starts from when nothing says otherwise — in
// the display unit, like every stored distance: 1000 m, or half a mile. One
// place: a bare 1000 in imperial is a thousand miles.
export const defaultDistance = (settings) => (settings.unit === 'kg' ? 1000 : 0.5);

const LB_PER_KG = 2.2046226218;
export const M_PER_MI = 1609.344;

// THE unit conversion, rounding included: weights to the nearest 0.5 in
// the target unit, distances to whole meters / hundredths of a mile.
// Every converter (setUnit below, demo.js's authored-in-kg data) must go
// through these or values drift between surfaces. `unit` is the TARGET
// display unit; the value is assumed to be in the other one.
export const convertWeight = (v, unit) =>
  Math.round((unit === 'lbs' ? v * LB_PER_KG : v / LB_PER_KG) * 2) / 2;
export const convertDistance = (v, unit) => (unit === 'lbs'
  ? Math.round((v / M_PER_MI) * 100) / 100
  : Math.round(v * M_PER_MI));

// Stored weights and distances are always in the current display unit.
// Switching units therefore converts every stored value — across ALL
// gyms' histories, active workouts and plan targets (unit is global,
// data is per gym) — plus the shared weight step. Seconds are
// unit-less and untouched.
//
// ONE field-walk for everything that stores {weight, distance}, IN PLACE,
// from the other unit into `unit`: setUnit, a backup written in the other
// unit (importData) and sync's wire normalization (sync.js) all go through
// it, so a new unit-bearing field is added here once.
function convertBout(o, unit) {
  if (o.weight != null) o.weight = convertWeight(o.weight, unit);
  if (o.distance != null) o.distance = convertDistance(o.distance, unit);
}
const convertSets = (entries, unit) => (entries ?? []).forEach(
  (e) => (e.sets ?? []).forEach((st) => convertBout(st, unit)));
export function convertRecords({ workouts = [], plans = [] }, unit) {
  workouts.forEach((w) => convertSets(w.entries, unit));
  plans.forEach((pl) => (pl.items ?? []).forEach((it) => it.target && convertBout(it.target, unit)));
}
export const convertWeightStep = (step, unit) => Math.max(0.5, convertWeight(step, unit));

export function setUnit(unit) {
  const s = getSettings();
  if (unit === s.unit) return;

  ensureGyms().list.forEach((p) => {
    const workouts = read(scopedKey(p.id, 'workouts'), []);
    convertRecords({ workouts }, unit);
    write(scopedKey(p.id, 'workouts'), workouts);

    const active = read(scopedKey(p.id, 'active'), null);
    if (active) {
      convertSets(active.entries, unit);
      // a running workout's slots carry their OWN copy of the plan targets
      // (train.js startWorkoutFrom) — the log screen's header and its
      // first-set prefill read that copy, so skipping it would turn an 80 kg
      // goal into an 80 lbs one the moment the unit is switched mid-workout.
      // Legacy plans are bare machineId strings; they have no target.
      active.plan?.forEach((slot) => slot?.target && convertBout(slot.target, unit));
      write(scopedKey(p.id, 'active'), active);
    }

    // plan targets are stored in the display unit too — leaving them out
    // would silently turn a 80 kg target into an 80 lbs one
    const plans = read(scopedKey(p.id, 'plans'), []);
    if (plans.length) {
      convertRecords({ plans }, unit);
      write(scopedKey(p.id, 'plans'), plans);
    }
  });

  saveSettings({ ...s, unit, weightStep: convertWeightStep(s.weightStep, unit) });
}

// Sorted list of every muscle assigned across the layout's machines — feeds
// the picker's filter, the overview's "Muscles today" rows and the plan builder.
export const layoutMuscles = (layout) => [...new Set(layout.machines
  .flatMap((m) => [...(m.muscles || []), ...(m.secondaryMuscles || [])]))]
  .sort((a, b) => a.localeCompare(b));

// --- naming a workout ---
// A name is what makes a workout findable later, so gymii proposes one
// instead of asking for one: the muscles of the machines actually trained
// say what this workout was. Chips, not free text — the house rule for
// anything enumerable, and one tap beats typing "Push day" for the ninth
// time. Free text stays available for everything these can't guess.

// muscle -> region name, derived from MUSCLE_REGIONS (the pick list above)
const MUSCLE_REGION = Object.fromEntries(
  MUSCLE_REGIONS.flatMap((r) => r.muscles.map((mu) => [mu, r.label])));
const PUSH = new Set(['Chest', 'Shoulders', 'Triceps']);
const PULL = new Set(['Lats', 'Upper back', 'Lower back', 'Traps', 'Biceps']);

// Names this set of machines could plausibly go by, most specific first.
// Pass one id per set (or per plan item) — repeats are the weighting.
export function suggestWorkoutNames(machineIds, layout) {
  const hits = new Map(); // muscle -> weight
  let total = 0;
  machineIds.forEach((id) => {
    const machine = layout?.machines.find((m) => m.id === id);
    const muscles = machine?.muscles ?? [];
    if (!muscles.length) return;
    // each machine contributes ONE unit, split across its muscles — a
    // machine tagged with three leg muscles must not outvote two others
    const unit = 1 / muscles.length;
    muscles.forEach((mu) => hits.set(mu, (hits.get(mu) || 0) + unit));
    total += 1;
  });
  if (!total) return [];
  const share = (group) => [...hits]
    .reduce((n, [mu, c]) => n + (group.has(mu) ? c : 0), 0) / total;
  const regions = new Map();
  hits.forEach((c, mu) => {
    const region = MUSCLE_REGION[mu];
    if (region) regions.set(region, (regions.get(region) || 0) + c);
  });
  const ranked = [...regions].sort((a, b) => b[1] - a[1]).map(([r]) => r);
  const names = [];
  // a classic split only when the workout really is one — a stray
  // machine from another region should not rename the whole workout
  if (share(PUSH) >= 0.7) names.push('Push day');
  if (share(PULL) >= 0.7) names.push('Pull day');
  if ((regions.get('Legs') ?? 0) / total >= 0.7) names.push('Leg day');
  if (ranked[0]) names.push(ranked[0]);
  if (ranked[1]) names.push(`${ranked[0]} & ${ranked[1]}`);
  return [...new Set(names)].slice(0, 4);
}

// Names already in use, newest first — reusing one keeps a routine
// together on the start screen instead of splitting it in two.
export function recentWorkoutNames(limit = 3) {
  const workouts = getWorkouts();
  const names = [];
  for (let i = workouts.length - 1; i >= 0 && names.length < limit; i--) {
    const name = workouts[i].name;
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

// The name chips every naming surface offers (the workout overview, the
// history editor, the plan builder): what these machines suggest first, then
// the names already in use, deduplicated. Pass one id per logged set (or per
// plan item) — repeats are the weighting, see suggestWorkoutNames.
export function nameChipsFor(machineIds, layout, limit = 5) {
  return [...new Set([
    ...suggestWorkoutNames(machineIds, layout),
    ...recentWorkoutNames(),
  ])].slice(0, limit);
}

// Total sets per machine across all history — feeds the usage map view.
export function usageByMachine() {
  const usage = new Map();
  getWorkouts().forEach((w) => w.entries.forEach((e) => {
    usage.set(e.machineId, (usage.get(e.machineId) || 0) + e.sets.length);
  }));
  return usage;
}

// Muscles live on the MACHINE, never on the entry, so history resolves
// them against the layout as it is today — a deleted or untagged machine
// simply contributes to no muscle.
// machineId -> { primary, secondary } muscle lists (a muscle in both is primary)
const muscleIndex = (layout) => new Map((layout?.machines ?? []).map((m) => [m.id, {
  primary: m.muscles ?? [],
  secondary: (m.secondaryMuscles ?? []).filter((mu) => !(m.muscles ?? []).includes(mu)),
}]));

// Sets per muscle over `workouts` (the caller passes its filtered list).
// A set on a two-muscle machine counts fully for BOTH: this answers "how
// many sets worked this muscle", not "what should this workout be called"
// — suggestWorkoutNames splits 1/n because naming is a vote, usage isn't.
// → Map<muscle, {sets, workouts}>
// `secondary` counts the sets where the muscle was only SECONDARY (a chest
// press for the triceps) — shown apart, and worth half in stats.js.
// RESISTANCE machines only, like stats.js's resistanceMuscles: a treadmill
// tagged Calves is not a calf set, and the card must not disagree with the
// muscle hints printed under its rows.
export function usageByMuscle(workouts, layout) {
  const cardio = new Set((layout?.machines ?? []).filter((m) => m.cardio).map((m) => m.id));
  const muscles = new Map([...muscleIndex(layout)].filter(([id]) => !cardio.has(id)));
  const usage = new Map();
  workouts.forEach((w) => {
    const seen = new Set(); // count each workout once per muscle
    w.entries.forEach((e) => {
      const m = muscles.get(e.machineId);
      if (!m) return;
      [[m.primary, 'sets'], [m.secondary, 'secondary']].forEach(([list, key]) => list.forEach((mu) => {
        const u = usage.get(mu) ?? { sets: 0, secondary: 0, workouts: 0 };
        u[key] += e.sets.length;
        if (!seen.has(mu)) { u.workouts += 1; seen.add(mu); }
        usage.set(mu, u);
      }));
    });
  });
  return usage;
}

// The workouts that touched `muscle` — WHOLE workouts on purpose: history
// edits a full workout, so narrowing entries would let Save silently drop
// the machines that didn't match. Resistance machines only, like
// usageByMuscle — the row's filter must not find what the row didn't count.
export function workoutsWithMuscle(workouts, layout, muscle) {
  const cardio = new Set((layout?.machines ?? []).filter((m) => m.cardio).map((m) => m.id));
  const muscles = new Map([...muscleIndex(layout)].filter(([id]) => !cardio.has(id)));
  return workouts.filter((w) => w.entries.some((e) => {
    const m = muscles.get(e.machineId);
    return m && (m.primary.includes(muscle) || m.secondary.includes(muscle));
  }));
}

// The stamp is the USER settings' clock (merge.js USER_SETTINGS) — the one
// a sync merge compares. A device-local key (historyRange, historyMetric,
// pickerMap, timerDim, …) saves under the stamp it already had: a range
// chip tapped on a stale device must not outrank a weight step another
// device changed since.
export function saveSettings(settings) {
  const before = getSettings();
  const shared = USER_SETTINGS.some((k) => JSON.stringify(settings[k]) !== JSON.stringify(before[k]));
  write(KEYS.settings, { ...settings, updatedAt: shared ? Date.now() : before.updatedAt });
  touched();
}

// Bulk twin of saveSettings: no re-stamping, because merged settings arrive
// with the stamp that explains them (see restoreGymEntry / restoreLayout).
export function restoreSettings(settings) {
  write(KEYS.settings, settings);
}

// --- sync config & key (M1) ---
// Per gym: `sync` is the transport's bookkeeping ({v, server, token, rev,
// lastSyncAt, lastError}), `synckey` the key material ({v, pass, salt}).
// Both are wiped with the gym (GYM_PARTS) and by clearAll, and NEITHER may
// ever enter exportBackup() — a backup file travels far more casually than
// sync credentials should. Passing null removes the key, which is what
// turning sync off does; the gym's DATA is never touched here.

export function getSyncConfig(gid) {
  return read(scopedKey(gid, 'sync'), null);
}

export function saveSyncConfig(gid, config) {
  if (!config) {
    localStorage.removeItem(scopedKey(gid, 'sync'));
    return;
  }
  write(scopedKey(gid, 'sync'), { v: 1, ...config });
}

// Server blobs whose local gym died (M2): deleteGym queues them here while
// the config is still readable, the ambient sync layer drains the queue.
// Global by necessity — the gym's own keys are gone by definition. Capped:
// a queue nobody can drain (dead server) must not grow forever.
const PENDING_DELETES_KEY = 'gymii.sync.pendingDeletes';

export function getPendingDeletes() {
  return read(PENDING_DELETES_KEY, []);
}

export function savePendingDeletes(list) {
  if (!list.length) localStorage.removeItem(PENDING_DELETES_KEY);
  else write(PENDING_DELETES_KEY, list.slice(-20));
}

export function getSyncKey(gid) {
  return read(scopedKey(gid, 'synckey'), null);
}

export function saveSyncKey(gid, key) {
  if (!key) {
    localStorage.removeItem(scopedKey(gid, 'synckey'));
    return;
  }
  write(scopedKey(gid, 'synckey'), { v: 1, ...key });
}

// --- import / export ---

// The wire format is frozen: the field is `gym` and the kind is
// `gym-template`, even though internally this is the LAYOUT. Files in the
// wild read it that way — every backup ever exported, every community
// template under templates/, the AI prompt's format description and the
// gym-template issue form. Renaming the field would be a v3 for no gain.
export function exportGymTemplate() {
  return { app: 'gymii', kind: 'gym-template', v: 1, gym: getLayout() };
}

// v2 adds tombstones (and the records may carry updatedAt stamps) so a
// restored backup keeps its deletes dead across a later sync. v1 files
// (no tombstones, no stamps) import unchanged — absence means epoch 0.
// The sync credentials (gymii.<gid>.synckey and .sync — passphrase, salt,
// server token) must NEVER be part of a backup: backup files travel far
// more casually than sync credentials should. This composes the file field
// by field, so nothing can slip in by accident; test/sync.test.mjs pins it.
export function exportBackup() {
  return {
    app: 'gymii',
    kind: 'backup',
    v: 2,
    gym: getLayout(), // wire field, see exportGymTemplate above

    workouts: getWorkouts(),
    plans: getPlans(),
    settings: getSettings(),
    tombstones: getTombstones(),
  };
}

// --- untrusted input ---
// A backup, a gym template, an AI-pasted plan and a sync blob are files
// someone else may have written, and every view renders stored records into
// innerHTML. Free text (names, labels) is escaped where it renders; the
// fields the views interpolate as they are — ids into attributes, numbers,
// map colors, the unit — are held to their real shape HERE, on the way in,
// so a crafted file cannot park markup in storage. Every id gymii mints
// passes: uid()'s base36, the legacy 8-char Math.random() ids, the slugs
// of demo.js and templates/ — none can close an attribute.
export const isSafeId = (id) => typeof id === 'string' && /^[\w-]+$/.test(id);
const isColor = (c) => c == null || (typeof c === 'string' && /^#(?:[0-9a-f]{3}){1,2}$/i.test(c));

// A machine's doc link is a web page or nothing. esc() keeps a crafted
// `docUrl` inside its href, but not its SCHEME: `javascript:` (dead under
// the CSP, yet a link) or `data:` would still be a link that looks like
// gymii's own. So the link renders through this, and the editor stores
// through it. A bare "example.org/manual" was a link relative to the app
// itself; it now means the https page it was meant as.
export function webUrl(raw) {
  const url = typeof raw === 'string' ? raw.trim() : '';
  if (!url || /^https?:\/\//i.test(url)) return url;
  // a scheme drops the link; "host:8080/…" is a port, not a scheme
  return /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(url) || url.startsWith('/') ? '' : `https://${url}`;
}
const finiteOrAbsent = (o, keys) => keys.every((k) => o[k] == null || Number.isFinite(o[k]));
const isPlaced = (o) => finiteOrAbsent(o, ['x', 'y', 'w', 'h', 'rot']);
// `level` is a cardio set's resistance step (a rower's 1–10) — unit-less,
// so setUnit never touches it; absent means none, never 0 or null.
const SET_NUMBERS = ['reps', 'weight', 'distance', 'seconds', 'level'];

// A present numeric field becomes a finite number — a stringified one from
// an old export survives — or is dropped; every consumer guards absence.
// Only numbers and numeric strings count: Number('') or Number(true) would
// invent a 0 or a 1.
// A text field that is not a string is repaired away, not refused — a
// grip is a label, and the record around it is still worth keeping.
function stringOrDrop(o, key) {
  if (o[key] == null || typeof o[key] === 'string') return o;
  const { [key]: _, ...rest } = o;
  return rest;
}

// The type flags are true or absent; anything else from a file or a peer
// is no flag at all.
function flagOrDrop(o, key) {
  if (o[key] === undefined || o[key] === true) return o;
  const { [key]: _, ...rest } = o;
  return rest;
}

export function numFields(o, keys) {
  const out = { ...o };
  keys.forEach((k) => {
    const v = out[k];
    if (v == null) return;
    const n = typeof v === 'number' || (typeof v === 'string' && v.trim()) ? Number(v) : NaN;
    if (Number.isFinite(n)) out[k] = n;
    else delete out[k];
  });
  return out;
}

// `exerciseSets` must be a plain object of finite numbers — refused like a
// bad `grips`, since a view reads its keys and values straight into markup
const isNumberMap = (o) => o === undefined || (!!o && typeof o === 'object' && !Array.isArray(o)
  && Object.values(o).every((v) => Number.isFinite(v)));
// `muscles` and `settingsFields` are checked only when they ARE arrays: a
// missing or non-array one is healed by getLayout, but a number inside the
// list reached layoutMuscles' localeCompare and blanked Train and History.
const stringsIfArray = (a) => !Array.isArray(a) || a.every((x) => typeof x === 'string');
const isValidMachine = (m) => !!m && isSafeId(m.id) && Number.isFinite(m.num)
  && isPlaced(m) && finiteOrAbsent(m, ['restSeconds', 'targetSets']) && isColor(m.color)
  && isNumberMap(m.exerciseSets)
  && stringsIfArray(m.muscles) && stringsIfArray(m.settingsFields)
  && (m.exercises === undefined
    || (Array.isArray(m.exercises) && m.exercises.every((x) => typeof x === 'string')))
  && (m.grips === undefined
    || (Array.isArray(m.grips) && m.grips.every((x) => typeof x === 'string')))
  && (m.secondaryMuscles === undefined
    || (Array.isArray(m.secondaryMuscles) && m.secondaryMuscles.every((x) => typeof x === 'string')))
  && (m.assisted === undefined || typeof m.assisted === 'boolean')
  && (m.assistGoal === undefined || ASSIST_GOALS.includes(m.assistGoal));
// A shape without a `kind` reads as a MACHINE in the editor (that is how it
// tells the two lists apart) and crashed its card on the first tap.
const SHAPE_KINDS = ['rect', 'line', 'fixture'];
const isValidShape = (s) => !!s && isSafeId(s.id) && isPlaced(s) && isColor(s.color)
  && SHAPE_KINDS.includes(s.kind);
// The floor is bounded: the map draws one grid line per 5 units, so a
// crafted `grid.w` of 1e8 froze the Gym screen for good. The editor itself
// stops at 200; the cap is generous on purpose.
const MAX_GRID = 1000;
const isGridSide = (n) => Number.isFinite(n) && n > 0 && n <= MAX_GRID;
const hasValidFrame = (layout) => !!layout.grid
  && isGridSide(layout.grid.w) && isGridSide(layout.grid.h)
  && (layout.outline === undefined || (Array.isArray(layout.outline) && layout.outline.length >= 3
    && layout.outline.every((p) => Number.isFinite(p?.x) && Number.isFinite(p?.y))));

function isValidLayout(layout) {
  return !!layout && typeof layout === 'object' && hasValidFrame(layout)
    && Array.isArray(layout.shapes) && Array.isArray(layout.machines)
    && layout.machines.every(isValidMachine) && layout.shapes.every(isValidShape);
}

// A synced layout is taken record by record instead: one bad machine from
// a peer must not stall the gym's whole sync. Bad machines and shapes are
// dropped; a bad frame (grid, outline) is replaced by `local`'s, or by a
// fresh layout's on a device that has none yet. Dropping the frame instead
// would leave a gridless layout that is never written — and the next push
// would empty the server's copy of every good machine with it.
// A file flagging a machine bodyweight AND assisted (the editor never
// does) keeps what every screen already shows it as: bodyweight (entryKind).
function healKind(m) {
  if (!(m.bodyweight && m.assisted)) return m;
  const healed = { ...m };
  delete healed.assisted;
  return healed;
}
// A file or a peer may leave a machine's label out (isValidMachine does not
// ask for one), or send one that is no text: every list printed
// "undefined". It gets the name the editor gives a machine whose label was
// emptied.
const healLabel = (m) => (typeof m.label === 'string' ? m : { ...m, label: `Machine ${m.num}` });
const healKinds = (layout) => ({ ...layout, machines: layout.machines.map(healKind).map(healLabel) });

export function cleanLayout(layout, local = null) {
  if (!layout || typeof layout !== 'object') return null;
  const out = {
    ...layout,
    machines: (Array.isArray(layout.machines) ? layout.machines : [])
      .filter(isValidMachine).map(healKind).map(healLabel),
    shapes: (Array.isArray(layout.shapes) ? layout.shapes : []).filter(isValidShape),
  };
  if (!hasValidFrame(out)) {
    const frame = local?.grid && hasValidFrame(local) ? local : newLayout();
    out.grid = { ...frame.grid };
    if (frame.outline) out.outline = frame.outline.map((p) => ({ x: p.x, y: p.y }));
    else delete out.outline;
  }
  return out;
}

// A workout or plan whose ids fail is not a record: null. Its numbers are
// repaired (numFields), never a reason to refuse it.
// A workout without a finite `startedAt` is no record either: the list is
// sorted by it (saveWorkouts) and every date on screen is made of it. The
// other moments (`finishedAt`, the `updatedAt` stamp, a set's `at`, its
// `rir`) are repaired like any number; the text fields the views sort and
// compare (name, locker, an entry's label/exercise/grip) are strings or
// dropped — a number there crashed History's localeCompare.
const stringsOrDrop = (o, keys) => keys.reduce(stringOrDrop, o);
const isMoment = (v) => Number.isFinite(v) && Math.abs(v) <= 8.64e15; // what a Date can hold
export function cleanWorkout(w) {
  if (!w || !isSafeId(w.id) || !Array.isArray(w.entries)) return null;
  const out = numFields(w, ['startedAt', 'finishedAt', 'updatedAt']);
  // …and a finite number is not yet a moment: 1e300 is no date ("Invalid
  // Date" on every screen, NaN in every sort key made of a day)
  if (!isMoment(out.startedAt)) return null;
  if (!isMoment(out.finishedAt)) delete out.finishedAt;
  const entries = w.entries.map((e) => (e && (e.machineId == null || isSafeId(e.machineId))
    && Array.isArray(e.sets)
    ? {
      ...flagOrDrop(stringsOrDrop(numFields(e, ['num']), ['grip', 'exercise', 'label']), 'assisted'),
      sets: e.sets.map((st) => {
        const set = numFields(st, [...SET_NUMBERS, 'at', 'rir']);
        if (!isMoment(set.at)) delete set.at;
        return set;
      }),
    }
    : null));
  if (entries.includes(null)) return null;
  // the route is optional: one that is not a list of objects is dropped, the
  // workout kept — `visits: 5` blanked History and the Train hub (stats.js)
  const { visits, ...rest } = stringsOrDrop(out, ['name', 'locker']);
  const route = Array.isArray(visits) && visits.every((v) => v && typeof v === 'object');
  return { ...rest, ...(route ? { visits } : {}), entries };
}

export function cleanPlan(p) {
  if (!p || !isSafeId(p.id) || !Array.isArray(p.items)
    || !p.items.every((it) => it && typeof it === 'object'
      && (it.machineId == null || isSafeId(it.machineId)))
    || typeof p.name !== 'string') return null;
  // weekdays as plantext.js's planFromImport keeps them: whole 0–6, once
  // each — a string here was a crash of the Train hub (`p.days.map`)
  const { days, ...rest } = p;
  return {
    ...rest,
    ...(Array.isArray(days)
      ? { days: [...new Set(days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))] } : {}),
    // an item is a machine or a name (the plan-item invariant): a numeric
    // name crashed the workout start, an item with neither rendered
    // "undefined" in the builder
    items: p.items.map((it) => ({
      ...stringsOrDrop(numFields(it, ['num']), ['grip', 'name', 'exercise']),
      ...(it.target ? { target: numFields(it.target, ['sets', ...SET_NUMBERS]) } : {}),
    })).filter((it) => it.machineId != null || !!it.name),
  };
}

// Settings keep what they can: a field that fails is dropped. A backup
// import then keeps the device's own value; in sync an absent user field
// is a reset (merge.js mergeSettings), so the default stands in.
export function cleanSettings(settings) {
  const out = numFields(settings && typeof settings === 'object' ? settings : {},
    ['restSeconds', 'weightStep', 'defaultSets']);
  if (out.unit !== undefined && out.unit !== 'kg' && out.unit !== 'lbs') delete out.unit;
  if (out.aiPrompt !== undefined && typeof out.aiPrompt !== 'string') delete out.aiPrompt;
  // the bounds Settings' own steppers hold — a zero or negative step from a
  // file went straight into every weight stepper's data-step
  if (out.weightStep !== undefined && !(out.weightStep > 0)) delete out.weightStep;
  if (out.restSeconds !== undefined && !(out.restSeconds >= 0)) delete out.restSeconds;
  if (out.defaultSets !== undefined && !(out.defaultSets >= 1)) delete out.defaultSets;
  return out;
}

// Returns the imported kind ('gym-template' | 'backup' | 'workout-plan'),
// throws on bad input. `data.gym` is the frozen wire name for the layout.
export function importData(data) {
  if (!data || data.app !== 'gymii') throw new Error('Not a gymii file');
  if (data.kind === 'gym-template') {
    if (!isValidLayout(data.gym)) throw new Error('Invalid gym template');
    // A template REPLACES the layout — an edit like any other, so it goes
    // through saveLayout's diff: fresh stamps for what it brings, tombstones
    // for the machines and shapes it drops, a change notification. Restored
    // verbatim it was invisible to sync: the next merge resurrected the old
    // machines and the remote's older structure won. A copy, because
    // saveLayout stamps the object it is handed.
    saveLayout(healKinds(JSON.parse(JSON.stringify(data.gym))));
    return 'gym-template';
  }
  if (data.kind === 'backup') {
    // gym may be null: a gym that never opened the editor has no layout,
    // and its backup must still round-trip (workouts/plans only)
    // a workout that fails refuses the whole file (nothing is restored); a
    // plan that fails is dropped, as plans always were (§ untrusted input)
    const workouts = Array.isArray(data.workouts) ? data.workouts.map(cleanWorkout) : null;
    if ((data.gym != null && !isValidLayout(data.gym)) || !workouts || workouts.includes(null)) {
      throw new Error('Invalid backup');
    }
    const plans = Array.isArray(data.plans) ? data.plans.map(cleanPlan).filter(Boolean) : null;
    // The unit is global, the data per gym: adopting the file's unit would
    // relabel every OTHER gym's stored weights without converting them. So
    // the device keeps its unit and the file's records (and weight step)
    // are converted into it — the same field-walk setUnit uses. A file
    // without a valid unit is taken as already speaking the device's.
    const current = getSettings();
    const { unit: fileUnit, ...fileSettings } = cleanSettings(data.settings);
    if (fileUnit && fileUnit !== current.unit) {
      convertRecords({ workouts, plans: plans ?? [] }, current.unit);
      if (fileSettings.weightStep != null) {
        fileSettings.weightStep = convertWeightStep(fileSettings.weightStep, current.unit);
      }
    }
    if (data.gym != null) restoreLayout(healKinds(data.gym));
    saveWorkouts(workouts);
    if (plans) savePlans(plans);
    saveSettings({ ...current, ...fileSettings });
    // Tombstones MERGE (max `at` per id), unlike every other part: the
    // local ones may not be pushed yet, and dropping one would bring an
    // offline-deleted record back on the next sync. A v1 file carries none.
    saveTombstones(mergeTombstones(getTombstones(), data.tombstones));
    return 'backup';
  }
  if (data.kind === 'workout-plan') {
    savePlan(planFromImport(data).plan);
    return 'workout-plan';
  }
  throw new Error('Unrecognized file kind');
}

// How much of the ~5 MB localStorage budget gymii itself occupies, in
// UTF-16 code units — the unit browsers actually charge for. Counted over
// EVERY gym, not just the active one, because the quota is per origin and
// an old gym's history weighs exactly as much as today's — and over the
// global keys too, the queued blob deletes included.
//
// navigator.storage.estimate() cannot answer this: it reports IndexedDB and
// the Cache API, and Web Storage is not in the number at all.
export function storedBytes() {
  const gyms = read(KEYS.gyms, null);
  const keys = [
    KEYS.gyms, KEYS.settings, PENDING_DELETES_KEY,
    ...(gyms?.list ?? []).flatMap((g) => GYM_PARTS.map((part) => scopedKey(g.id, part))),
  ];
  return keys.reduce((sum, key) => {
    const raw = localStorage.getItem(key);
    return raw == null ? sum : sum + key.length + raw.length;
  }, 0);
}

// Full factory reset: every gym's data, the registry, settings, and the
// queued blob deletes (they hold server tokens — nothing of an install may
// outlive its reset).
export function clearAll() {
  const gyms = read(KEYS.gyms, null);
  // …and a gym a refused pre-profile migration left half-moved
  [...(gyms?.list ?? []), { id: migratingId() }].forEach((g) => g.id && GYM_PARTS
    .forEach((part) => localStorage.removeItem(scopedKey(g.id, part))));
  // the pre-profile top-level keys keep their historical names — 'gymii.gym'
  // held what is now the layout, and does NOT follow the gym→layout rename
  [KEYS.gyms, 'gymii.profiles', KEYS.settings, PENDING_DELETES_KEY, MIGRATING_KEY,
    'gymii.gym', 'gymii.workouts', 'gymii.active']
    .forEach((k) => localStorage.removeItem(k));
  // …and every quarantined copy: they hold the same history and settings
  // the reset promises to take, whichever gym (or registry) they came from
  const copies = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const k = localStorage.key(i) ?? '';
    if (COPY_KEY.test(k)) copies.push(k);
  }
  copies.forEach((k) => localStorage.removeItem(k));
  corruptNotice = null; // nothing of the install is left to announce
  announceWriteError(null);
}
