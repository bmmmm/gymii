import {
  getLayout, saveLayout, getSettings, saveSettings, getActive, saveActive, finishWorkout,
  getWorkouts, getPlans, savePlan, uid,
  usageByMachine, layoutMuscles, distUnit, defaultDistance, newLayout, addMachine, nextNum,
  ensureMachine, addMachineVariant, bindItemTo, machineTrainedWhole, newEntry, nameChipsFor, skipPlanDay, machineBrand,
  newestStampedSet, setAssistGoal, COMMON_GRIPS,
  switchMachine, rateLastSet, usageByMuscle, MUSCLE_GROUPS, setGoalFor, setTargetSets, lastEntryIn, lastGripIn,
  webUrl,
} from './store.js';
import { planFromText } from './plantext.js';
import { todayStatus } from './weekday.js';
import { drawLayout, usagePayload, findMachineByNum } from './map.js';
import { ambientWorkoutStart, ambientFinished } from './sync.js';
import { renderPlanBuilder, DAY_LABELS } from './plan.js';
import { focusMachine } from './gym.js';
import {
  esc, fmtDuration, workoutTotals, setStr, twoTapConfirm, stepperField, plural, machineChain,
  minsBetween,
  primeAudio, playTimerSound, keepInView, parseDuration, parseDistance, hintHtml, fieldValue,
  variantStr, entryKind, machineIcon, minimalToggleHtml, wireMinimalToggle, labelOf,
} from './ui.js';
import { ensurePersisted } from './persist.js';
import { loadDemoData } from './demo.js';
import {
  insights, inBusyWindow, sameSeries, assistGoalAt, closerStop, walkSaving, walksCached, walkableGrid,
  transitionCounts,
} from './stats.js';

// Active workout shape:
//   { v: 2, id, startedAt, plan: [{machineId, exercise|null, target?, free?}…],
//     currentMachineId|null, currentExercise|null, entries: [] }
// plan is the guided order — one slot per (machine, exercise) pair when
// repeating a workout (so "Next:" walks every exercise of a multi-exercise
// machine), growing as machines are opened in a free workout. exercise null
// means the slot covers the whole machine. currentMachineId null shows the
// workout overview hub instead of a machine's logging screen. Slots started
// from a stored plan may carry a target ({sets,reps,weight} or
// {distance,seconds}, or sets-only {sets} once the goal was changed on the
// log screen) — older/free slots simply lack the key. A slot grown by
// OPENING a machine (log screen, overview picker, the picker's start)
// carries `free: true`: with no set logged it is where you merely stood,
// not a commitment — nextOpenSlot skips it, the overview still lists it.
// Slots built from a source (plan or repeat) carry no marker.
// Each entry.sets item ({ reps, weight } or { distance, seconds }) also
// carries `at` — epoch ms stamped via `Date.now()` when the set is logged.
// Sets logged before this feature lack `at`; consumers must guard for it.

// Train-tab internal screen state: when set, the start screen yields to
// the plan builder ({ planId|null, notice }). An active workout still
// outranks it — a mid-workout AI import just saves the plan silently.
let builder = null;

// Lets ai.js hand an imported plan over for review before switching the
// hash to #train (module state survives; the app never reloads between tabs).
export function openPlanBuilder(planId, notice = '') {
  builder = { planId, notice };
}

// The builder's open state, or null — for Minimal mode, which renders the
// Train route WITHOUT this module's screens: a plan handed over by the AI
// import, or left half-built before Minimal went on, would wait there
// unseen. Minimal says so and offers the way back (minimal.js).
export const openBuilder = () => builder;

// Which non-workout, non-builder screen the Train tab shows. Layered UNDER
// builder/active in screenKey's priority — exactly like builder already
// sits under active — so the AI-import and mid-workout paths never consult
// it. Exported setters, not the variable, so the tests (and any future
// caller) can navigate without reaching into module internals.
let screen = 'hub'; // 'hub' | 'start' | 'plans'

export function goToHub() { screen = 'hub'; }
export function goToStart() { screen = 'start'; }
export function goToPlans() { screen = 'plans'; }

// Locker number noted on the start screen, before any workout exists —
// consumed by the next startWorkoutFrom, whichever way the workout then
// starts (machine pick, plan button, repeat, quick start), so the number
// lives on the workout itself from its first second.
let pendingLocker = '';
// `${workoutId}:${machineId}` whose "+ Grip" picker on the log screen is
// open (null = none); renderLog drops it on any other machine or workout.
let gripPicker = null;

// One plan item per (machine, exercise) pair of a past workout, deduped —
// the seed for "turn this routine into a plan". Targets are NOT set here;
// the builder seeds them from the machine's own history, which is exactly
// what this routine last did.
function planSeedFrom(workout, layout) {
  const pairs = workout.entries
    .filter((e) => e.sets.length)
    .map((e) => {
      const machine = layout.machines.find((m) => m.id === e.machineId);
      return machine ? {
        machineId: e.machineId,
        exercise: machine.exercises?.includes(e.exercise) ? e.exercise : null,
        ...(machine.grips?.includes(e.grip) ? { grip: e.grip } : {}),
      } : null;
    })
    .filter(Boolean);
  return pairs.filter((p, i) => pairs.findIndex((q) => sameSlot(q, p)) === i);
}

// One (machine, exercise, grip) triple — the identity of a slot or plan item.
const sameSlot = (a, b) => a.machineId === b.machineId
  && (a.exercise ?? null) === (b.exercise ?? null) && (a.grip ?? null) === (b.grip ?? null);
const sameTarget = (a, b) => ['sets', 'reps', 'weight', 'distance', 'seconds']
  .every((k) => (a.target?.[k] ?? null) === (b.target?.[k] ?? null));
// `b` counts everything `a` counts and more: a missing exercise or grip on
// `b` is a wildcard. A broader slot next to a narrower sibling would count
// the same sets twice.
const broaderThan = (b, a) => a !== b && a.machineId === b.machineId && !sameSlot(a, b)
  && (b.exercise == null || b.exercise === a.exercise) && (b.grip == null || b.grip === a.grip);
// switchMachine's grip option for a slot: its own grip, or — a wildcard
// slot — left for the log screen to resolve
const slotGrip = (slot) => (slot?.grip != null ? { grip: slot.grip } : {});

// Which screen of the Train tab is on show. The tab renders its screens
// into one container, so a changed key means NAVIGATION (hub → start →
// log → bind → overview) and the new screen must start at the top; an
// unchanged key means an in-place update, where the scroll position
// belongs to the user and must be left alone. Without this you arrive on
// a fresh screen still scrolled to wherever the previous one stood.
// Exported for the tests.
export const screenKey = (active, builder, screen) => {
  if (active) {
    if (active.binding != null) return `bind:${active.binding}`;
    return active.currentMachineId
      ? `log:${active.currentMachineId}:${active.currentExercise ?? ''}`
      : 'overview';
  }
  return builder ? `builder:${builder.planId ?? 'new'}` : (screen ?? 'hub');
};

let lastScreenKey = null;

// Nothing to start yet: no workout running, no plan being built or saved,
// no machine. The Train tab shows the first-run screen then, and app.js
// opens the tour in front of it on a device's very first start.
export const isFirstRun = () => {
  const layout = getLayout();
  return !getActive() && !builder && !getPlans().length && (!layout || !layout.machines.length);
};

export function renderTrain(root, message = '') {
  const layout = getLayout();
  const active = getActive();
  // Reset BEFORE the render: the old (tall) content is still in place, so
  // the container can actually scroll to the top, and replacing the markup
  // afterwards leaves it there.
  const key = screenKey(active, builder, screen);
  if (key !== lastScreenKey && root.scrollTop) root.scrollTop = 0;
  lastScreenKey = key;
  syncWorkoutLock();
  // An in-progress workout outranks onboarding: machines can be wiped
  // mid-workout by an import or a gym edit, and the quick start must
  // never overwrite logged sets. The plan builder outranks it too — a plan
  // is exactly what someone without a gym starts with — and so does a
  // SAVED plan: once one exists there is something to start, and sending
  // its owner back to the first-run screen would hide it.
  if (isFirstRun()) {
    renderOnboarding(root, message);
    return;
  }
  if (active) {
    if (!active.plan) { // migrate a pre-plan active workout
      active.plan = active.queue || active.entries.map((e) => e.machineId);
      saveActive(active);
    }
    if (active.plan.some((p) => typeof p === 'string')) { // machineIds → slots
      active.plan = active.plan.map((p) =>
        (typeof p === 'string' ? { machineId: p, exercise: null } : p));
      saveActive(active);
    }
    // an unbound slot answers "which machine is this?" before it can log
    if (active.binding != null) renderBind(root, layout, active);
    else if (active.currentMachineId) renderLog(root, layout, active, null, message);
    else renderOverview(root, layout, active, message);
  } else if (builder) {
    // the second onClose arg is a plan to start right away (Save & start —
    // plan.js can't call startWorkoutFrom without an import cycle)
    renderPlanBuilder(root, builder, (message2 = '', startPlan = null) => {
      builder = null;
      if (startPlan) {
        startWorkoutFrom({
          planId: startPlan.id,
          ...(startPlan.name ? { name: startPlan.name } : {}),
          entries: startPlan.items,
        });
      }
      renderTrain(root, startPlan ? '' : message2);
    });
  } else if (screen === 'plans') {
    renderPlans(root, layout, message);
  } else if (screen === 'start') {
    renderStart(root, layout, message);
  } else {
    renderHub(root, layout, message);
  }
}

// Start a guided workout from a past one (or empty/free with one machine).
// Exported so History can offer "repeat this workout" too.
export function startWorkoutFrom(source, firstMachineId = null) {
  // freshen from the other devices before training starts — fire and
  // forget, a workout must never wait for the network (M2)
  ambientWorkoutStart();
  let layout = getLayout();
  // A plan of unbound items can be started before any gym exists; every
  // screen below this point assumes one, so it gets created empty here
  // (the gym does the same on first visit) and grows as slots bind.
  if (!layout) { layout = newLayout(); saveLayout(layout); }
  // One plan slot per (machine, exercise, grip, target), deduped — the guided flow
  // then walks every exercise of a multi-exercise machine. An exercise the
  // machine no longer offers falls back to a whole-machine slot, and such
  // machine slots are dropped again when exercise slots for the same
  // machine exist (the overview would double-report their sets).
  // Unbound items pass through untouched: they carry a name instead of a
  // machine and are deduped by nothing — two "Leg press" lines are two
  // real slots until each is bound.
  const pairs = (source?.entries ?? [])
    .map((e, i) => {
      if (!e.machineId) {
        return e.name
          ? {
            machineId: null, name: e.name, exercise: e.exercise ?? null,
            ...(e.grip ? { grip: e.grip } : {}),
            ...(e.num != null ? { num: e.num } : {}),
            ...(e.target ? { target: e.target } : {}),
            // which stored item this slot came from — two lines may share
            // a name, and the binding is written back into THIS one
            ...(source.planId ? { itemIdx: i } : {}),
          } : null;
      }
      const machine = layout.machines.find((m) => m.id === e.machineId);
      if (!machine) return null;
      const exercise = machine.exercises?.includes(e.exercise) ? e.exercise : null;
      const grip = machine.grips?.includes(e.grip) ? e.grip : null;
      // a stored plan's items carry their target through to the slot
      return {
        machineId: e.machineId, exercise, ...(grip ? { grip } : {}),
        ...(e.target ? { target: e.target } : {}),
      };
    })
    .filter(Boolean);
  // only an exact repeat goes: twins with different targets are two blocks
  const plan = pairs
    .filter((p, i) => !p.machineId
      || pairs.findIndex((q) => q.machineId && sameSlot(q, p) && sameTarget(q, p)) === i)
    .filter((p) => !p.machineId || !pairs.some((q) => q.machineId && broaderThan(p, q)));
  // a machine merely started AT is a free slot (see the shape note above)
  if (firstMachineId && !plan.some((p) => p.machineId === firstMachineId)) {
    plan.push({ machineId: firstMachineId, exercise: null, free: true });
  }
  // A plan whose first stop has no machine yet opens on that question
  // instead of on the overview: "which machine is this?" is the only thing
  // standing between the tap and the first set. Starting AT a machine
  // (the picker) always overrules it — that machine is the answer.
  const openBind = !firstMachineId && plan[0] && !plan[0].machineId;
  const startedAt = Date.now();
  const active = {
    v: 2, id: uid(), startedAt,
    // repeating a named workout keeps its identity — without this the
    // routine group would split into a named and an unnamed half
    ...(source?.name ? { name: source.name } : {}),
    // the plan this came from, so a slot bound on the floor can be
    // written back into it (asked once, not once per workout)
    ...(source?.planId ? { planId: source.planId } : {}),
    // a locker noted on the start screen moves onto the workout
    ...(pendingLocker ? { locker: pendingLocker } : {}),
    plan,
    ...(openBind ? { binding: 0 } : {}),
    currentMachineId: null, // switchMachine below opens the first visit
    currentExercise: null,
    entries: [],
  };
  // the first machine's visit begins with the workout itself
  switchMachine(active, firstMachineId ?? plan[0]?.machineId ?? null,
    firstMachineId ? null : plan[0]?.exercise ?? null,
    { now: startedAt, ...(firstMachineId ? {} : slotGrip(plan[0])) });
  saveActive(active);
  pendingLocker = '';
}

const weekdayName = (date) => date.toLocaleDateString('en-GB', { weekday: 'long' });

const soon = (date) => {
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  return date.toDateString() === tomorrow.toDateString()
    ? 'tomorrow' : `on ${weekdayName(date)}`;
};

// "what today is about", in one stated sentence. Never scolds: a missed
// day is reported like a fact, and a day with nothing on it is told as
// the good news it is, not as an empty slot.
function statusLine(status) {
  const name = status.plan.name ? esc(status.plan.name) : 'Your plan';
  if (status.state === 'due') {
    return `<p class="day-status">${weekdayName(status.due)} — <strong>${name}</strong> is on.</p>`;
  }
  if (status.state === 'done') {
    return `<p class="day-status done">✓ <strong>${name}</strong> done today.${status.next
      ? ` Next one ${soon(status.next)}.` : ''}</p>`;
  }
  if (status.state === 'missed') {
    return `<p class="day-status missed"><strong>${name}</strong> was on
      ${weekdayName(status.due)}.
      <button type="button" id="skip-day" class="linkish">Skip this week</button></p>`;
  }
  // rest
  return `<p class="day-status">Rest day. <strong>${name}</strong> is next,
    ${soon(status.next)}.</p>`;
}

// statusLine's plain-text twin for surfaces that cannot carry markup or a
// nested control — the hub's hero tile is itself a <button>, so no
// <strong> and no inline skip button. Returns an UNESCAPED string; the
// caller escapes at interpolation time.
function statusText(status) {
  const name = status.plan.name || 'Your plan';
  if (status.state === 'due') return `${weekdayName(status.due)} — ${name} is on`;
  if (status.state === 'done') {
    return `✓ ${name} done today${status.next ? ` · next ${soon(status.next)}` : ''}`;
  }
  if (status.state === 'missed') return `${name} was on ${weekdayName(status.due)}`;
  return `Rest day — ${name} is next ${soon(status.next)}`;
}

// --- start screen ---

// Distinct machine nums of a plan, in item order — the plan-list twin of
// machineChain (which reads a workout's entries).
const planChain = (plan, layout) => [...new Set(plan.items
  .map((it) => layout?.machines.find((m) => m.id === it.machineId))
  .filter(Boolean).map((m) => `#${esc(m.num)}`))].join(' → ');

// "last done" for a plan comes from history via its name
const planLastDone = (workouts, p) => (p.name
  ? workouts.findLast((w) => w.name === p.name) ?? null : null);

// plans tagged with today's weekday float to the top (stable sort keeps
// the stored order within each group)
const isTodayPlan = (p) => (p.days?.includes(new Date().getDay()) ? 1 : 0);
const sortPlansToday = (plans) => plans.slice().sort((a, b) => isTodayPlan(b) - isTodayPlan(a));

const lastWorkoutLabel = (w) => `last: ${w.name ? w.name : machineChain(w)} · ${new Date(w.startedAt)
  .toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}`;

const startPlanWorkout = (root, plan) => {
  startWorkoutFrom({
    planId: plan.id,
    ...(plan.name ? { name: plan.name } : {}),
    entries: plan.items,
  });
  renderTrain(root);
};

// Shared "Planned workouts" card — the start screen and the hub's Plans
// screen render the identical list, so its markup and wiring live once.
function planListCard(layout, plans, workouts) {
  const sortedPlans = sortPlansToday(plans);
  // plans whose workouts keep walking back to a machine (stats.js route
  // rule) — a word on the row, the builder has the line and its ↗
  // (only a NAMED plan can be one: no name, no rules run at all)
  const toReorder = new Set(plans.some((p) => p.name)
    ? insights(workouts, layout, getSettings(), { plans })
      .filter((it) => it.kind === 'route' && it.workout).map((it) => it.workout) : []);
  const html = `
    <section class="card">
      <h2>Planned workouts</h2>
      <div id="plan-list">
        ${sortedPlans.map((p) => {
    const done = planLastDone(workouts, p);
    // counted as exercises, not machines: an unbound item is a real part
    // of the plan that simply has no machine yet
    const count = p.items.length;
    const open = p.items.filter((it) => !it.machineId).length;
    return `<div class="recent-row">
          <button type="button" class="recent-info row-open" data-pid="${esc(p.id)}">
            <span class="row-text">
              <strong>${p.name ? esc(p.name) : planChain(p, layout) || 'Unnamed plan'}${isTodayPlan(p)
    ? ' <span class="muted">· today</span>' : ''}</strong>
              <span class="muted">${p.name && planChain(p, layout) ? `${planChain(p, layout)} · ` : ''}${plural(count, 'exercise')}${open
    ? ` · ${open} to assign` : ''}${p.days?.length
    ? ` · ${p.days.map((d) => DAY_LABELS[d]).join(' ')}` : ''}${done
    ? ` · last: ${new Date(done.startedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}` : ''}${
  toReorder.has(p.name) ? ' · reorder?' : ''}</span>
            </span>
            <span class="row-chevron" aria-hidden="true">›</span>
          </button>
          <button class="btn btn-inline plan-start" data-pid="${esc(p.id)}">Start</button>
        </div>`;
  }).join('')}
      </div>
      <button id="plan-new" class="btn">+ Plan a workout</button>
      ${plans.length ? '' : `<p class="muted">Write down the workout you already
        have — one exercise per line — or pick machines by muscle. Set target
        sets × reps × weight, then start it any day.
        (Your AI can draft one too, via the AI tab.)</p>`}
    </section>`;
  const wire = (root) => {
    // delegated: the stubbed test DOM (and less wiring) both prefer one
    // listener on the list over one per row
    // tapping the row itself opens the plan's settings; the button starts it
    root.querySelector('#plan-list').addEventListener('click', (e) => {
      const btn = e.target.closest('.plan-start, .row-open');
      if (!btn) return;
      const plan = plans.find((p) => p.id === btn.dataset.pid);
      if (!plan) return;
      if (btn.classList.contains('row-open')) {
        builder = { planId: plan.id, notice: '' };
        renderTrain(root);
        return;
      }
      startPlanWorkout(root, plan);
    });
    root.querySelector('#plan-new').addEventListener('click', () => {
      builder = { planId: null, notice: '' };
      renderTrain(root);
    });
  };
  return { html, wire };
}

