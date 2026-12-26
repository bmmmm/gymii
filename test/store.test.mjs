// Logic-level test for gymii's store: workout finishing, last-entry
// lookup, and the export -> clear -> import roundtrip.
// Run with: node test/store.test.mjs
import { mem, failWritesAfter, limitBytes } from './helpers/localstorage.mjs'; // FIRST: installs the stub
import { strict as assert } from 'node:assert';

const store = await import(new URL('../app/js/store.js', import.meta.url).href);
const geometry = await import(new URL('../app/js/geometry.js', import.meta.url).href);

// build a layout
const layout = store.newLayout('Test layout');
layout.machines.push({ id: 'm1', num: 1, label: 'Chest press', x: 0, y: 0, w: 4, h: 3, settingsFields: ['Seat'] });
layout.machines.push({ id: 'm2', num: 2, label: 'Lat pulldown', x: 6, y: 0, w: 4, h: 3, settingsFields: [] });
store.saveLayout(layout);

// log a workout; the set-less entry must be dropped on finish
store.saveActive({
  v: 2, id: 'w1', startedAt: 1000,
  plan: [{ machineId: 'm1', exercise: null }, { machineId: 'm2', exercise: null }],
  currentMachineId: null, currentExercise: null,
  entries: [
    { machineId: 'm1', num: 1, label: 'Chest press', settings: { Seat: '4' }, sets: [{ reps: 10, weight: 40 }, { reps: 8, weight: 45 }] },
    { machineId: 'm2', num: 2, label: 'Lat pulldown', settings: {}, sets: [] },
  ],
});
const activeBefore = store.getActive();
activeBefore.locker = '23';
activeBefore.name = 'Push day';
// transient in-workout state: state that only steers the running session
// must not reach history. finishWorkout is an allow-list, so this is a pin
// on that shape, not on a filter.
activeBefore.restOverrides = { m1: 75 };
activeBefore.restUntil = Date.now() + 60000;
activeBefore.chosenSlot = 0;
// visits DO reach history: the open one closes at finish, a tap-through
// (3 s on m2) is not a stop and is dropped
const visitT = Date.now();
activeBefore.visits = [
  { machineId: 'm2', in: visitT - 63000, out: visitT - 60000 },
  { machineId: 'm1', in: visitT - 60000 },
];
const saved = store.finishWorkout(activeBefore);
assert.ok(!('restOverrides' in saved), 'per-workout rest overrides die with the workout');
assert.ok(!('restUntil' in saved), 'and so does a rest that was still running');
assert.ok(!('chosenSlot' in saved), 'and the block an overview row chose');
assert.deepEqual(saved.visits, [{ machineId: 'm1', in: visitT - 60000, out: saved.finishedAt }],
  'the open visit closes at finishedAt, the 3 s tap-through is gone');
assert.deepEqual(store.getWorkouts()[0].visits, saved.visits, 'and the visits are what history stored');
assert.equal(saved.entries.length, 1, 'set-less entries dropped');
assert.equal(saved.locker, '23', 'locker number carried into history');
assert.equal(saved.name, 'Push day', 'workout name carried into history');
assert.equal(store.getActive(), null, 'active cleared after finish');
assert.equal(store.getWorkouts().length, 1);

// finishWorkout's `now` is the MOMENT it finished (Minimal mode's auto-close
// passes the last set's time): finishedAt and the open visit take it, the
// sync stamp stays the write's — and without it, it is now, as ever
{
  const keep = store.getWorkouts();
  const t = Date.now();
  const late = store.finishWorkout({
    v: 2, id: 'late', startedAt: t - 5 * 3600000, currentMachineId: 'm1',
    visits: [{ machineId: 'm1', in: t - 5 * 3600000 }],
    entries: [{ machineId: 'm1', num: 1, label: 'Chest press', settings: {}, sets: [{ weight: 40, at: t - 4 * 3600000 }] }],
  }, { now: t - 4 * 3600000 });
  assert.equal(late.finishedAt, t - 4 * 3600000, 'finishedAt is the moment passed in');
  assert.equal(late.visits[0].out, t - 4 * 3600000, 'the open visit closes then');
  assert.ok(late.updatedAt >= t, 'the sync stamp is the write\'s, not that moment');
  assert.deepEqual(late.entries[0].sets, [{ weight: 40, at: t - 4 * 3600000 }], 'a set without reps is stored as it is');
  const plain = store.finishWorkout({ v: 2, id: 'plain', startedAt: t - 60000, entries: [
    { machineId: 'm1', num: 1, label: 'Chest press', settings: {}, sets: [{ reps: 1, weight: 1 }] }] });
  assert.ok(plain.finishedAt >= t && plain.finishedAt <= Date.now(), 'without `now`: finished now');
  store.saveWorkouts(keep);
}

// last-entry lookup feeds the training defaults
const last = store.lastEntryFor('m1');
assert.equal(last.sets[1].weight, 45);
assert.equal(last.settings.Seat, '4');
assert.strictEqual(store.lastEntryFor('m2'), null, 'machines without sets have no last entry');

// export -> clear -> import roundtrip
const backup = store.exportBackup();
const template = store.exportGymTemplate();
store.clearAll();
assert.equal(store.getLayout(), null);
assert.equal(store.importData(JSON.parse(JSON.stringify(backup))), 'backup');
assert.equal(store.getLayout().name, 'Test layout');
assert.equal(store.getWorkouts().length, 1);
assert.equal(store.lastEntryFor('m1').sets[0].weight, 40);
store.clearAll();
assert.equal(store.importData(JSON.parse(JSON.stringify(template))), 'gym-template');
assert.equal(store.getLayout().machines.length, 2);
assert.equal(store.getWorkouts().length, 0, 'template import brings no history');

// invalid files must throw, not corrupt
assert.throws(() => store.importData({ app: 'other' }));
// `gym` here is the frozen WIRE field, not the internal layout name
assert.throws(() => store.importData({ app: 'gymii', kind: 'gym-template', gym: { machines: 'nope' } }));
assert.throws(() => store.importData({
  app: 'gymii', kind: 'gym-template', v: 1,
  gym: { ...store.newLayout('bad'), machines: [{ id: 'x', num: 1, exercises: [{ name: 'Curl' }] }] },
}), 'non-string exercises rejected');

// machines healed on read: a hand-edited import without settingsFields must
// not brick Train/Gym (they call machine.settingsFields.forEach)
const bare = store.newLayout('Bare');
bare.machines.push({ id: 'b1', num: 1, label: 'Imported' });
store.saveLayout(bare);
assert.deepEqual(store.getLayout().machines[0].settingsFields, [], 'missing settingsFields healed');
assert.deepEqual(store.getLayout().machines[0].muscles, [], 'missing muscles healed');

// outline: a new layout carries a full-rect outline, a legacy one gets it on read
assert.equal(store.newLayout('x').outline.length, 4);
const legacy = store.newLayout('Legacy');
delete legacy.outline;
store.saveLayout(legacy);
assert.deepEqual(store.getLayout().outline[2], { x: 60, y: 40 }, 'legacy layout migrated on read');

// outline validation: fewer than 3 points or non-numbers are rejected
assert.throws(() => store.importData({
  app: 'gymii', kind: 'gym-template', v: 1,
  gym: { ...store.newLayout('bad'), outline: [{ x: 1, y: 2 }] },
}));
assert.throws(() => store.importData({
  app: 'gymii', kind: 'gym-template', v: 1,
  gym: { ...store.newLayout('bad'), outline: [{ x: 1, y: 2 }, { x: 'a', y: 3 }, { x: 4, y: 5 }] },
}));

// delete/update workouts (inline history edits)
store.clearAll();
store.saveWorkouts([
  { id: 'wa', startedAt: 1, finishedAt: 2, entries: [{ machineId: 'm1', num: 1, label: 'A', settings: {}, sets: [{ reps: 10, weight: 40 }] }] },
  { id: 'wb', startedAt: 3, finishedAt: 4, entries: [{ machineId: 'm2', num: 2, label: 'B', settings: {}, sets: [{ reps: 8, weight: 30 }] }], locker: '7' },
]);
store.deleteWorkout('nope');
assert.equal(store.getWorkouts().length, 2, 'unknown delete id is a no-op');
store.deleteWorkout('wa');
assert.deepEqual(store.getWorkouts().map((w) => w.id), ['wb'], 'delete removes exactly one workout');

assert.strictEqual(store.updateWorkout({ id: 'nope', entries: [] }), null, 'unknown update id returns null');
const updated = store.updateWorkout({
  id: 'wb', startedAt: 3, finishedAt: 4, locker: '9',
  entries: [
    { machineId: 'm2', num: 2, label: 'B', settings: {}, sets: [{ reps: 5, weight: 35 }] },
    { machineId: 'm3', num: 3, label: 'C', settings: {}, sets: [] },
  ],
});
assert.equal(updated.locker, '9', 'update replaces workout fields');
assert.equal(store.getWorkouts()[0].entries.length, 1, 'zero-set entries dropped on update');
assert.equal(store.getWorkouts()[0].entries[0].sets[0].weight, 35);
const cleared = store.updateWorkout({ ...store.getWorkouts()[0], locker: '' });
assert.strictEqual(cleared.locker, undefined, 'an emptied locker stays gone (spread merge trap)');
const named = store.updateWorkout({ ...store.getWorkouts()[0], name: 'Push day' });
assert.equal(named.name, 'Push day', 'update stores an optional workout name');
const unnamed = store.updateWorkout({ ...store.getWorkouts()[0], name: '' });
assert.strictEqual(unnamed.name, undefined, 'an emptied name stays gone (spread merge trap)');
assert.equal(store.updateWorkout({ id: 'wb', entries: [{ machineId: 'm2', num: 2, label: 'B', settings: {}, sets: [] }] }),
  null, 'update with only empty entries removes the workout');
assert.equal(store.getWorkouts().length, 0);

// gyms: pre-profile top-level keys migrate under a default gym on first
// access, and the one called 'gym' back then lands as the 'layout' part
store.clearAll();
localStorage.setItem('gymii.gym', JSON.stringify(store.newLayout('Legacy gym')));
localStorage.setItem('gymii.workouts', JSON.stringify(
  [{ id: 'lw', startedAt: 1, finishedAt: 2, entries: [{ machineId: 'm1', num: 1, label: 'A', settings: {}, sets: [{ reps: 5, weight: 20 }] }] }]));
const migratedLegacy = store.getGyms();
assert.equal(migratedLegacy.list.length, 1);
assert.equal(migratedLegacy.list[0].name, 'Legacy gym', 'the migrated gym takes the layout name');
assert.equal(localStorage.getItem('gymii.gym'), null, 'the legacy key moved under the gym');
assert.equal(localStorage.getItem(`gymii.${migratedLegacy.activeId}.layout`) != null, true,
  'the pre-profile gym key became the layout part');
assert.equal(store.getLayout().name, 'Legacy gym', 'layout readable through the gym');
assert.equal(store.getWorkouts().length, 1, 'history readable through the gym');

