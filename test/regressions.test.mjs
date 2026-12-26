// Regression pins of the 2026-12-09 bug hunt — one block per bug, each on
// a storage of its own (useStore), so no block inherits another's gym.
// Everything here failed before its fix; the comment on a block names the
// symptom. Run alone: node test/regressions.test.mjs
import { mem, useStore, failWritesAfter } from './helpers/localstorage.mjs';
import assert from 'node:assert/strict';

globalThis.window = { addEventListener() {} };
const at = (name) => new URL(`../app/js/${name}`, import.meta.url).href;
const store = await import(at('store.js'));
const sync = await import(at('sync.js'));
const merge = await import(at('merge.js'));
const plantext = await import(at('plantext.js'));
const weekday = await import(at('weekday.js'));
const stats = await import(at('stats.js'));
const train = await import(at('train.js'));
const { renderPlanBuilder } = await import(at('plan.js'));
const { renderSettings } = await import(at('settings.js'));
const { renderHistory } = await import(at('history.js'));

const fresh = () => useStore(new Map());
const machine = (id, num, label, extra = {}) => ({
  id, num, label, x: num * 5, y: 0, w: 4, h: 3, settingsFields: [], muscles: [], ...extra,
});
const template = (patch) => {
  const gym = store.newLayout('T');
  patch(gym);
  return { app: 'gymii', kind: 'gym-template', gym };
};

// A fake sync server (plain mode), as sync.test.mjs's: GET/PUT/DELETE with
// revisions; `hook` runs inside a request, i.e. while the client awaits.
function server() {
  const s = { blob: null, revision: 0, log: [], hook: null };
  const res = (status, body, rev) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (n) => (n.toLowerCase() === 'etag' && rev != null ? `"${rev}"` : null) },
    json: async () => JSON.parse(JSON.stringify(body)),
  });
  globalThis.fetch = async (url, o = {}) => {
    const m = o.method ?? 'GET';
    s.log.push(`${m} ${url}`);
    if (s.hook) await s.hook(m, url);
    if (m === 'DELETE') return res(204);
    if (m === 'GET') {
      if (!s.blob) return res(404);
      if (o.headers['If-None-Match'] === `"${s.revision}"`) return res(304);
      return res(200, s.blob, s.revision);
    }
    if (o.headers['If-Match'] !== `"${s.revision}"`) return res(409, null, s.revision);
    s.blob = JSON.parse(o.body);
    s.revision += 1;
    return res(200, {}, s.revision);
  };
  return s;
}
const plainSync = (gid) => store.saveSyncConfig(gid, {
  v: 1, server: 'http://sync.test', token: 't', remoteId: gid, plain: true, rev: 0, lastSyncAt: null, lastError: null,
});

// ---------------------------------------------------------------- store.js

// deleteGym: a refused queue write left the gym's data and sync key behind
{
  fresh();
  const g1 = store.getGyms().activeId;
  const g2 = store.createGym('Second');
  store.saveWorkouts([{ id: 'w1', startedAt: 1, entries: [] }]);
  plainSync(g2);
  store.saveSyncKey(g2, { v: 1, pass: 'secret', salt: null });
  store.setActiveGym(g1);
  failWritesAfter(1); // the registry write passes, the delete queue's is refused
  assert.throws(() => store.deleteGym(g2), /quota/i, 'the refused write still rethrows');
  failWritesAfter(Infinity);
  assert.deepEqual([...mem.keys()].filter((k) => k.includes(g2)), [],
    'nothing of the deleted gym is left under keys no screen lists');
}

// migrateProfileEra: a stale profile-era tab's registry replaced the live one
{
  const m = fresh();
  store.getGyms();
  store.createGym('Second');
  const live = m.get('gymii.gyms');
  m.set('gymii.profiles', JSON.stringify({ v: 1, list: [{ id: 'old', name: 'My gym' }], activeId: 'old' }));
  assert.deepEqual(store.getGyms().list.map((g) => g.name), JSON.parse(live).list.map((g) => g.name),
    'the live registry stands');
  assert.equal(m.has('gymii.profiles'), false, 'and the stale key is dropped');
}

