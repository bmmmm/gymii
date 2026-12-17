// Plan builder — create or edit a stored workout plan: pick machines by
// muscle, order them, set per-machine targets. It renders inside the Train
// tab (train.js owns the open/close state). Nothing persists until Save,
// so an imported AI draft can be reviewed and trimmed before it sticks.
//
// It runs WITHOUT a layout: items typed from a trainer's note start unbound
// (a name and a target, no machine) and bind here or on the gym floor.

import {
  getLayout, ensureMachine, addMachineVariant, bindItemTo, machineTrainedWhole, getPlans, savePlan, deletePlan,
  lastEntryFor, getSettings, getWorkouts, uid, distUnit, defaultDistance,
  layoutMuscles, nameChipsFor,
} from './store.js';
import { isUnbound, parsePlanText, planItemsFrom, planToText } from './plantext.js';
import { usualWeekday } from './weekday.js';
import { drawLayout } from './map.js';
import {
  esc, twoTapConfirm, stepperField, plural, keepInView, fmtDuration, parseDuration, parseDistance,
  hintHtml, variantStr, fieldValue, entryKind, machineIcon,
} from './ui.js';
import { insights } from './stats.js';

// Weekday labels indexed by Date#getDay() (0 = Sunday); chips render
// Monday-first, like gym weeks are planned.
export const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAY_FULL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0];

// Seeds a fresh item's target from the last workout on that machine so a
// new plan starts from reality, not from zero (a cardio line takes the
// last set's level too). Cross-type history (the
// machine's type flag changed since) is ignored, like renderLog does.
// machine null = an unbound item: no history to seed from, so the target
// falls back to the plain strength default (cardio unbound items keep the
// shape their note gave them).
function targetDefaults(machine, exercise, grip, s) {
  if (!machine) return { sets: 3, reps: 10, weight: 20 };
  const last = lastEntryFor(machine.id, exercise ?? null, grip ?? null,
    { anyGrip: !machine.grips?.length });
  const typed = last && entryKind(last) === entryKind(machine) ? last : null;
  const st = typed?.sets[typed.sets.length - 1];
  if (machine.cardio) {
    return {
      distance: st?.distance ?? defaultDistance(s),
      seconds: st?.seconds ?? 600,
      // the level rides along like the log stepper's chain: a whole step
      // from 1 up, absent when the last set named none
      ...(Number.isInteger(st?.level) && st.level >= 1 ? { level: st.level } : {}),
    };
  }
  return {
    sets: typed?.sets.length || 3,
    reps: st?.reps ?? 10,
    weight: st?.weight ?? (machine.bodyweight ? 0 : 20),
  };
}

// An item's type without needing its machine: bound items follow the
// machine, unbound ones the shape their target arrived in.
const itemIsCardio = (item, machine) =>
  (machine ? !!machine.cardio : item.target?.distance != null);