// --- the profile era migrates: gymii.profiles → gymii.gyms, and each
// profile's `gym` part → `layout`. Ids are preserved; only names move. ---
store.clearAll();
const pid = 'legacy-profile-id';
const eraLayout = store.newLayout('Profile-era gym');
eraLayout.machines = [{ id: 'em1', num: 7, label: 'Old press', x: 0, y: 0, w: 4, h: 3, settingsFields: [], muscles: ['Chest'] }];
localStorage.setItem('gymii.profiles', JSON.stringify(
  { v: 1, list: [{ id: pid, name: 'Profile-era gym' }], activeId: pid }));
localStorage.setItem(`gymii.${pid}.gym`, JSON.stringify(eraLayout)); // the old part name
localStorage.setItem(`gymii.${pid}.workouts`, JSON.stringify(
  [{ id: 'ew', startedAt: 1, finishedAt: 2, entries: [{ machineId: 'em1', num: 7, label: 'Old press', settings: {}, sets: [{ reps: 8, weight: 40 }] }] }]));

const migrated = store.getGyms();
assert.equal(localStorage.getItem('gymii.profiles'), null, 'the profile registry is gone');
assert.ok(localStorage.getItem('gymii.gyms'), 'the gym registry took its place');
assert.equal(migrated.activeId, pid, 'ids survive the rename — only key names change');
assert.equal(migrated.list[0].name, 'Profile-era gym');
assert.equal(localStorage.getItem(`gymii.${pid}.gym`), null, 'the old gym part is gone');
assert.equal(store.getLayout().machines[0].label, 'Old press', 'the layout came across intact');
assert.equal(store.getWorkouts().length, 1, 'untouched parts keep working');

// idempotent: a second pass finds nothing to do and changes nothing
const again = store.getGyms();
assert.deepEqual(again, migrated, 'migrating twice is a no-op');
assert.equal(store.getLayout().machines[0].label, 'Old press');

// crash-safety: the parts move BEFORE the registry, so a replay that finds
// the layout already in place must not clobber it with the stale copy
store.clearAll();
localStorage.setItem('gymii.profiles', JSON.stringify(
  { v: 1, list: [{ id: pid, name: 'Half-migrated' }], activeId: pid }));
localStorage.setItem(`gymii.${pid}.gym`, JSON.stringify(store.newLayout('Stale')));
localStorage.setItem(`gymii.${pid}.layout`, JSON.stringify(store.newLayout('Already moved')));
store.getGyms();
assert.equal(store.getLayout().name, 'Already moved',
  'a replay leaves the newer layout alone and only drops the stale key');
assert.equal(localStorage.getItem(`gymii.${pid}.gym`), null, 'the stale key is cleaned up');

// gym switching: each gym is an isolated {layout, workouts, active} bundle
store.clearAll();
const firstId = store.getGyms().activeId;
store.saveLayout(store.newLayout('Legacy gym'));
store.saveWorkouts(
  [{ id: 'lw', startedAt: 1, finishedAt: 2, entries: [{ machineId: 'm1', num: 1, label: 'A', settings: {}, sets: [{ reps: 5, weight: 20 }] }] }]);
const secondId = store.createGym('Second layout');
assert.equal(store.getGyms().activeId, secondId, 'a new layout becomes active');
assert.equal(store.getLayout(), null, 'a new layout starts without a layout');
assert.equal(store.getWorkouts().length, 0);
store.saveWorkouts(
  [{ id: 'sw', startedAt: 3, finishedAt: 4, entries: [{ machineId: 'x', num: 1, label: 'X', settings: {}, sets: [{ reps: 8, weight: 100 }] }] }]);
store.setActiveGym(firstId);
assert.equal(store.getLayout().name, 'Legacy gym', 'switching back returns the original bundle');
assert.equal(store.getWorkouts()[0].id, 'lw');
store.renameGym(firstId, 'Renamed layout');
assert.equal(store.getGyms().list.find((p) => p.id === firstId).name, 'Renamed layout');

// setUnit converts every layout's stored weights, not just the active one
store.saveActive({ v: 2, id: 'aw', startedAt: 5, entries: [{ machineId: 'm1', num: 1, label: 'A', settings: {}, sets: [{ reps: 3, weight: 60 }] }] });
store.setUnit('lbs');
assert.equal(store.getSettings().unit, 'lbs');
assert.equal(store.getWorkouts()[0].entries[0].sets[0].weight, 44, '20 kg -> 44 lbs (nearest 0.5)');
assert.equal(store.getActive().entries[0].sets[0].weight, 132.5, 'active workout converted');
assert.equal(store.getSettings().weightStep, 5.5, '2.5 kg step -> 5.5 lbs');
store.setActiveGym(secondId);
assert.equal(store.getWorkouts()[0].entries[0].sets[0].weight, 220.5, 'inactive layout converted too');
store.setUnit('lbs');
assert.equal(store.getWorkouts()[0].entries[0].sets[0].weight, 220.5, 'same-unit switch is a no-op');
store.setUnit('kg');
assert.equal(store.getWorkouts()[0].entries[0].sets[0].weight, 100, 'roundtrip back to kg');
store.setActiveGym(firstId);
assert.equal(store.getActive().entries[0].sets[0].weight, 60, 'active roundtrips too');
store.clearActive();

// deleting gyms: keys are removed, the last layout is protected
store.setActiveGym(secondId);
assert.equal(store.deleteGym(secondId), true);
assert.equal(store.getGyms().activeId, firstId, 'active falls back to the first remaining layout');
assert.equal(localStorage.getItem(`gymii.${secondId}.workouts`), null, 'deleted layout keys removed');
assert.equal(store.deleteGym(firstId), false, 'the last layout cannot be deleted');
assert.equal(store.getGyms().list.length, 1);

// cardio sets {distance, seconds}: finish keeps them, setUnit converts
// distances per field (m <-> mi), seconds stay untouched
store.setActiveGym(firstId);
assert.equal(store.distUnit(store.getSettings()), 'm', 'metric pairs with meters');
store.saveActive({
  v: 2, id: 'cw', startedAt: 10, plan: [], currentMachineId: null,
  entries: [
    { machineId: 'm1', num: 1, label: 'A', settings: {}, sets: [{ reps: 5, weight: 20 }] },
    { machineId: 'tm', num: 9, label: 'Treadmill', cardio: true, settings: {}, sets: [{ distance: 5000, seconds: 1800 }] },
  ],
});
const cardioSaved = store.finishWorkout(store.getActive());
assert.equal(cardioSaved.entries[1].cardio, true, 'cardio flag survives finish');
assert.ok(!('name' in cardioSaved), 'an unnamed workout carries no name field');
assert.deepEqual(cardioSaved.entries[1].sets[0], { distance: 5000, seconds: 1800 });

store.setUnit('lbs');
assert.equal(store.distUnit(store.getSettings()), 'mi', 'imperial pairs with miles');
let cw = store.getWorkouts().find((w) => w.id === 'cw');
assert.equal(cw.entries[0].sets[0].weight, 44, 'mixed workout: weight converted');
assert.equal(cw.entries[1].sets[0].distance, 3.11, '5000 m -> 3.11 mi');
assert.equal(cw.entries[1].sets[0].seconds, 1800, 'seconds untouched by unit switch');
store.setUnit('kg');
cw = store.getWorkouts().find((w) => w.id === 'cw');
assert.equal(cw.entries[1].sets[0].distance, 5005, '3.11 mi -> 5005 m (accepted rounding drift)');
assert.equal(store.updateWorkout({ ...cw, locker: '3' }).entries[1].sets[0].seconds, 1800,
  'updateWorkout passes cardio sets through');
store.deleteWorkout('cw');

// exercises: entries at one machine are isolated per exercise; the bare
// bucket (no exercise) never leaks into exercise lookups and vice versa
store.saveActive({
  v: 2, id: 'ew', startedAt: 20, currentMachineId: null, currentExercise: null,
  plan: [
    { machineId: 'db', exercise: 'Biceps curls' },
    { machineId: 'db', exercise: 'Shoulder press' },
    { machineId: 'pb', exercise: null },
  ],
  entries: [
    { machineId: 'db', num: 4, label: 'Dumbbells', exercise: 'Biceps curls', settings: {}, sets: [{ reps: 10, weight: 12.5 }] },
    { machineId: 'db', num: 4, label: 'Dumbbells', exercise: 'Shoulder press', settings: {}, sets: [{ reps: 8, weight: 10 }] },
    { machineId: 'pb', num: 5, label: 'Pull-up bar', bodyweight: true, settings: {}, sets: [{ reps: 8, weight: 0 }, { reps: 6, weight: 10 }] },
  ],
});
const exSaved = store.finishWorkout(store.getActive());
assert.equal(exSaved.entries.length, 3, 'same-machine entries with different exercises both kept');
assert.equal(store.lastEntryFor('db', 'Biceps curls').sets[0].weight, 12.5);
assert.equal(store.lastEntryFor('db', 'Shoulder press').sets[0].weight, 10);
assert.strictEqual(store.lastEntryFor('db'), null, 'bare bucket does not match exercise entries');
assert.equal(store.lastEntryFor('pb').entries, undefined); // sanity: returns an entry, not a workout
assert.equal(store.lastEntryFor('pb').bodyweight, true, 'bodyweight flag survives finish');

// bodyweight added weight converts like any weight; 0 stays 0
store.setUnit('lbs');
const pb = store.getWorkouts().find((w) => w.id === 'ew').entries[2];
assert.deepEqual(pb.sets.map((st) => st.weight), [0, 22], 'added weight converted, 0 stays 0');
store.setUnit('kg');
store.deleteWorkout('ew');

// lastEntryFor scoping — this is what feeds train.js's set prefills, so the
// rules are pinned here: exercise-scoped in BOTH directions, newest workout
// first (over the chronologically sorted list), and only entries that
// actually carry sets count.
const dbEntry = (exercise, sets) => ({
  machineId: 'db', num: 4, label: 'Dumbbells',
  ...(exercise === undefined ? {} : { exercise }),
  settings: {}, sets,
});
store.saveWorkouts([
  // handed over out of order on purpose: the backwards walk relies on
  // saveWorkouts' chronological sort
  { id: 's3', startedAt: 3000, finishedAt: 3500, entries: [
    { machineId: 'other', num: 9, label: 'Rower', settings: {}, sets: [{ reps: 5, weight: 5 }] },
    dbEntry('Biceps curls', []),
  ] },
  { id: 's1', startedAt: 1000, finishedAt: 1500, entries: [
    dbEntry(undefined, [{ reps: 10, weight: 10 }]), // logged before the machine had exercises
    dbEntry('Biceps curls', [{ reps: 10, weight: 12.5 }]),
  ] },
  { id: 's4', startedAt: 4000, finishedAt: 4500, entries: [dbEntry('Biceps curls', [{ reps: 6, weight: 17.5 }])] },
  { id: 's2', startedAt: 2000, finishedAt: 2500, entries: [dbEntry(null, [{ reps: 8, weight: 15 }])] },
]);
assert.deepEqual(store.getWorkouts().map((w) => w.id), ['s1', 's2', 's3', 's4'],
  'saveWorkouts sorts chronologically — lastEntryFor depends on it');