// templates: values that passed validation and then blanked a tab for good
{
  fresh();
  store.getGyms();
  const refused = (patch, why) => assert.throws(() => store.importData(template(patch)),
    /Invalid gym template/, why);
  refused((g) => g.machines.push(machine('m1', 1, 'Row', { muscles: [1, 2] })),
    'a number in `muscles` (layoutMuscles → localeCompare)');
  refused((g) => g.machines.push(machine('m1', 1, 'Row', { settingsFields: [{}] })),
    'an object in `settingsFields`');
  refused((g) => g.shapes.push({ id: 's1', x: 1, y: 1, w: 2, h: 2 }),
    'a shape without a kind (the editor reads it as a machine)');
  refused((g) => { g.grid.w = 1e8; }, 'a floor of 1e8 (one grid line per 5 units)');
  refused((g) => { g.grid.h = 0; }, 'a floor of 0');
  // …while a non-array `muscles` is still healed, as before
  assert.equal(store.importData(template((g) => g.machines.push(machine('m1', 1, 'Row', { muscles: 'Back' })))),
    'gym-template');
  assert.deepEqual(store.getLayout().machines[0].muscles, []);
}

// backups: junk that imported fine and crashed a later consumer
{
  fresh();
  store.getGyms();
  const before = store.getSettings();
  store.importData({
    app: 'gymii',
    kind: 'backup',
    gym: null,
    workouts: [{ id: 'w1', startedAt: 5, visits: 5, entries: [] },
      { id: 'w2', startedAt: 6, visits: [{ machineId: 'm1', in: 6, out: 7 }], entries: [] }],
    plans: [
      { id: 'p1', name: 'Mixed', items: [{ name: 5 }, {}, { name: 'Leg press', exercise: 7 }] },
      { id: 'p2', items: [{ name: 'Row' }] }, // no name: every list would print "undefined"
    ],
    settings: { weightStep: -5, restSeconds: -30, defaultSets: 0, aiPrompt: 42 },
  });
  const [w1, w2] = ['w1', 'w2'].map((id) => store.getWorkouts().find((w) => w.id === id));
  assert.equal('visits' in w1, false, 'a `visits` that is no list is dropped, the workout kept');
  assert.equal(w2.visits.length, 1, 'a real route survives');
  assert.deepEqual(store.getPlans().map((p) => p.id), ['p1'], 'a plan without a name is no plan');
  assert.deepEqual(store.getPlans()[0].items, [{ name: 'Leg press' }],
    'an item is a machine or a NAME; a non-string exercise is repaired away');
  const after = store.getSettings();
  ['weightStep', 'restSeconds', 'defaultSets', 'aiPrompt'].forEach((k) => assert.equal(after[k], before[k],
    `${k}: a value outside Settings' own bounds keeps the device's`));
}

// ----------------------------------------------------------- sync + merge

// a gym deleted while its sync awaits the server: its blob went into the
// gym that happened to be active, and the union was pushed back
{
  fresh();
  const g1 = store.getGyms().activeId;
  store.saveLayout(store.newLayout('One'));
  store.saveWorkouts([{ id: 'w-g1', startedAt: 1, updatedAt: 1, entries: [] }]);
  const g2 = store.createGym('Two');
  store.saveLayout(store.newLayout('Two'));
  store.saveWorkouts([{ id: 'w-g2', startedAt: 2, updatedAt: 2, entries: [] }]);
  store.setActiveGym(g1);
  const s = server();
  plainSync(g1);
  assert.equal((await sync.syncNow(g1)).status, 'synced');
  s.blob.plain.workouts.push({ id: 'w-remote', startedAt: 3, updatedAt: 3, entries: [] });
  s.revision += 1;
  s.hook = async (m) => {
    if (m !== 'GET') return;
    s.hook = null;
    store.deleteGym(g1);
  };
  const puts = s.log.filter((l) => l.startsWith('PUT')).length;
  const r = await sync.syncNow(g1);
  assert.equal(r.status, 'error', 'the run ends as an error, not as "synced"');
  assert.equal(store.getGyms().activeId, g2);
  assert.deepEqual(store.getWorkouts().map((w) => w.id), ['w-g2'], 'the other gym is untouched');
  assert.equal(s.log.filter((l) => l.startsWith('PUT')).length, puts, 'and nothing was pushed');
  await sync.ambientSettled();
}