// --- train hub ---

// The tab's neutral landing: one hero into the merged start flow (machine
// or plan — renderStart carries both) plus small tiles to the areas that
// used to hide further down the page or behind Settings. Deliberately
// nothing else ON A PHONE — the hub navigates, the screens behind it do the
// work. A desktop window has the room the phone lacks: `.hub-desk` (hidden
// below 960px, style.css) puts the plans and the latest workouts one click
// closer. It is always rendered, so a resized window needs no re-render.
function renderHub(root, layout, message) {
  const plans = getPlans();
  const workouts = getWorkouts();
  const last = workouts[workouts.length - 1] ?? null;
  const s = getSettings();
  const planCard = planListCard(layout, plans, workouts);
  const recent = workouts.slice(-5).reverse();
  const status = todayStatus(plans, workouts);
  const heroSub = status ? statusText(status)
    : last ? lastWorkoutLabel(last)
      : 'Tap to start your first workout';

  // the Minimal switch sits ON the view it changes (ui.js minimalToggleHtml)
  root.innerHTML = `
    <div class="view-head"><h1>Train</h1>${minimalToggleHtml(false)}</div>
    ${message ? `<p class="notice" role="status">${esc(message)}</p>` : ''}
    <div class="tile-grid">
      <button type="button" class="tile hero" id="hub-start">
        <span class="tile-icon">▶</span>
        <span class="tile-title">Start training</span>
        <span class="tile-sub">${esc(heroSub)}</span>
      </button>
      <button type="button" class="tile" id="hub-plans">
        <span class="tile-icon">📋</span>
        <span class="tile-title">Plans</span>
        <span class="tile-sub">${plural(plans.length, 'plan')}</span>
      </button>
      <button type="button" class="tile" id="hub-gym">
        <span class="tile-icon">🗺</span>
        <span class="tile-title">Gym</span>
        <span class="tile-sub">${layout?.machines.length
    ? plural(layout.machines.length, 'machine') : 'Draw your gym'}</span>
      </button>
      <button type="button" class="tile wide" id="hub-history">
        <span class="tile-icon">📅</span>
        <span class="tile-title">History</span>
        <span class="tile-sub">${last ? esc(lastWorkoutLabel(last)) : 'No workouts yet'}</span>
      </button>
    </div>
    <div class="cols hub-desk">
      ${planCard.html}
      ${recent.length ? `
      <section class="card">
        <h2>Latest workouts</h2>
        ${recent.map((w) => {
    const totals = workoutTotals(w, s);
    const chain = machineChain(w);
    return `<div class="recent-row hub-recent">
          <span class="row-text">
            <strong>${new Date(w.startedAt).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })}${w.name
    ? ` <span class="muted">· ${esc(w.name)}</span>` : ''}</strong>
            <span class="muted">${[chain, totals].filter(Boolean).join(' · ')}</span>
          </span>
        </div>`;
  }).join('')}
        <button type="button" id="hub-all-workouts" class="btn">All of History ›</button>
      </section>` : ''}
    </div>`;

  root.querySelector('#hub-start').addEventListener('click', () => {
    screen = 'start';
    renderTrain(root);
  });
  root.querySelector('#hub-plans').addEventListener('click', () => {
    screen = 'plans';
    renderTrain(root);
  });
  // real route changes — the hash router takes it from here
  root.querySelector('#hub-gym').addEventListener('click', () => { location.hash = '#gym'; });
  root.querySelector('#hub-history').addEventListener('click', () => { location.hash = '#history'; });
  planCard.wire(root);
  root.querySelector('#hub-all-workouts')?.addEventListener('click', () => { location.hash = '#history'; });
  wireMinimalToggle(root);
}

// The Plans tile's own screen: just the shared card, nothing of the start
// screen — the hero and the Plans tile must lead to distinct places.
function renderPlans(root, layout, message) {
  const { html, wire } = planListCard(layout, getPlans(), getWorkouts());
  root.innerHTML = `
    <button type="button" id="back-hub" class="back-row">‹ Train</button>
    <h1>Plans</h1>
    ${message ? `<p class="notice" role="status">${esc(message)}</p>` : ''}
    ${html}`;
  root.querySelector('#back-hub').addEventListener('click', () => {
    screen = 'hub';
    renderTrain(root);
  });
  wire(root);
}

function renderStart(root, layout, message) {
  const workouts = getWorkouts();
  const last = workouts[workouts.length - 1];
  const s = getSettings();
  const plans = getPlans();
  // A plan OWNS its routine, so the derived row never duplicates it. Two
  // ways it can: by name (workouts logged from it carry the plan's name)
  // or by covering exactly the same machines — which is what happens the
  // moment a routine is turned INTO a plan.
  const planNames = new Set(plans.map((p) => p.name).filter(Boolean));
  const machineSetKey = (ids) => [...new Set(ids.filter(Boolean))].sort().join('|');
  const planMachineSets = new Set(
    plans.map((p) => machineSetKey(p.items.map((it) => it.machineId))).filter(Boolean));

  // Easy starting points: the latest workout gets the big button, and
  // every DIFFERENT machine set in history (a push/pull/legs rotation,
  // say) gets its own start row — routines emerge from the log, no
  // manual routine management. Keyed on machine IDs, not the displayed
  // #num chain, so renumbering in the gym doesn't split a routine.
  // An optional workout name outranks that chain: two routines on the
  // same machines but with different exercises stay apart once named.
  // Unnamed, the key is the machine SET (sorted), not the order trained:
  // A→B and B→A are one routine, one row.
  const routineKey = (w) => (w.name
    ? `name:${w.name}`
    : machineSetKey(w.entries.map((e) => e.machineId)));
  const routines = [];
  const seen = new Set(last ? [routineKey(last)] : []);
  for (let i = workouts.length - 2; i >= 0 && routines.length < 4; i--) {
    const w = workouts[i];
    const key = routineKey(w);
    if (seen.has(key) || (w.name && planNames.has(w.name))
      || planMachineSets.has(machineSetKey(w.entries.map((e) => e.machineId)))) continue;
    seen.add(key);
    routines.push(w);
  }

  const sortedPlans = sortPlansToday(plans);

  // What today is about, if any plan carries weekdays at all.
  const status = todayStatus(plans, workouts);

  // Plan-first: for a plan follower the most relevant plan IS the workout.
  // The weekday status decides it when there is one — what's due today, or
  // what was missed this cycle. Otherwise (no weekdays anywhere) it falls
  // back to the most recently done plan. It gets the big button; "Repeat
  // last workout" yields, and drops entirely when the last workout came
  // from that same plan (it would start the same thing).
  const statusPlan = status && (status.state === 'due' || status.state === 'missed')
    ? status.plan : null;
  const primaryPlan = statusPlan
    ?? (status ? null : sortedPlans.slice().sort((a, b) =>
      (planLastDone(workouts, b)?.startedAt ?? 0) - (planLastDone(workouts, a)?.startedAt ?? 0))[0])
    ?? null;
  const repeatIsPrimaryPlan = !!(primaryPlan?.name && last?.name === primaryPlan.name);
  const primaryDone = primaryPlan ? planLastDone(workouts, primaryPlan) : null;
  const planCard = planListCard(layout, plans, workouts);

  // Machine-first: the screen leads with the picker — a workout starts at
  // the machine in front of you. Today's plan and the repeat follow below as
  // the calmer options, not the headline.
  root.innerHTML = `
    <button type="button" id="back-hub" class="back-row">‹ Train</button>
    <h1>Train</h1>
    ${message ? `<p class="notice" role="status">${esc(message)}</p>` : ''}
    <div class="cols"><div class="col">
    <div class="row locker-ask">
      <input id="locker-num" type="text" inputmode="numeric" placeholder="🔒 Locker #"
        value="${esc(pendingLocker)}">
    </div>
    ${layout?.machines.length ? `
    <section class="card">
      <h2>Start at a machine</h2>
      <div id="picker"></div>
      <p class="muted">This starts your workout — finish it any time with 🏁
        at the top of the machine screen, or from the workout overview.</p>
    </section>`
    // no machines yet (a plan-first start): the way in is naming the one
    // in front of you, exactly as on the first-run screen
    : `
    <section class="card">
      <h2>Start at a machine</h2>
      <p class="muted">Your gym has no machines yet — name the one in front of
        you and gymii adds it.</p>
      <div class="row">
        <input id="qs-label" type="text" enterkeyhint="go" placeholder="e.g. Chest press">
        <button id="qs-start" class="btn btn-inline">Start</button>
      </div>
    </section>`}
    ${status ? statusLine(status) : ''}
    ${primaryPlan ? `<button id="plan-primary" class="btn">▶ Start
      ${primaryPlan.name ? esc(primaryPlan.name) : 'your plan'}
      <span class="sub">${[
    isTodayPlan(primaryPlan) ? 'today' : '',
    planChain(primaryPlan, layout),
    primaryPlan.items.filter((it) => !it.machineId).length
      ? `${primaryPlan.items.filter((it) => !it.machineId).length} to assign` : '',
    primaryDone
      ? `last: ${new Date(primaryDone.startedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}` : '',
  ].filter(Boolean).join(' · ')}</span></button>` : ''}
    ${last && !repeatIsPrimaryPlan ? `<button id="repeat" class="btn">Repeat last workout
      <span class="sub">${new Date(last.startedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}
      · ${last.name ? `${esc(last.name)} · ` : ''}${machineChain(last)}</span></button>` : ''}
    </div><div class="col">
    ${planCard.html}
    ${routines.length ? `
    <section class="card">
      <h2>Start another routine</h2>
      <div id="routine-list">
        ${routines.map((w) => `
        <div class="recent-row">
          <button type="button" class="recent-info row-open" data-wid="${esc(w.id)}">
            <span class="row-text">
              <strong>${w.name ? esc(w.name) : machineChain(w)}</strong>
              <span class="muted">${w.name ? `${machineChain(w)} · ` : ''}last: ${new Date(w.startedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}${(() => {
    const totals = workoutTotals(w, s);
    return totals ? `
                · ${totals}` : '';
  })()}</span>
            </span>
            <span class="row-chevron" aria-hidden="true">›</span>
          </button>
          <button class="btn btn-inline repeat-w" data-wid="${esc(w.id)}">Repeat</button>
        </div>`).join('')}
      </div>
      <p class="muted">These come from what you've logged. Tap one to make it a
        real plan — targets, a name, weekdays.</p>
    </section>` : ''}
    </div></div>`;

  root.querySelector('#back-hub').addEventListener('click', () => {
    screen = 'hub';
    renderTrain(root);
  });

  // noted before the workout exists — startWorkoutFrom carries it over
  root.querySelector('#locker-num').addEventListener('change', (e) => {
    pendingLocker = e.target.value.trim();
  });

  root.querySelector('#plan-primary')?.addEventListener('click', () => startPlanWorkout(root, primaryPlan));

  // "not this week" — one tap, no confirmation and no tally: the day stops
  // being outstanding until that weekday comes round again
  root.querySelector('#skip-day')?.addEventListener('click', () => {
    skipPlanDay(status.plan.id);
    renderTrain(root);
  });

  root.querySelector('#repeat')?.addEventListener('click', () => {
    startWorkoutFrom(last);
    renderTrain(root);
  });

  planCard.wire(root);

  // A derived routine has no settings of its own — so tapping it opens the
  // plan builder seeded with its machines. Nothing persists until Save, so
  // this doubles as "what exactly is this routine?" without committing.
  root.querySelector('#routine-list')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.repeat-w, .row-open');
    if (!btn) return;
    const workout = workouts.find((w) => w.id === btn.dataset.wid);
    if (!workout) return;
    if (btn.classList.contains('row-open')) {
      const seed = planSeedFrom(workout, layout);
      if (!seed.length) return; // every machine of it has been deleted
      builder = {
        planId: null,
        notice: 'From a routine you already train — set targets, name it, save.',
        seed,
        seedName: workout.name ?? '',
      };
      renderTrain(root);
      return;
    }
    startWorkoutFrom(workout);
    renderTrain(root);
  });

  if (layout?.machines.length) {
    machinePicker(root.querySelector('#picker'), layout, (machineId) => {
      startWorkoutFrom(null, machineId);
      renderTrain(root);
    }, { actionLabel: 'Start training' });
  } else {
    wireQuickStart(root);
  }
}

// Quick start: name the machine in front of you, gymii adds it and starts
// logging there. The start screen (layout without machines) and the first-run
// screen offer the same two controls, so they share one wiring — the two
// copies had already drifted apart over the backstop below.
function wireQuickStart(root) {
  const start = () => {
    const label = root.querySelector('#qs-label').value.trim();
    if (!label) return;
    // backstop: never clobber a workout that already has logged sets
    if (getActive()?.entries.some((e) => e.sets.length)) {
      renderTrain(root, 'A workout is already running — finish it first.');
      return;
    }
    const layout = getLayout() ?? newLayout();
    // one past the highest number: length + 1 landed on a number a synced
    // machine already had
    const machine = addMachine(layout, nextNum(layout), label);
    saveLayout(layout);
    startWorkoutFrom(null, machine.id);
    renderTrain(root);
  };
  root.querySelector('#qs-start').addEventListener('click', start);
  root.querySelector('#qs-label').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') start();
  });
}

// First-run screen. ONE action leads: type in the plan you already have —
// on paper, in a chat, from a trainer — and gymii reads it into exercises
// that don't need a gym yet. The machine in front of you is the second
// card; everything else waits in "Other ways in" as real buttons (prose
// links were neither 44px targets nor findable): the demo gym to look
// around in, the tour, the floor plan, a backup or a second device. The
// map is the reward for a gym that exists, never the toll gate before it.
function renderOnboarding(root, message) {
  root.innerHTML = `
    <h1>Welcome to gymii</h1>
    ${message ? `<p class="notice" role="status">${esc(message)}</p>` : ''}
    <p class="muted ob-lead">Start whichever way fits you — the rest can wait.</p>
    <section class="card">
      <h2>Type in your plan</h2>
      <p class="muted">One exercise per line, the way it's written on your
        plan. No machines needed yet — the first time you reach an exercise,
        gymii asks which machine it is.</p>
      <textarea id="ob-plan" rows="5"
        placeholder="Leg press 3x10 80&#10;Lat pulldown 3x12 45&#10;Chest press 3x8-12 40kg&#10;Treadmill 20min"></textarea>
      <button id="ob-read" class="btn btn-primary btn-big">Read my plan</button>
      <p id="ob-msg" class="muted" role="status"></p>
    </section>
    <section class="card">
      <h2>At the gym right now?</h2>
      <p class="muted">Name the machine in front of you and start logging.</p>
      <div class="row">
        <input id="qs-label" type="text" enterkeyhint="go" placeholder="e.g. Chest press">
        <button id="qs-start" class="btn btn-inline">Start</button>
      </div>
    </section>
    <section class="card">
      <h2>Other ways in</h2>
      <button type="button" id="ob-demo" class="btn">👀 Look around in a demo gym</button>
      <a class="btn" href="#tour">🧭 Take the tour</a>
      <a class="btn" href="#gym">🗺 Set up my gym first</a>
      <a class="btn" href="#settings">↻ Restore a backup or sync a device</a>
      <p class="muted">The demo is a separate gym with eight weeks of made-up
        training — yours stays empty until you start.</p>
    </section>`;

  const readPlan = () => {
    const text = root.querySelector('#ob-plan').value;
    const msg = root.querySelector('#ob-msg');
    let plan;
    try {
      plan = planFromText(text);
    } catch (err) {
      msg.textContent = err.message;
      return;
    }
    savePlan(plan);
    // straight into review: names and targets are editable there, and
    // machines can be assigned now or left for the gym floor
    openPlanBuilder(plan.id, `${plural(plan.items.length, 'exercise')}
      read — adjust anything, then save.`);
    renderTrain(root);
  };
  root.querySelector('#ob-read').addEventListener('click', readPlan);

  // the same loader as Settings → Test data: a gym of its own, switched to
  root.querySelector('#ob-demo').addEventListener('click', () => {
    loadDemoData();
    screen = 'hub';
    renderTrain(root, 'You\'re in the Demo gym — tap around freely. Your own gym '
      + 'waits under Settings → Your gyms; "Delete this gym" there removes the demo.');
  });

  wireQuickStart(root);
}

// Muscles of every machine with ≥1 set in these entries, read live from
// the layout (entries don't snapshot muscles; deleted machines contribute
// none). The 🎲 pick reads it (the
// overview's "Muscles today" rows count sets per muscle instead,
// muscleProgress).
function trainedMuscles(active, layout, earlier = []) {
  return new Set([...(active?.entries ?? []), ...earlier]
    .filter((e) => e.sets.length)
    .flatMap((e) => layout.machines.find((m) => m.id === e.machineId)?.muscles ?? []));
}