assert.equal(store.lastEntryFor('db').sets[0].weight, 15,
  'bare lookup: an explicit exercise:null counts as bare, and the newest bare workout wins');
assert.equal(store.lastEntryFor('db', undefined).sets[0].weight, 15,
  'an omitted exercise reads the bare bucket, never a newer exercise entry');
assert.equal(store.lastEntryFor('db', 'Biceps curls').sets[0].weight, 17.5,
  'an exercise lookup takes its own newest workout');
store.deleteWorkout('s4');
assert.deepEqual(store.lastEntryFor('db', 'Biceps curls').sets, [{ reps: 10, weight: 12.5 }],
  'a newer set-less entry never shadows the last real one');
assert.strictEqual(store.lastEntryFor('db', 'Shoulder press'), null,
  'an exercise never trained at this machine has no last entry');
assert.strictEqual(store.lastEntryFor('nope'), null, 'unknown machine: no last entry');
// anyGrip: a machine whose grips were cleared falls back to gripped history
store.saveWorkouts([{ id: 'g1', startedAt: 1000, entries: [
  { ...dbEntry('Curl', [{ reps: 10, weight: 22.5 }]), grip: 'Rope' },
] }]);
assert.strictEqual(store.lastEntryFor('db', 'Curl'), null, 'strict: a gripped entry is no gripless one');
assert.equal(store.lastEntryFor('db', 'Curl', null, { anyGrip: true }).sets[0].weight, 22.5,
  'anyGrip: no gripless entry, the newest under any grip');
assert.strictEqual(store.lastEntryFor('db', 'Curl', 'V-bar', { anyGrip: true }), null,
  'anyGrip never widens a lookup that names a grip');
store.saveWorkouts([]);

// clearAll wipes every gymii key and self-heals into a fresh default layout
store.clearAll();
assert.equal([...mem.keys()].filter((k) => k.startsWith('gymii.')).length, 0, 'clearAll leaves no gymii keys');
assert.equal(store.getLayout(), null);
assert.equal(store.getGyms().list.length, 1, 'fresh default layout after reset');

// addMachine appends with an auto position (quick start / create-on-miss)
const quickGym = store.newLayout('Quick');
const quickMachine = store.addMachine(quickGym, 1, 'Chest press');
assert.equal(quickGym.machines.length, 1);
assert.ok(quickMachine.id, 'gets an id');
assert.ok(Number.isFinite(quickMachine.x) && Number.isFinite(quickMachine.y), 'auto-position assigned');
assert.equal(store.addMachine(quickGym, 2, 'Row').num, 2);
store.saveLayout(quickGym);
assert.equal(store.getLayout().machines.length, 2, 'quick layout saves cleanly');
// C7: a machine already standing on the auto spot is stepped around…
{
  const g = store.newLayout('Occupied');
  g.machines.push({ id: 'u', num: 9, label: 'Moved here', x: 7, y: 2, w: 4, h: 3 });
  const m = store.addMachine(g, 1, 'Next');
  assert.ok(!geometry.overlapsSolid(g, m, m.x, m.y, m.w, m.h), 'a new machine lands on a free spot, not on #9');
  // …and a packed small floor still never stacks two machines on one spot
  const tiny = store.newLayout('Tiny');
  tiny.grid = { w: 6, h: 6 };
  for (let n = 1; n <= 5; n++) store.addMachine(tiny, n, `M${n}`);
  const spots = tiny.machines.map((mm) => `${mm.x},${mm.y}`);
  assert.equal(new Set(spots).size, 5, `five machines on a 6x6 floor, five spots: ${spots.join(' ')}`);
}

// bindOrCreateMachine — the one invariant behind every binding surface
// (train's bind screen, the plan builder, workoutFromText)
const bindGym = store.newLayout('Bind');
bindGym.machines.push({ id: 'known', num: 5, label: 'Leg press', x: 0, y: 0, w: 4, h: 3, settingsFields: [], muscles: [] });
assert.strictEqual(store.bindOrCreateMachine(bindGym, 5, 'Whatever', null).id, 'known',
  'a known number binds to that machine, name and target ignored');
assert.equal(bindGym.machines.length, 1, 'and creates nothing');
const bindNew = store.bindOrCreateMachine(bindGym, 14, 'Cable crossover', { sets: 3, reps: 10, weight: 20 });
assert.equal(bindNew.label, 'Cable crossover', 'an unknown number creates the machine under the ITEM name');
assert.equal(bindNew.num, 14);
assert.ok(!('cardio' in bindNew), 'a sets/reps target leaves it a strength machine');
assert.equal(bindGym.machines.length, 2, 'appended to the layout');
const bindCardio = store.bindOrCreateMachine(bindGym, 21, 'Treadmill', { distance: 0, seconds: 1200 });
assert.equal(bindCardio.cardio, true,
  'a distance target makes it cardio — else the target is dropped as the wrong shape');
assert.equal(store.bindOrCreateMachine(bindGym, 7, '', null).label, 'Machine 7',
  'a nameless item falls back to "Machine <num>"');
assert.equal(store.bindOrCreateMachine(bindGym, 7, 'Late name', null).label, 'Machine 7',
  'the second call finds the machine it just created');
assert.equal(store.getLayout().machines.length, 2,
  'bindOrCreateMachine persists NOTHING — saveLayout timing stays with the caller');

// newEntry — the entry snapshot the log screen, the editor, workoutFromText
// and the demo data all write
const strengthMachine = { id: 's1', num: 3, label: 'Chest press', settingsFields: ['Seat'] };
assert.deepEqual(store.newEntry(strengthMachine, null, [{ reps: 10, weight: 40 }]), {
  machineId: 's1', num: 3, label: 'Chest press', settings: {}, sets: [{ reps: 10, weight: 40 }],
}, 'strength: no type flag at all, settings start empty');
const cardioEntry = store.newEntry({ id: 'c1', num: 9, label: 'Rower', cardio: true }, 'Sprints', []);
assert.deepEqual(Object.keys(cardioEntry),
  ['machineId', 'num', 'label', 'cardio', 'exercise', 'settings', 'sets'],
  'flags before the exercise, settings and sets last (history reads this shape)');
assert.equal(store.newEntry({ id: 'b1', num: 4, label: 'Pull-up bar', bodyweight: true }).bodyweight, true);
assert.equal(store.newEntry({ id: 'a1', num: 17, label: 'Assisted pull-up', assisted: true }).assisted, true,
  'assisted is snapshotted like the other type flags');
// setAssistGoal: said in a tap, read and written on the stored layout
{
  const keep = store.getLayout();
  const g = store.newLayout('Assist gym');
  g.machines.push({ id: 'ap', num: 1, label: 'Assisted pull-up', x: 0, y: 0, w: 4, h: 3, settingsFields: [], assisted: true });
  store.saveLayout(g);
  store.setAssistGoal('ap', 'endurance');
  assert.equal(store.getLayout().machines[0].assistGoal, 'endurance', 'the goal is stored on the machine');
  store.setAssistGoal('ap', 'nonsense');
  assert.equal('assistGoal' in store.getLayout().machines[0], false, 'anything else unsays it (absent, never junk)');
  store.setAssistGoal('ap', 'strength');
  store.setAssistGoal('ap', null);
  assert.equal('assistGoal' in store.getLayout().machines[0], false, 'null unsays it');
  store.setAssistGoal('nope', 'strength'); // an unknown machine is a no-op
  if (keep) store.saveLayout(keep);
}
const flagless = store.newEntry({ id: 'x', num: 1, label: 'X', cardio: false, bodyweight: false }, '');
assert.ok(!('cardio' in flagless) && !('bodyweight' in flagless) && !('exercise' in flagless),
  'false flags and an empty exercise are absent, not falsy');
assert.deepEqual(flagless.sets, [], 'sets default to empty');
assert.notStrictEqual(store.newEntry(strengthMachine).sets, store.newEntry(strengthMachine).sets,
  'each entry gets its OWN sets array — a shared one would log into two entries');

// the shipped example template must pass import validation
const { readFileSync } = await import('node:fs');
const example = JSON.parse(readFileSync(new URL('../app/templates/example-gym.json', import.meta.url), 'utf8'));
assert.equal(store.importData(example), 'gym-template');
assert.equal(store.getLayout().machines.length, 11);
assert.ok(store.getLayout().machines.some((m) => (m.muscles || []).includes('Lower back')),
  'example template has a lower-back machine');

// usageByMuscle / workoutsWithMuscle — muscles resolve against the LIVE
// layout; a set on a two-muscle machine counts fully for both (no 1/n split)
const mGym = store.newLayout('Muscle layout');
mGym.machines.push(
  { id: 'm1', num: 1, label: 'Leg press', x: 0, y: 0, w: 4, h: 3, settingsFields: [], muscles: ['Quads', 'Glutes'] },
  { id: 'm2', num: 2, label: 'Lat pulldown', x: 6, y: 0, w: 4, h: 3, settingsFields: [], muscles: ['Lats'] },
  { id: 'm3', num: 3, label: 'Mystery', x: 12, y: 0, w: 4, h: 3, settingsFields: [], muscles: [] },
);
const mWorkouts = [
  { id: 'mw1', startedAt: 1000, finishedAt: 2000, entries: [
    { machineId: 'm1', num: 1, label: 'Leg press', settings: {}, sets: [{ reps: 10, weight: 100 }, { reps: 10, weight: 100 }] },
    { machineId: 'm3', num: 3, label: 'Mystery', settings: {}, sets: [{ reps: 10, weight: 20 }] },
  ] },
  { id: 'mw2', startedAt: 3000, finishedAt: 4000, entries: [
    { machineId: 'm1', num: 1, label: 'Leg press', settings: {}, sets: [{ reps: 8, weight: 105 }] },
    { machineId: 'm2', num: 2, label: 'Lat pulldown', settings: {}, sets: [{ reps: 10, weight: 50 }] },
    { machineId: 'gone', num: 9, label: 'Deleted machine', settings: {}, sets: [{ reps: 10, weight: 30 }] },
  ] },
];
const usage = store.usageByMuscle(mWorkouts, mGym);
assert.equal(usage.get('Quads').sets, 3, 'both leg-press entries counted');
assert.equal(usage.get('Glutes').sets, 3, 'second muscle gets the FULL count, not half');
assert.deepEqual(usage.get('Quads'), { sets: 3, secondary: 0, workouts: 2 });
assert.deepEqual(usage.get('Lats'), { sets: 1, secondary: 0, workouts: 1 });
assert.ok(!usage.has(undefined) && usage.size === 3, 'untagged and deleted machines attribute nothing');
// a SECONDARY muscle is counted apart (worth half in stats.js), and still filters
{
  const g2 = { ...mGym, machines: mGym.machines.map((m) => (m.id === 'm2' ? { ...m, secondaryMuscles: ['Biceps', 'Lats'] } : m)) };
  const u2 = store.usageByMuscle(mWorkouts, g2);
  assert.deepEqual(u2.get('Biceps'), { sets: 0, secondary: 1, workouts: 1 }, 'the pulldown\'s set counts for the biceps as secondary');
  assert.deepEqual(u2.get('Lats'), { sets: 1, secondary: 0, workouts: 1 }, 'a muscle that is primary too is primary only');
  assert.deepEqual(store.workoutsWithMuscle(mWorkouts, g2, 'Biceps').map((w) => w.id), ['mw2'], 'the filter finds it');
  assert.deepEqual(store.layoutMuscles(g2).includes('Biceps'), true, 'and the layout lists it');
}
assert.equal(store.usageByMuscle([], mGym).size, 0);
assert.equal(store.usageByMuscle(mWorkouts, null).size, 0, 'no layout, no muscles');