// a peer's blob with junk tombstones / collections stalled every sync
{
  fresh();
  const g1 = store.getGyms().activeId;
  store.saveLayout(store.newLayout('One'));
  store.saveWorkouts([{ id: 'w1', startedAt: 1, entries: [] }]); // unstamped, as old data is
  const s = server();
  plainSync(g1);
  assert.equal((await sync.syncNow(g1)).status, 'synced');
  Object.assign(s.blob.plain, {
    workouts: {},
    plans: 'none',
    tombstones: { workouts: [null, { id: 'w1' }, { id: '"><img>', at: 9 }], plans: 5 },
    gymEntry: { id: g1, name: { a: 1 }, updatedAt: Date.now() + 1e6 },
  });
  s.revision += 1;
  assert.equal((await sync.syncNow(g1)).status, 'synced', 'one bad record never stalls the sync');
  assert.deepEqual(store.getWorkouts().map((w) => w.id), ['w1'],
    'a tombstone without a moment deletes nothing');
  assert.deepEqual(store.getTombstones().workouts, [], 'and no junk tombstone is stored');
  assert.equal(typeof store.getGyms().list[0].name, 'string', 'a gym name stays text');
  await sync.ambientSettled();
}

// the delete queue was written back from a snapshot taken before the requests
{
  fresh();
  const g1 = store.getGyms().activeId;
  const g2 = store.createGym('Two');
  const g3 = store.createGym('Three');
  store.setActiveGym(g1);
  const s = server();
  [g2, g3].forEach(plainSync);
  store.deleteGym(g2);
  s.hook = async (m) => {
    if (m !== 'DELETE') return;
    s.hook = null;
    store.deleteGym(g3); // queued while g2's DELETE is out
  };
  await sync.ambientOnline();
  await sync.ambientSettled();
  assert.deepEqual(store.getPendingDeletes().map((e) => e.remoteId), [g3],
    'the delete queued mid-flush is still queued');
  await sync.ambientOnline();
  await sync.ambientSettled();
  assert.equal(s.log.filter((l) => l.startsWith('DELETE') && l.endsWith(g3)).length, 1,
    'and reaches the server on the next flush');
}

// mergeLayout: two unstamped sides — the EMPTY local one won the tie
{
  const remote = { ...store.newLayout('Theirs'), machines: [machine('m1', 1, 'Row')] };
  delete remote.updatedAt;
  const { merged, changed } = merge.mergeLayout({ machines: [], shapes: [] }, remote);
  assert.ok(merged.grid && changed, 'a side without a grid takes the other side\'s frame');
  // a real local layout still wins its tie
  const local = store.newLayout('Mine');
  delete local.updatedAt;
  assert.equal(merge.mergeLayout(local, remote).merged.name, 'Mine');
}

// ------------------------------------------------- plantext.js, weekday.js

{
  fresh();
  const layout = store.newLayout('G');
  layout.machines.push(machine('lp', 14, 'Leg press'), machine('tm', 4, 'Treadmill', { cardio: true }),
    machine('big', 1000, 'Calf raise'), machine('c100', 100, 'Crunch'));
  store.saveLayout(layout);
  const s = store.getSettings();
  const line = (text) => plantext.parsePlanLine(text, s);

  // a name ending in "x" lost the letter
  assert.equal(line('Smith Max 3x10 80').name, 'Smith Max');
  assert.equal(line('Box 3x10').name, 'Box');
  assert.equal(line('Multiplex 20min').name, 'Multiplex');
  assert.equal(line('Leg press x 3x10').name, 'Leg press', 'an "x" of its own is still a separator');
  // "#1000" bound to #100
  assert.equal(line('#1000 Calf raise 3x10').num, 1000);
  assert.equal(line('7. Leg press 3x10').num, 7, 'the dotted form is unchanged');

  // the Text view printed "750s" and read it back as no time at all
  const items = [{ machineId: 'tm', exercise: null, target: { distance: 2000, seconds: 750 } },
    { machineId: 'tm', exercise: null, target: { distance: 0, seconds: 90 } }];
  const back = plantext.planItemsFrom(plantext.parsePlanText(plantext.planToText(items, layout, s), s), layout);
  assert.deepEqual(back.map((it) => it.target.seconds), [750, 90], 'odd seconds survive List → Text → List');
  assert.equal(back[0].target.distance, 2000);

  // a plan file whose items all fall away
  assert.throws(() => plantext.planFromImport({ name: 'Ghost', items: [{}] }), /no items/);

  // back-logging: the set takes the MACHINE's shape
  const past = (text) => plantext.workoutFromText(text, 1000, s).workout.entries;
  for (const text of ['#4 Treadmill', '#4 Treadmill 3x10']) {
    const [e] = past(text);
    assert.deepEqual([e.cardio, Object.keys(e.sets[0]).sort()], [true, ['distance', 'seconds']], text);
  }
  // two lines of one series are one entry (stats.js reads the first only)
  const twice = past('#14 Leg press 3x10 80\n#14 Leg press 1x5 100');
  assert.equal(twice.length, 1);
  assert.deepEqual(twice[0].sets.map((st) => st.weight), [80, 80, 80, 100]);
  assert.equal(stats.machineSeries([{ id: 'w', startedAt: 1000, entries: twice }], 'lp', null, null)[0].top.weight, 100,
    'so the heavier line reaches the chart');
  // a typo is not a hundred million sets
  assert.ok(past('#14 Leg press 100000000x10')[0].sets.length <= 50);
}