// The entries of workouts FINISHED today — "open today" also means not
// trained in this morning's session. `workouts`: the list a render already
// read, so the log screen parses storage once.
const finishedToday = (now = Date.now(), workouts = getWorkouts()) => {
  const day = new Date(now).toDateString();
  return workouts.filter((w) => new Date(w.startedAt).toDateString() === day)
    .flatMap((w) => w.entries);
};

// A machine's centre in grid units. Geometry from a hand-made template may
// be missing: a NaN centre would poison every distance and weight, so a
// missing coordinate or size reads as 0. One helper for the 🎲 pick, the
// "Busy?" alternative and suggestNext.
const finiteOr = (v, fb) => (Number.isFinite(Number(v)) ? Number(v) : fb);
const machineCenter = (m) => [finiteOr(m.x, 0) + finiteOr(m.w, 0) / 2, finiteOr(m.y, 0) + finiteOr(m.h, 0) / 2];

// 🎲 "Surprise me": a machine not trained yet this workout, drawn at random
// with each candidate weighted by how many of its muscles are still open
// today (a machine without tags counts as one); nearness to where you
// stand (the last machine, else the entrance, else the floor's middle —
// straight lines between centres) adds less than one open muscle, so it
// only tips the odds between equals. With every
// muscle trained (or none tagged) it is a plain random pick among the
// machines not trained today. `rand` is injectable so tests replay a draw.
// `earlier`: entries already trained today in finished workouts; `muscle`:
// the picker's muscle filter, which narrows the draw when it can.
// It only SUGGESTS — the caller never starts anything with it.
export function surpriseMachine(layout, active = null, { rand = Math.random, earlier = [], muscle = '' } = {}) {
  const center = machineCenter;
  const done = new Set([...(active?.entries ?? []), ...earlier].filter((e) => e.sets.length).map((e) => e.machineId));
  // the filter's machines — primary or secondary, as the picker lists them
  const narrowed = muscle ? layout.machines.filter((m) => (m.muscles ?? []).includes(muscle)
    || (m.secondaryMuscles ?? []).includes(muscle)) : [];
  const scope = narrowed.some((m) => !done.has(m.id)) ? narrowed : layout.machines;
  const pool = scope.filter((m) => !done.has(m.id));
  const candidates = (pool.length ? pool : scope).slice().sort((a, b) => a.num - b.num);
  if (!candidates.length) return null;
  const trained = trainedMuscles(active, layout, earlier);
  const open = (m) => (m.muscles ?? []).filter((mu) => !trained.has(mu)).length;
  const lastId = active?.currentMachineId ?? active?.visits?.at(-1)?.machineId;
  const here = layout.machines.find((m) => m.id === lastId);
  const door = layout.shapes?.find((s) => s.kind === 'fixture' && s.fixture === 'entrance');
  const [fx, fy] = here ? center(here) : door ? center(door) : [layout.grid.w / 2, layout.grid.h / 2];
  const dist = (m) => Math.hypot(center(m)[0] - fx, center(m)[1] - fy);
  const far = Math.max(...candidates.map(dist), 1);
  const anyOpen = candidates.some((m) => open(m) > 0);
  // a machine without muscle tags is an unknown, not a trained one: it
  // weighs as ONE open muscle — never starved by a tagged neighbour, never
  // above a machine known to work two
  const score = (m) => ((m.muscles ?? []).length ? open(m) : 1);
  const weight = (m) => (!anyOpen ? 1 : score(m) ? score(m) + 0.5 * (1 - dist(m) / far) : 0);
  const weights = candidates.map(weight);
  let r = rand() * weights.reduce((a, b) => a + b, 0);
  for (let i = 0; i < candidates.length; i++) {
    r -= weights[i];
    if (r < 0 && weights[i] > 0) return candidates[i];
  }
  return candidates.findLast((_m, i) => weights[i] > 0);
}

// Number input, muscle filter and a tappable mini-map; calls
// onPick(machineId). The action button says what a pick actually does here —
// "Start training" on the start screen, "Add" mid-workout — because the same
// picker starts a whole workout in one place and only appends in the other.
// The map is collapsed by default (settings.pickerMap) — number and muscle
// are the picker's primary inputs, the map is the on-demand answer to
// "where?", not the main navigation surface.
function machinePicker(container, layout, onPick, { actionLabel = 'Open', active = null } = {}) {
  const allMuscles = layoutMuscles(layout);

  container.innerHTML = `
    <div class="row">
      <input class="pick-num" type="number" inputmode="numeric" min="1" placeholder="Machine #">
      <button class="btn btn-inline pick-go">${esc(actionLabel)}</button>
    </div>
    ${allMuscles.length ? `
    <select class="pick-muscle" aria-label="Filter by muscle">
      <option value="">All muscles</option>
      ${allMuscles.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join('')}
    </select>
    <div class="pick-chips"></div>` : ''}
    <div class="map-wrap"><svg xmlns="http://www.w3.org/2000/svg"></svg></div>
    <div class="map-mode pick-mode">
      <button type="button" class="chip pick-surprise" aria-label="Surprise me: suggest a machine">🎲</button>
      <button type="button" class="chip map-toggle">🗺 Map</button>
      <button type="button" class="chip" data-mode="custom">Colors</button>
      <button type="button" class="chip" data-mode="usage">Usage</button>
    </div>
    <p class="pick-err muted">Enter a machine number — or pick by muscle or map.</p>`;

  const svg = container.querySelector('svg');
  // the 🎲 suggestion, highlighted on the map until the next pick (or
  // another number typed over it)
  let suggestedId = null;
  // drawn lazily on first expand — most picks go via number or muscle
  const drawMap = () => drawLayout(svg, layout, {
    usage: getSettings().mapColors === 'usage' ? usagePayload(usageByMachine()) : null,
    ...(suggestedId ? { highlightId: suggestedId } : {}),
  });

  const modeBar = container.querySelector('.pick-mode');
  const updateModeBar = () => modeBar.querySelectorAll('.chip[data-mode]').forEach((c) =>
    c.classList.toggle('sel', (c.dataset.mode === 'usage') === (getSettings().mapColors === 'usage')));
  updateModeBar();

  // Collapse state lives in settings (one global preference, both picker
  // instances follow it). Colors/Usage only make sense with a visible map.
  const mapWrap = container.querySelector('.map-wrap');
  const mapToggle = modeBar.querySelector('.map-toggle');
  const applyMapState = () => {
    const shown = getSettings().pickerMap === 'shown';
    mapWrap.style.display = shown ? '' : 'none';
    modeBar.querySelectorAll('.chip[data-mode]').forEach((c) => {
      c.style.display = shown ? '' : 'none';
    });
    mapToggle.classList.toggle('sel', shown);
    if (shown && !svg.childElementCount) { // not drawn yet
      drawMap();
      applyMuscleFilter(); // map may open with a muscle filter already set
    }
  };
  mapToggle.addEventListener('click', () => {
    const cur = getSettings();
    saveSettings({ ...cur, pickerMap: cur.pickerMap === 'shown' ? 'hidden' : 'shown' });
    applyMapState();
  });

  // no enterkeyhint on .pick-num — the iOS number keypad has no return key
  const input = container.querySelector('.pick-num');
  const err = container.querySelector('.pick-err');
  const errIdle = err.textContent;

  const go = () => {
    // fieldValue: a focused number field is armed — empty while it still
    // shows its number — and iOS does not blur it before the button's click
    const num = Math.round(parseFloat(fieldValue(input)));
    if (!num || num < 1) return;
    const machine = findMachineByNum(layout, num);
    if (!machine) {
      // create-on-miss: standing at a real machine whose number gymii
      // doesn't know yet, one tap adds it — rename/arrange later in Gym
      err.innerHTML = `No machine #${num} yet — <button type="button"
        class="btn btn-inline pick-create">Create #${num} &amp; ${esc(actionLabel.toLowerCase())}</button>`;
      err.querySelector('.pick-create').addEventListener('click', () => {
        // the layout is read in THIS tap (ensureMachine): if #num synced in
        // since the render, it is that machine, not a second #num
        onPick(ensureMachine(num, `Machine ${num}`).machine.id);
      });
      return;
    }
    onPick(machine.id);
  };
  container.querySelector('.pick-go').addEventListener('click', go);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  svg.addEventListener('click', (e) => {
    const g = e.target.closest('.machine');
    if (g) onPick(g.dataset.id);
  });

  const muscleSelect = container.querySelector('.pick-muscle');
  const chips = container.querySelector('.pick-chips');
  const applyMuscleFilter = () => {
    const muscle = muscleSelect?.value || '';
    // the machines that work it as a primary muscle, by number, then the
    // ones that work it as a secondary (½)
    const byNum = (a, b) => a.num - b.num;
    const primary = muscle ? layout.machines.filter((m) => (m.muscles || []).includes(muscle)).sort(byNum) : [];
    const secondary = muscle ? layout.machines.filter((m) => !(m.muscles || []).includes(muscle)
      && (m.secondaryMuscles || []).includes(muscle)).sort(byNum) : [];
    const matchIds = new Set([...primary, ...secondary].map((m) => m.id));
    svg.querySelectorAll('.machine').forEach((g) => {
      g.style.opacity = !muscle || matchIds.has(g.dataset.id) ? '' : '0.22';
    });
    if (chips) {
      chips.innerHTML = [...primary.map((m) => [m, '']), ...secondary.map((m) => [m, ' ½'])]
        .map(([m, half]) => `<button class="chip" data-id="${esc(m.id)}">#${esc(m.num)} ${esc(m.label)}${half}</button>`)
        .join('');
    }
  };
  muscleSelect?.addEventListener('change', applyMuscleFilter);
  chips?.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (chip) onPick(chip.dataset.id);
  });

  // 🎲 fills the number and points at the machine; the start stays a tap
  // on the action button — a suggestion, never a decision
  modeBar.querySelector('.pick-surprise').addEventListener('click', () => {
    const earlier = finishedToday();
    const m = surpriseMachine(layout, active, { earlier, muscle: muscleSelect?.value || '' });
    if (!m) return;
    suggestedId = m.id;
    input.value = String(m.num);
    const trained = trainedMuscles(active, layout, earlier);
    const openNow = (m.muscles ?? []).filter((mu) => !trained.has(mu));
    err.textContent = `🎲 #${m.num} ${m.label}${openNow.length ? ` — ${openNow.join(', ')} still open today` : ''}. `
      + `Tap ${actionLabel} to go.`;
    if (svg.childElementCount) { drawMap(); applyMuscleFilter(); }
  });
  // another number typed over the 🎲's is a choice of its own: the
  // highlight and the 🎲 line would point at a machine no longer meant
  input.addEventListener('input', () => {
    const m = suggestedId && layout.machines.find((x) => x.id === suggestedId);
    if (!m || input.value === String(m.num)) return;
    suggestedId = null;
    err.textContent = errIdle;
    if (svg.childElementCount) { drawMap(); applyMuscleFilter(); }
  });

  modeBar.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip[data-mode]'); // not the map toggle
    if (!chip) return;
    saveSettings({ ...getSettings(), mapColors: chip.dataset.mode });
    updateModeBar();
    drawMap();
    applyMuscleFilter(); // redraw resets the dimming, so re-apply it
  });

  applyMapState();

  // small outside API: the overview's "Muscles today" rows drive the
  // picker's filter ("Legs still open" → tap → leg machines listed here)
  return {
    setMuscle(muscle) {
      if (!muscleSelect) return;
      muscleSelect.value = muscle;
      applyMuscleFilter();
      container.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    },
  };
}

// Fullscreen read-only floor map with one machine highlighted — answers
// "where is it?", the map's one job during training. Any tap closes it.
function showMapOverlay(layout, machine) {
  const overlay = document.createElement('div');
  overlay.className = 'overlay map-overlay';
  overlay.innerHTML = `
    <div class="machine-head">
      <span class="machine-badge">${esc(machine.num)}</span>
      <div class="title"><span class="machine-icon" aria-hidden="true">${machineIcon(machine)}</span> ${esc(machine.label)}</div>
    </div>
    <div class="map-wrap"><svg xmlns="http://www.w3.org/2000/svg"></svg></div>
    <div class="muted">Tap anywhere to close</div>`;
  document.body.appendChild(overlay);
  drawLayout(overlay.querySelector('svg'), layout, { highlightId: machine.id });
  overlay.addEventListener('click', () => overlay.remove());
}

// --- workout overview hub ---

// Exact-match lookup for the logging screen (exercise-scoped entries at
// multi-exercise machines); slotEntries aggregates a whole machine when the
// slot's exercise is null. Whether a slot is DONE is slotDone's call — its
// set goal reached (below).
const entryFor = (active, machineId, exercise = null, grip = null) =>
  active.entries.find((e) => sameSeries(e, { machineId, exercise, grip }));
// a slot without a grip is a wildcard: it counts every grip
const slotCovers = (slot, e) => e.machineId === slot.machineId
  && (!slot.exercise || (e.exercise ?? null) === slot.exercise)
  && (slot.grip == null || (e.grip ?? null) === slot.grip);
// …except what a NARROWER sibling counts already. ensureSlot grows a
// gripless slot next to "Rope" and "V-bar" the moment "no grip" is picked
// there, and it used to count both siblings' sets: "✓ done" above "No sets
// logged yet", and every set twice in the target tally. Each entry belongs
// to the narrowest slot that covers it; a wildcard without such a sibling
// still counts everything.
const slotEntries = (active, slot) => {
  const narrower = slot.machineId ? active.plan.filter((p) => broaderThan(slot, p)) : [];
  return active.entries.filter((e) => slotCovers(slot, e) && !narrower.some((p) => slotCovers(p, e)));
};
// Twins — bound slots with the same triple ("#14 Leg press 3x10 80" plus
// "#14 Leg press 3x6 100") — see the same entries, so each set has to
// belong to ONE of them: the slot on screen when it was logged, which
// keeps the set's `at` in `slot.logged` (written whether or not the slot
// has a twin yet — a line bound later can make any slot one). So the
// heavy block may go first, and a bind never re-deals sets already
// logged. Sets no twin claims (a workout started before the claims, a set
// without `at`) are dealt in plan order: each twin fills up to its set
// goal (one set for a slot without one — a cardio bout), the last twin
// takes whatever is left. Counting every set on every twin would tick both
// off after one block.
function twinShare(active, slot, layout, s) {
  const sets = slotEntries(active, slot).flatMap((e) => e.sets);
  const twins = slot.machineId ? active.plan.filter((p) => p.machineId && sameSlot(p, slot)) : [];
  if (twins.length < 2 || !twins.includes(slot)) return sets.length;
  // each kept stamp claims ONE set: two sets logged in the same millisecond
  // are two claims, never one set counted on both twins (or a deleted
  // set's stamp counted at all)
  const free = sets.map((st) => st.at);
  const own = twins.map((t) => (t.logged ?? []).filter((at) => {
    const k = free.indexOf(at);
    if (k === -1) return false;
    free.splice(k, 1);
    return true;
  }).length);
  let left = free.length;
  for (const [i, t] of twins.entries()) {
    const take = i === twins.length - 1 ? left
      : Math.min(left, Math.max(0, (slotGoal(t, layout, s) ?? 1) - own[i]));
    if (t === slot) return own[i] + take;
    left -= take;
  }
  return sets.length;
}
// A slot's SET GOAL — how many sets tick it off. COMPUTED, never stored:
// the slot's own target (a plan's `3x10 80`, or the sets-only `{sets}` the
// log screen's "Sets planned" stepper writes for this workout), else
// store's setGoalFor — the machine's goal for this exercise, the machine's,
// the app default. A stored goal would go stale when the setting changes
// mid-workout, and the slot shape is pinned by the tests. null when the
// slot is unbound, its machine is gone, or the machine is cardio (a bout is
// one set, never a tally).
// The machine is asked FIRST: a strength target left on a slot whose machine
// is cardio by now (retyped after planning, a hand-written plan file) used
// to count a treadmill bout as "set 1/3".
const slotGoal = (slot, layout, s) => {
  const machine = (layout?.machines ?? []).find((m) => m.id === slot.machineId);
  if (machine?.cardio) return null;
  return slot.target?.sets || setGoalFor(machine, slot.exercise ?? null, s);
};
// A target that names a load or a bout — what the log head, the prefill
// and a twin's overview row can show; a sets-only {sets} is a goal, not one
const fullTarget = (t) => !!t && (t.reps != null || t.distance != null);
// Done means the goal reached — or, without one (cardio, unbound), any set
// logged: the "Next" walk then keeps pulling the workout back to machines
// with unfinished goals, in a free workout as much as in a planned one.
const slotDone = (active, slot, layout, s) => {
  const goal = slotGoal(slot, layout, s);
  const n = twinShare(active, slot, layout, s);
  return goal ? n >= goal : n > 0;
};

// A bound slot whose machine was deleted in the gym is dead: it stays in
// active.plan (an undo in the gym can bring the machine back), but neither
// the Next walk nor the target tally counts it — read-time, never pruned.
const slotLive = (layout, slot) =>
  !slot.machineId || (layout?.machines ?? []).some((m) => m.id === slot.machineId);

// Goal progress across the whole plan — the overview line and the finish
// message share it. Every live slot with a goal counts (a free workout's
// slots have one each), so total 0 = cardio or unbound slots only.
function targetTally(active, layout, s) {
  const goals = active.plan
    .map((p) => [p, slotLive(layout, p) && !idleWildcard(active, p, layout, s) ? slotGoal(p, layout, s) : null])
    .filter(([, goal]) => goal);
  return {
    total: goals.reduce((n, [, goal]) => n + goal, 0),
    hit: goals.reduce((n, [p, goal]) => n + Math.min(twinShare(active, p, layout, s), goal), 0),
  };
}

// Sets logged anywhere in the active workout — the "has it actually begun?"
// signal that both locker asks (overview card, log-screen row) key on.
const workoutSetCount = (active) => active.entries.reduce((n, e) => n + e.sets.length, 0);