// setUnit must convert plan targets along with the sets — they are stored
// in the display unit like everything else
store.savePlan({
  id: 'unit-plan', name: 'Unit plan',
  items: [
    { machineId: 'm1', exercise: null, target: { sets: 3, reps: 10, weight: 80 } },
    { machineId: 'm2', exercise: null, target: { distance: 3000, seconds: 900 } },
  ],
});
// …and a RUNNING workout carries its own copy of those targets on its plan
// slots (train.js startWorkoutFrom), which the log screen's first-set
// prefill reads — so a mid-workout switch has to convert them too
store.saveActive({
  v: 2, id: 'unit-active', startedAt: 9000,
  plan: [
    { machineId: 'm1', exercise: null, target: { sets: 3, reps: 10, weight: 80 } },
    { machineId: 'm2', exercise: null, target: { distance: 3000, seconds: 900 } },
  ],
  currentMachineId: 'm1', currentExercise: null,
  entries: [{ machineId: 'm1', num: 1, label: 'Leg press', settings: {}, sets: [{ reps: 10, weight: 75 }] }],
});
store.setUnit('lbs');
const lbsPlan = store.getPlans().find((p) => p.id === 'unit-plan');
assert.equal(lbsPlan.items[0].target.weight, Math.round(80 * 2.2046226218 * 2) / 2,
  'weight target converted to lbs');
assert.equal(lbsPlan.items[1].target.distance, 1.86, 'distance target converted to miles');
assert.equal(lbsPlan.items[1].target.seconds, 900, 'seconds stay unit-less');
const lbsActive = store.getActive();
assert.equal(lbsActive.entries[0].sets[0].weight, Math.round(75 * 2.2046226218 * 2) / 2,
  'the running workout\'s logged sets convert');
assert.equal(lbsActive.plan[0].target.weight, Math.round(80 * 2.2046226218 * 2) / 2,
  'the running workout\'s slot target converts too — else 80 kg becomes 80 lbs mid-workout');
assert.equal(lbsActive.plan[1].target.distance, 1.86, 'a cardio slot target converts its distance');
assert.equal(lbsActive.plan[1].target.seconds, 900, 'and leaves the seconds alone');
store.setUnit('kg');
assert.equal(store.getPlans().find((p) => p.id === 'unit-plan').items[0].target.weight, 80,
  'the kg → lbs → kg roundtrip lands back on the value');
assert.equal(store.getActive().plan[0].target.weight, 80, 'slot targets roundtrip too');
store.clearActive();
store.deletePlan('unit-plan');

// pre-plan actives (plan as bare machineId strings, migrated in renderTrain)
// must survive the same walk
store.saveActive({ v: 2, id: 'legacy-active', startedAt: 9500, plan: ['m1'], entries: [] });
store.setUnit('lbs');
assert.deepEqual(store.getActive().plan, ['m1'], 'a legacy string plan is left alone');
store.setUnit('kg');
store.clearActive();

const lats = store.workoutsWithMuscle(mWorkouts, mGym, 'Lats');
assert.deepEqual(lats.map((w) => w.id), ['mw2']);
assert.equal(lats[0].entries.length, 3, 'the WHOLE workout survives, entries untouched');
assert.deepEqual(store.workoutsWithMuscle(mWorkouts, mGym, 'Chest'), []);
assert.deepEqual(store.workoutsWithMuscle(mWorkouts, null, 'Lats'), []);

// --- set goals: one resolution, locker-style machine fields ---
{
  assert.equal(store.getSettings().defaultSets, 3, 'three sets per exercise by default');
  const s4 = { defaultSets: 4 };
  const plain = { id: 'g1', num: 1, label: 'Leg press', settingsFields: [] };
  assert.equal(store.setGoalFor(plain, null, s4), 4, 'no machine field: the setting');
  assert.equal(store.setGoalFor(plain, null, {}), 3, 'no setting either: 3');
  assert.equal(store.setGoalFor(plain, 'Curl', s4), 4, 'an exercise without its own goal reads the machine\'s');
  assert.equal(store.setGoalFor({ ...plain, targetSets: 5 }, 'Curl', s4), 5, 'the machine goal beats the setting');
  assert.equal(store.setGoalFor({ ...plain, targetSets: 5, exerciseSets: { Curl: 2 } }, 'Curl', s4), 2,
    'the exercise goal beats the machine goal');
  assert.equal(store.setGoalFor({ ...plain, targetSets: 5, exerciseSets: { Curl: 2 } }, 'Row', s4), 5,
    'another exercise still reads the machine goal');
  assert.equal(store.setGoalFor({ ...plain, targetSets: 2.6 }, null, s4), 3, 'a goal is a whole number');
  assert.equal(store.setGoalFor({ ...plain, targetSets: 0 }, null, s4), 4, 'a goal below 1 is no goal');
  assert.strictEqual(store.setGoalFor({ ...plain, cardio: true, targetSets: 5 }, null, s4), null,
    'a cardio machine has no set goal — a bout is one set');
  assert.strictEqual(store.setGoalFor(null, null, s4), null, 'no machine: none');

  const before = store.getLayout();
  const l = store.newLayout('Goals');
  l.machines.push({ ...plain, exercises: ['Curl', 'Row'] });
  store.saveLayout(l);
  store.setTargetSets('g1', null, 4);
  assert.equal(store.getLayout().machines[0].targetSets, 4, 'setTargetSets writes the machine goal');
  store.setTargetSets('g1', 'Curl', 2);
  assert.deepEqual(store.getLayout().machines[0].exerciseSets, { Curl: 2 }, 'and an exercise goal');
  store.setTargetSets('g1', 'Row', 2.4);
  assert.deepEqual(store.getLayout().machines[0].exerciseSets, { Curl: 2, Row: 2 }, 'rounded to a whole number');
  store.setTargetSets('g1', 'Row', null);
  assert.deepEqual(store.getLayout().machines[0].exerciseSets, { Curl: 2 }, 'null deletes one exercise goal');
  store.setTargetSets('g1', 'Curl', 0);
  assert.equal('exerciseSets' in store.getLayout().machines[0], false, 'the emptied map is absent, not {}');
  store.setTargetSets('g1', null, null);
  assert.equal('targetSets' in store.getLayout().machines[0], false, 'null deletes the machine goal');
  store.setTargetSets('ghost', null, 3); // no such machine: a no-op, never a throw
  assert.equal(store.cleanSettings({ defaultSets: '4' }).defaultSets, 4, 'cleanSettings repairs defaultSets');
  assert.equal('defaultSets' in store.cleanSettings({ defaultSets: 'x' }), false, 'and drops an unreadable one');
  store.saveLayout(before);
}

// --- timer sound: the stored default names a real TIMER_SOUNDS entry ---
// The coupling belongs here, where the default is defined; everything about
// the sounds themselves lives in test/ui.test.mjs.
const ui = await import(new URL('../app/js/ui.js', import.meta.url).href);
assert.equal(store.getSettings().timerSound, 'double', 'timer sound defaults to double');
assert.ok(ui.TIMER_SOUNDS[store.getSettings().timerSound],
  'and that default is a sound that exists — a rename in ui.js must not mute the timer');

// wake-lock scope: 'break' by default, 'workout' never implicitly (battery),
// and the pre-scope boolean migrates instead of reading as an unknown scope
assert.equal(store.getSettings().keepAwake, 'break', 'wake lock covers the break by default');
assert.equal(store.getSettings().timerDim, '10s', 'the rest screen dims after 10s by default');
const keptSettings = store.getSettings();
store.saveSettings({ ...keptSettings, keepAwake: true });
assert.equal(store.getSettings().keepAwake, 'break', 'legacy true migrates to the break scope');
store.saveSettings({ ...keptSettings, keepAwake: false });
assert.equal(store.getSettings().keepAwake, 'off', 'legacy false migrates to off');
store.saveSettings({ ...keptSettings, keepAwake: 'workout' });
assert.equal(store.getSettings().keepAwake, 'workout', 'an explicit scope survives untouched');
store.saveSettings(keptSettings);

// --- sync groundwork: stamps, tombstones, and the v2 backup roundtrip ---
store.clearAll();
store.saveWorkouts([
  { id: 'ws1', startedAt: 1, entries: [{ machineId: 'm1', num: 1, label: 'A', settings: {}, sets: [{ reps: 10, weight: 40 }] }] },
  { id: 'ws2', startedAt: 2, entries: [{ machineId: 'm1', num: 1, label: 'A', settings: {}, sets: [{ reps: 8, weight: 45 }] }] },
]);
store.deleteWorkout('ws1');
assert.equal(store.getWorkouts().length, 1, 'delete removes the workout');
assert.equal(store.getTombstones().workouts[0]?.id, 'ws1', 'and leaves a tombstone');
store.deleteWorkout('nope');
assert.equal(store.getTombstones().workouts.length, 1, 'an unknown id leaves no tombstone');

const edited = store.updateWorkout({
  id: 'ws2',
  entries: [{ machineId: 'm1', num: 1, label: 'A', settings: {}, sets: [{ reps: 9, weight: 50 }] }],
});
assert.ok(edited.updatedAt > 0, 'an inline edit stamps updatedAt');
store.updateWorkout({ id: 'ws2', entries: [{ machineId: 'm1', num: 1, label: 'A', settings: {}, sets: [] }] });
assert.equal(store.getTombstones().workouts.some((t) => t.id === 'ws2'), true,
  'editing away the last set tombstones like a delete');

store.savePlan({ id: 'ps1', name: 'Push', items: [] });
assert.ok(store.getPlans()[0].updatedAt > 0, 'savePlan stamps updatedAt');
assert.ok(store.getPlans()[0].createdAt > 0, 'and createdAt on first save');
store.deletePlan('ps1');
assert.equal(store.getTombstones().plans[0]?.id, 'ps1', 'deletePlan tombstones');