// weekday.js: where a DST change skips 00:00, the due day began at 01:00
{
  const tz = process.env.TZ;
  process.env.TZ = 'America/Santiago'; // 2026-09-06 has no 00:00 there
  const now = new Date(2026, 8, 6, 12).getTime();
  const due = weekday.planDueDay({ days: [6] }, now); // Saturday the 5th
  const next = weekday.planNextDay({ days: [1] }, now); // Monday the 7th
  assert.deepEqual([due.getDate(), due.getHours(), next.getDate(), next.getHours()], [5, 0, 7, 0],
    'due and next days start at their own midnight');
  if (tz === undefined) delete process.env.TZ;
  else process.env.TZ = tz;
}

// ------------------------------------------------------- stats.js, train.js

// assistGoal: reps "went up" from a set logged without any
{
  const pt = (reps) => ({ kind: 'assisted', top: { weight: 30, reps } });
  assert.notEqual(stats.assistGoal({}, [pt(0), pt(0), pt(6)]).basis, 'trend',
    'unknown → 6 is no rep trend');
  assert.equal(stats.assistGoal({}, [pt(5), pt(6)]).basis, 'trend', 'a real one still is');
}

// nextSetDefaults: the half a cardio plan line did not name was prefilled 0
{
  const kg = { unit: 'kg' };
  const last = { sets: [{ distance: 2500, seconds: 700 }] };
  assert.deepEqual(train.nextSetDefaults({ sets: [] }, last, 'cardio', kg, { distance: 0, seconds: 1200 }),
    { distance: 2500, seconds: 1200 }, '"Treadmill 20min": the distance comes from last time');
  assert.deepEqual(train.nextSetDefaults({ sets: [] }, null, 'cardio', kg, { distance: 2000, seconds: 0 }),
    { distance: 2000, seconds: 600 }, '"Treadmill 2km": the time falls back to the base');
}

// ------------------------------------------------------ views (stub DOM)

const stubEl = () => {
  const kids = new Map();
  return {
    innerHTML: '', value: '', textContent: '', disabled: false, hidden: false, dataset: {}, style: {}, listeners: {},
    addEventListener(t, f) { this.listeners[t] = f; },
    querySelector(sel) {
      if (!kids.has(sel)) kids.set(sel, stubEl());
      return kids.get(sel);
    },
    querySelectorAll: () => [],
    setAttribute() {},
    getBoundingClientRect: () => ({ width: 358 }),
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  };
};
const strip = (html) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

// train.js: a strength target on a slot whose machine is cardio made a
// treadmill bout "set 1/3"; a target without a weight read "@ undefined kg"
{
  fresh();
  const g = store.newLayout('G');
  g.machines.push(machine('tm', 5, 'Treadmill', { cardio: true }), machine('m1', 1, 'Chest press'));
  store.saveLayout(g);
  const root = stubEl();
  const show = (plan, current) => {
    store.saveActive({
      v: 2, id: 'w', startedAt: Date.now(), plan, currentMachineId: current, currentExercise: null, entries: [],
    });
    train.renderTrain(root);
    return strip(root.innerHTML);
  };
  const cardio = show([{ machineId: 'tm', exercise: null, target: { sets: 3, reps: 10, weight: 50 } }], 'tm');
  assert.ok(!/1\/3|Goal: 3 sets/.test(cardio), cardio.slice(0, 300));
  const bare = show([{ machineId: 'm1', exercise: null, target: { sets: 3, reps: 10 } }], 'm1');
  assert.ok(!bare.includes('undefined'), bare.slice(0, 300));
  store.saveActive(null);
}