// Session progress by muscle: one row per muscle of the layout in
// MUSCLE_REGIONS order (muscles outside the pick list last, alphabetically),
// its value the sets this workout — a primary set counts 1, a secondary ½
// (History's Muscles card and stats.js weigh them the same, and like them
// it counts resistance machines only — store's usageByMuscle). `trained` is
// the rows with a value, `max` the busiest row's, for the bar lengths.
// Exported for the tests; the overview's card and the log screen's
// "Workout overview →" button read the same numbers.
export function muscleProgress(active, layout) {
  const usage = usageByMuscle([active], layout);
  const order = new Map(MUSCLE_GROUPS.map((mu, i) => [mu, i]));
  const rows = layoutMuscles(layout).map((muscle) => {
    const u = usage.get(muscle) ?? { sets: 0, secondary: 0 };
    return { muscle, sets: u.sets, secondary: u.secondary, value: u.sets + u.secondary / 2 };
  }).sort((a, b) => (order.get(a.muscle) ?? Infinity) - (order.get(b.muscle) ?? Infinity)
    || a.muscle.localeCompare(b.muscle));
  const trained = rows.filter((r) => r.value > 0).length;
  const max = rows.reduce((m, r) => Math.max(m, r.value), 0);
  return { rows, trained, total: rows.length, max };
}

// The card's rows (user ask 2026-10-22: 14 rows on a gym that tags every
// muscle): trained rows first, most sets first — a stable sort, so ties
// keep muscleProgress's region order — then the untrained ones, folded
// behind ONE toggle row between the two groups. The toggle sits ABOVE what
// it shows and hides, so neither tap moves it (or anything above it): no
// keepInView, no scroll. The fold is a device-local view setting
// (`settings.muscleFold`, 'shown' | absent = folded — never stamped, see
// store's saveSettings). With nothing trained yet every row shows: folding
// all of them would leave an empty card. The "tap an open muscle" hint
// travels with the rows: it shows only while an open row is on screen.
// Exported for the tests.
export function muscleCardHtml(progress, shown = getSettings().muscleFold === 'shown') {
  const trained = progress.rows.filter((r) => r.value > 0).sort((a, b) => b.value - a.value);
  const open = progress.rows.filter((r) => !(r.value > 0));
  const row = (r) => `<button type="button" class="muscle-row${r.value ? '' : ' open'}" data-muscle="${esc(r.muscle)}">
          <span>${esc(r.muscle)} <span class="m-count">· ${r.value ? esc(setsLabel(r.value)) : 'open'}</span></span>
          <span class="bar-track"><span class="bar-fill"
            style="width:${progress.max ? Math.round((r.value / progress.max) * 100) : 0}%"></span></span>
        </button>`;
  const hint = '<p class="muted">Tap an open muscle to find a machine for it below.</p>';
  if (!trained.length || !open.length) {
    return [...trained, ...open].map(row).join('') + (open.length ? hint : '');
  }
  const toggle = `<button type="button" id="muscle-fold" class="muscle-fold" aria-expanded="${shown}">${
    shown ? 'Hide untrained' : `Show ${open.length} untrained`}</button>`;
  return [...trained.map(row), toggle, ...(shown ? [...open.map(row), hint] : [])].join('');
}

// "3 sets", "½ set", "1½ sets" — the half a secondary muscle earns reads as
// the ½ glyph; whole numbers go through plural()
const setsLabel = (value) => {
  const whole = Math.floor(value);
  return value === whole ? plural(whole, 'set') : `${whole || ''}½ set${value === 0.5 ? '' : 's'}`;
};

// The log screen's way back when nothing is next: the button carries the
// overview card's count ("4/9 muscles"), one glance without leaving the
// machine. No sub when the gym has no muscle tagged (the card hides too).
function overviewButton(active, layout) {
  const { trained, total } = muscleProgress(active, layout);
  return `<button id="change-machine" class="btn btn-next btn-big">Workout overview →${total
    ? ` <span class="sub">${trained}/${total} muscles</span>` : ''}</button>`;
}

// The workout's exercises as tappable rows — the overview's card, and the
// log screen's side column in a desktop window. `here` marks the block
// being logged. One builder, one wiring: a twin block, an unbound slot and
// a deleted machine read the same in both places.
function planRows(active, layout, s, here = -1) {
  // the card header counts the rows below ("2 of 5 done")
  let rowCount = 0;
  let doneCount = 0;
  const rows = active.plan.map((slot, i) => {
    const machine = layout.machines.find((m) => m.id === slot.machineId);
    const entries = slotEntries(active, slot);
    // an unbound slot has no machine and no entries yet — it still gets a
    // row, because assigning it IS the next action
    if (!machine && !slot.name) {
      if (!entries.length) return '';
    } else if (!machine) {
      rowCount += 1;
      return `<button class="plan-row unbound" data-i="${i}">
        <span class="machine-badge sm">?</span>
        <span class="plan-label">${esc(slot.name)}</span>
        <span class="plan-status">assign</span>
      </button>`;
    }
    const num = machine?.num ?? entries[0].num ?? '?';
    const label = machine?.label ?? labelOf(entries[0]);
    const slotSets = twinShare(active, slot, layout, s);
    const done = slotDone(active, slot, layout, s);
    const goal = slotGoal(slot, layout, s);
    // with a goal the status counts progress against it ("1/3 sets")
    const status = !slotSets && !done ? 'open'
      : `${done ? '✓ ' : ''}${slotSets}${goal ? `/${goal}` : ''} set${(goal ?? slotSets) === 1 ? '' : 's'}`;
    // twins read alike by name: their targets tell the rows apart, so the
    // heavy block can be the one tapped first (a sets-only target names no
    // load, so it tells nothing apart)
    const twin = fullTarget(slot.target) && machine
      && active.plan.some((p, j) => j !== i && sameSlot(p, slot) && fullTarget(p.target));
    const sub = [variantStr(slot), twin ? targetStr(slot.target, entryKind(machine), s) : ''].filter(Boolean).join(' · ');
    rowCount += 1;
    if (done) doneCount += 1;
    return `<button class="plan-row${i === here ? ' here' : ''}" data-i="${i}" ${machine ? '' : 'disabled'}>
      <span class="machine-badge sm">${esc(num)}</span>
      <span class="machine-icon" aria-hidden="true">${machineIcon(machine ?? entries[0])}</span>
      <span class="plan-label">${esc(label)}${sub
        ? ` <span class="muted">· ${esc(sub)}</span>` : ''}</span>
      <span class="plan-status${done ? ' done' : ''}">${esc(status)}</span>
    </button>`;
  }).join('');
  return { rows, rowCount, doneCount };
}

function wirePlanRows(scope, root, active) {
  scope.querySelectorAll('.plan-row').forEach((row) => {
    row.addEventListener('click', () => {
      const i = parseInt(row.dataset.i, 10);
      const slot = active.plan[i];
      if (!slot.machineId) { // unbound — ask which machine before logging
        active.binding = i;
        saveActive(active);
        renderTrain(root);
        return;
      }
      // exactly THIS row's block: of two twins the triple names neither
      switchMachine(active, slot.machineId, slot.exercise, { ...slotGrip(slot), slot: i });
      saveActive(active);
      renderTrain(root);
    });
  });
}

function renderOverview(root, layout, active, message = '') {
  const s = getSettings();
  const sets = workoutSetCount(active);
  const mins = minsBetween(active.startedAt, Date.now());

  // Session progress by muscle: one bar row per muscle of the gym, its
  // length the sets this workout against the busiest muscle (a secondary
  // set ½), read live from the layout (entries don't snapshot muscles;
  // deleted machines contribute none). The rows double as navigation —
  // tapping one drives the picker's muscle filter below.
  const progress = muscleProgress(active, layout);

  // Name suggestions: what was actually trained (one id per logged set,
  // so the dominant region wins) plus the names already in use. Offered as
  // a compact edit row above Finish rather than a leading card — naming is
  // optional bookkeeping, and this is the screen you pass through on the
  // way out, so it costs a tap, not a step.
  const nameChips = nameChipsFor(
    active.entries.flatMap((e) => e.sets.map(() => e.machineId)), layout);

  // The locker number is a start-of-workout errand: you note it once, on
  // the way in — usually on the first machine's log screen, which asks the
  // same question. Once the first set is logged (or the ask was skipped
  // there) the screen belongs to the next machine and the next reps, so the
  // card collapses into one row above Finish — still reachable (and the
  // input identical), just no longer in the way of the thing being done.
  const lockerInput = `<div class="row">
        <input id="locker-num" type="text" inputmode="numeric" placeholder="Locker #"
          value="${esc(active.locker ?? '')}">
      </div>`;
  const lockerLeads = !sets && !active.lockerDismissed;

  const { rows, rowCount, doneCount } = planRows(active, layout, s);

  // the Minimal switch again: a running workout is never on the hub, and
  // without it here a workout continued in the full view could not go back
  root.innerHTML = `
    <div class="view-head"><h1>Workout</h1>${minimalToggleHtml(false)}</div>
    ${message ? `<p class="notice" role="status">${esc(message)}</p>` : ''}
    <p class="muted">${mins} min · ${plural(sets, 'set')}${(() => {
    const totals = workoutTotals(active, s);
    return totals ? ` · ${totals}` : '';
  })()}${(() => {
    const tally = targetTally(active, layout, s);
    return tally.total ? ` · ${esc(`${tally.hit}/${tally.total}`)} target sets` : '';
  })()}</p>
    <div class="cols"><div class="col">
    ${lockerLeads ? `
    <section class="card">
      <h2>Locker</h2>
      ${lockerInput}
      <p class="muted">Note where your stuff is — handy if the key goes missing.</p>
    </section>` : ''}
    <section class="card">
      <h2>Exercises${rowCount ? ` <span class="muted">${doneCount} of ${rowCount} done</span>` : ''}</h2>
      ${rows || '<p class="muted">Nothing logged yet — pick your first machine below.</p>'}
    </section>
    ${progress.total ? `
    <section class="card">
      <h2>Muscles today</h2>
      <p class="muted">${progress.trained} of ${plural(progress.total, 'muscle')} trained</p>
      <div id="muscle-coverage">
        ${muscleCardHtml(progress, s.muscleFold === 'shown')}
      </div>
    </section>` : ''}
    </div><div class="col">
    <section class="card">
      <h2>Add machine</h2>
      <div id="picker"></div>
    </section>
    <details class="name-edit">
      <summary>✏️ ${active.name ? esc(active.name) : 'Name this workout'}</summary>
      <div class="row">
        <input id="workout-name" type="text" placeholder="e.g. Push day"
          value="${esc(active.name ?? '')}">
      </div>
      ${nameChips.length ? `
      <div class="chip-select" id="name-chips">
        ${nameChips.map((n) => `<button type="button" class="chip${active.name === n ? ' sel' : ''}"
          data-name="${esc(n)}">${esc(n)}</button>`).join('')}
      </div>` : ''}
      <p class="muted">A named workout gets its own start row, so two routines
        on the same machines stay apart — and it stays findable in History.</p>
    </details>
    ${lockerLeads ? '' : `
    <details class="locker">
      <summary>🔒 ${active.locker ? esc(active.locker) : 'Locker'}</summary>
      ${lockerInput}
    </details>`}
    <button id="finish" class="btn">Finish workout</button>
    </div></div>`;

  root.querySelector('#workout-name').addEventListener('change', (e) => {
    active.name = e.target.value.trim();
    saveActive(active);
  });

  // tapping a chip names the workout; tapping the selected one clears it
  root.querySelector('#name-chips')?.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    active.name = active.name === chip.dataset.name ? '' : chip.dataset.name;
    saveActive(active);
    renderTrain(root);
  });

  // one #locker-num either way — the card and the collapsed row render the
  // same input, so this wiring holds in both states
  root.querySelector('#locker-num').addEventListener('change', (e) => {
    active.locker = e.target.value.trim();
    saveActive(active);
  });

  wirePlanRows(root, root, active);

  const picker = machinePicker(root.querySelector('#picker'), layout, (machineId) => {
    if (!active.plan.some((p) => p.machineId === machineId)) {
      active.plan.push({ machineId, exercise: null, free: true }); // opened, not committed
    }
    // straight to the machine's first OPEN exercise slot: without one the
    // multi-exercise pick screen named another machine as "Next"
    const open = active.plan.find((p) => p.machineId === machineId && !slotDone(active, p, layout, s));
    switchMachine(active, machineId, open?.exercise ?? null, slotGrip(open));
    saveActive(active);
    renderTrain(root);
  }, { actionLabel: 'Add', active });

  // one delegated listener: it survives the fold toggle's in-place swap of
  // the rows (only #muscle-coverage's content changes — the overview, the
  // picker's state and the scroll stay as they are)
  const coverage = root.querySelector('#muscle-coverage');
  coverage?.addEventListener('click', (e) => {
    const hit = e.target.closest('.muscle-row, #muscle-fold');
    if (!hit) return;
    if (hit.id !== 'muscle-fold') {
      picker.setMuscle(hit.dataset.muscle);
      return;
    }
    const cur = getSettings();
    const shown = cur.muscleFold !== 'shown';
    saveSettings({ ...cur, muscleFold: shown ? 'shown' : 'folded' });
    coverage.innerHTML = muscleCardHtml(progress, shown);
    // the node tapped was replaced: hand focus to its successor in place
    coverage.querySelector('#muscle-fold')?.focus?.({ preventScroll: true });
  });

  wireMinimalToggle(root);

  // two-tap guard: finishing only happens once, at the very end
  const finishBtn = root.querySelector('#finish');
  finishBtn.addEventListener('click', () => {
    const armedLabel = sets
      ? 'Tap again to finish & save'
      : 'Tap again to discard (no sets logged)';
    if (!twoTapConfirm(finishBtn, armedLabel, 'Finish workout')) return;
    finish(root, active);
  });
}

// --- binding a planned exercise to a real machine ---

// A target of the other type than the machine it is bound to — a distance
// at a strength machine, reps at a cardio one: it cannot be honoured, so
// the binding drops it (from the slot AND the stored plan item).
const targetMisfits = (target, machine) => !!target && !!machine.cardio !== (target.distance != null);

// The moment the gym builds itself. Standing at the machine, one number
// turns "Leg press" from a line in a trainer's note into machine #14 —
// created under the note's own name when gymii doesn't know that number
// yet. The binding is written back into the stored plan, so the question
// is asked once per exercise, not once per workout.
function renderBind(root, layout, active) {
  const i = active.binding;
  const slot = active.plan[i];
  if (!slot || slot.machineId) { // stale (already bound, or plan edited)
    delete active.binding;
    saveActive(active);
    renderTrain(root);
    return;
  }
  const name = slot.name ?? '';
  const n = name.toLowerCase();
  const machines = layout.machines.slice().sort((a, b) => a.num - b.num);
  // machines whose label looks like this exercise come first — in a gym
  // that already exists, binding a second plan is taps, not typing
  const likely = machines.filter((m) => {
    const label = String(m.label || '').toLowerCase();
    return label && n && (label.includes(n) || n.includes(label));
  });
  const chips = (list) => list.map((m) => `<button type="button" class="chip bind-pick"
    data-id="${esc(m.id)}">#${esc(m.num)} ${esc(m.label)}</button>`).join('');

  root.innerHTML = `
    <button type="button" id="bind-back" class="back-row">‹ Workout</button>
    <h1>${esc(name)}</h1>
    <p class="muted">Which machine is this? Enter the number on it — gymii
      adds it to your gym under this name.</p>
    <section class="card">
      <div class="row">
        <input id="bind-num" type="number" inputmode="numeric" min="1"
          placeholder="Machine #" value="${esc(slot.num ?? '')}">
        <button id="bind-go" class="btn btn-primary btn-inline">That's it</button>
      </div>
    </section>
    ${likely.length ? `
    <section class="card">
      <h2>Looks like</h2>
      <div class="chip-select" id="bind-likely">${chips(likely)}</div>
    </section>` : ''}
    ${machines.length ? `
    <section class="card">
      <h2>Or pick from your gym</h2>
      <div class="chip-select" id="bind-all">${chips(machines)}</div>
    </section>` : ''}
    <button id="bind-skip" class="btn">Skip for now</button>`;

  const bindSlot = (machine) => {
    const trainedWhole = machineTrainedWhole(machine.id, active.entries);
    const learn = bindItemTo(active.plan, i, machine, name, { trainedWhole });
    const itemIdx = slot.itemIdx;
    delete slot.name;
    delete slot.num;
    delete slot.itemIdx;
    // a machine of the other type can't honour this target's shape — said
    // out loud, never dropped in silence
    let message = '';
    if (targetMisfits(slot.target, machine)) {
      message = `Target dropped — #${machine.num} is not a ${machine.cardio ? 'strength' : 'cardio'} machine.`;
      delete slot.target;
    }
    // write the binding back into the stored plan: asked once, not every
    // workout — into the very item this slot was built from (two lines may
    // share a name), by name only when that item has moved on
    if (active.planId) {
      const plan = getPlans().find((p) => p.id === active.planId);
      const own = plan?.items[itemIdx];
      const at = own && !own.machineId && own.name === name ? itemIdx
        : plan?.items.findIndex((it) => !it.machineId && it.name === name) ?? -1;
      if (at !== -1) {
        const item = plan.items[at];
        const more = bindItemTo(plan.items, at, machine, name, { trainedWhole });
        learn.exercises.push(...more.exercises);
        learn.grips.push(...more.grips);
        delete item.name;
        delete item.num;
        if (targetMisfits(item.target, machine)) delete item.target;
        savePlan(plan);
      }
    }
    if (learn.exercises.length || learn.grips.length) addMachineVariant(machine.id, learn);
    delete active.binding;
    // the line just bound is the block on screen, even as a later twin
    switchMachine(active, machine.id, slot.exercise ?? null, { ...slotGrip(slot), slot: i });
    saveActive(active);
    renderTrain(root, message);
  };

  root.querySelector('#bind-go').addEventListener('click', () => {
    // fieldValue: the prefilled number is armed (empty) once focused
    const wanted = Math.round(parseFloat(fieldValue(root.querySelector('#bind-num'))) || 0);
    if (wanted < 1) return;
    // an unknown number creates the machine under the item's own name,
    // inheriting the target's type — see bindOrCreateMachine; the layout
    // is read in this tap (ensureMachine), never the render's copy
    bindSlot(ensureMachine(wanted, name, slot.target).machine);
  });

  root.querySelectorAll('.bind-pick').forEach((chip) => {
    chip.addEventListener('click', () => {
      const machine = layout.machines.find((m) => m.id === chip.dataset.id);
      if (machine) bindSlot(machine);
    });
  });

  root.querySelector('#bind-skip').addEventListener('click', () => {
    delete active.binding;
    saveActive(active);
    renderTrain(root);
  });

  // same move as Skip — binding is the top of screenKey's priority, so
  // leaving the screen means clearing it, never currentMachineId
  root.querySelector('#bind-back').addEventListener('click', () => {
    delete active.binding;
    saveActive(active);
    renderTrain(root);
  });
}