// saveLayout diffs: a vanished machine tombstones, an unchanged one keeps its stamp
const g2 = store.newLayout('Diff layout');
g2.machines.push({ id: 'gm1', num: 1, label: 'Press', x: 0, y: 0, w: 4, h: 3, settingsFields: [], muscles: [] });
g2.machines.push({ id: 'gm2', num: 2, label: 'Row', x: 6, y: 0, w: 4, h: 3, settingsFields: [], muscles: [] });
store.saveLayout(g2);
const firstStamp = store.getLayout().machines.find((m) => m.id === 'gm1').updatedAt;
assert.ok(firstStamp > 0, 'a new machine gets stamped');
const g3 = store.getLayout();
g3.machines = g3.machines.filter((m) => m.id !== 'gm2');
store.saveLayout(g3);
assert.equal(store.getTombstones().machines[0]?.id, 'gm2', 'a vanished machine tombstones');
assert.equal(store.getLayout().machines.find((m) => m.id === 'gm1').updatedAt, firstStamp,
  'an untouched machine keeps its stamp');

// v2 export -> clear -> import: the delete stays dead, tombstones travel
const backup2 = store.exportBackup();
assert.equal(backup2.v, 2, 'backups are v2 now');
store.clearAll();
store.importData(JSON.parse(JSON.stringify(backup2)));
assert.equal(store.getWorkouts().some((w2) => w2.id === 'ws1'), false,
  'a deleted workout does not come back from its own backup');
assert.equal(store.getTombstones().workouts.some((t) => t.id === 'ws1'), true,
  'its tombstone rode along');
assert.equal(store.getTombstones().machines[0]?.id, 'gm2', 'machine tombstones too');

// a v1 backup (no tombstones, no stamps) still imports cleanly
store.clearAll();
const v1 = {
  app: 'gymii', kind: 'backup', v: 1,
  gym: store.newLayout('Old layout'), // wire field, frozen at `gym`
  workouts: [{ id: 'wOld', startedAt: 5, entries: [{ machineId: 'x', num: 1, label: 'O', settings: {}, sets: [{ reps: 1, weight: 1 }] }] }],
  plans: [], settings: { v: 1, unit: 'kg' },
};
assert.equal(store.importData(JSON.parse(JSON.stringify(v1))), 'backup', 'v1 backups still import');
assert.equal(store.getWorkouts().length, 1);
assert.deepEqual(store.getTombstones().workouts, [], 'a v1 file simply carries no tombstones');

// ids: crypto-random, 16 chars, and unique across a burst
const ids = new Set(Array.from({ length: 1000 }, () => store.uid()));
assert.equal(ids.size, 1000, 'uid burst has no collisions');
assert.ok([...ids].every((id) => /^[0-9a-z]{16}$/.test(id)), 'uids are 16 base-36 chars');

store.clearAll();

// --- change notifier (M2 ambient sync) ---
// Interactive writers announce, restore* twins stay silent — announcing an
// applied sync would echo it straight back into another sync.
let changes = 0;
const unsubscribe = store.onStoreChange(() => { changes += 1; });
const gymA = store.getGyms().activeId; // fresh default gym after clearAll

store.savePlan({ id: 'note1', name: 'Notify', items: [] });
assert.equal(changes, 1, 'savePlan notifies (via savePlans)');
store.saveWorkouts([]);
assert.equal(changes, 2, 'saveWorkouts notifies');
const notifyLayout = store.newLayout('Notify layout');
store.saveLayout(notifyLayout);
assert.equal(changes, 3, 'saveLayout notifies');
store.saveSettings({ ...store.getSettings(), restSeconds: 45 });
assert.equal(changes, 4, 'saveSettings notifies');
store.renameGym(gymA, 'Renamed');
assert.equal(changes, 5, 'renameGym notifies');

store.restoreLayout(notifyLayout);
store.restoreSettings(store.getSettings());
store.restoreGymEntry({ id: gymA, name: 'Renamed', updatedAt: 1 });
assert.equal(changes, 5, 'the restore twins never notify');

unsubscribe();
store.savePlan({ id: 'note2', name: 'Silent', items: [] });
assert.equal(changes, 5, 'unsubscribe works');

// --- deleteGym queues the server blob's DELETE (M2) ---
// The pending entry must be built BEFORE the GYM_PARTS sweep wipes the
// sync config it is made of.
store.saveSyncConfig(gymA, {
  server: 'https://sync.example', token: 'tok-del', remoteId: 'remote-77',
});
const gymB = store.createGym('Survivor');
assert.equal(store.deleteGym(gymA), true);
const pending = store.getPendingDeletes();
assert.equal(pending.length, 1, 'one pending delete queued');
assert.deepEqual(pending[0], {
  server: 'https://sync.example', token: 'tok-del', remoteId: 'remote-77', tries: 0,
}, 'built from the config, addressed by the blob id');
store.savePendingDeletes([]);
assert.equal(store.getPendingDeletes().length, 0, 'queue clears');
assert.equal(store.deleteGym(gymB), false, 'the last gym still refuses to die');

// --- a backup of a layout-less gym round-trips (pre-existing bug) ---
// A user who only ever logged against plans has gym: null in the backup;
// importData must accept it instead of refusing the whole file.
store.savePlan({ id: 'plan-nl', name: 'No-layout plan', items: [] });
store.saveWorkouts([{
  id: 'w-nl',
  startedAt: 1000,
  finishedAt: 2000,
  updatedAt: 1000,
  entries: [{
    machineId: 'mx', num: 1, label: 'Somewhere', settings: {}, sets: [{ reps: 5, weight: 20 }],
  }],
}]);
const noLayoutBackup = JSON.parse(JSON.stringify(store.exportBackup()));
assert.equal(noLayoutBackup.gym, null, 'no editor visit means gym: null');
store.clearAll();
assert.equal(store.importData(noLayoutBackup), 'backup', 'null-layout backup imports');
assert.equal(store.getPlans().length, 1, 'plans survived the round-trip');
assert.equal(store.getWorkouts()[0].id, 'w-nl', 'workouts survived the round-trip');
assert.throws(() => store.importData({ app: 'gymii', kind: 'backup', gym: { broken: true }, workouts: [] }),
  /Invalid backup/, 'a malformed layout is still refused');

store.clearAll();

// --- gym address: postcode is part of the shape, and rides the wire ---
// meta lives INSIDE the layout, so template/backup/sync carry it for free —
// what this pins is that a fresh layout offers the field at all.
assert.deepEqual(Object.keys(store.newLayout('Meta').meta).sort(),
  ['address', 'city', 'country', 'postcode'], 'a fresh layout has a postcode slot');
const withMeta = store.newLayout('Meta');
withMeta.meta = { address: 'Demostr. 1', postcode: '10115', city: 'Berlin', country: 'DE' };
withMeta.machines.push({
  id: 'mb1', num: 1, label: 'Chest press', brand: 'Technogym',
  model: 'Selection Pro', x: 2, y: 2, w: 4, h: 3, settingsFields: [], muscles: [],
});
store.saveLayout(withMeta);
const exported = JSON.parse(JSON.stringify(store.exportGymTemplate()));
assert.equal(exported.gym.meta.postcode, '10115', 'the postcode travels with the template');
assert.equal(exported.gym.machines[0].brand, 'Technogym', 'so does the brand');
assert.equal(exported.gym.machines[0].model, 'Selection Pro', 'and the model');
store.clearAll();
assert.equal(store.importData(exported), 'gym-template', 'the template imports back');
assert.equal(store.getLayout().meta.postcode, '10115', 'postcode survived the round-trip');
assert.equal(store.getLayout().machines[0].brand, 'Technogym', 'brand survived the round-trip');

// The brand pick list is a starting point, not a taxonomy — but it must not
// be empty, or the chip row renders as a bare text field.
assert.ok(store.MACHINE_BRANDS.length > 5, 'the brand pick list has usable entries');
assert.equal(new Set(store.MACHINE_BRANDS).size, store.MACHINE_BRANDS.length,
  'no duplicate brands (a dupe would render two chips that toggle each other)');

store.clearAll();

// --- map layers survive the wire, and the merge does not need array order ---
assert.deepEqual(store.MAP_LAYERS.map((l) => l.z), [-1, 0, 1],
  'three layers, Normal in the middle as the absent default');
const layered = store.newLayout('Layers');
layered.shapes.push({ id: 'sl1', kind: 'rect', label: 'Turf', x: 2, y: 2, w: 8, h: 8, z: -1 });
store.saveLayout(layered);
const tpl = JSON.parse(JSON.stringify(store.exportGymTemplate()));
assert.equal(tpl.gym.shapes[0].z, -1, 'the layer travels with the template');
store.clearAll();
store.importData(tpl);
assert.equal(store.getLayout().shapes[0].z, -1, 'and comes back on import');

store.clearAll();

// --- a refused write must not eat the workout it was asked to save ---
// The failure this pins: finishWorkout() used to clear the active workout
// BEFORE writing history, so a quota error left the finished workout
// nowhere at all.
store.clearAll();
const quotaLayout = store.newLayout('Quota');
quotaLayout.machines.push({ id: 'q1', num: 1, label: 'Row', x: 0, y: 0, w: 4, h: 3, settingsFields: [] });
store.saveLayout(quotaLayout);

const announced = [];
const offWriteError = store.onWriteError((e) => announced.push(e));
let storeChanges = 0;
const offChange = store.onStoreChange(() => { storeChanges += 1; });

const doomed = {
  v: 2, id: 'wq', startedAt: 2000,
  plan: [{ machineId: 'q1', exercise: null }], currentMachineId: null, currentExercise: null,
  entries: [{ machineId: 'q1', num: 1, label: 'Row', settings: {}, sets: [{ reps: 10, weight: 40 }] }],
};
store.saveActive(doomed);
const historyBefore = store.getWorkouts();

failWritesAfter(0);
assert.throws(() => store.finishWorkout(doomed), { name: 'QuotaExceededError' },
  'a refused write surfaces as a throw, not as a silent no-op');
failWritesAfter();

assert.equal(store.getActive()?.entries[0].sets.length, 1,
  'the finished workout is still in the active slot — nothing was lost');
assert.deepEqual(store.getWorkouts(), historyBefore,
  'and history is untouched (no in-memory fallback invented one)');
assert.equal(storeChanges, 0,
  'a failed write must not announce a change — ambient sync would push a state that is nowhere');
assert.equal(announced.length, 1, 'exactly one announcement, not one per retry');
assert.equal(announced[0].name, 'QuotaExceededError', 'the announcement names the error');
assert.ok(announced[0].key.endsWith('.workouts'), 'and the key that could not be written');
assert.equal(store.getWriteError()?.name, 'QuotaExceededError', 'the state stays readable');

// and the second attempt, with room again, both saves and revokes the alarm
const rescued = store.finishWorkout(store.getActive());
assert.equal(rescued.entries[0].sets.length, 1, 'the same workout finishes once storage is back');
assert.equal(store.getWorkouts().length, historyBefore.length + 1, 'now it is in history');
assert.equal(store.getActive(), null, 'and only THEN is the active slot cleared');
assert.equal(announced.length, 2, 'recovery is announced too');
assert.equal(announced[1], null, 'as null — nothing is wrong any more');
assert.equal(store.getWriteError(), null, 'and the state is clear again');
offWriteError();
offChange();
store.clearAll();