// plan.js: the open Assign prompt followed the INDEX across a reorder and
// rebound the neighbour; a machine retyped since showed "undefined" targets
{
  fresh();
  const g = store.newLayout('G');
  g.machines.push(machine('a1', 1, 'Chest press'), machine('tm', 4, 'Treadmill', { cardio: true }));
  store.saveLayout(g);
  const root = stubEl();
  const tap = (cls, i) => root.querySelector('#plan-items').listeners.click({
    target: { closest: () => ({ classList: { contains: (c) => c === cls }, dataset: { i: String(i) } }) },
  });
  const opts = {
    seed: [{ machineId: 'a1', exercise: null, target: { sets: 3, reps: 10, weight: 50 } },
      { machineId: null, name: 'Leg press', exercise: null, target: { sets: 3, reps: 10, weight: 80 } },
      { machineId: 'tm', exercise: null, target: { sets: 3, reps: 10, weight: 50 } }],
  };
  renderPlanBuilder(root, opts, () => {});
  assert.ok(!root.innerHTML.includes('value="undefined"'), 'a retyped machine gets a target of its shape');
  tap('it-bind', 1); // Assign… on "Leg press"
  tap('it-up', 1); // …which moves up to index 0
  const rows = root.innerHTML.split('<div class="plan-item').slice(1);
  assert.equal(rows.findIndex((r) => r.includes('bind-num')), rows.findIndex((r) => r.includes('Leg press')),
    'the prompt stays under the item it was opened on');
}

// history.js: every back-logged workout claimed "1 min"
{
  fresh();
  const g = store.newLayout('G');
  g.machines.push(machine('m1', 1, 'Chest press'));
  store.saveLayout(g);
  const e = store.newEntry(g.machines[0], null, [{ reps: 10, weight: 50 }]);
  const day = new Date(2026, 10, 2, 18).getTime();
  store.saveWorkouts([{ id: 'past', startedAt: day, entries: [e] },
    { id: 'live', startedAt: day + 864e5, finishedAt: day + 864e5 + 42 * 60000, entries: [e] }]);
  const root = stubEl();
  renderHistory(root, { entry: true });
  root.querySelector('#open-workouts').listeners.click(); // the Workouts screen
  const text = strip(root.querySelector('#workout-list').innerHTML);
  assert.ok(text.includes('42 min'), `a measured duration is shown: ${text.slice(0, 200)}`);
  assert.ok(!/\b1 min/.test(text), 'an unmeasured one is not invented');
}

// settings.js: a sync answer landing after the user left the tab painted
// Settings over whatever #view showed by then
{
  fresh();
  store.getGyms();
  const s = server();
  globalThis.location = { hash: '#settings' };
  const root = stubEl();
  renderSettings(root);
  root.querySelector('#sync-server').value = 'http://sync.test';
  root.querySelector('#sync-token').value = 'tok';
  await root.querySelector('#sync-enable').listeners.click();
  assert.ok(root.innerHTML.includes('id="sync-now"'), 'sync is on');
  let release;
  s.hook = () => new Promise((r) => { release = r; });
  const pending = root.querySelector('#sync-now').listeners.click();
  await new Promise((r) => { setTimeout(r, 0); });
  // the server stalls; the user taps Train: app.js route() replaces #view
  globalThis.location.hash = '#train';
  root.innerHTML = '<h1>TRAIN</h1>';
  s.hook = null;
  release();
  await pending;
  assert.equal(root.innerHTML, '<h1>TRAIN</h1>', 'the late answer leaves the other tab alone');
  // …and still on Settings, the card refreshes as before
  globalThis.location.hash = '#settings';
  renderSettings(root);
  await root.querySelector('#sync-now').listeners.click();
  assert.ok(root.innerHTML.includes('<h1>Settings</h1>'));
  delete globalThis.location;
  await sync.ambientSettled();
}

// ------------------------------------------- follow-up: the left-over items