// `opts` is the caller's builder state (train.js's `builder`, alive until
// Save/Cancel/Back): the draft is kept ON it, so a tab switch — which
// re-renders the Train tab from scratch and calls this again — comes back
// to the plan as edited, not to a fresh copy of the stored one.
export function renderPlanBuilder(root, opts = {}, onClose) {
  const { planId = null, notice = '', seed = null, seedName = '' } = opts;
  let layout = getLayout(); // may be null — a plan can exist before the gym does
  const s = getSettings();
  const du = distUnit(s);
  const stored = planId ? getPlans().find((p) => p.id === planId) : null;
  // The draft is a deep copy — Cancel must leave the stored plan (or the
  // routine a seed came from) untouched. `text` is the Text view's note as
  // typed (null = serialise the items), so neither a chip tap nor a tab
  // switch rewrites — or drops — a half-typed line.
  const state = (opts.draftState ??= {
    draft: stored
      ? JSON.parse(JSON.stringify(stored))
      : {
        id: uid(),
        name: seedName,
        items: seed ? JSON.parse(JSON.stringify(seed)) : [],
      },
    view: null,
    text: null,
  });
  const { draft } = state;
  let muscle = ''; // active muscle filter, '' = all
  let binding = null; // index of the item whose bind prompt is open
  // what a bind just changed ("Target reset …") — said once, gone on the
  // next render; the caller's `notice` is the caller's to keep
  let bindNotice = '';
  // Two views of ONE plan: the list is precise (steppers, chips, binding),
  // the text is fast (reorder by moving a line, drop one by deleting it).
  // Switching either way goes through the parser/serialiser pair, so the
  // note stays the source of truth while it is on screen.
  // A plan from scratch opens in Text — writing one down IS typing it out.
  // Anything that arrives with items (edit, AI import, a note just read, a
  // routine turned into a plan) opens as a list: that is a review, not a
  // blank page.
  let view = (state.view ??= draft.items.length ? 'list' : 'text');

  const machineFor = (id) => (id ? layout?.machines.find((m) => m.id === id) : null);

  // The bind prompt: which machine is this movement? A known num binds, an
  // unknown one creates the machine under the item's own name — the layout
  // grows out of the plan instead of gating it.
  const bindBox = (it, i) => {
    const candidates = (layout?.machines ?? []).slice().sort((a, b) => a.num - b.num);
    return `<div class="plan-bind">
      <div class="row">
        <input class="bind-num" type="number" inputmode="numeric" min="1"
          placeholder="Machine #" value="${esc(it.num ?? '')}">
        <button type="button" class="btn btn-inline bind-go" data-i="${i}">Assign</button>
      </div>
      ${candidates.length ? `<div class="chip-select bind-chips">
        ${candidates.map((m) => `<button type="button" class="chip bind-pick"
          data-i="${i}" data-id="${esc(m.id)}">#${esc(m.num)} ${esc(m.label)}</button>`).join('')}
      </div>` : ''}
      <p class="muted">Enter the number on the machine — gymii creates
        &ldquo;${esc(it.name || 'it')}&rdquo; under that number if it doesn't know it yet.</p>
      <button type="button" class="btn bind-cancel">Cancel</button>
    </div>`;
  };

  const itemRow = (it, i) => {
    const m = machineFor(it.machineId);
    if (!m && !isUnbound(it)) {
      // stale item (machine deleted since the plan was saved/imported)
      return `<div class="plan-item">
        <div class="plan-item-head">
          <span class="machine-badge sm">?</span>
          <span class="plan-label muted">Machine no longer exists</span>
          <span class="plan-item-actions">
            <button type="button" class="x it-remove" data-i="${i}" aria-label="Remove item ${i + 1}">✕</button>
          </span>
        </div>
      </div>`;
    }
    const t = it.target;
    const label = m ? m.label : it.name;
    const cardio = itemIsCardio(it, m);
    return `<div class="plan-item${m ? '' : ' unbound'}">
      <div class="plan-item-head">
        <span class="machine-badge sm">${m ? esc(m.num) : '?'}</span>
        ${m ? `<span class="machine-icon" aria-hidden="true">${machineIcon(m)}</span>` : ''}
        <span class="plan-label">${esc(label)}${!m && variantStr(it)
    ? ` <span class="muted">· ${esc(variantStr(it))}</span>` : ''}</span>
        <span class="plan-item-actions">
          <button type="button" class="x it-up" data-i="${i}" aria-label="Move ${esc(label)} up">↑</button>
          <button type="button" class="x it-down" data-i="${i}" aria-label="Move ${esc(label)} down">↓</button>
          <button type="button" class="x it-remove" data-i="${i}" aria-label="Remove ${esc(label)}">✕</button>
        </span>
      </div>
      ${m ? '' : `<button type="button" class="btn btn-inline it-bind" data-i="${i}">📍 Assign machine</button>`}
      ${binding === i ? bindBox(it, i) : ''}
      ${m?.exercises?.length ? `
      <div class="chip-select">
        ${m.exercises.map((x) => `<button type="button" class="chip it-exercise${it.exercise === x ? ' sel' : ''}"
          data-i="${i}" data-exercise="${esc(x)}">${esc(x)}</button>`).join('')}
      </div>` : ''}
      ${m?.grips?.length ? `
      <div class="chip-select">
        ${m.grips.map((g) => `<button type="button" class="chip it-grip${it.grip === g ? ' sel' : ''}"
          data-i="${i}" data-grip="${esc(g)}">${esc(g)}</button>`).join('')}
      </div>` : ''}
      <div class="plan-targets">
        ${cardio ? `
        ${stepperField(`Distance (${du})`, `t-distance-${i}`, { step: s.unit === 'kg' ? 100 : 0.1, min: 0, value: t.distance, kind: 'distance', metric: s.unit === 'kg' })}
        ${stepperField('Time (m:ss)', `t-time-${i}`, { step: 60, min: 0, value: t.seconds, kind: 'time' })}`
    : `
        ${stepperField('Sets', `t-sets-${i}`, { step: 1, min: 1, value: t.sets, mode: 'numeric' })}
        ${stepperField('Reps', `t-reps-${i}`, { step: 1, min: 1, value: t.reps, mode: 'numeric' })}
        ${stepperField(m?.bodyweight ? 'Extra weight' : m?.assisted ? 'Assist' : 'Weight', `t-weight-${i}`, { step: s.weightStep, min: 0, value: t.weight, kind: 'decimal' })}`}
      </div>
    </div>`;
  };

  function render() {
    // imported, pasted and typed items may arrive target-less — give them
    // one so the steppers always have something to edit
    draft.items.forEach((it) => {
      const m = machineFor(it.machineId);
      // …and a bound item whose machine changed type since the plan was
      // saved (strength ↔ cardio in the Gym editor) one of the machine's
      // shape, as bindItem does: the steppers showed "undefined" otherwise
      if (!it.target || (m && !!m.cardio !== (it.target.distance != null))) {
        it.target = targetDefaults(m, it.exercise, it.grip, s);
      }
    });
    const machines = layout?.machines ?? [];
    const allMuscles = layout ? layoutMuscles(layout) : [];
    const inPlan = new Set(draft.items.map((it) => it.machineId).filter(Boolean));
    const unboundCount = draft.items.filter(isUnbound).length;
    // a rhythm gymii noticed but the plan doesn't state yet — offered, not
    // applied: the plan says when you INTEND to train, history only says when
    // you did
    const usual = usualWeekday(draft, getWorkouts());
    const rhythm = usual != null && !draft.days?.includes(usual) ? usual : null;
    // a walk back that keeps recurring in the workouts that go by this
    // plan's name (stats.js route rule) — shown where the order is changed
    const routeHints = draft.name ? insights(getWorkouts(), layout, s, { plans: getPlans() })
      .filter((it) => it.kind === 'route' && it.workout === draft.name) : [];
    // what this plan trains, plus names already in use — a nameless plan
    // is a plan nobody finds again
    const nameChips = nameChipsFor(draft.items.map((it) => it.machineId).filter(Boolean), layout);
    // a muscle chip lists the machines that work it, as a primary muscle or
    // a secondary one (layoutMuscles offers both)
    const filtered = (muscle
      ? machines.filter((m) => (m.muscles || []).includes(muscle) || (m.secondaryMuscles || []).includes(muscle))
      : machines).slice().sort((a, b) => a.num - b.num);

    root.innerHTML = `
      <button type="button" id="plan-back" class="back-row">‹ Back</button>
      <h1>${stored ? 'Edit plan' : 'Plan workout'}</h1>
      ${[notice, bindNotice].filter(Boolean).map((n) => `<p class="notice" role="status">${esc(n)}</p>`).join('')}
      <div class="cols"><div class="col">
      <section class="card">
        <h2>Name</h2>
        <div class="row">
          <input id="plan-name" type="text" placeholder="e.g. Push day" value="${esc(draft.name)}">
        </div>
        ${nameChips.length ? `
        <div class="chip-select" id="name-chips">
          ${nameChips.map((n) => `<button type="button" class="chip${draft.name === n ? ' sel' : ''}"
            data-name="${esc(n)}">${esc(n)}</button>`).join('')}
        </div>` : ''}
        <p class="muted">A named plan owns its routine on the start screen —
          workouts you log from it group under this name.</p>
      </section>
      <section class="card">
        <h2>Days</h2>
        <div class="chip-select" id="day-chips">
          ${DAY_ORDER.map((d) => `<button type="button" class="chip${draft.days?.includes(d) ? ' sel' : ''}"
            data-day="${d}">${DAY_LABELS[d]}</button>`).join('')}
        </div>
        ${rhythm != null ? `<p class="muted">You mostly train this on
          ${DAY_FULL[rhythm]}s. <button type="button" id="day-rhythm" class="linkish">Set
          ${DAY_LABELS[rhythm]}</button></p>`
    : '<p class="muted">Optional — a tagged plan tells the start screen what today is for.</p>'}
      </section>
      <section class="card">
        <h2>Exercises &amp; targets</h2>
        <div class="chip-select" id="view-chips">
          <button type="button" class="chip${view === 'list' ? ' sel' : ''}" data-view="list">List</button>
          <button type="button" class="chip${view === 'text' ? ' sel' : ''}" data-view="text">Text</button>
        </div>
        ${view === 'text' ? `
        <textarea id="plan-text" rows="10"></textarea>
        <p class="muted">One exercise per line. Move a line to reorder, delete
          one to drop it. A <em>#number</em> keeps it tied to that machine.</p>`
    : `
        ${routeHints.map((it) => hintHtml(it)).join('')}
        <div id="plan-items">
          ${draft.items.map(itemRow).join('') || '<p class="muted">Nothing planned yet — add exercises below.</p>'}
        </div>
        ${unboundCount ? `<p class="muted">${plural(unboundCount, 'exercise')}
          without a machine — assign ${unboundCount === 1 ? 'it' : 'them'} here, or let gymii
          ask at the gym when you get there.</p>` : ''}`}
      </section>
      ${view === 'text' ? '' : `
      <section class="card">
        <h2>Add an exercise</h2>
        <div class="row">
          <input id="add-line" type="text" enterkeyhint="enter" placeholder="e.g. Leg press 3x10 80">
          <button type="button" id="add-line-go" class="btn btn-inline">Add</button>
        </div>
        <p class="muted">One line, like your plan is written: sets × reps and a
          weight, or a time like <em>20min</em> for cardio. No machine needed yet.</p>
      </section>`}
      </div><div class="col">
      ${view === 'list' && machines.length ? `
      <section class="card">
        <h2>Add from your gym</h2>
        ${allMuscles.length ? `
        <div class="chip-select" id="muscle-chips">
          <button type="button" class="chip${muscle === '' ? ' sel' : ''}" data-muscle="">All</button>
          ${allMuscles.map((x) => `<button type="button" class="chip${muscle === x ? ' sel' : ''}"
            data-muscle="${esc(x)}">${esc(x)}</button>`).join('')}
        </div>` : ''}
        <div class="chip-select" id="machine-chips">
          ${filtered.map((m) => `<button type="button" class="chip${inPlan.has(m.id) ? ' sel' : ''}"
            data-id="${esc(m.id)}">#${esc(m.num)} ${esc(m.label)}</button>`).join('')
            || '<p class="muted">No machines match this muscle.</p>'}
        </div>
        <div class="map-wrap"><svg xmlns="http://www.w3.org/2000/svg"></svg></div>
        <p class="muted">Tap a machine — chip or map — to add or remove it.</p>
      </section>` : ''}
      <button id="plan-save" class="btn btn-primary btn-big">Save plan</button>
      <button id="plan-start" class="btn btn-next btn-big">Save &amp; start workout</button>
      ${stored ? '<button id="plan-delete" class="btn btn-danger">Delete plan</button>' : ''}
      <button id="plan-cancel" class="btn">Cancel</button>
      <p id="plan-msg" class="muted" role="status"></p>
      </div></div>`;
    bindNotice = '';

    // textarea content goes in via value, never innerHTML — user data can
    // never break out of the markup that way
    const textArea = view === 'text' ? root.querySelector('#plan-text') : null;
    if (textArea) {
      textArea.value = state.text ?? planToText(draft.items, layout, s);
      // kept as typed on the builder state: a tab switch re-renders the
      // builder from scratch, and the note must come back with it
      textArea.addEventListener('input', () => { state.text = textArea.value; });
    }

    const svg = view === 'list' && machines.length ? root.querySelector('svg') : null;
    if (svg) {
      drawLayout(svg, layout, {});
      if (muscle) { // dim non-matching machines like the picker's filter
        const ids = new Set(filtered.map((m) => m.id));
        svg.querySelectorAll('.machine').forEach((g) => {
          g.style.opacity = ids.has(g.dataset.id) ? '' : '0.22';
        });
      }
    }

    // every keystroke lands on the draft (trimmed on change and on Save):
    // a chip tap or a tab switch re-renders before any blur
    root.querySelector('#plan-name').addEventListener('input', (e) => {
      draft.name = e.target.value;
    });
    root.querySelector('#plan-name').addEventListener('change', (e) => {
      draft.name = e.target.value.trim();
    });

    // A tap that re-renders while the Text view is open — a name or day
    // chip, "Set Mon" — takes the note in first (it is authoritative while
    // on screen, like a view switch) and keeps it AS TYPED, so the render
    // prints it back verbatim instead of re-serialising half a line. Text
    // that reads as no exercise leaves the items alone; Save says so
    // (persist → fromText). Only the Text view: the stub DOM and a stale
    // node must not re-parse a note over the list's edits.
    const pullText = () => {
      const ta = view === 'text' ? root.querySelector('#plan-text') : null;
      if (!ta) return;
      state.text = ta.value;
      const raw = parsePlanText(ta.value, s);
      if (raw.length || !ta.value.trim()) draft.items = planItemsFrom(raw, layout);
    };

    // tapping a chip names the plan; tapping the selected one clears it
    root.querySelector('#name-chips')?.addEventListener('click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      pullText();
      draft.name = draft.name === chip.dataset.name ? '' : chip.dataset.name;
      render();
    });

    // Pulls the text view back into items. Returns false (and says why)
    // only when there IS text but none of it reads as an exercise —
    // emptying the note deliberately is a valid edit, caught by persist.
    const fromText = () => {
      const ta = view === 'text' ? root.querySelector('#plan-text') : null;
      if (!ta) return true;
      const raw = parsePlanText(ta.value, s);
      if (!raw.length && ta.value.trim()) {
        root.querySelector('#plan-msg').textContent =
          'No exercise found in that text — one per line, e.g. "Leg press 3x10 80".';
        return false;
      }
      draft.items = planItemsFrom(raw, layout);
      return true;
    };

    root.querySelector('#view-chips').addEventListener('click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip || chip.dataset.view === view) return;
      if (view === 'text' && !fromText()) return;
      view = chip.dataset.view;
      state.view = view;
      state.text = null; // the items are the truth now; Text serialises them afresh
      binding = null;
      render();
    });

    const toggleMachine = (id) => {
      if (!machineFor(id)) return;
      if (inPlan.has(id)) {
        draft.items = draft.items.filter((it) => it.machineId !== id);
      } else {
        draft.items.push({ machineId: id, exercise: null, target: targetDefaults(machineFor(id), null, null, s) });
      }
      binding = null; // an index: removing items above it would re-aim the open prompt
      render();
    };

    // Binds an unbound item to a machine, creating the layout and/or the
    // machine when the number is new (store's bindOrCreateMachine): the layout
    // grows out of the plan instead of gating it.
    const bindItem = (i, machineId, wantedNum) => {
      const it = draft.items[i];
      if (!it) return;
      let machine = machineId ? machineFor(machineId) : null;
      if (!machine && wantedNum > 0) {
        // read and saved in this tap (ensureMachine) — the builder's own
        // copy would tombstone a machine that synced in since it opened
        ({ layout, machine } = ensureMachine(wantedNum, it.name, it.target));
      }
      if (!machine) return;
      // a second line on one machine becomes a second exercise there
      const learn = bindItemTo(draft.items, i, machine, it.name,
        { trainedWhole: machineTrainedWhole(machine.id) });
      if (learn.exercises.length || learn.grips.length) {
        addMachineVariant(machine.id, learn);
        layout = getLayout();
        machine = machineFor(machine.id);
      }
      delete it.name;
      delete it.num;
      // a machine of the other type needs a target of that shape — and the
      // swap is said, not slipped under the steppers
      if (!!machine.cardio !== (it.target?.distance != null)) {
        if (it.target) bindNotice = `Target reset — #${machine.num} is not a ${machine.cardio ? 'strength' : 'cardio'} machine.`;
        it.target = targetDefaults(machine, it.exercise, it.grip, s);
      }
      binding = null;
      render();
    };

    root.querySelector('#plan-items')?.addEventListener('click', (e) => {
      const btn = e.target.closest(
        '.it-remove, .it-up, .it-down, .it-exercise, .it-grip, .it-bind, .bind-go, .bind-pick, .bind-cancel');
      if (!btn) return;
      if (btn.classList.contains('bind-cancel')) { binding = null; render(); return; }
      const i = parseInt(btn.dataset.i, 10);
      const it = draft.items[i];
      if (!it) return;
      if (btn.classList.contains('it-bind')) {
        binding = binding === i ? null : i;
      } else if (btn.classList.contains('bind-pick')) {
        bindItem(i, btn.dataset.id, 0);
        return;
      } else if (btn.classList.contains('bind-go')) {
        const field = root.querySelector('.bind-num');
        bindItem(i, null, Math.round(parseFloat(field ? fieldValue(field) : '') || 0));
        return;
      } else if (btn.classList.contains('it-remove')) {
        draft.items.splice(i, 1);
        binding = null;
      } else if (btn.classList.contains('it-up') || btn.classList.contains('it-down')) {
        const j = i + (btn.classList.contains('it-up') ? -1 : 1);
        if (j < 0 || j >= draft.items.length) return;
        [draft.items[i], draft.items[j]] = [draft.items[j], draft.items[i]];
        // `binding` is an index: the open Assign prompt travels with its
        // item, or its number field would rebind the neighbour
        if (binding === i) binding = j;
        else if (binding === j) binding = i;
      } else if (btn.classList.contains('it-grip')) {
        // grip chip: the same toggle — no grip means any grip
        const g = btn.dataset.grip;
        if (it.grip === g) delete it.grip;
        else it.grip = g;
        const m = machineFor(it.machineId);
        if (m) it.target = targetDefaults(m, it.exercise, it.grip, s);
      } else {
        // exercise chip: toggle between a scoped and a whole-machine slot,
        // reseeding the target — weights differ per exercise
        const x = btn.dataset.exercise;
        it.exercise = it.exercise === x ? null : x;
        const m = machineFor(it.machineId);
        if (m) it.target = targetDefaults(m, it.exercise, it.grip, s);
      }
      render();
    });

    root.querySelector('#plan-items')?.addEventListener('change', (e) => {
      const match = /^t-(sets|reps|weight|distance|time)-(\d+)$/.exec(e.target.id || '');
      if (!match) return;
      const t = draft.items[Number(match[2])]?.target;
      if (!t) return;
      // fieldValue: an armed field reads empty while it still shows its
      // value (a stepper tap on iOS can land before the restoring blur)
      const v = parseFloat(fieldValue(e.target)) || 0;
      if (match[1] === 'sets') { t.sets = Math.max(1, Math.round(v)); e.target.value = t.sets; }
      else if (match[1] === 'reps') { t.reps = Math.max(1, Math.round(v)); e.target.value = t.reps; }
      else if (match[1] === 'weight') {
        // a decimal text field: "12,5" is 12.5 (type=number turned it into 125)
        t.weight = Math.max(0, parseDistance(fieldValue(e.target), false) ?? t.weight);
        e.target.value = t.weight;
      }
      else if (match[1] === 'distance') {
        t.distance = parseDistance(fieldValue(e.target), s.unit === 'kg') ?? t.distance;
        e.target.value = t.distance;
      } else {
        t.seconds = parseDuration(fieldValue(e.target)) ?? t.seconds;
        e.target.value = fmtDuration(t.seconds);
      }
    });

    root.querySelector('#muscle-chips')?.addEventListener('click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      muscle = chip.dataset.muscle ?? '';
      render();
    });

    root.querySelector('#machine-chips')?.addEventListener('click', (e) => {
      const chip = e.target.closest('.chip');
      if (chip) toggleMachine(chip.dataset.id);
    });

    svg?.addEventListener('click', (e) => {
      const g = e.target.closest('.machine');
      if (g) toggleMachine(g.dataset.id);
    });

    // One typed line = one exercise, the same grammar the onboarding note
    // uses — so a plan can be extended without ever touching a machine list.
    const addLine = () => {
      const field = root.querySelector('#add-line');
      const raw = parsePlanText(field.value, s);
      if (!raw.length) {
        root.querySelector('#plan-msg').textContent =
          'Nothing to add — try "Leg press 3x10 80" or "Treadmill 20min".';
        return;
      }
      draft.items.push(...planItemsFrom(raw, layout));
      field.value = '';
      render();
      // the item list above just grew — a note is typed line by line, so
      // the field has to stay where the thumb left it
      keepInView(root, '#add-line', { focus: true });
    };
    root.querySelector('#add-line-go')?.addEventListener('click', addLine);
    root.querySelector('#add-line')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') addLine();
    });

    root.querySelector('#day-rhythm')?.addEventListener('click', () => {
      pullText();
      draft.days = [...new Set([...(draft.days ?? []), rhythm])].sort((a, b) => a - b);
      render();
    });

    root.querySelector('#day-chips').addEventListener('click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      pullText();
      const d = parseInt(chip.dataset.day, 10);
      const days = new Set(draft.days ?? []);
      if (days.has(d)) days.delete(d); else days.add(d);
      draft.days = [...days].sort((a, b) => a - b);
      render();
    });

    // shared by Save and Save & start; days follow the locker-style
    // lifecycle (key dropped when emptied)
    const persist = () => {
      if (!fromText()) return false; // text view is authoritative while open
      draft.name = root.querySelector('#plan-name').value.trim();
      if (!draft.days?.length) delete draft.days;
      if (!draft.items.length) {
        root.querySelector('#plan-msg').textContent = 'Add at least one exercise first.';
        return false;
      }
      savePlan(draft);
      return true;
    };

    root.querySelector('#plan-save').addEventListener('click', () => {
      if (persist()) onClose(`Plan ${draft.name ? `"${draft.name}" ` : ''}saved.`);
    });

    // hands the saved plan back so train.js starts it — plan.js cannot
    // import startWorkoutFrom without creating an import cycle
    root.querySelector('#plan-start').addEventListener('click', () => {
      if (persist()) onClose('', draft);
    });

    const delBtn = root.querySelector('#plan-delete');
    delBtn?.addEventListener('click', () => {
      if (!twoTapConfirm(delBtn, 'Tap again to delete this plan', 'Delete plan')) return;
      deletePlan(draft.id);
      onClose('Plan deleted.');
    });

    root.querySelector('#plan-cancel').addEventListener('click', () => onClose(''));
    // "‹ Back" labels the destination loosely — the builder opens from the
    // hub, the start screen or the Plans screen, and onClose returns to
    // whichever it was. Same non-destructive semantics as Cancel.
    root.querySelector('#plan-back').addEventListener('click', () => onClose(''));
  }

  render();
}