// --- storedBytes counts the whole origin's gymii data, not just today's gym ---
// The quota is per origin: a gym you have not opened in months weighs
// exactly as much as the one you are in.
store.clearAll();
const sized = store.newLayout('Sized');
sized.machines.push({ id: 's1', num: 1, label: 'Press', x: 0, y: 0, w: 4, h: 3, settingsFields: [] });
store.saveLayout(sized);
const oneGym = store.storedBytes();
assert.ok(oneGym > 0, 'a gym with a layout occupies something');

// The second gym gets a real history and is then left behind: with the
// SMALL gym active again, only a count that walks every gym can see it.
const sizedFirstId = store.getGyms().activeId;
const sizedSecondId = store.createGym('Second'); // createGym also activates it
store.saveWorkouts(Array.from({ length: 40 }, (_, i) => ({
  id: `sw${i}`, startedAt: 1000 + i, finishedAt: 2000 + i, updatedAt: 2000 + i,
  entries: [{ machineId: 's2', num: 1, label: 'Row', settings: {}, sets: [{ reps: 10, weight: 40 }] }],
})));
store.setActiveGym(sizedFirstId);
const twoGyms = store.storedBytes();
assert.ok(twoGyms - oneGym > 2000,
  'the gym you are NOT in is in the count — an active-gym-only implementation '
  + 'would differ by a registry entry, not by its history');

store.deleteGym(sizedSecondId);
assert.ok(twoGyms - store.storedBytes() > 2000, 'and deleting it gives the space back');
store.clearAll();
assert.ok(store.storedBytes() < 200, 'an empty install counts next to nothing');

// --- muscles come grouped by region, and the flat list is DERIVED from it ---
// One source: a muscle in two regions would render as two chips that toggle
// the same value, and the workout-name regions would drift from the picker.
const regionMuscles = store.MUSCLE_REGIONS.flatMap((r) => r.muscles);
assert.ok(store.MUSCLE_REGIONS.length >= 5, 'enough regions to be worth grouping');
assert.ok(store.MUSCLE_REGIONS.every((r) => r.label && r.muscles.length > 0),
  'every region has a label and at least one muscle');
assert.equal(new Set(regionMuscles).size, regionMuscles.length, 'no muscle sits in two regions');
assert.deepEqual(store.MUSCLE_GROUPS, regionMuscles, 'the flat pick list is the regions flattened');
assert.deepEqual(store.suggestWorkoutNames(['lg1'], {
  machines: [{ id: 'lg1', muscles: ['Quads', 'Glutes'] }],
}), ['Leg day', 'Legs'], 'the name suggester still reads its regions off the same table');

// --- the brand lives on the gym; a machine only carries its own when it differs ---
const branded = store.newLayout('Branded');
branded.machines.push(
  { id: 'b1', num: 1, label: 'Chest press', x: 2, y: 2, w: 4, h: 3, settingsFields: [], brand: 'Technogym' },
  { id: 'b2', num: 2, label: 'Leg press', x: 8, y: 2, w: 4, h: 3, settingsFields: [], brand: 'Technogym' },
  { id: 'b3', num: 3, label: 'Rower', x: 14, y: 2, w: 4, h: 3, settingsFields: [], brand: 'Concept2' },
  { id: 'b4', num: 4, label: 'Rack', x: 20, y: 2, w: 4, h: 3, settingsFields: [] },
);
branded.meta.city = 'Berlin';
assert.equal(store.machineBrand(branded, branded.machines[3]), '', 'no brand anywhere: empty, not undefined');
assert.equal(store.machineBrand(branded, branded.machines[2]), 'Concept2', 'a machine\'s own brand');
assert.equal(store.machineBrand(null, branded.machines[2]), 'Concept2', 'and it needs no layout to say so');

const machineFields = () => JSON.stringify(branded.machines);
const before = machineFields();
store.setGymBrand(branded, ' Technogym ');
assert.equal(branded.meta.brand, 'Technogym', 'the gym brand is stored trimmed');
assert.equal(branded.meta.city, 'Berlin', 'the rest of meta is untouched');
// No machine is rewritten — a fold would sync as two separate parts (meta
// is one LWW blob, machines merge per id) and a lost race would strip every
// folded machine of its brand; and a mis-tapped chip would erase overrides.
assert.equal(machineFields(), before, 'setting the gym brand touches no machine');
assert.equal(store.machineBrand(branded, branded.machines[0]), 'Technogym', 'resolved: a copy of the gym\'s reads the same');
assert.equal(store.machineBrand(branded, branded.machines[2]), 'Concept2', 'resolved: its own wins');
assert.equal(store.machineBrand(branded, branded.machines[3]), 'Technogym', 'resolved: unbranded inherits');
assert.equal(store.ownBrand(branded, branded.machines[0]), '', 'a copy of the gym\'s brand is no OWN brand');
assert.equal(store.ownBrand(branded, branded.machines[2]), 'Concept2', 'a different one is');
assert.equal(store.ownBrand(branded, branded.machines[3]), '', 'none is none');

store.setGymBrand(branded, '');
assert.equal('brand' in branded.meta, false, 'clearing deletes the field — exports stay clean');
assert.equal(machineFields(), before, 'clearing the gym brand touches no machine either');
assert.equal(store.ownBrand(branded, branded.machines[0]), 'Technogym', 'without a gym brand the copy IS the machine\'s own again');

// typed text lands on the spelling already in use, case-insensitively —
// the chips-over-free-text rule holds for what the free text produces
assert.equal(store.matchBrand('cybex'), 'Cybex', 'pick-list spelling wins');
assert.equal(store.matchBrand('  technogym '), 'Technogym', 'trimmed first');
assert.equal(store.matchBrand('PANATTA', ['gym80']), 'Panatta', 'extras do not shadow the list');
assert.equal(store.matchBrand('MYGYM', ['MyGym', 'Cybex']), 'MyGym', 'a brand the gym already uses is matched too');
assert.equal(store.matchBrand('Acme Iron'), 'Acme Iron', 'unknown text comes back as typed');
assert.equal(store.matchBrand('', ['', undefined]), '', 'empty stays empty, and empty extras match nothing');

// the gym brand travels with the template like the address does
store.saveLayout(branded);
store.setGymBrand(branded, 'gym80');
store.saveLayout(branded);
const brandedTpl = JSON.parse(JSON.stringify(store.exportGymTemplate()));
assert.equal(brandedTpl.gym.meta.brand, 'gym80', 'the gym brand is in the template');
store.clearAll();
store.importData(brandedTpl);
assert.equal(store.getLayout().meta.brand, 'gym80', 'and survives the round-trip');
store.clearAll();

// --- visits, RIR and date shifts: pure helpers on the workout record ---
const run = { currentMachineId: null, currentExercise: null, entries: [] };
store.switchMachine(run, null);
assert.ok(!('visits' in run), 'no machine, no visits field (absent, never empty)');
store.switchMachine(run, 'm1', undefined, { now: 1000 });
assert.deepEqual(run.visits, [{ machineId: 'm1', in: 1000 }], 'the first machine opens a visit');
assert.strictEqual(run.currentExercise, null, 'a missing exercise is normalised to null');
store.switchMachine(run, 'm1', 'Incline', { now: 5000 });
assert.deepEqual(run.visits, [{ machineId: 'm1', in: 1000 }],
  'same machine, other exercise: no new visit, the open one stays open');
assert.equal(run.currentExercise, 'Incline', 'but the exercise is current');
store.switchMachine(run, 'm2', null, { busy: 'm3', now: 30000 });
assert.deepEqual(run.visits, [
  { machineId: 'm1', in: 1000, out: 30000 },
  { machineId: 'm2', in: 30000, busy: 'm3' },
], 'a switch closes the open visit and opens the next, busy carried');
store.switchMachine(run, undefined, undefined, { now: 50000 });
assert.equal(run.visits[1].out, 50000, 'the overview closes the visit');
assert.equal(run.visits.length, 2, 'and opens none');
assert.strictEqual(run.currentMachineId, null, 'machine id normalised to null');
assert.ok(run.visits.every((v) => !('id' in v)), 'visits never carry an id');
// the plan index of the very block meant: twins share the triple, so only
// the index says which; any switch without one forgets it
store.switchMachine(run, 'm1', null, { slot: 2, now: 60000 });
assert.equal(run.chosenSlot, 2, 'a switch naming its slot keeps it on the workout');
store.switchMachine(run, 'm1', null, { slot: 0, now: 61000 });
assert.equal(run.chosenSlot, 0, 'index 0 is a slot too');
store.switchMachine(run, 'm1', null, { now: 62000 });
assert.ok(!('chosenSlot' in run), 'a switch without one forgets it — absent, never stale');

const openVisit = { machineId: 'm2', in: 18000 };
assert.strictEqual(store.closeVisits(undefined, 1), undefined, 'no visits stay absent');
assert.strictEqual(store.closeVisits([{ machineId: 'm1', in: 0, out: 3000 }], 9000), undefined,
  'only tap-throughs: absent, never empty');
assert.deepEqual(store.closeVisits([
  { machineId: 'm2', in: 0, out: 3000, busy: 'm3' },
  { machineId: 'm1', in: 3000, out: 18000 },
  openVisit,
], 40000), [
  { machineId: 'm2', in: 0, out: 3000, busy: 'm3' },
  { machineId: 'm1', in: 3000, out: 18000 },
  { machineId: 'm2', in: 18000, out: 40000 },
], 'a short busy visit is kept, exactly 15 s is a stop, the open one closes at now');
assert.ok(!('out' in openVisit), 'closeVisits leaves its input untouched');
// a short stop where a set was logged is a stop: a burst-logger keeps the machine in the route
{
  const burst = [{ machineId: 'm1', in: 0, out: 9000 }, { machineId: 'm2', in: 9000, out: 12000 }];
  const logged = [{ machineId: 'm1', sets: [{ reps: 10, weight: 40, at: 8000 }, { reps: 10, weight: 40, at: 10000 }] },
    { machineId: 'm2', sets: [{ reps: 10, weight: 40, at: 5000 }, { reps: 10, weight: 40, at: 20000 }, { reps: 10, weight: 40 }] }];
  assert.deepEqual(store.closeVisits(burst, 30000, logged), [{ machineId: 'm1', in: 0, out: 9000 }],
    'a set stamped inside the 9 s visit keeps it; m2\'s sets came before and after its visit, an unstamped one counts for nothing, and m1\'s set during it is m1\'s');
  // finishWorkout hands the workout's entries in
  store.saveWorkouts([]);
  const t = Date.now();
  store.finishWorkout({ v: 2, id: 'burst', startedAt: t - 60000, currentMachineId: null,
    plan: [], visits: [{ machineId: 'm1', in: t - 10000, out: t - 2000 }],
    entries: [{ machineId: 'm1', num: 1, label: 'Row', settings: {}, sets: [{ reps: 10, weight: 40, at: t - 5000 }] }] });
  assert.equal(store.getWorkouts().find((w) => w.id === 'burst')?.visits?.length, 1, 'a finished burst keeps its 8 s stop');
  store.saveWorkouts([]);
  assert.deepEqual(store.closeVisits([{ machineId: 'm1', in: 0, out: 8000 }], 30000, logged),
    [{ machineId: 'm1', in: 0, out: 8000 }], 'a set at the very end of the visit is inside it');
  assert.strictEqual(store.closeVisits(burst, 30000), undefined, 'without the entries the old rule holds');
}