// mergeLayout: two devices each added "#14" offline — two machines shared
// the number for good, and a number finds only the first of them
{
  const a = { ...store.newLayout('G'), machines: [machine('m1', 13, 'Row', { updatedAt: 1 }), machine('aaa', 14, 'Dip', { updatedAt: 50 })] };
  const b = { ...a, machines: [machine('m1', 13, 'Row', { updatedAt: 1 }), machine('bbb', 14, 'Curl', { updatedAt: 40 })] };
  const onA = merge.mergeLayout(a, b);
  const onB = merge.mergeLayout(b, a);
  const nums = (r) => Object.fromEntries(r.merged.machines.map((m) => [m.id, m.num]));
  assert.deepEqual(nums(onA), { m1: 13, aaa: 14, bbb: 15 }, 'the twin moves past the highest number, nothing is fused');
  assert.deepEqual(nums(onB), nums(onA), 'either device reaches the same numbers');
  assert.ok(onA.changed && onB.changed);
  const moved = onB.merged.machines.find((m) => m.id === 'bbb');
  assert.deepEqual([moved.label, moved.updatedAt], ['Curl', 41], 'the machine is kept, one stamp newer');
  assert.deepEqual(onA.merged.machines.find((m) => m.id === 'bbb'), moved, 'the same record on both');
  // the device that still holds the stale #14 takes the renumbered copy…
  const settled = merge.mergeLayout(b, onA.merged);
  assert.deepEqual(nums(settled), nums(onA));
  // …and a merge of the settled state moves nothing again
  const again = merge.mergeLayout(onA.merged, onB.merged);
  assert.equal(again.changed, false, 'converged: no ping-pong');
  assert.equal(b.machines[1].num, 14, 'the input is never mutated');
}

// ensureGyms: a write refused part-way through the pre-profile migration —
// the next start minted another gym id, and whatever had moved already
// (the layout, or all of it) stayed under a gym no registry listed
for (let n = 0; n <= 4; n += 1) {
  const m = fresh();
  m.set('gymii.gym', JSON.stringify(store.newLayout('Legacy gym')));
  m.set('gymii.workouts', JSON.stringify([{ id: 'lw', startedAt: 1, finishedAt: 2, entries: [] }]));
  m.set('gymii.active', JSON.stringify({ id: 'la', startedAt: 3, entries: [], plan: [] }));
  failWritesAfter(n); // the marker, three parts, the registry: five writes
  assert.throws(() => store.getGyms(), /quota/i, `write ${n + 1} is refused`);
  failWritesAfter(Infinity);
  const { list, activeId } = store.getGyms();
  assert.deepEqual(list.map((g) => g.name), ['Legacy gym'], `${n}: one gym, under the layout's name`);
  assert.equal(store.getLayout()?.name, 'Legacy gym', `${n}: the layout is there`);
  assert.deepEqual(store.getWorkouts().map((w) => w.id), ['lw'], `${n}: the history too`);
  assert.equal(store.getActive()?.id, 'la', `${n}: and the running workout`);
  assert.deepEqual([...m.keys()].filter((k) => k !== 'gymii.gyms' && !k.startsWith(`gymii.${activeId}.`)), [],
    `${n}: nothing is left under a key nobody reads`);
}

// weekday.js: a weekday added mid-week — on a plan that is running — made
// that week's earlier day "missed", though it was no plan day when it passed
{
  fresh();
  store.getGyms();
  const dayMs = 86400000;
  const noon = new Date(2026, 7, 13, 12, 0, 0); // any fixed local noon
  const dow = noon.getDay();
  const realNow = Date.now;
  try {
    Date.now = () => noon.getTime() - 90 * dayMs;
    store.savePlan({ id: 'pw', name: 'Push', days: [(dow + 1) % 7], items: [{ name: 'Row' }] });
    // trained on its day last week, so the rhythm is alive
    const trained = [{ id: 'w1', startedAt: noon.getTime() - 6 * dayMs, planId: 'pw', entries: [] }];
    Date.now = () => noon.getTime();
    // today the day three days back joins the plan
    store.savePlan({ ...store.getPlans()[0], days: [(dow + 1) % 7, (dow + 4) % 7] });
    const plan = store.getPlans()[0];
    assert.equal(weekday.planDueDay(plan, noon).getDay(), (dow + 4) % 7, 'setup: the added day is the latest due day');
    assert.equal(weekday.planDayState(plan, trained, noon).state, 'clear',
      'a day that passed before it was added was never missed');
    // …and from the next cycle on it counts like any other day
    const later = new Date(noon.getTime() + 7 * dayMs);
    const kept = [...trained, { id: 'w2', startedAt: noon.getTime() + dayMs, planId: 'pw', entries: [] }];
    assert.equal(weekday.planDayState(plan, kept, later).state, 'missed', 'next week\'s is');
    // an edit that adds no day (a rename, a day removed) moves no stamp
    Date.now = () => noon.getTime() + 8 * dayMs;
    store.savePlan({ ...plan, name: 'Push A', days: [(dow + 4) % 7] });
    assert.equal(store.getPlans()[0].daysAt, noon.getTime(), 'only a gained weekday restamps');
  } finally {
    Date.now = realNow;
  }
}