// Next unfinished plan slot after the current one, wrapping around so a
// skipped (busy) machine comes up again at the end. Another exercise at
// the SAME machine is a valid next stop — only the current slot is out.
// A `free` slot with no set is skipped too (idleFree): a machine merely
// opened is not a commitment (the overview still lists it).
function nextOpenSlot(active, layout, s, afterId, afterExercise = null, afterGrip = null) {
  const idx = planSlotIndex(active, layout, s, afterId, afterExercise, afterGrip);
  const order = [...active.plan.slice(idx + 1), ...active.plan.slice(0, Math.max(idx, 0))];
  // a twin of the slot on screen is no next stop: it is THIS screen once
  // the current block is done ("Next: <this machine>", and no "Busy?")
  const here = { machineId: afterId, exercise: afterExercise, grip: afterGrip };
  return order.find((slot) => slotLive(layout, slot) && !slotDone(active, slot, layout, s)
    && !idleFree(active, slot, layout, s)
    && !(slot.machineId && sameSlot(slot, here))) ?? null;
}

// A `free` slot without a set of its own: where you merely stood (a machine
// opened, never logged), not a stop the plan owes you. "Next", "Busy?" and
// "Closer:" all skip it — one predicate, so the three never disagree.
function idleFree(active, slot, layout, s) {
  return (!!slot.free && twinShare(active, slot, layout, s) === 0) || idleWildcard(active, slot, layout, s);
}

// The same for a wildcard slot next to narrower siblings (ensureSlot grew it
// when "no grip" was merely looked at): its siblings' sets are theirs, so
// with no set of its own it would stay open for good — a stop nobody
// planned, and a goal the tally could never reach. A slot with a TARGET is
// a plan's own line and stays owed.
function idleWildcard(active, slot, layout, s) {
  return !!slot.machineId && !slot.target && active.plan.some((p) => broaderThan(slot, p))
    && twinShare(active, slot, layout, s) === 0;
}

// The plan index the logging screen is at: the exact (machine, exercise,
// grip) slot when one exists, else the (machine, exercise) slot without a
// grip (it counts every grip), else the machine's first slot (pick pending).
// Among twins it is the one an overview row or a bind chose
// (`active.chosenSlot`), else the first OPEN one, so the second block's
// target and "Next" take over once the first block is done. A chosen block
// that is done yields to an open twin — "Next" never offers a twin of the
// screen it is on.
function planSlotIndex(active, layout, s, machineId, exercise = null, grip = null) {
  const here = { machineId, exercise, grip };
  const chosen = active.plan[active.chosenSlot];
  if (chosen && sameSlot(chosen, here) && (!slotDone(active, chosen, layout, s)
    || !active.plan.some((p) => sameSlot(p, here) && !slotDone(active, p, layout, s)))) return active.chosenSlot;
  // all done: the LAST twin, which holds the latest sets (and any surplus)
  const firstOpen = (match) => {
    const open = active.plan.findIndex((p) => match(p) && !slotDone(active, p, layout, s));
    return open !== -1 ? open : active.plan.findLastIndex(match);
  };
  const exact = firstOpen((p) => sameSlot(p, here));
  if (exact !== -1) return exact;
  const anyGrip = firstOpen((p) => p.grip == null && sameSlot(p, { ...here, grip: null }));
  return anyGrip !== -1 ? anyGrip
    : active.plan.findIndex((p) => p.machineId === machineId);
}

// The physically closest OTHER machine with an open slot — the escape
// hatch when the plan's next machine is busy. The user stands at
// `machine` (its center is the location proxy); the plan-ordered walk
// stays untouched, this is pure display logic with no stored state: a
// skipped slot stays open and resurfaces via nextOpenSlot's wrap-around.
// First open slot per machine wins (plan order = exercise order there); a
// free slot without a set is no open slot here either (idleFree).
// Exported for the logic tests.
export function nearbyAlternative(active, layout, machine, excludeMachineId = null, s = getSettings()) {
  const center = machineCenter;
  const [fx, fy] = center(machine);
  // the WALK, around walls and machines, like the "Closer:" line beside it
  // — one flood for every machine at once (stats.js walksCached), which the
  // Closer line then reads from the memo; straight-line only where the grid
  // is no floor to walk (walkableGrid); a machine no way leads to is none
  const walks = walkableGrid(layout) ? walksCached(layout, machine, layout.machines) : null;
  const dist = (m) => {
    if (!walks) {
      const [cx, cy] = center(m);
      return Math.hypot(cx - fx, cy - fy);
    }
    return walks.get(m.id);
  };
  const seen = new Set();
  let best = null;
  for (const slot of active.plan) {
    if (slot.machineId === machine.id || slot.machineId === excludeMachineId) continue;
    if (seen.has(slot.machineId) || slotDone(active, slot, layout, s) || idleFree(active, slot, layout, s)) continue;
    seen.add(slot.machineId);
    const m = layout.machines.find((mm) => mm.id === slot.machineId);
    if (!m) continue;
    const d = dist(m);
    if (d == null) continue;
    if (!best || d < best.d) best = { slot, machine: m, d };
  }
  return best;
}

// What to try next when the plan has nothing open — a free workout's
// "Next". Only what your own history says: of the machines not trained
// today (no set in this workout, none in a workout finished today —
// `earlier`, finishedToday() — and not the current one), the one you
// usually walk to from here (stats.js transitionCounts, counted once per
// workout; the highest count, at least USUAL_MIN workouts). Ties go to the
// shorter walk (walksCached, around walls and machines; straight lines
// between centres without a floor to walk — walkableGrid; no way there
// sorts last), then the lower number. With no such habit it is null and
// the log screen shows "Workout overview →": a guess from open muscles and
// nearness stood here until 2026-12-17 and read as advice it was not (user:
// "without data, leave it out" — 🎲 on the picker is the place to explore).
// A SUGGESTION, never a plan slot: the tap that takes it grows a `free`
// slot. Exported for the logic tests.
const USUAL_MIN = 2; // workouts that walked this way before it counts as a habit
export function suggestNext(active, layout, machine, { workouts = [], earlier = [] } = {}) {
  const trainedIds = new Set([...(active?.entries ?? []), ...earlier]
    .filter((e) => e.sets.length).map((e) => e.machineId));
  const candidates = (layout?.machines ?? []).filter((m) => m.id !== machine.id && !trainedIds.has(m.id));
  if (!candidates.length) return null;
  const center = machineCenter; // no NaN centres from a template's missing geometry
  const [fx, fy] = center(machine);
  const walks = walkableGrid(layout) ? walksCached(layout, machine, candidates) : null;
  const dist = (m) => (walks ? walks.get(m.id) ?? Infinity : Math.hypot(center(m)[0] - fx, center(m)[1] - fy));
  const nearer = (a, b) => (dist(a) - dist(b)) || a.num - b.num; // Infinity − Infinity is NaN: by number
  const best = (score) => {
    const top = Math.max(...candidates.map(score));
    return candidates.filter((m) => score(m) === top).sort(nearer)[0];
  };
  const counts = transitionCounts(workouts, layout);
  const follows = (m) => counts.get(`${machine.id}>${m.id}`)?.n ?? 0;
  return candidates.some((m) => follows(m) >= USUAL_MIN) ? best(follows) : null;
}

// The plan target that applies at this logging position, if any.
const planTargetFor = (active, layout, s, machineId, exercise = null, grip = null) => {
  const idx = planSlotIndex(active, layout, s, machineId, exercise, grip);
  return idx === -1 ? null : active.plan[idx].target ?? null;
};

// "3 × 10 @ 50 kg" / "3 × 10 @ BW+5 kg" / "3 × 8 @ −20 kg" (assisted) /
// "1000 m · 10:00" / "20:00". A cardio target may name only one of the
// two — "Treadmill 20min" sets no distance, and "0 m ·" in front of it is
// noise, not information.
const targetStr = (t, type, s) => (type === 'cardio'
  ? [t.distance ? `${t.distance} ${distUnit(s)}` : '',
    t.seconds ? fmtDuration(t.seconds) : '',
    t.level ? `L${t.level}` : ''].filter(Boolean).join(' · ') || '—'
  : type === 'bodyweight'
    ? `${t.sets} × ${t.reps}${t.weight ? ` @ BW+${t.weight} ${s.unit}` : ''}`
    : type === 'assisted'
      ? `${t.sets} × ${t.reps}${t.weight ? ` @ −${t.weight} ${s.unit}` : ' unassisted'}`
      // a target from a file may name no weight: "@ undefined kg" otherwise
      : `${t.sets} × ${t.reps}${t.weight != null ? ` @ ${t.weight} ${s.unit}` : ''}`);

// One logged (or about-to-be-logged) set in words, by the entry's type —
// the set list, the log button and "Next:" on the rest screen. Assisted
// reads as a minus: the counterweight takes that much off ("unassisted"
// once it is down to 0). A cardio set's level trails as "L5" (ui.js setStr
// says the same on "Last:" and in History). A set without reps (Minimal
// mode logs the weight alone) reads "80 kg", never "80 kg × undefined".
const byReps = (st) => (st.reps != null ? ` × ${st.reps}` : '');
const setWords = (st, type, s) => (type === 'cardio'
  ? `${st.distance} ${distUnit(s)} · ${fmtDuration(st.seconds)}${st.level ? ` · L${st.level}` : ''}`
  : type === 'bodyweight'
    ? (st.weight ? `BW+${st.weight} ${s.unit}${byReps(st)}` : `BW${byReps(st)}`)
    : type === 'assisted'
      ? (st.weight ? `−${st.weight} ${s.unit}${byReps(st)}` : `unassisted${byReps(st)}`)
      : `${st.weight} ${s.unit}${byReps(st)}`);

// --- logging screen ---

// The plan slot a set at (machine, exercise, grip) counts against — grown
// when the workout has none, so the overview and "Next:" see the machine.
// Free workouts grow the plan by a free slot; a fresh exercise or grip at a
// machine whose slots are scoped gets its own slot (after its siblings); a
// broader slot already aggregates it otherwise. It keeps what its siblings
// have: free if the machine's first slot is free. Mutates `active.plan`,
// returns whether it did. Exported: Minimal mode logs into the same
// workout, which must stay valid for this view (minimal.js).
export function ensureSlot(active, machineId, exercise = null, grip = null) {
  const machineSlots = active.plan.filter((p) => p.machineId === machineId);
  if (!machineSlots.length) {
    active.plan.push({ machineId, exercise: null, free: true });
    return true;
  }
  if (machineSlots.some((p) => (!p.exercise || p.exercise === exercise)
    && (p.grip == null || p.grip === grip))) return false;
  const lastIdx = active.plan.findLastIndex((p) => p.machineId === machineId);
  active.plan.splice(lastIdx + 1, 0, {
    machineId, exercise, ...(grip ? { grip } : {}), ...(machineSlots[0].free ? { free: true } : {}),
  });
  return true;
}

// Resolves which entry the logging screen edits. At multi-exercise
// machines (free weights) each exercise gets its own entry; until one is
// picked (pickPending) there is no entry and no logging UI. Entries are
// created eagerly so settings edits stick; set-less ones are dropped again
// when the workout is finished. The snapshot itself (num/label, type flags,
// exercise) is store's newEntry. `last` is the previous workout's entry for
// set prefills. `workouts`: the history renderLog read once for the whole
// render.
function resolveEntry(machine, active, layout, s, workouts) {
  const exercises = machine.exercises ?? [];
  const grips = machine.grips ?? [];
  const exercise = exercises.includes(active.currentExercise) ? active.currentExercise : null;
  const pickPending = exercises.length > 0 && !exercise;
  if (pickPending) return { exercises, grips, exercise, grip: null, pickPending, entry: null, last: null };

  // The grip: chosen on this screen (null = deliberately none), else the
  // first open slot here that names one, else the grip last trained here —
  // whichever the machine still offers. Resolved once, then it is a choice.
  let grip = null;
  if (grips.length) {
    if ('currentGrip' in active) {
      grip = grips.includes(active.currentGrip) ? active.currentGrip : null;
    } else {
      const last = lastGripIn(workouts, machine.id, exercise);
      grip = active.plan.find((p) => p.machineId === machine.id && (p.exercise ?? null) === exercise
        && grips.includes(p.grip) && !slotDone(active, p, layout, s))?.grip
        ?? (grips.includes(last) ? last : null);
      active.currentGrip = grip;
    }
  }

  const last = lastEntryIn(workouts, machine.id, exercise, grip, { anyGrip: !grips.length });
  let entry = entryFor(active, machine.id, exercise, grip);
  if (!entry) {
    entry = newEntry(machine, exercise, [], grip);
    machine.settingsFields.forEach((f) => { entry.settings[f] = last?.settings?.[f] ?? ''; });
    active.entries.push(entry);
    saveLog(active);
  } else if (!entry.sets.length && entryKind(entry) !== entryKind(machine)) {
    // machine type was toggled in the gym before any set was logged
    if (machine.cardio) entry.cardio = true; else delete entry.cardio;
    if (machine.bodyweight) entry.bodyweight = true; else delete entry.bodyweight;
    if (machine.assisted) entry.assisted = true; else delete entry.assisted;
    saveLog(active);
  }
  return { exercises, grips, exercise, grip, pickPending, entry, last };
}

// `reveal` names a selector to scroll back into view once the markup is
// rebuilt — passed by the actions that grow the set list above the inputs.
// renderLog's `reveal` after a logged set: whatever leads now — the set
// form, or the Next button once that set met the goal. On a short phone the
// form alone left the primary action under the tabbar.
const LEAD = Symbol('lead');

// The log screen's two folds — "Machine settings" and the rest / sets-planned
// pair ("tune"). Both hold what is set once and then left alone, so each is
// ONE line until asked for. A fold you opened or closed yourself stays that
// way for this machine across re-renders (every logged set rebuilds the
// screen); untouched, it takes the render's default — settings open while a
// field is still empty, tune closed. Device-session state, never stored.
const foldChoice = new Map();
const foldIsOpen = (fold, machineId, fallback) => foldChoice.get(`${fold}:${machineId}`) ?? fallback;
const tuneSummary = (rest, goal) =>
  `${rest ? `Rest ${rest} s` : 'No rest'}${goal ? ` · ${goal} ${goal === 1 ? 'set' : 'sets'} planned` : ''}`;
const revealLead = (root) => keepInView(root,
  root.querySelector('#next-machine.btn-primary, #next-unbound.btn-primary') ? '#next-machine, #next-unbound' : '.next-set');