const rated = { entries: [
  { machineId: 'm1', sets: [{ reps: 10, weight: 40, at: 100 }, { reps: 8, weight: 45, at: 300 }] },
  { machineId: 'm2', sets: [{ reps: 12, weight: 30, at: 200 }, { reps: 12, weight: 30 }] },
  { machineId: 'c1', cardio: true, sets: [{ distance: 2000, seconds: 600, at: 400 }] },
] };
const ratedSet = store.rateLastSet(rated, 2);
assert.strictEqual(ratedSet, rated.entries[0].sets[1],
  'the newest stamped set across entries — cardio and unstamped sets skipped');
assert.equal(ratedSet.rir, 2);
store.rateLastSet(rated, 1);
assert.equal(ratedSet.rir, 1, 'another value replaces the rating');
store.rateLastSet(rated, 1);
assert.ok(!('rir' in ratedSet), 'the same value again clears it');
assert.ok(rated.entries.every((e) => e.sets.every((st) => !('rir' in st))), 'no other set was touched');
assert.strictEqual(store.rateLastSet(rated, 4), null, 'a value outside 0..3 writes nothing');
assert.strictEqual(store.rateLastSet({ entries: [
  { machineId: 'c1', cardio: true, sets: [{ distance: 1000, seconds: 300, at: 5 }] },
  { machineId: 'm1', sets: [{ reps: 10, weight: 40 }] },
] }, 2), null, 'nothing rateable: null');
// newestStampedSet: the one selection rule behind rateLastSet and the overlay's "Reps left?"
assert.strictEqual(store.newestStampedSet(rated).entry, rated.entries[2], 'without a filter the newest is the cardio bout');
assert.strictEqual(store.newestStampedSet(rated, (e) => !e.cardio).set, rated.entries[0].sets[1], 'a filter skips its entries');
const tie = { entries: [{ machineId: 'a', sets: [{ reps: 1, weight: 1, at: 50 }] }, { machineId: 'b', sets: [{ reps: 2, weight: 2, at: 50 }] }] };
assert.strictEqual(store.newestStampedSet(tie).entry, tie.entries[1], 'a tie goes to the later set (>=)');
assert.strictEqual(store.newestStampedSet({ entries: [{ machineId: 'a', sets: [{ reps: 1, weight: 1 }] }] }), null, 'no stamp: null');
assert.strictEqual(store.newestStampedSet(null), null, 'no workout: null');

const DAY = 86400000;
const moved = {
  id: 'wm', startedAt: 1000, finishedAt: 9000, updatedAt: 7,
  entries: [{ machineId: 'm1', sets: [{ reps: 10, weight: 40, at: 2000 }, { reps: 10, weight: 40 }] }],
  visits: [{ machineId: 'm1', in: 1000, out: 8000 }],
};
store.shiftWorkout(moved, DAY);
assert.deepEqual(moved, {
  id: 'wm', startedAt: 1000 + DAY, finishedAt: 9000 + DAY, updatedAt: 7,
  entries: [{ machineId: 'm1', sets: [{ reps: 10, weight: 40, at: 2000 + DAY }, { reps: 10, weight: 40 }] }],
  visits: [{ machineId: 'm1', in: 1000 + DAY, out: 8000 + DAY }],
}, 'every moment moves by delta; an unstamped set and the sync stamp stay');
const movedBare = { id: 'wn', startedAt: 0, entries: [] };
store.shiftWorkout(movedBare, -5);
assert.deepEqual(movedBare, { id: 'wn', startedAt: -5, entries: [] },
  'a workout without finishedAt or visits gains neither');

// --- grips: the prefill runs per (machine, exercise, grip) ---
{
  const before = store.getWorkouts();
  store.saveWorkouts([
    { id: 'g1', startedAt: 1000, entries: [
      { machineId: 'ct', num: 9, label: 'Cable tower', exercise: 'Pushdown', settings: {}, sets: [{ reps: 12, weight: 20 }] },
      { machineId: 'ct', num: 9, label: 'Cable tower', exercise: 'Pushdown', grip: 'Rope', settings: {}, sets: [{ reps: 12, weight: 25 }] },
    ] },
    { id: 'g2', startedAt: 2000, entries: [
      { machineId: 'ct', num: 9, label: 'Cable tower', exercise: 'Pushdown', grip: 'V-bar', settings: {}, sets: [{ reps: 10, weight: 35 }] },
    ] },
  ]);
  assert.equal(store.lastEntryFor('ct', 'Pushdown', 'Rope').sets[0].weight, 25, 'the rope prefills from the rope');
  assert.equal(store.lastEntryFor('ct', 'Pushdown', 'V-bar').sets[0].weight, 35, 'the V-bar from the V-bar');
  assert.equal(store.lastEntryFor('ct', 'Pushdown').sets[0].weight, 20,
    'no grip prefills from a gripless entry — old data keeps its prefill');
  assert.strictEqual(store.lastEntryFor('ct', 'Pushdown', 'Single handle'), null, 'a grip never trained has none');
  assert.equal(store.lastGripIn(store.getWorkouts(), 'ct', 'Pushdown'), 'V-bar', 'the last grip trained, whichever it was');
  assert.strictEqual(store.lastGripIn(store.getWorkouts(), 'ct', 'Face pull'), null, 'nothing trained: null');
  assert.equal(store.newEntry({ id: 'ct', num: 9, label: 'Cable tower', settingsFields: [] }, 'Pushdown', [], 'Rope').grip,
    'Rope', 'newEntry snapshots the grip');
  assert.equal('grip' in store.newEntry({ id: 'ct', num: 9, label: 'Cable tower', settingsFields: [] }, 'Pushdown'), false,
    'and leaves it out when there is none');
  assert.ok(store.COMMON_GRIPS.includes('Rope') && store.COMMON_GRIPS.includes('V-bar'));
  store.saveWorkouts(before);
}

// --- a backup's tombstones MERGE with the local ones (max `at` per id) ---
// The local ones may not have reached the server yet: a workout deleted
// offline came back when an older backup replaced the sidecar wholesale.
{
  store.clearAll();
  store.saveWorkouts([{ id: 'keep', startedAt: 1, entries: [] }, { id: 'gone', startedAt: 2, entries: [] }]);
  const file = store.exportBackup(); // still holds 'gone', no tombstone for it
  file.tombstones.workouts = [{ id: 'old', at: 50 }, { id: 'both', at: 900 }, { id: 'x"><b>', at: 1 }];
  store.deleteWorkout('gone'); // offline, not pushed
  const deletedAt = store.getTombstones().workouts[0].at;
  const t = store.getTombstones();
  t.workouts.push({ id: 'both', at: 100 });
  store.saveTombstones(t);
  store.importData(JSON.parse(JSON.stringify(file)));
  const byId = Object.fromEntries(store.getTombstones().workouts.map((x) => [x.id, x.at]));
  assert.equal(byId.gone, deletedAt, 'the local, unpushed tombstone survives the restore');
  assert.equal(byId.old, 50, "the file's own tombstones join it");
  assert.equal(byId.both, 900, 'one id on both sides keeps the later `at`');
  assert.equal('x"><b>' in byId, false, 'a tombstone without a safe id is no tombstone');
  const merge = await import(new URL('../app/js/merge.js', import.meta.url).href);
  const after = merge.mergeWorkouts(store.getWorkouts(), [], store.getTombstones().workouts, []);
  assert.deepEqual(after.items.map((w) => w.id), ['keep'], 'so the next merge keeps the deleted workout dead');
  store.clearAll();
}

// --- a gym template on a synced gym is an EDIT, not a restore ---
// It replaces the layout: the machines it drops are tombstoned and what it
// brings is stamped fresh, so a merge with the old remote layout neither
// resurrects the old machines nor lets the remote's older structure win.
{
  store.clearAll();
  const merge = await import(new URL('../app/js/merge.js', import.meta.url).href);
  const realNow = Date.now;
  let clock = 1_800_000_000_000;
  Date.now = () => clock;
  try {
    const old = store.newLayout('Old floor');
    old.machines.push({ id: 'old1', num: 1, label: 'Old press', x: 0, y: 0, w: 4, h: 3, settingsFields: [], muscles: [] });
    store.saveLayout(old);
    const remote = JSON.parse(JSON.stringify(store.getLayout())); // what the server still holds
    clock += 60000;
    let notified = 0;
    const off = store.onStoreChange(() => { notified += 1; });
    const tpl = store.newLayout('Template floor');
    tpl.grid = { w: 30, h: 20 };
    tpl.outline = [{ x: 0, y: 0 }, { x: 30, y: 0 }, { x: 30, y: 20 }, { x: 0, y: 20 }];
    tpl.machines.push({ id: 'tpl1', num: 1, label: 'New press', x: 2, y: 2, w: 4, h: 3, settingsFields: [], muscles: [] });
    store.importData({ app: 'gymii', kind: 'gym-template', v: 1, gym: tpl });
    off();
    assert.ok(notified >= 1, 'a template import notifies — sync pushes it');
    assert.equal('updatedAt' in tpl.machines[0], false, "the caller's object is not stamped");
    const local = store.getLayout();
    assert.equal(local.updatedAt, clock, 'the structure is stamped fresh');
    assert.equal(local.machines[0].updatedAt, clock, 'so is every machine it brings');
    assert.deepEqual(store.getTombstones().machines.map((x) => x.id), ['old1'], 'the dropped machine is tombstoned');
    const merged = merge.mergeLayout(local, remote, store.getTombstones(), {});
    assert.deepEqual(merged.merged.machines.map((m) => m.id), ['tpl1'], 'after a merge the old machine stays gone');
    assert.equal(merged.merged.name, 'Template floor', 'and the template structure wins over the older remote one');
    assert.deepEqual(merged.merged.grid, { w: 30, h: 20 });
  } finally {
    Date.now = realNow;
  }
  store.clearAll();
}

// --- the queued blob deletes are gymii data: counted, and reset ---
{
  store.clearAll();
  const empty = store.storedBytes();
  store.savePendingDeletes([{ server: 'https://sync.example', token: 't'.repeat(500), remoteId: 'r1' }]);
  assert.ok(store.storedBytes() - empty > 500, 'storedBytes counts gymii.sync.pendingDeletes');
  store.clearAll();
  assert.equal(mem.has('gymii.sync.pendingDeletes'), false, 'a factory reset takes the queue (and its tokens) too');
}