// plantext.js: a pasted cardio target without a distance got 1000 — a
// thousand MILES in imperial, where stored distances are miles
{
  fresh();
  const layout = store.newLayout('G');
  layout.machines.push(machine('tm', 4, 'Treadmill', { cardio: true }));
  store.saveLayout(layout);
  const bout = () => plantext.planFromImport({ items: [{ num: 4, seconds: 600 }] }).plan.items[0].target;
  assert.deepEqual(bout(), { distance: 1000, seconds: 600 }, 'metric: 1000 m, as before');
  store.setUnit('lbs');
  assert.deepEqual(bout(), { distance: 0.5, seconds: 600 }, 'imperial: half a mile, the log screen\'s own default');
  assert.equal(store.defaultDistance(store.getSettings()), 0.5);
}

// cosmetics: a machine or an entry without a label printed "undefined", and
// a startedAt no Date can hold (1e300 is finite) printed "Invalid Date"
{
  fresh();
  store.getGyms();
  const nameless = machine('m9', 9, 'x');
  delete nameless.label;
  store.importData(template((g) => g.machines.push(nameless)));
  assert.equal(store.getLayout().machines[0].label, 'Machine 9', 'a machine without a label reads as the editor names one');
  const w = (id, startedAt, extra = {}) => ({
    id, startedAt, finishedAt: startedAt + 6e5, ...extra,
    entries: [{ machineId: 'gone', num: 3, label: 7, settings: {}, sets: [{ reps: 5, weight: 20, at: 1e300 }] }],
  });
  assert.equal(store.cleanWorkout(w('far', 1e300)), null, 'a startedAt beyond a Date is no record');
  assert.equal(store.cleanWorkout(w('far', -1e300)), null);
  const kept = store.cleanWorkout(w('ok', 8.64e15 - 6e5, { finishedAt: 1e300 }));
  assert.deepEqual(['finishedAt' in kept, 'at' in kept.entries[0].sets[0]], [false, false],
    'the other moments are dropped, the record kept');
  store.importData({ app: 'gymii', kind: 'backup', gym: null, workouts: [w('w1', Date.now() - 864e5)], plans: [] });
  const root = stubEl();
  renderHistory(root, { entry: true });
  root.querySelector('#open-workouts').listeners.click();
  const html = `${root.innerHTML}${root.querySelector('#workout-list').innerHTML}`;
  assert.ok(html.includes('Machine 3'), 'an entry without a label is named after its number');
  assert.ok(!html.includes('undefined') && !html.includes('Invalid Date'), strip(html).slice(0, 300));
}

// train.js wrote short dates through the browser's ICU, which reads "8 Sept"
// where History says "8 Sep"
{
  fresh();
  store.getGyms();
  const g = store.newLayout('G');
  g.machines.push(machine('m1', 1, 'Chest press'));
  store.saveLayout(g);
  const startedAt = new Date(2026, 8, 8, 12).getTime(); // a Tuesday
  const entries = [{ machineId: 'm1', num: 1, label: 'Chest press', settings: {}, sets: [{ reps: 10, weight: 40 }] }];
  store.savePlan({ id: 'p1', name: 'Push', items: [{ machineId: 'm1', exercise: null }] });
  store.saveWorkouts([
    { id: 'w1', startedAt: startedAt - 864e5, finishedAt: startedAt, name: 'Pull', entries },
    { id: 'w2', startedAt, finishedAt: startedAt + 6e5, planId: 'p1', name: 'Push', entries },
  ]);
  const root = stubEl();
  const seen = () => [root.innerHTML, root.querySelector('#plan-list').innerHTML].join(' ');
  for (const [go, expected] of [[train.goToHub, ['Tue 8 Sep']], [train.goToPlans, ['last: 8 Sep']],
    [train.goToStart, ['last: 8 Sep']]]) {
    go();
    train.renderTrain(root);
    const html = seen();
    expected.forEach((label) => assert.ok(html.includes(label), `"${label}" on Train: ${strip(html).slice(0, 300)}`));
    assert.ok(!html.includes('Sept'), strip(html).slice(0, 300));
  }
}

console.log('regressions: all assertions passed');