function renderLog(root, layout, active, reveal = null, message = '') {
  const machine = layout.machines.find((m) => m.id === active.currentMachineId);
  if (!machine) { // machine was deleted in the gym mid-workout
    switchMachine(active, null);
    saveLog(active);
    renderTrain(root);
    return;
  }

  const s = getSettings();
  // The history, parsed ONCE per render: the prefill, the grip default,
  // the hints, the assist goal, "finished today" and the Next suggestion
  // all read this one list (each used to call getWorkouts() itself).
  const workouts = getWorkouts();
  const plans = getPlans();
  const { exercises, grips, exercise, grip, pickPending, entry, last } = resolveEntry(machine, active, layout, s, workouts);

  // until an exercise is picked only the machine itself gets a slot
  if ((!pickPending || !active.plan.some((p) => p.machineId === machine.id))
    && ensureSlot(active, machine.id, exercise, grip)) saveLog(active);

  // entry flags rule the screen — sets stay homogeneous per entry
  const type = entry ? entryKind(entry) : 'strength';
  const cardio = type === 'cardio';
  const du = distUnit(s);
  // A last entry of another type (flag toggled since) is useless as a
  // set prefill or "Last:" line; machine settings still carry over above.
  const lastSets = last && entryKind(last) === type ? last : null;
  // What to do at THIS machine and exercise (stats.js): the progress
  // hint for exactly this pair — a hint about the machine's other exercise
  // would name the wrong load — and the busy hint while stats.js's
  // inBusyWindow says it applies: an hour either side of the window it
  // names, across midnight into the next weekday (a Monday-evening crowd
  // says nothing about Monday morning). Date.now, so a test can pin the clock.
  const here = new Date(Date.now());
  const allHints = insights(workouts, layout, s, { plans });
  const hints = allHints.filter((it) =>
    it.machineId === machine.id && (it.kind === 'progress'
      ? (it.exercise ?? null) === (exercise ?? null) && (it.grip ?? null) === grip
      : it.kind === 'busy' && inBusyWindow(it, here)));
  // Plan target for this slot — dropped when its shape no longer matches
  // the machine's type (flag toggled since the plan was made).
  const rawTarget = pickPending ? null : planTargetFor(active, layout, s, machine.id, exercise, grip);
  // `let`: the "Sets planned" stepper replaces the slot's target object
  let target = rawTarget
    && (cardio ? rawTarget.distance != null : rawTarget.reps != null) ? rawTarget : null;
  const slotIdx = planSlotIndex(active, layout, s, machine.id, exercise, grip);
  const planPos = `${slotIdx + 1}/${active.plan.length}`;
  // one-tap flow state: which target set is up, and is the target met —
  // once it is, the Next button takes over as the primary action
  const currentSlot = slotIdx === -1 ? null : active.plan[slotIdx];
  // A twin's block starts from ITS target: both blocks share one entry, so
  // "the last set logged" would hand the 3x6 @ 100 block the 80 kg × 10 of
  // the block before it.
  const freshBlock = !!(target && currentSlot && entry?.sets.length
    && twinShare(active, currentSlot, layout, s) === 0);
  const def = pickPending ? null
    : nextSetDefaults(freshBlock ? { ...entry, sets: [] } : entry, lastSets, type, s, target);
  // At an assisted machine: what you train FOR — said by you (a chip
  // tap, kept on the machine) or, until you say it, read from your history.
  // stats.js assistGoalAt: the SAME goal the progress and plateau hints use
  const goal = !pickPending && type === 'assisted'
    ? assistGoalAt(workouts, layout, plans, { machineId: machine.id, exercise, grip }) : null;
  // What this machine rests by default, and what it rests TODAY. A rest
  // changed mid-workout is a fact about this workout ("shoulders are cold
  // today"), not about the machine — it lives on the active workout, dies
  // with it (finishWorkout's allow-list drops it), and survives a reload.
  // `??` throughout, so an explicit 0 (timer off) survives every level.
  const machineRest = () => machine.restSeconds ?? s.restSeconds;
  const restSeconds = active.restOverrides?.[machine.id] ?? machineRest();
  // The slot's SET GOAL (slotGoal: its target's sets, else the machine's or
  // the app's — null at a cardio machine, where a target is one bout, not a
  // tally): the log button counts against it ("set 1/3") and, once it is
  // met, the Next button takes over as the primary action — in a free
  // workout as much as in a planned one. `let`: the "Sets planned" stepper
  // below changes it in place, without a re-render.
  let setGoal = null;
  let setPos = null;
  let targetDone = false;
  const refreshGoal = () => {
    setGoal = currentSlot ? slotGoal(currentSlot, layout, s) : null;
    setPos = setGoal ? Math.min(twinShare(active, currentSlot, layout, s) + 1, setGoal) : null;
    // a cardio bout with a plan target is done after one, without one it
    // is never "done" — the log button stays primary
    targetDone = !!(currentSlot && (target || setGoal) && slotDone(active, currentSlot, layout, s));
  };
  refreshGoal();
  // the head line under the machine: the plan's target with the set
  // position, else the goal alone ("Goal: 3 sets · set 1/3")
  const goalLine = () => (target
    ? `Target: ${targetStr(target, type, s)}${targetDone ? ' · ✓ done' : setGoal ? ` · set ${setPos}/${setGoal}` : ''}`
    : setGoal ? `Goal: ${plural(setGoal, 'set')}${targetDone ? ' · ✓ done' : ` · set ${setPos}/${setGoal}`}` : '');
  // "Keep 4 sets for #7 · Curl" — the link that makes a changed goal the
  // machine's (or this exercise's), the rest stepper's "Keep 75 s" pattern
  const keepSetsLabel = (n) => `Keep ${plural(n, 'set')} for #${machine.num}${exercise ? ` · ${exercise}` : ''}`;
  // the log button always says what one tap will log
  const setLabel = (d) => setWords(d, type, s);
  const logLabel = (d) =>
    `✓ Log set${setGoal && !targetDone ? ` ${setPos}/${setGoal}` : ''} — ${setLabel(d)}`;
  const nextSlot = nextOpenSlot(active, layout, s, machine.id, exercise, grip);
  // The plan has nothing open: a SUGGESTION instead (suggestNext) — what to
  // try next, on the same Next button, never a plan slot until it is taken.
  // Where to go next is a question for the moment the work HERE is done
  // (slotDone — the goal met, or one set where there is no goal). Until
  // then the screen names the plan's next stop and nothing else: no
  // suggestion, no "Busy?", no "Closer:" (user ask 2026-12-17).
  const stopDone = !!currentSlot && slotDone(active, currentSlot, layout, s);
  // "Machine settings" folds to one line once every field has a value
  // (prefilled from last time): the line names them, a tap opens the fields
  const settingValues = machine.settingsFields.map((f) => [f, String(entry?.settings?.[f] ?? '').trim()]);
  const settingsFilled = settingValues.every(([, v]) => v);
  const settingsSummary = settingValues.filter(([, v]) => v).map(([f, v]) => `${f} ${v}`).join(' · ');
  const suggested = nextSlot || !stopDone ? null
    : suggestNext(active, layout, machine, { workouts, earlier: finishedToday(Date.now(), workouts) });
  const nextMachine = nextSlot?.machineId
    ? layout.machines.find((m) => m.id === nextSlot.machineId) : suggested;
  // an unbound next stop is still a next stop — it just asks which
  // machine it is before it can log anything
  const nextUnbound = !nextMachine && nextSlot?.name ? nextSlot : null;
  // offered only when it differs from the plan's next (excludeMachineId) —
  // and never when the next stop is THIS machine: "busy" would be a lie,
  // and it would land in the record as busy: <this machine>. Nor under a
  // suggestion: "Busy?" and "Closer:" describe a plan's next stop.
  const nearby = stopDone && nextMachine && !suggested && nextMachine.id !== machine.id
    ? nearbyAlternative(active, layout, machine, nextMachine.id, s) : null;
  // A closer open stop than "Next" (stats.js closerStop, wall-aware): one
  // line under the Next row, never instead of it. Busy-now machines (rule 7
  // at this weekday and hour) are left out; a muscle of THIS machine costs
  // a little extra (recovery).
  const closer = stopDone && nextMachine && !suggested && nextMachine.id !== machine.id ? (() => {
    const seen = new Set();
    const candidates = active.plan.flatMap((slot) => {
      if (!slot.machineId || seen.has(slot.machineId) || !slotLive(layout, slot) || slotDone(active, slot, layout, s)
        || idleFree(active, slot, layout, s)) return [];
      seen.add(slot.machineId);
      const m = layout.machines.find((x) => x.id === slot.machineId);
      return m ? [{ machine: m, slot }] : [];
    });
    // busy: usually at this hour (rule 7), or marked busy in THIS workout
    // — "Busy?" skipped it minutes ago, it comes back by the wrap-around
    const busyNow = new Set([
      ...allHints.filter((it) => it.kind === 'busy' && inBusyWindow(it, here)).map((it) => it.machineId),
      ...(active.visits ?? []).map((v) => v.busy).filter(Boolean),
    ]);
    const best = closerStop({ layout, from: machine, next: nextMachine, candidates, busyNow });
    // the Busy? button already offers that very machine: one offer, not two
    return best && best.machine.id !== nearby?.machine.id ? best : null;
  })() : null;

  // Quick-switch: the OTHER machines most recently trained this workout,
  // ranked by their newest `at`-stamped set. Superset workouts swing
  // between machines constantly — one tap back beats an overview detour,
  // and this stays visible even at the superset end-game where every slot
  // is done and no Next button shows.
  const otherMachines = new Map(); // machineId -> { at, exercise, grip }
  active.entries.forEach((e) => {
    if (e.machineId === machine.id) return;
    e.sets.forEach((st) => {
      if (typeof st.at !== 'number') return;
      const cur = otherMachines.get(e.machineId);
      if (!cur || st.at > cur.at) {
        otherMachines.set(e.machineId, { at: st.at, exercise: e.exercise ?? null, grip: e.grip ?? null });
      }
    });
  });
  const quickSwitch = [...otherMachines].map(([machineId, v]) => ({
    machineId, ...v, m: layout.machines.find((mm) => mm.id === machineId),
  })).filter((c) => c.m).sort((a, b) => b.at - a.at).slice(0, 2);

  // A rest started before this render is still running: the log screen
  // shows it inline, so the overlay is never the only place it lives.
  const restRemaining = restLeft(active);

  // Locker ask: a machine-first workout never sees the overview before the
  // first set, so the one start-of-workout errand is asked here — a single
  // row, gone once a set is logged or it's skipped, never nagging after.
  const lockerAsk = !active.locker && !active.lockerDismissed && !workoutSetCount(active);

  // Rest 0 opens no overlay, so its "Reps left?" chips sit above the log
  // button instead — only while the set they would rate was logged HERE.
  const rated = newestStampedSet(active);
  const rirHere = restSeconds === 0 && !cardio && rated?.entry === entry;

  // "+ Grip" (never on cardio — a grip a cardio machine already has still
  // shows its chips). Opening it from the lone chip keeps the chip where it
  // was: no card header grows above it.
  const pickerKey = `${active.id}:${machine.id}`;
  if (gripPicker !== pickerKey) gripPicker = null; // another machine or workout
  const gripPickOpen = gripPicker != null;
  const gripAddChip = `<button type="button" class="chip${gripPickOpen ? ' sel' : ''}" id="grip-add"
          aria-expanded="${gripPickOpen}">+ Grip</button>`;
  const gripPickHtml = gripPickOpen ? `
      <div class="chip-select grip-new" id="grip-new">
        ${COMMON_GRIPS.filter((g) => !grips.includes(g)).map((g) => `<button type="button" class="chip"
          data-grip="${esc(g)}">${esc(g)}</button>`).join('')}
      </div>
      <div class="row grip-custom-row">
        <input id="grip-custom" type="text" enterkeyhint="done" placeholder="Other grip…">
        <button type="button" id="grip-custom-add" class="btn btn-inline">Add</button>
      </div>` : '';

  // A desktop window has room for the whole workout beside the form: the
  // overview's exercise rows, the block being logged marked. Hidden on a
  // phone (`.log-side`), where the overview is one tap away instead.
  const side = planRows(active, layout, s, slotIdx);

  root.innerHTML = `
    <div class="cols"><div class="col">
    <div class="log-top">
      <button type="button" id="log-back" class="back-row">‹ Workout</button>
      <div class="head-actions">
        <button type="button" id="edit-machine" class="locate-btn"
          aria-label="Edit this machine">✏️</button>
        <button type="button" id="locate-current" class="locate-btn"
          aria-label="Show this machine on the map">📍</button>
        <button type="button" id="log-finish" class="locate-btn"
          aria-label="Finish workout">🏁</button>
      </div>
    </div>
    ${message ? `<p class="notice" role="status">${esc(message)}</p>` : ''}
    <div class="machine-head">
      <span class="machine-badge">${esc(machine.num)}</span>
      <div>
        <div class="title"><span class="machine-icon" aria-hidden="true">${machineIcon(machine)}</span> ${esc(machine.label)} <span class="muted">${planPos}</span>
          ${active.locker ? `<span class="muted">· 🔒 ${esc(active.locker)}</span>` : ''}</div>
        <div class="muted">${pickPending
    ? 'Pick an exercise below'
    : lastSets
      ? `Last: ${setsSummary(lastSets.sets, s, entryKind(lastSets))}`
      : `First time on this ${exercise ? 'exercise' : 'machine'}`}</div>
        ${goalLine() ? `<div class="muted" id="goal-line">${esc(goalLine())}</div>` : ''}
        ${machine.muscles?.length || machine.secondaryMuscles?.length ? `<div class="muted">${[
    ...(machine.muscles ?? []).map(esc),
    ...(machine.secondaryMuscles ?? []).filter((mu) => !(machine.muscles ?? []).includes(mu)).map((mu) => `${esc(mu)} ½`),
  ].join(' · ')}</div>` : ''}
        ${machineBrand(layout, machine) || machine.model
    ? `<div class="muted">${[machineBrand(layout, machine), machine.model].filter(Boolean).map(esc).join(' · ')}</div>`
    : ''}
        ${webUrl(machine.docUrl) ? `<a class="doc-link" href="${esc(webUrl(machine.docUrl))}"
          target="_blank" rel="noopener">Machine docs ↗</a>` : ''}
      </div>
    </div>
    ${pickPending ? '' : hints.map((it) => hintHtml(it, 'head-hint')).join('')}

    ${lockerAsk ? `
    <div class="row locker-ask">
      <input id="locker-num" type="text" inputmode="numeric" placeholder="🔒 Locker #">
      <button type="button" id="locker-skip" class="btn btn-inline">Skip</button>
    </div>` : ''}

    ${exercises.length ? `
    <section class="card">
      <h2>Exercise</h2>
      <div class="chip-select" id="exercise-chips">
        ${exercises.map((x) => {
    // done in ANY grip — the grip row below says which
    const done = active.entries.some((e) => e.machineId === machine.id
      && (e.exercise ?? null) === x && e.sets.length);
    return `<button type="button" class="chip${x === exercise ? ' sel' : ''}${done ? ' done' : ''}"
          data-exercise="${esc(x)}">${esc(x)}</button>`;
  }).join('')}
      </div>
      ${pickPending ? '<p class="muted">Pick an exercise to start logging.</p>' : ''}
    </section>` : ''}

    ${pickPending ? '' : grips.length ? `
    <section class="card">
      <h2>Grip</h2>
      <div class="chip-select" id="grip-chips">
        ${grips.map((g) => {
    const done = (entryFor(active, machine.id, exercise, g)?.sets.length ?? 0) > 0;
    return `<button type="button" class="chip${g === grip ? ' sel' : ''}${done ? ' done' : ''}"
          data-grip="${esc(g)}">${esc(g)}</button>`;
  }).join('')}
        ${cardio ? '' : gripAddChip}
      </div>
      ${gripPickHtml}
    </section>` : cardio ? '' : `
    <div class="grip-add-row">
      <div class="chip-select">${gripAddChip}</div>
      ${gripPickHtml}
    </div>`}

    ${goal ? `
    <section class="card">
      <h2>Goal</h2>
      <div class="chip-select" id="assist-goal">
        ${[['strength', 'Less assist'], ['endurance', 'More reps']].map(([g, label]) => `<button type="button"
          class="chip${goal.goal === g ? ' sel' : ''}" data-goal="${g}" aria-pressed="${goal.goal === g}">${label}</button>`).join('')}
      </div>
      ${{
    trend: '<p class="muted">Read from your last workouts — tap one to set it yourself.</p>',
    reps: '<p class="muted">Going by your reps (12 or more is endurance work) — tap one to set it yourself.</p>',
    none: '<p class="muted">Not set yet — tap the one you train for.</p>',
  }[goal.basis] ?? ''}
    </section>` : ''}

    ${pickPending ? '' : `
    ${machine.settingsFields.length ? `
    <details class="card log-fold" data-fold="settings"${foldIsOpen('settings', machine.id, !settingsFilled) ? ' open' : ''}>
      <summary><span class="fold-head"><h2>Machine settings</h2>
        <span class="fold-sum">${esc(settingsSummary)}</span></span></summary>
      ${machine.settingsFields.map((f) => `
        <label class="field"><span>${esc(f)}</span>
          <input type="text" class="m-setting" data-field="${esc(f)}"
            value="${esc(entry.settings[f] ?? '')}">
        </label>`).join('')}
    </details>` : ''}

    <section class="card">
      <h2>Sets</h2>
      <div id="sets-list">
        ${entry.sets.map((st, i) => `
          <div class="set-row">
            <span>Set ${i + 1}</span>
            <span>${esc(setWords(st, type, s))}</span>
            <button class="x" data-i="${i}" aria-label="Remove set ${i + 1}">✕</button>
          </div>`).join('') || '<p class="muted">No sets logged yet.</p>'}
      </div>
      <div class="next-set" data-focus-context>
        ${cardio ? `
        ${stepperField(`Distance (${du})`, 'set-distance', { step: s.unit === 'kg' ? 100 : 0.1, min: 0, value: def.distance, kind: 'distance', metric: s.unit === 'kg' })}
        ${stepperField('Time (m:ss)', 'set-time', { step: 60, min: 0, value: def.seconds, kind: 'time' })}
        ${stepperField('Level', 'set-level', { step: 1, min: 0, value: def.level ?? 0, mode: 'numeric' })}`
    : type === 'bodyweight' ? `
        ${stepperField('Reps', 'set-reps', { step: 1, min: 1, value: def.reps, mode: 'numeric' })}
        ${stepperField('Extra weight', 'set-weight', { step: s.weightStep, min: 0, value: def.weight, kind: 'decimal' })}`
      : `
        ${stepperField(type === 'assisted' ? 'Assist' : 'Weight', 'set-weight', { step: s.weightStep, min: 0, value: def.weight, kind: 'decimal' })}
        ${stepperField('Reps', 'set-reps', { step: 1, min: 1, value: def.reps, mode: 'numeric' })}`}
        ${cardio ? '' : `
        <details class="log-fold" data-fold="tune"${foldIsOpen('tune', machine.id, false) ? ' open' : ''}>
          <summary><span id="tune-sum">${esc(tuneSummary(restSeconds, setGoal))}</span></summary>
          <div class="fold-body">
        ${stepperField('Rest (s)', 'set-rest', { step: 15, min: 0, value: restSeconds, mode: 'numeric' })}
        <button type="button" id="rest-keep" class="linkish rest-keep"${restSeconds === machineRest()
    ? ' hidden' : ''}>Keep ${esc(restSeconds)} s for #${esc(machine.num)}</button>
        ${setGoal ? `
        ${stepperField('Sets planned', 'set-goal', { step: 1, min: 1, value: setGoal, mode: 'numeric' })}
        <button type="button" id="sets-keep" class="linkish sets-keep"${setGoal === setGoalFor(machine, exercise, s)
    ? ' hidden' : ''}>${esc(keepSetsLabel(setGoal))}</button>` : ''}
          </div>
        </details>`}
        ${restRemaining ? `<div class="rest-inline" id="rest-inline">Rest
          <span class="cd" id="rest-cd">${fmtDuration(restRemaining)}</span>
          <button type="button" id="rest-plus" class="chip">+15s</button>
          <button type="button" id="rest-skip" class="chip">Skip</button>
        </div>` : ''}
        ${rirHere ? `<div class="rest-opts" id="rir-log">${rirChips(rated.set.rir)}</div>` : ''}
        <button id="log-set" class="btn ${targetDone && (nextMachine || nextUnbound) ? '' : 'btn-primary '}btn-big">${esc(logLabel(def))}</button>
      </div>
    </section>`}

    ${quickSwitch.length ? `
    <div class="quick-switch">
      ${quickSwitch.map((c) => `<button type="button" class="chip" data-machine="${esc(c.machineId)}">
        ↩ #${esc(c.m.num)} ${esc(c.m.label)} <span class="machine-icon" aria-hidden="true">${machineIcon(c.m)}</span></button>`).join('')}
    </div>` : ''}

    ${nextMachine
    ? `<div class="next-row">
        <button id="next-machine" class="btn ${targetDone ? 'btn-primary' : 'btn-next'} btn-big"${suggested
      ? ' data-suggested="1"' : ''}>${suggested ? 'Try next' : 'Next'}: #${esc(nextMachine.num)}
          ${esc(nextMachine.label)}${variantStr(nextSlot) ? ` · ${esc(variantStr(nextSlot))}` : ''} <span class="machine-icon" aria-hidden="true">${machineIcon(nextMachine)}</span> →</button>
        <button type="button" id="locate-next" class="btn btn-next btn-big locate-next"
          aria-label="Show the next machine on the map">📍</button>
      </div>
      ${nearby ? `<button id="nearby-machine" class="btn">Busy? #${esc(nearby.machine.num)}
        ${esc(nearby.machine.label)} is nearby →</button>` : ''}
      ${closer ? hintHtml({ text: `Closer: #${closer.machine.num} ${closer.machine.label}${variantStr(closer.slot)
      ? ` · ${variantStr(closer.slot)}` : ''} — ${walkSaving(closer.ratio)}.`, source: 'own' }, 'next-hint') : ''}
      <button id="change-machine" class="btn">Change machine / overview</button>`
    : nextUnbound
      ? `<button id="next-unbound" class="btn ${targetDone ? 'btn-primary' : 'btn-next'} btn-big">Next:
          ${esc(nextUnbound.name)} <span class="sub">tap to say which machine</span></button>
        <button id="change-machine" class="btn">Change machine / overview</button>`
      : overviewButton(active, layout)}
    </div>${side.rowCount ? `<aside class="col log-side">
      <section class="card">
        <h2>Exercises <span class="muted">${side.doneCount} of ${side.rowCount} done</span></h2>
        ${side.rows}
      </section>
    </aside>` : ''}</div>
  `;
  const sideEl = root.querySelector('.log-side');
  if (sideEl) wirePlanRows(sideEl, root, active);

  root.querySelector('#exercise-chips')?.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    if (chip.dataset.exercise === exercise) return; // already on it — keep its grip
    active.currentExercise = chip.dataset.exercise;
    delete active.currentGrip; // resolved afresh for the new exercise
    saveLog(active);
    // through renderTrain, not renderLog: the exercise is part of the
    // screen key, and a key left stale here made the NEXT same-screen
    // render (the overlay's RIR) reset the scroll
    renderTrain(root);
  });

  // A grip is part of what is lifted: switching it switches the entry (and
  // with it the prefill). The chosen chip again means "no grip" — a choice
  // too, kept as null so it is not re-resolved on the next render.
  root.querySelector('#grip-chips')?.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip || chip.id === 'grip-add') return;
    active.currentGrip = chip.dataset.grip === grip ? null : chip.dataset.grip;
    saveLog(active);
    renderTrain(root);
  });

  // "+ Grip": a machine nobody gave grips in the editor still gets one
  // mid-workout — the chosen grip is taught to the machine (like a fresh
  // exercise at bind time) and selected at once, so the switch is one tap.
  root.querySelector('#grip-add')?.addEventListener('click', () => {
    gripPicker = gripPickOpen ? null : pickerKey;
    renderTrain(root);
  });
  const takeGrip = (raw) => {
    // "[…]" is how a plan line names the grip, so a name may not hold one
    const typed = raw.replace(/[[\]]/g, '').replace(/\s+/g, ' ').trim();
    if (!typed) return;
    // "rope" is the Rope the machine already knows, not a second series
    const g = [...grips, ...COMMON_GRIPS].find((x) => x.toLowerCase() === typed.toLowerCase()) ?? typed;
    addMachineVariant(machine.id, { grips: [g] });
    gripPicker = null;
    active.currentGrip = g;
    saveLog(active);
    renderTrain(root);
  };
  root.querySelector('#grip-new')?.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (chip) takeGrip(chip.dataset.grip);
  });
  root.querySelector('#grip-custom-add')?.addEventListener('click', () =>
    takeGrip(root.querySelector('#grip-custom').value));
  root.querySelector('#grip-custom')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') takeGrip(e.target.value);
  });

  // The goal is the machine's (one gym, one counterweight); the chosen chip
  // again unsays it, and the history speaks again.
  root.querySelector('#assist-goal')?.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    const said = !goal.observed && goal.goal === chip.dataset.goal;
    setAssistGoal(machine.id, said ? null : chip.dataset.goal);
    renderTrain(root);
  });

  // Everything below the exercise picker only exists once an entry is
  // resolved — hence the optional chaining on the pick-pending screen.
  root.querySelectorAll('details[data-fold]').forEach((d) => {
    d.addEventListener('toggle', () => foldChoice.set(`${d.dataset.fold}:${machine.id}`, d.open));
  });
  root.querySelectorAll('.m-setting').forEach((inp) => {
    inp.addEventListener('change', () => {
      entry.settings[inp.dataset.field] = inp.value.trim();
      saveLog(active);
    });
  });

  root.querySelector('#sets-list')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.x');
    if (!btn) return;
    // A logged set is gone for good and this ✕ sits a thumb's width from
    // the steppers, so it arms first. The first tap must NOT re-render —
    // the armed node would be replaced before the second tap finds it.
    if (!twoTapConfirm(btn, 'Delete?', '✕')) return;
    entry.sets.splice(parseInt(btn.dataset.i, 10), 1);
    saveLog(active);
    renderLog(root, layout, active, '.next-set');
  });

  // An unreadable field logs what it was prefilled with, never a zero —
  // and every field is read through fieldValue: a field the overwrite arming
  // emptied on focus still means the value it showed (iOS lets the Log set
  // tap land before the blur that would restore it).
  const field = (sel) => fieldValue(root.querySelector(sel));
  // The level is the machine's resistance step: 0 on the stepper means
  // none, and none is ABSENT on the set — never 0, never null — so every
  // consumer reads `st.level` as optional. Unreadable keeps the prefill.
  const readLevel = () => {
    const v = Math.round(parseFloat(field('#set-level')));
    const level = Number.isFinite(v) ? v : def.level ?? 0;
    return level >= 1 ? { level } : {};
  };
  const readCardio = () => ({
    distance: parseDistance(field('#set-distance'), s.unit === 'kg') ?? def.distance,
    seconds: parseDuration(field('#set-time')) ?? def.seconds,
    ...readLevel(),
  });
  const readStrength = () => ({
    weight: parseDistance(field('#set-weight'), false) ?? def.weight,
    reps: Math.max(1, Math.round(parseFloat(field('#set-reps')))) || def.reps,
  });
  const readRest = () => {
    const el = root.querySelector('#set-rest'); // a cardio form has none
    const v = el ? Math.round(parseFloat(fieldValue(el))) : NaN;
    return Number.isFinite(v) ? Math.max(0, v) : restSeconds;
  };

  // The rest stepper writes to the WORKOUT; the machine only learns it if
  // you say so. Both handlers update #rest-keep by hand instead of
  // re-rendering — a re-render would replace the + button mid-tap.
  const restKeep = root.querySelector('#rest-keep');
  const dropOverride = () => {
    if (!active.restOverrides) return;
    delete active.restOverrides[machine.id];
    if (!Object.keys(active.restOverrides).length) delete active.restOverrides;
  };
  root.querySelector('#set-rest')?.addEventListener('change', (e) => {
    const n = Math.round(parseFloat(fieldValue(e.target)));
    const v = Number.isFinite(n) ? Math.max(0, n) : restSeconds;
    e.target.value = v;
    if (v === machineRest()) dropOverride();
    else active.restOverrides = { ...active.restOverrides, [machine.id]: v };
    saveLog(active);
    const sum = root.querySelector('#tune-sum');
    if (sum) sum.textContent = tuneSummary(v, setGoal);
    if (restKeep) {
      restKeep.textContent = `Keep ${v} s for #${machine.num}`;
      restKeep.hidden = v === machineRest();
    }
  });

  restKeep?.addEventListener('click', () => {
    const v = readRest();
    // back to the app default means NO value on the machine, so a later
    // change of the default reaches this machine too
    if (v === s.restSeconds) delete machine.restSeconds;
    else machine.restSeconds = v;
    // onto the layout as it is NOW — the render's copy would tombstone a
    // machine that synced in since
    const fresh = getLayout();
    const stored = fresh?.machines.find((m) => m.id === machine.id);
    if (stored) {
      if (machine.restSeconds == null) delete stored.restSeconds;
      else stored.restSeconds = machine.restSeconds;
      saveLayout(fresh);
    }
    dropOverride();
    saveLog(active);
    restKeep.hidden = true;
  });

  // "Sets planned": the goal for THIS workout, written as the slot's
  // target's `sets` (a sets-only {sets} target is legal — no reps, so no
  // prefill from it); the machine learns it only through the Keep link.
  // Neither handler re-renders (the + is under the thumb): the log label,
  // the head line and the button roles refresh in place.
  const readGoal = () => {
    const v = Math.round(parseFloat(field('#set-goal')));
    return Number.isFinite(v) ? Math.max(1, v) : setGoal;
  };
  const setsKeep = root.querySelector('#sets-keep');
  const paintGoal = () => {
    refreshGoal();
    const line = root.querySelector('#goal-line');
    if (line) line.textContent = goalLine();
    const sum = root.querySelector('#tune-sum');
    if (sum) sum.textContent = tuneSummary(readRest(), setGoal);
    const btn = root.querySelector('#log-set');
    if (btn) btn.textContent = logLabel(cardio ? readCardio() : readStrength());
    // the takeover follows the goal: met → Next leads, open → Log set leads
    const next = root.querySelector('#next-machine, #next-unbound');
    const lead = targetDone && next;
    btn?.classList[lead ? 'remove' : 'add']('btn-primary');
    next?.classList[lead ? 'add' : 'remove']('btn-primary');
    next?.classList[lead ? 'remove' : 'add']('btn-next');
    if (setsKeep) {
      setsKeep.textContent = keepSetsLabel(setGoal);
      setsKeep.hidden = setGoal === setGoalFor(machine, exercise, s);
    }
  };
  root.querySelector('#set-goal')?.addEventListener('change', (e) => {
    const v = readGoal();
    e.target.value = v;
    if (!currentSlot) return;
    currentSlot.target = { ...(currentSlot.target ?? {}), sets: v };
    if (target) target = currentSlot.target; // the head line reads the new count
    saveLog(active);
    paintGoal();
  });

  setsKeep?.addEventListener('click', () => {
    const v = readGoal();
    // Back at what the level above resolves to — the machine's goal for an
    // exercise, the app default for the machine — the value is DELETED
    // instead of pinned, so a later change there reaches this one too (the
    // rest link's rule, one level deeper).
    const inherited = exercise ? setGoalFor(machine, null, s) : setGoalFor({ ...machine, targetSets: null }, null, s);
    const keep = v === inherited ? null : v;
    // onto the layout as it is NOW (store reads it in the tap) — and onto
    // the render's copy, so the link's hidden state compares against it
    setTargetSets(machine.id, exercise, keep);
    if (exercise) {
      const goals = { ...(machine.exerciseSets ?? {}) };
      if (keep) goals[exercise] = keep; else delete goals[exercise];
      if (Object.keys(goals).length) machine.exerciseSets = goals; else delete machine.exerciseSets;
    } else if (keep) machine.targetSets = keep;
    else delete machine.targetSets;
    setsKeep.hidden = true;
  });

  root.querySelector('#log-set')?.addEventListener('click', () => {
    const rest = readRest();
    // A text field still focused when Log set is tapped never sees its
    // `change` in Firefox — the re-render below detaches it before the
    // blur. Take what it holds now.
    root.querySelectorAll('.m-setting').forEach((inp) => {
      entry.settings[inp.dataset.field] = inp.value.trim();
    });
    const locker = root.querySelector('#locker-num')?.value.trim();
    if (locker) active.locker = locker;
    if (cardio) {
      entry.sets.push({ ...readCardio(), at: Date.now() });
    } else {
      entry.sets.push({ ...readStrength(), at: Date.now() });
    }
    // the set is the block on screen's: twins share one entry, and only
    // this mark keeps their sets apart (twinShare)
    const claims = currentSlot ? (currentSlot.logged ??= []) : null;
    claims?.push(entry.sets.at(-1).at);
    // a refused write must not leave the set behind in memory: the list
    // does not re-render, so every further tap would stack another one
    try { saveLog(active); } catch (e) { entry.sets.pop(); claims?.pop(); throw e; }
    // the set list just grew a row above the inputs — put them back under
    // the thumb, so the next set is one tap and not a scroll away; a set
    // that met the goal hands the lead to Next, and the view follows it
    renderLog(root, layout, active, LEAD);
    // a cardio bout takes no rest screen: nothing follows it that a
    // countdown would time (and its form has no rest field)
    if (!cardio) startRest(rest, root, active);
  });

  // Through THIS screen's own `active`: the next Log set saves this very
  // object, so a rating written to a fresh store copy would be overwritten.
  // No re-render — the chips toggle in place, under the thumb.
  const rirLog = root.querySelector('#rir-log');
  rirLog?.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    const set = rateLastSet(active, Number(chip.dataset.rir));
    saveLog(active);
    paintRir(rirLog, set?.rir);
  });

  // "Next:" for the rest screen — this render already knows all of it.
  // Keyed on slotDone, not targetDone: a slot with no target counts as done
  // after one set, so the answer jumps to the next machine rather than
  // promising another set nobody planned. Stored RAW; esc() at interpolation.
  nextUpLabel = pickPending ? ''
    : currentSlot && !slotDone(active, currentSlot, layout, s)
      ? (setGoal ? `set ${setPos}/${setGoal} — ${setLabel(def)}` : setLabel(def))
      : nextMachine // a suggestion says it is one: "Next: try #4 Rower"
        ? `${suggested ? 'try ' : ''}#${nextMachine.num} ${nextMachine.label}${variantStr(nextSlot) ? ` · ${variantStr(nextSlot)}` : ''}`
        : nextUnbound?.name ?? '';

  // the steppers update the one-tap label live, so the button never lies
  if (!pickPending) {
    // `input` keeps the label live while typing; only `change` writes the
    // clean form back, so a half-typed "12," is never snapped mid-word
    const refreshLogLabel = (clean) => {
      const btn = root.querySelector('#log-set');
      if (!btn) return;
      const d = cardio ? readCardio() : readStrength();
      btn.textContent = logLabel(d);
      if (!clean) return;
      // the fields show what will be logged too: a refused entry snaps back
      // to the prefill, an accepted one to its clean form ("12,30" → 12:30)
      if (cardio) {
        root.querySelector('#set-time').value = fmtDuration(d.seconds);
        root.querySelector('#set-distance').value = d.distance;
        root.querySelector('#set-level').value = d.level ?? 0;
      } else {
        root.querySelector('#set-weight').value = d.weight;
        root.querySelector('#set-reps').value = d.reps;
      }
    };
    (cardio ? ['#set-distance', '#set-time', '#set-level'] : ['#set-weight', '#set-reps']).forEach((sel) => {
      const el = root.querySelector(sel);
      el?.addEventListener('change', () => refreshLogLabel(true));
      el?.addEventListener('input', () => refreshLogLabel(false));
    });
  }

  root.querySelector('.quick-switch')?.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    const c = quickSwitch.find((x) => x.machineId === chip.dataset.machine);
    if (!c) return;
    switchMachine(active, c.machineId, c.exercise ?? null, { grip: c.grip });
    saveLog(active);
    renderTrain(root);
  });

  if (restRemaining) {
    ensureRestTicking(root); // after a reload nothing is ticking yet
    root.querySelector('#rest-plus')?.addEventListener('click', () => adjustRest(15000));
    root.querySelector('#rest-skip')?.addEventListener('click', endRest);
  }

  root.querySelector('#locate-current').addEventListener('click',
    () => showMapOverlay(layout, machine));
  root.querySelector('#locate-next')?.addEventListener('click',
    () => showMapOverlay(layout, nextMachine));

  // Finishing from the log screen: the overview is two screens away, and
  // the last set of the workout is logged HERE. twoTapConfirm writes the
  // label itself, so the button turns into the question it asks.
  const finishBtn = root.querySelector('#log-finish');
  finishBtn.addEventListener('click', () => {
    if (!twoTapConfirm(finishBtn, workoutSetCount(active) ? 'Save?' : 'Discard?', '🏁')) return;
    finish(root, active);
  });

  // hands the machine to the Gym's editor — the full one, not a copy
  root.querySelector('#edit-machine').addEventListener('click', () => {
    focusMachine(machine.id);
    location.hash = '#gym';
  });

  root.querySelector('#locker-num')?.addEventListener('change', (e) => {
    active.locker = e.target.value.trim();
    saveLog(active);
    renderLog(root, layout, active); // collapse the row right away — noted, done
  });
  root.querySelector('#locker-skip')?.addEventListener('click', () => {
    active.lockerDismissed = true;
    saveLog(active);
    renderLog(root, layout, active);
  });

  // switchMachine's slot option for a plan line (nextSlot / nearby.slot are
  // the plan's own objects): its index, so a twin opens as the block named
  const planSlot = (slot) => {
    const i = active.plan.indexOf(slot);
    return i === -1 ? {} : { slot: i };
  };

  // same move as a Next tap, just to the nearby machine instead — and the
  // skipped next machine goes on record as busy at this hour
  root.querySelector('#nearby-machine')?.addEventListener('click', () => {
    switchMachine(active, nearby.slot.machineId, nearby.slot.exercise,
      { busy: nextSlot.machineId, ...slotGrip(nearby.slot), ...planSlot(nearby.slot) });
    saveLog(active);
    renderTrain(root);
  });

  root.querySelector('#next-machine')?.addEventListener('click', () => {
    if (suggested) {
      // a suggestion taken grows the plan like the picker does: a free
      // slot (where you merely stood until a set is logged), unless the
      // machine already has one
      if (!active.plan.some((p) => p.machineId === suggested.id)) {
        active.plan.push({ machineId: suggested.id, exercise: null, free: true });
      }
      switchMachine(active, suggested.id, null);
    } else {
      // the block "Next" names — of twins, the triple alone opens the first open one
      switchMachine(active, nextSlot.machineId, nextSlot.exercise, { ...slotGrip(nextSlot), ...planSlot(nextSlot) });
    }
    saveLog(active);
    renderTrain(root);
  });

  root.querySelector('#next-unbound')?.addEventListener('click', () => {
    active.binding = active.plan.indexOf(nextUnbound);
    saveLog(active);
    renderTrain(root);
  });

  const toOverview = () => {
    switchMachine(active, null);
    saveLog(active);
    renderTrain(root);
  };
  root.querySelector('#change-machine').addEventListener('click', toOverview);
  root.querySelector('#log-back').addEventListener('click', toOverview);

  if (reveal === LEAD) revealLead(root);
  else if (reveal) keepInView(root, reveal);
}