// --- a corrupt stored value is moved aside, never silently overwritten ---
// read() used to hand back the fallback with no signal, and the next save
// wrote [new] over the only copy of what was left. The raw string now MOVES
// to <key>.corrupt: the original key is absent afterwards, so nothing can
// overwrite it and no spare quota is needed.
const w1 = { id: 'w1', startedAt: 1000, finishedAt: 2000, entries: [{ machineId: 'm1', num: 1, label: 'Row', settings: {}, sets: [{ reps: 5, weight: 20 }] }] };
{
  store.clearAll();
  const gid = store.getGyms().activeId;
  const key = `gymii.${gid}.workouts`;
  store.saveWorkouts([w1]);
  const truncated = mem.get(key).slice(0, -7);
  assert.throws(() => JSON.parse(truncated), 'the fixture really is corrupt');
  mem.set(key, truncated);
  store.finishWorkout({ id: 'a1', startedAt: 3000, entries: [{ machineId: 'm1', num: 1, label: 'Row', settings: {}, sets: [{ reps: 8, weight: 25 }] }] });
  assert.equal(mem.get(`${key}.corrupt`), truncated, 'corrupt workouts value is moved, not overwritten');
  assert.equal(store.getWriteError()?.name, 'Corrupt', 'and the user is told: the notice survives the save that follows');
  assert.deepEqual(store.getWorkouts().map((w) => w.id), ['a1'], 'the app carries on with the fallback');

  // a second corruption never overwrites the first copy
  const again = '[{"id":"w2"';
  mem.set(key, again);
  store.getWorkouts();
  assert.equal(mem.get(`${key}.corrupt`), truncated, 'the earlier copy stays');
  const stamped = [...mem.keys()].filter((k) => k.startsWith(`${key}.corrupt.`));
  assert.equal(stamped.length, 1, 'the new one lands under a timestamped key');
  assert.equal(mem.get(stamped[0]), again);
  assert.equal(mem.has(key), false, 'the original key is gone after the move');
  // the very same raw value again: the copy exists, the original just goes
  mem.set(key, again);
  store.getWorkouts();
  assert.equal([...mem.keys()].filter((k) => k.startsWith(`${key}.corrupt`)).length, 2,
    'the same corrupt value again does not stack copies');
  assert.equal(mem.has(key), false);
  store.clearAll();
}

// the notice of one key is not cleared by a good write of another
{
  store.clearAll();
  const gid = store.getGyms().activeId;
  mem.set(`gymii.${gid}.plans`, '[{"id":"p1"');
  store.getPlans();
  assert.equal(store.getWriteError()?.name, 'Corrupt');
  store.saveWorkouts([w1]);
  store.saveSettings({ ...store.getSettings(), weightStep: 5 });
  assert.equal(store.getWriteError()?.name, 'Corrupt', 'writes of other keys leave the notice up');
  failWritesAfter(0);
  assert.throws(() => store.saveWorkouts([w1]), /quota/i);
  assert.equal(store.getWriteError()?.name, 'QuotaExceededError', 'a refused write shows its own failure');
  failWritesAfter();
  store.saveWorkouts([w1]);
  assert.equal(store.getWriteError()?.name, 'Corrupt', 'and the notice is back once writes work again');
  store.clearAll();
  assert.equal(store.getWriteError(), null, 'the factory reset takes the notice with the copies');
}

// a corrupt value bigger than half the quota is still moved: no second copy
// is needed next to it
{
  store.clearAll();
  const gid = store.getGyms().activeId;
  const key = `gymii.${gid}.workouts`;
  const big = `[{"id":"${'x'.repeat(600)}"`;
  mem.set(key, big);
  const used = [...mem].reduce((n, [k, v]) => n + k.length + v.length, 0);
  limitBytes(used + 80); // a copy beside the original (600+ more) cannot fit
  try {
    assert.throws(() => localStorage.setItem('probe', big), /quota/i, 'the fixture quota really refuses a copy');
    assert.deepEqual(store.getWorkouts(), []);
    assert.equal(mem.get(`${key}.corrupt`), big, 'moved although it is over half the quota');
    assert.equal(mem.has(key), false);
    assert.equal(store.getWriteError()?.name, 'Corrupt');
  } finally {
    limitBytes();
  }
  store.clearAll();
}

// a write with no read before it (import, setUnit, sync) moves the corrupt
// value instead of replacing it
{
  store.clearAll();
  const gid = store.getGyms().activeId;
  const key = `gymii.${gid}.workouts`;
  const bad = '[{"id":"old"';
  mem.set(key, bad);
  store.importData({ app: 'gymii', v: 2, kind: 'backup', workouts: [w1], plans: [], settings: {} });
  assert.equal(mem.get(`${key}.corrupt`), bad, 'the import moved the corrupt value first');
  assert.deepEqual(store.getWorkouts().map((w) => w.id), ['w1'], 'then wrote the imported history');
  mem.set(`gymii.${gid}.plans`, '[{"id":"p"');
  store.savePlans([]);
  assert.equal(mem.get(`gymii.${gid}.plans.corrupt`), '[{"id":"p"', 'a bare save does the same');
  store.clearAll();
}

// a move that cannot write the copy puts the original back and says so
{
  store.clearAll();
  const gid = store.getGyms().activeId;
  const key = `gymii.${gid}.workouts`;
  const bad = '[{"id":"x"';
  mem.set(key, bad);
  const realSet = localStorage.setItem;
  localStorage.setItem = (k, v) => {
    if (k.includes('.corrupt')) throw new DOMException('quota exceeded', 'QuotaExceededError');
    realSet(k, v);
  };
  try {
    assert.deepEqual(store.getWorkouts(), [], 'a read still hands back the fallback');
    assert.equal(mem.get(key), bad, 'the original is back where it was');
    assert.equal(store.getWriteError()?.name, 'QuotaExceededError', 'and the failure is announced');
    assert.throws(() => store.saveWorkouts([w1]), /quota/i, 'a save is refused, not written over it');
    assert.equal(mem.get(key), bad, 'still untouched');
  } finally {
    localStorage.setItem = realSet;
  }
  store.saveWorkouts([w1]);
  assert.equal(mem.get(`${key}.corrupt`), bad, 'once the copy fits, the next save moves it first');
  store.clearAll();
}

// setUnit completes with a corrupt value present: no gym is locked
{
  store.clearAll();
  const g1 = store.getGyms().activeId;
  const g2 = store.createGym('Second');
  const lift = { id: 'u1', startedAt: 1, finishedAt: 2, entries: [{ machineId: 'm1', num: 1, label: 'Row', settings: {}, sets: [{ reps: 5, weight: 100 }] }] };
  store.setActiveGym(g2);
  store.saveWorkouts([lift]);
  mem.set(`gymii.${g1}.workouts`, '[{"id":"x"');
  const unit = store.getSettings().unit === 'kg' ? 'lbs' : 'kg';
  store.setUnit(unit);
  assert.equal(store.getSettings().unit, unit, 'the unit switch went through');
  assert.notEqual(store.getWorkouts()[0].entries[0].sets[0].weight, 100, 'the healthy gym was converted');
  assert.equal(mem.get(`gymii.${g1}.workouts.corrupt`), '[{"id":"x"', 'and the corrupt value is set aside');
  store.clearAll();
}

// after a reload nothing has been read yet: the copy alone says it
{
  store.clearAll();
  const seen = [];
  const off = store.onWriteError((e) => seen.push(e?.name));
  store.announceQuarantined();
  assert.deepEqual(seen, [], 'no copy, no notice');
  mem.set('gymii.abc.workouts.corrupt.1700000000000', '[{"id":"w1"');
  store.announceQuarantined();
  off();
  assert.deepEqual(seen, ['Corrupt'], 'a copy from an earlier session is announced at startup');
  assert.equal(store.getWriteError()?.name, 'Corrupt');
  store.clearAll();
}

// a corrupt gym registry must not orphan the gyms it listed
{
  store.clearAll();
  const gid = store.getGyms().activeId;
  store.saveWorkouts([w1]);
  const truncated = mem.get('gymii.gyms').slice(0, -5);
  mem.set('gymii.gyms', truncated);
  const gyms = store.getGyms();
  assert.equal(gyms.activeId, gid, 'the old gym is found again, not replaced by a freshly minted one');
  assert.deepEqual(gyms.list.map((g) => g.id), [gid]);
  assert.deepEqual(store.getWorkouts().map((w) => w.id), ['w1'], 'and its history is still there');
  assert.equal(mem.get('gymii.gyms.corrupt'), truncated, 'the raw registry is kept');
  assert.equal(store.getWriteError()?.name, 'Corrupt');
  store.clearAll();
  // nothing to rebuild from: a gym is minted as before
  mem.set('gymii.gyms', '{"v":1,');
  const fresh = store.getGyms();
  assert.equal(fresh.list.length, 1, 'with no gym keys at all a new gym is minted');
  store.clearAll();
}

// quarantined copies are gymii data: a gym's delete and the factory reset take them
{
  store.clearAll();
  const keep = store.getGyms().activeId;
  const gone = store.createGym('Doomed');
  const goneKey = `gymii.${gone}.workouts`;
  mem.set(goneKey, '[{"id":"w1"');
  store.setActiveGym(gone);
  store.getWorkouts();
  mem.set(`${goneKey}.corrupt.1700000000000`, 'older');
  mem.set(`gymii.${keep}.plans.corrupt`, '[{"id":"p1"'); // another gym's copy stays
  assert.ok(mem.has(`${goneKey}.corrupt`), 'the fixture quarantined the value');
  assert.equal(store.deleteGym(gone), true);
  assert.deepEqual([...mem.keys()].filter((k) => k.includes(gone)), [], 'a deleted gym leaves no copy behind');
  assert.ok(mem.has(`gymii.${keep}.plans.corrupt`), 'the other gym is untouched');
  mem.set('gymii.settings.corrupt', '{"unit"');
  mem.set('gymii.gyms.corrupt.1700000000000', '{"v":1,');
  store.clearAll();
  assert.deepEqual([...mem.keys()].filter((k) => k.includes('.corrupt')), [], 'a factory reset takes every copy');
}

// a rebuilt registry gets no demo flag: the data cannot prove one (an
// imported demo backup carries demo- ids into a real gym)
{
  store.clearAll();
  const demo = await import(new URL('../app/js/demo.js', import.meta.url).href);
  const { gymId } = demo.loadDemoData();
  mem.set('gymii.gyms', mem.get('gymii.gyms').slice(0, -5));
  const rebuilt = store.getGyms();
  assert.deepEqual(rebuilt.list.map((g) => [g.id, g.demo]), [[gymId, undefined]],
    'demo ids in the data do not make the gym a demo gym');
  store.clearAll();
}

console.log('store roundtrip: all assertions passed');