// Default for the next set: the set just done this workout, else the first
// set of the previous workout. Once a set is logged, this workout is the
// truth — history seeds only the opener. `last` and `target` must already
// be type-matched to the entry (caller gates on the flags). A plan target
// is the goal for THIS workout: it beats history as the first-set prefill,
// but never what was actually just lifted — after a deviation (50 instead
// of the planned 55) the prefill follows the real working weight.
// Exported for the logic tests (same reason as nearbyAlternative): the
// precedence matrix is pure logic and pinning it through the stub DOM would
// only test the renderer.
export function nextSetDefaults(entry, last, type, s, target = null) {
  const base = type === 'cardio' ? { distance: defaultDistance(s), seconds: 600 }
    : type === 'bodyweight' ? { reps: 10, weight: 0 } : { reps: 10, weight: 20 };
  // a copy with every field present — a stored set may lack one (`at` and
  // even `weight` are optional), and "undefined kg × 8" is no prefill
  // …except a cardio level, which stays ABSENT when its source has none:
  // the stepper then shows 0 (= none) and readCardio writes nothing
  const from = (st) => (type === 'cardio'
    ? { distance: st.distance ?? base.distance, seconds: st.seconds ?? base.seconds,
      ...(st.level >= 1 ? { level: Math.round(st.level) } : {}) }
    : { reps: st.reps ?? 10, weight: st.weight ?? 0 });
  if (entry.sets.length) return from(entry.sets[entry.sets.length - 1]);
  if (target) {
    // "Treadmill 20min" is stored as { distance: 0, seconds: 1200 }: the
    // half the plan did not name is no goal of 0 — it falls back to last
    // time, else the base, instead of offering "0 m · 20:00" to log
    if (type !== 'cardio') return from(target);
    const prev = last?.sets?.[0] ?? {};
    return from({
      ...target,
      distance: target.distance || prev.distance || undefined,
      seconds: target.seconds || prev.seconds || undefined,
    });
  }
  if (last?.sets?.length) return from(last.sets[0]);
  return base;
}

// Joins ui.js's setStr per set; the weight unit is appended once when any
// weight was actually moved. HTML-ready, like setStr.
const setsSummary = (sets, s, kind = 'strength') => {
  const body = sets.map((st) => setStr(st, s, kind)).join(', ');
  const suffix = sets.every((st) => st.distance == null) && sets.some((st) => st.weight)
    ? ` ${esc(s.unit)}` : '';
  return body + suffix;
};

function finish(root, active) {
  // target tally must run BEFORE finishWorkout clears the active state
  const { total: goalTotal, hit: goalHit } = targetTally(active, getLayout(), getSettings());
  const saved = finishWorkout(active);
  // no ghost tone in the hub: the workout is over, so is its rest — only
  // once it IS over: a refused write leaves the workout, and its countdown
  // running, rather than frozen
  stopRest();
  // the hub is the resting point after the loop closes — not whatever
  // sub-screen the workout happened to start from
  screen = 'hub';
  // The first moment something exists that cannot be reconstructed — a floor
  // plan can be redrawn, a training session cannot. It is also a user
  // gesture, which is what Firefox's permission prompt requires; the same
  // reason primeAudio() rides on the log tap. Fire-and-forget: nothing here
  // waits on the browser's answer.
  if (saved) ensurePersisted();
  ambientFinished(); // the workout just landed — push it now, not in 8 s
  if (!saved) {
    renderTrain(root, 'Workout discarded — no sets were logged.');
    return;
  }
  const sets = saved.entries.reduce((n, e) => n + e.sets.length, 0);
  // count machines, not entries — several exercises at one machine still
  // add up to a single machine trained
  const machines = new Set(saved.entries.map((e) => e.machineId)).size;
  renderTrain(root, `Workout saved: ${minsBetween(saved.startedAt, saved.finishedAt)} min, `
    + `${plural(machines, 'machine')}, `
    + `${plural(sets, 'set')}${(() => {
      const totals = workoutTotals(saved, getSettings());
      return totals ? `, ${totals} total` : '';
    })()}`
    + `${goalTotal ? `, ${goalHit}/${goalTotal} target sets` : ''}.`);
}

// --- screen wake lock ---
// Module-level, because its scope may outlive the rest overlay: with
// settings.keepAwake = 'workout' the lock is held for the whole workout,
// with 'break' only while the timer runs. Two reasons can want it, so they
// are tracked separately and reconciled — a re-render mid-break must not
// drop the break's lock. Guarded for Node (the logic tests have no
// document/navigator at all).
let wakeLock = null;
let wakeLockPending = false;
let wakeLockWanted = false;
let wakeLockWired = false;
let lockForBreak = false;
let lockForWorkout = false;

async function applyWakeLock() {
  if (typeof navigator === 'undefined' || !navigator.wakeLock) return;
  if (!wakeLockWanted) {
    const held = wakeLock;
    wakeLock = null;
    held?.release().catch(() => {});
    return;
  }
  if (wakeLock || wakeLockPending) return;
  wakeLockPending = true;
  try {
    const sentinel = await navigator.wakeLock.request('screen');
    // the want may have ended while the request was in flight — an
    // unreleased sentinel would keep the screen awake forever
    if (!wakeLockWanted) { sentinel.release().catch(() => {}); return; }
    wakeLock = sentinel;
    sentinel.addEventListener('release', () => {
      if (wakeLock === sentinel) wakeLock = null;
    });
  } catch { /* unsupported or denied */ } finally {
    wakeLockPending = false;
  }
}

// 'workout' scope: the lock lives exactly as long as the workout does.
// Both renderers of the Train route call this first — renderTrain and
// Minimal mode's renderMinimal run after every state change of theirs, so
// a workout started or finished in either view takes or releases the lock
// on that render. Exported for minimal.js.
export function syncWorkoutLock() {
  lockForWorkout = getSettings().keepAwake === 'workout' && !!getActive();
  syncWakeLock();
}

function syncWakeLock() {
  wakeLockWanted = lockForBreak || lockForWorkout;
  // the browser drops the lock whenever the tab hides — take it again on
  // return. Wired once, on first want.
  if (wakeLockWanted && !wakeLockWired && typeof document !== 'undefined') {
    wakeLockWired = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') applyWakeLock();
    });
  }
  applyWakeLock();
}

// --- rest timer ---
// The audio machinery (shared media element, TIMER_SOUNDS, playTimerSound)
// lives in ui.js — Settings previews the same sounds with the same code.

// When the rest screen dims itself, in seconds after the break starts.
// Exported for the logic tests.
export const dimDelaySeconds = (mode) => (mode === 'off' ? Infinity : mode === 'now' ? 0 : 10);

// A touch brings the screen back to full brightness for this long.
const DIM_WAKE_MS = 4000;
// How long a passing second lights the countdown up.
const DIM_LIT_MS = 130;
// The last seconds before zero are never dimmed — look up, the tone is next.
const DIM_ENDGAME_SECS = 5;

// The FACT is `active.restUntil`, an epoch deadline on the workout: it
// survives a reload, it is what the inline row and the overlay both read,
// and it dies with the workout (finishWorkout's allow-list). Everything
// below is only the machinery that shows it — held in one module-level
// `restRun` so a re-render, a dismissed overlay or a second set can take
// it back. `overlay: null` means the timer runs with no overlay on screen.
let restRun = null;
// What the log screen said was coming, raw — the overlay escapes it.
let nextUpLabel = '';

// Seconds left on the workout's own deadline. A pure function of state, so
// a headless test can assert the countdown without a DOM.
export const restLeft = (active) => {
  const ms = (active?.restUntil ?? 0) - Date.now();
  return ms > 0 ? Math.ceil(ms / 1000) : 0;
};

export const restNextUp = () => nextUpLabel;

// The rest deadline has ONE source: the stored workout. startRest writes
// it; endRest (Skip, the tone) and adjustRest (±15s) change the STORE's
// copy, because the overlay outlives the screen that opened it. A log
// screen's own `active` is a render-time object — saved back as it is, it
// would resurrect a deadline Skip already ended, or undo a +15s. So every
// save from the log screen goes through here and takes the deadline over
// from the store first; startRest stays its only direct writer.
function saveLog(active) {
  const stored = getActive();
  if (stored?.id === active.id) {
    if (stored.restUntil) active.restUntil = stored.restUntil;
    else delete active.restUntil;
  }
  saveActive(active);
}

// Log a set → rest. Called inside the tap that logged it, which is what
// lets primeAudio() bless the audio element for the tone at zero.
function startRest(secs, root, active) {
  // 0 = rest timer off — and a set logged with no rest ends a running one,
  // or its old countdown would keep going and still sound
  if (!secs) { if (restLeft(active)) endRest(); return; }
  // Prime silently while the tap that logged the set is still the gesture —
  // the sound itself only plays when the countdown reaches zero.
  primeAudio();
  active.restUntil = Date.now() + secs * 1000;
  saveActive(active);
  stopRest(); // a second set mid-rest REPLACES the timer, never stacks one
  runRest(root, { overlay: true });
}

// Pick up a deadline that is already running: after a reload, or after the
// overlay was dismissed and the log screen re-rendered. No overlay, and
// the tone at zero may be blocked without a gesture — playTimerSound catches.
function ensureRestTicking(root) {
  if (restRun) return;
  runRest(root, { overlay: false });
}

function runRest(root, { overlay }) {
  // Headless the deadline on the workout IS the whole fact; there is no
  // document to paint it on.
  if (typeof document === 'undefined') return;
  const active = getActive();
  if (!restLeft(active)) return;
  restRun = {
    endsAt: active.restUntil,
    done: false,
    dimAt: Date.now() + dimDelaySeconds(getSettings().timerDim) * 1000,
    shown: null,
    interval: null,
    closeTimer: null,
    litTimer: null,
    overlay: null,
    root,
  };
  if (overlay) openRestOverlay();
  // The break wants the screen awake unless the setting says never; the
  // module-level manager owns the lock (with 'workout' scope it is already
  // held and simply stays). It hangs on the TIMER, not on the overlay.
  lockForBreak = getSettings().keepAwake !== 'off';
  syncWakeLock();
  restRun.interval = setInterval(paintRest, 200);
  paintRest();
}

// --- reps in reserve ---
// "Reps left?" rates the set just logged via store's rateLastSet (0..3,
// 3 = "3 or more"; the same chip again clears it). Chips, never a field.
const RIR_CHOICES = [[0, '0'], [1, '1'], [2, '2'], [3, '3+']];

const rirChips = (sel) => `<span class="muted">Reps left?</span>${RIR_CHOICES
  .map(([v, label]) => `<button type="button" class="chip sm${v === sel ? ' sel' : ''}"
    data-rir="${v}">${label}</button>`).join('')}`;

const paintRir = (row, rir) => row.querySelectorAll('.chip').forEach((c) =>
  c.classList.toggle('sel', Number(c.dataset.rir) === rir));


function openRestOverlay() {
  const dimChips = (sel) => [['off', 'Never'], ['10s', 'After 10 s'], ['now', 'Now']]
    .map(([v, label]) => `<button type="button" class="chip sm${v === sel ? ' sel' : ''}"
      data-dim="${v}">${label}</button>`).join('');

  // the set this rest follows — a cardio bout gets no "Reps left?"
  const rated = newestStampedSet(getActive());

  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  overlay.innerHTML = `
    <div class="muted">REST</div>
    <div class="countdown" id="cd"></div>
    ${nextUpLabel ? `<div class="muted rest-next">Next: ${esc(nextUpLabel)}</div>` : ''}
    ${insights(getWorkouts(), getLayout(), getSettings(), { plans: getPlans() })
    .filter((it) => it.kind === 'rest').map((it) => hintHtml(it, 'rest-hint')).join('')}
    ${rated && !rated.entry.cardio
    ? `<div class="rest-opts" id="rir-opts">${rirChips(rated.set.rir)}</div>` : ''}
    <div class="row">
      <button class="btn" id="rest-minus">−15s</button>
      <button class="btn" id="rest-plus-big">+15s</button>
    </div>
    <div class="row"><button class="btn btn-primary" id="rest-skip-big">Skip</button></div>
    <div class="rest-opts" id="dim-opts">
      <span class="muted">🌙 Darken</span>${dimChips(getSettings().timerDim)}
    </div>
    <div class="muted">Tap outside to keep training</div>`;
  document.body.appendChild(overlay);
  restRun.overlay = overlay;

  // Any touch buys DIM_WAKE_MS of full brightness.
  overlay.addEventListener('pointerdown', () => { if (restRun) restRun.dimAt = Date.now() + DIM_WAKE_MS; });

  // Tapping the backdrop closes the SCREEN, not the timer — the rest keeps
  // running in the inline row on the log screen. Narrower than
  // showMapOverlay's "any tap closes": every button here keeps its own job.
  overlay.addEventListener('click', (e) => {
    if (e.target.closest('button, a')) return; // the hint's ↗ opens the study, not the backdrop
    dismissRest();
  });

  overlay.querySelector('#dim-opts').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    saveSettings({ ...getSettings(), timerDim: chip.dataset.dim });
    overlay.querySelector('#dim-opts').innerHTML =
      `<span class="muted">🌙 Darken</span>${dimChips(chip.dataset.dim)}`;
    restRun.dimAt = Date.now() + dimDelaySeconds(chip.dataset.dim) * 1000;
  });

  // The log screen under the overlay holds its OWN copy of the workout and
  // saves it on the next Log set, so after rating it is re-rendered from the
  // store — same screenKey, no scroll reset; the overlay lives on body.
  const rirOpts = overlay.querySelector('#rir-opts');
  rirOpts?.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    const a = getActive();
    if (!a) return;
    const set = rateLastSet(a, Number(chip.dataset.rir));
    saveActive(a);
    if (onTrainTab()) renderTrain(restRun.root);
    paintRir(rirOpts, set?.rir);
  });

  overlay.querySelector('#rest-skip-big').addEventListener('click', endRest);
  overlay.querySelector('#rest-minus').addEventListener('click', () => adjustRest(-15000));
  overlay.querySelector('#rest-plus-big').addEventListener('click', () => adjustRest(15000));
}

// One painter for both faces of the timer. The nodes are looked up by id
// EVERY tick and never held: renderLog replaces the inline row wholesale,
// and a held reference would keep painting a node that is no longer on the
// page. Dimming and the per-second jerk belong to the overlay alone.
function paintRest() {
  if (!restRun) return;
  const rem = Math.max(0, Math.ceil((restRun.endsAt - Date.now()) / 1000));
  const text = fmtDuration(rem);
  const cd = document.getElementById('cd');
  const inline = document.getElementById('rest-cd');
  if (cd) cd.textContent = text;
  if (inline) inline.textContent = text;
  if (restRun.overlay) {
    restRun.overlay.classList.toggle('dim', Date.now() >= restRun.dimAt && rem > DIM_ENDGAME_SECS);
    if (rem !== restRun.shown && cd) { // a second passed: jerk it brighter
      cd.classList.add('lit');
      clearTimeout(restRun.litTimer); // one pending removal, so every jerk lasts
      restRun.litTimer = setTimeout(() => cd.classList.remove('lit'), DIM_LIT_MS);
    }
  }
  restRun.shown = rem;
  if (rem === 0 && !restRun.done) {
    restRun.done = true;
    cd?.classList.add('done');
    playTimerSound(getSettings().timerSound);
    navigator.vibrate?.(200);
    restRun.closeTimer = setTimeout(endRest, 900);
  }
}

// ±15s. Giving a finished timer more time REVIVES it — the overlay lingers
// ~900ms after the tone, and a tap in that window used to extend a
// countdown that was already scheduled to close (the extra time was
// silently thrown away, and the new zero would never have sounded).
function adjustRest(ms) {
  const active = getActive();
  if (!active?.restUntil) return;
  active.restUntil += ms;
  saveActive(active);
  if (!restRun) return;
  restRun.endsAt = active.restUntil;
  if (restRun.done && restRun.endsAt > Date.now()) {
    clearTimeout(restRun.closeTimer);
    restRun.closeTimer = null;
    restRun.done = false;
    document.getElementById('cd')?.classList.remove('done');
  }
  paintRest();
}

// Put the rest screen away and keep resting: the log screen takes the
// countdown over in its inline row.
function dismissRest() {
  if (!restRun) return;
  restRun.overlay?.remove();
  restRun.overlay = null;
  const { root } = restRun;
  if (!onTrainTab()) return;
  renderTrain(root); // same screenKey → no scroll reset
  revealLead(root);
}

// The overlay lives on body and outlives a route change: Browser Back
// under it leaves #view showing another tab, and re-rendering Train into
// it would paint the workout under that tab's pill. The pill app.js's
// route() marks active is exactly that question, asked of the one place
// that answers it.
// Minimal mode renders the Train ROUTE without this module's screens
// (app.js), so the Train pill alone does not mean renderTrain owns #view.
const onTrainTab = () => document.querySelector('#tabbar a.active')?.dataset.tab === 'train'
  && !document.body.classList.contains('minimal-mode');

// Stop the machinery, leave the fact: used when a new rest replaces this
// one, and when the workout ends under it.
function stopRest() {
  if (!restRun) return;
  clearInterval(restRun.interval);
  clearTimeout(restRun.closeTimer);
  clearTimeout(restRun.litTimer);
  restRun.overlay?.remove();
  restRun = null;
  lockForBreak = false;
  syncWakeLock(); // a 'workout'-scoped lock survives this
}

// The rest is over — by Skip, or 900ms after the tone. The deadline goes
// with it. The inline row is removed by id rather than re-rendered: a
// re-render here would take a half-typed input field with it. Exported for
// Minimal mode, which has no rest timer: a set logged there ends a running
// rest like a set logged here with rest 0, and its Done stops the machinery
// like finish() does — no ghost tone at the old zero.
export function endRest() {
  stopRest();
  if (typeof document !== 'undefined') document.getElementById('rest-inline')?.remove();
  const active = getActive();
  if (!active) return; // the workout may have ended under the timer
  delete active.restUntil;
  saveActive(active);
}
