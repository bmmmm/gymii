// AI exchange view. gymii deliberately never calls any AI service —
// the user copies data out and pastes results back in, keeping full
// control over where their data goes.

import {
  getLayout, getWorkouts, getSettings, saveSettings, importData, distUnit,
  getActive, getPlans, savePlan, ownBrand,
} from './store.js';
import { planFromImport } from './plantext.js';
import { openPlanBuilder } from './train.js';
import { twoTapConfirm, plural, dateValue } from './ui.js';

// The DATA GUIDE: how to read the export and what gymii can take back. It
// says nothing about what the user wants — that is the question, picked
// from QUESTIONS or typed, and sent AFTER the data (a request that follows
// its material is followed more closely than one buried above 20k of JSON).
// Tested 2026-12-17 against fresh model instances on the demo export: plan
// and revision answers pasted back unedited; what they found unclear is
// answered here (today's date, a set's stamp is its END, no gym-template —
// the export carries no floor plan, and a template REPLACES the layout).
export const DEFAULT_PROMPT = `You are my strength training coach. Below are my gym, my saved plans and my workout log as JSON. My request follows after the data.

How to read the data:
- "today" is the day I am asking. Weekday numbers in "days" are 0 = Sunday to 6 = Saturday.
- Sets are [weight, reps], where null in either place means it was not recorded — a set logged as just the weight has no reps. Weights are in "unit".
- Entries marked cardio:true use [distance, seconds] instead, distance in the unit the note names.
- bodyweight:true: the weight is ADDED weight on top of bodyweight, 0 = bodyweight only.
- assisted:true (a counterweight machine like an assisted pull-up): the weight is the ASSISTANCE — less is stronger, 0 = unassisted. The machine's "assistGoal", when present, says whether I train there for less assistance ("strength") or more reps at the same assistance ("endurance").
- "exercise" names one movement at a multi-exercise machine like a free-weight area. "grip" names the attachment or grip it was done with (a rope and a V-bar on one cable tower are separate progressions — never mix their numbers).
- A machine's "secondaryMuscles" are worked less than its "muscles" (count a set as half for them). Muscles are tagged per machine, not per exercise.
- A third set element, when present, is the second the set was FINISHED, counted from the workout's start — sets without it predate timing and are excluded from time analysis, and null there means the set has no timestamp.
- A fourth element, when present, is RIR, reps in reserve, 0–3, 3 = three or more; absent = not rated — except on cardio entries, where the fourth element is the level, the machine's resistance step (a whole number from 1; absent = none logged), so a cardio set reads [distance, seconds, seconds-offset or null, level].
- A workout's "visits", when present, is the route I walked: [num, seconds in, seconds out] per machine, in order, seconds since the workout started; a fourth element is the num of a machine I skipped because it was busy.
- "omitted", when present, says how many older workouts I left out of this export.

How to answer:
- Be concrete: name machines by num and label, give weight × reps, and say which numbers of my log you rely on. If you need something that is not in the data (my goal, a rep range), state your assumption in one line and go on.
- For timing questions, join each entry's num against the gym's machines list to get its muscles. Same-muscle sets spaced too closely are worth flagging — unless the alternation looks deliberate (a consistent A↔B or A→B→C rhythm reads as a superset or circuit, which is fine and worth calling out as such).
- When I ask you to plan or revise a workout, add ONE gymii workout-plan JSON in a code block that I can paste back:
{"app":"gymii","kind":"workout-plan","name":"<short name>","items":[{"num":<machine num>,"sets":3,"reps":10,"weight":50}]}
Use each machine's num exactly as listed, weights in my unit derived from my history (a slight progression where it looks earned), add "exercise" only for a movement at a multi-exercise machine, add "grip" only with a value from that machine's "grips" list, and use {"num":…,"distance":…,"seconds":…} for cardio machines, with an optional "level" (the machine's resistance step, a whole number from 1). An optional top-level "days":[1,4] tags weekdays (0 = Sunday) — only when I name a day.
- For a movement my gym has no machine for, give {"name":"<exercise name>","sets":3,"reps":10,"weight":50} instead of a num — gymii keeps it and asks me which machine it is at the gym.
- My saved plans, when present, are included as "plans" in that same shape. If I ask you to revise one, reply with the full revised plan and KEEP its "id" — that lets gymii update the plan in place (it asks me before replacing). Omit "id" for a brand-new plan.
- A workout-plan is the only thing gymii imports from you. Describe changes to my machines or my gym in words.`;

// Ready-made requests — enumerable input is chips, the field under them
// stays free text. [key, chip label, the request]. `revise` is offered only
// with a saved plan and names the first one; the name is what gets edited.
export const QUESTIONS = [
  ['review', 'Review my progress', 'Analyze my progress: trends per machine, plateaus and muscle-group imbalances. '
    + 'Then give me concrete targets for my next workout — weight × reps per machine — and one or two practical tips.'],
  ['next', 'Plan my next workout', 'Plan my next workout: work out from my routine and my recent workouts what is due, '
    + 'set targets from my history, and give me the plan as JSON.'],
  ['balance', 'Check my balance', 'Check my muscle-group balance over the last weeks: which muscles get too few or too many '
    + 'sets per week, and which machines of my gym would even it out?'],
  ['timing', 'Review my timing', 'Review how I spend my time in the gym: rest between sets, idle gaps between machines, '
    + 'the order I walk them in and the density of my workouts. What would you change?'],
  ['revise', 'Revise a plan', (plan) => `Revise my saved plan "${plan}" and keep its id. What I want changed: `],
];
const questionText = (q, plans) => (typeof q[2] === 'function' ? q[2](plans[0]?.name || 'unnamed') : q[2]);

// How much of the log travels — `settings.aiRange`, device-local like
// History's range and validated the same way. 'all' is the default: leaving
// workouts out is the user's call, and the count line shows what it saves.
const RANGES = [['4w', '4 wk'], ['12w', '12 wk'], ['1y', '1 yr'], ['all', 'All']];
const rangeOf = (s) => (RANGES.some(([k]) => k === s.aiRange) ? s.aiRange : 'all');
function rangeStart(range, now) {
  if (range === 'all' || !RANGES.some(([k]) => k === range)) return -Infinity;
  const from = new Date(now); // calendar steps, not ms multiples (DST)
  if (range === '1y') from.setFullYear(from.getFullYear() - 1);
  else from.setDate(from.getDate() - (range === '4w' ? 28 : 84));
  return from.getTime();
}

export function renderAi(root) {
  const settings = getSettings();
  const plans = getPlans();
  const offered = QUESTIONS.filter(([k]) => k !== 'revise' || plans.length);

  root.innerHTML = `
    <h1>AI</h1>
    <p class="muted">gymii never talks to an AI service itself. You copy your data to the LLM
    you trust and paste its results back — your data, your choice.</p>

    <div class="cols">
    <section class="card" data-focus-context>
      <h2>Ask your AI</h2>
      <div class="chip-select" id="ai-questions"></div>
      <label class="stack"><span class="muted">Your request — pick one above or write your own</span>
        <textarea id="ai-question" rows="4"></textarea></label>
      <span class="muted">Workouts to include</span>
      <div class="chip-select" id="ai-range"></div>
      <p id="ai-size" class="muted"></p>
      <button id="ai-copy" class="btn btn-primary">Copy request + data</button>
      <p id="ai-msg" class="muted" role="status"></p>
      <details class="sync-fold">
        <summary>What gets copied</summary>
        <label class="stack"><span class="muted">Data guide — tells the AI how to read your data;
          editable, saved for next time</span>
          <textarea id="ai-prompt" rows="7"></textarea></label>
        <button type="button" id="ai-reset" class="btn btn-inline" hidden>Reset guide to default</button>
        <label class="stack"><span class="muted">Your data — editable before copying</span>
          <textarea id="ai-data" rows="12"></textarea></label>
      </details>
    </section>

    <section class="card">
      <h2>Import from AI</h2>
      <p class="muted">Paste your LLM's answer — the whole reply is fine, gymii picks the
        workout-plan (or a gym-template or backup file) out of it.</p>
      <button type="button" id="ai-paste" class="btn btn-inline" hidden>Paste from clipboard</button>
      <label class="stack">
        <textarea id="ai-import" rows="6" aria-label="Answer to import"
          placeholder='{"app": "gymii", "kind": "workout-plan", …}'></textarea></label>
      <button id="ai-import-btn" class="btn">Import pasted answer</button>
      <p id="ai-import-msg" class="muted" role="status"></p>
    </section>
    </div>`;

  // textareas get their content via value, not innerHTML, so user data
  // can never break out of the markup
  const promptEl = root.querySelector('#ai-prompt');
  const dataEl = root.querySelector('#ai-data');
  const questionEl = root.querySelector('#ai-question');
  const chipsEl = root.querySelector('#ai-questions');
  const rangeEl = root.querySelector('#ai-range');
  const sizeEl = root.querySelector('#ai-size');
  promptEl.value = settings.aiPrompt ?? DEFAULT_PROMPT;
  // the saved request, else the first ready-made one — never an empty field
  questionEl.value = typeof settings.aiQuestion === 'string' && settings.aiQuestion.trim()
    ? settings.aiQuestion : questionText(QUESTIONS[0], plans);

  const msg = root.querySelector('#ai-msg');
  // guide, data, request — in that order: the request comes last
  const copyText = () => `${promptEl.value}\n\n${dataEl.value}\n\nMy request: ${questionEl.value.trim()}`;

  // The chips say which ready-made request the field holds (none once it
  // was edited); the size line says what Copy will put on the clipboard.
  const drawChips = () => {
    chipsEl.innerHTML = offered.map((q) => {
      const sel = questionEl.value === questionText(q, plans);
      return `<button type="button" class="chip${sel ? ' sel' : ''}" data-q="${q[0]}"
        aria-pressed="${sel}">${q[1]}</button>`;
    }).join('');
  };
  const drawSize = () => {
    const all = getWorkouts().length;
    let n = all;
    try { n = JSON.parse(dataEl.value).workouts.length; } catch { /* hand-edited data: the total stands */ }
    sizeEl.textContent = `${n === all ? plural(all, 'workout') : `${n} of ${plural(all, 'workout')}`} · ${
      copyText().length.toLocaleString('en')} characters`;
  };
  const drawRange = () => {
    const range = rangeOf(getSettings());
    rangeEl.innerHTML = RANGES.map(([k, label]) => `<button type="button" class="chip${k === range ? ' sel' : ''}"
      data-range="${k}" aria-pressed="${k === range}">${label}</button>`).join('');
  };
  // a fresh export — after a range change or an import; it replaces what
  // was hand-edited in the data field, which is what picking a range asks for
  const refreshData = () => {
    dataEl.value = buildAiExport({ range: rangeOf(getSettings()) });
    drawSize();
  };
  drawChips();
  drawRange();
  refreshData();

  chipsEl.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    questionEl.value = questionText(QUESTIONS.find(([k]) => k === chip.dataset.q), plans);
    saveSettings({ ...getSettings(), aiQuestion: questionEl.value });
    drawChips();
    drawSize();
    // "Revise a plan" ends in an open sentence: go on typing right there
    if (chip.dataset.q === 'revise') {
      questionEl.focus?.();
      questionEl.setSelectionRange?.(questionEl.value.length, questionEl.value.length);
    }
  });
  questionEl.addEventListener('input', () => { drawChips(); drawSize(); });
  questionEl.addEventListener('change', () => {
    saveSettings({ ...getSettings(), aiQuestion: questionEl.value });
  });
  rangeEl.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    saveSettings({ ...getSettings(), aiRange: chip.dataset.range });
    drawRange();
    refreshData();
  });
  dataEl.addEventListener('input', drawSize);

  // Reset shows only while there is something to reset — a final action
  // stays out of the way of the one this card is for (Copy)
  const resetBtn = root.querySelector('#ai-reset');
  const showReset = () => { resetBtn.hidden = promptEl.value === DEFAULT_PROMPT; };
  showReset();
  promptEl.addEventListener('input', () => { showReset(); drawSize(); });
  promptEl.addEventListener('change', () => {
    saveSettings({ ...getSettings(), aiPrompt: promptEl.value });
  });

  // two-tap: a hand-edited guide has no undo anywhere on this page
  resetBtn.addEventListener('click', () => {
    if (!twoTapConfirm(resetBtn,
      'Tap again to discard your edited guide', 'Reset guide to default')) return;
    const { aiPrompt, ...rest } = getSettings();
    saveSettings(rest);
    promptEl.value = DEFAULT_PROMPT;
    showReset();
    drawSize();
    msg.textContent = 'Guide reset.';
  });

  root.querySelector('#ai-copy').addEventListener('click', async () => {
    if (!questionEl.value.trim()) {
      msg.textContent = 'Pick a request above or write your own first.';
      return;
    }
    const text = copyText();
    try {
      await navigator.clipboard.writeText(text);
      msg.textContent = `Copied ${text.length.toLocaleString('en')} characters — paste them into your LLM.`;
    } catch {
      msg.textContent = 'Clipboard blocked by the browser — open "What gets copied" and copy the fields by hand.';
    }
  });

  const importMsg = root.querySelector('#ai-import-msg');
  const importBtn = root.querySelector('#ai-import-btn');
  const importEl = root.querySelector('#ai-import');
  // One tap instead of long-press → Paste in a small textarea. Only where
  // the browser can read the clipboard at all (Firefox cannot); the field
  // itself always takes a manual paste.
  const pasteBtn = root.querySelector('#ai-paste');
  pasteBtn.hidden = !(typeof navigator !== 'undefined' && navigator.clipboard?.readText);
  pasteBtn.addEventListener('click', async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text.trim()) { importMsg.textContent = 'The clipboard is empty — copy the answer first.'; return; }
      importEl.value = text;
      importMsg.textContent = 'Pasted — check it, then import.';
    } catch {
      importMsg.textContent = 'Clipboard blocked by the browser — paste into the field by hand.';
    }
  });
  importBtn.addEventListener('click', () => {
    const raw = importEl.value.trim();
    if (!raw) {
      importMsg.textContent = 'Nothing to import yet — paste your LLM\'s answer above.';
      return;
    }
    try {
      const data = extractGymiiJson(raw);
      if (data?.app === 'gymii' && data.kind === 'workout-plan') {
        // A plan import is a proposal, not a fact: save it, then hand it
        // to the builder for review (exclude machines, adjust targets) —
        // unless a workout is running, which outranks the builder screen.
        const { plan: parsed, unbound, replacesId } = planFromImport(data);
        let plan = parsed;
        if (replacesId) {
          // a revision of an exported plan — replacing is destructive, so
          // it two-taps like every other destructive action, named after
          // the plan that would be overwritten
          const existing = getPlans().find((p) => p.id === replacesId);
          if (!twoTapConfirm(importBtn,
            `Tap again to replace plan "${existing.name || parsed.name || 'unnamed'}"`,
            'Import pasted answer')) return;
          // replace content, keep identity: createdAt survives for
          // missed-day tracking; days and name survive when the revision
          // leaves them out
          plan = {
            ...existing, ...parsed, id: replacesId, name: parsed.name || existing.name,
          };
        }
        savePlan(plan);
        // machines the gym doesn't know are kept, not dropped — they bind
        // on the gym floor the first time they come up
        const skipNote = unbound.length
          ? ` (${plural(unbound.length, 'exercise')} still need a machine: ${unbound.join(', ')})` : '';
        if (getActive()) {
          refreshData(); // the export carries the plan now
          importMsg.textContent = `Plan saved${skipNote} — find it on the Train tab after your workout.`;
        } else {
          openPlanBuilder(plan.id, `Imported from AI${skipNote} — review, adjust, save.`);
          location.hash = '#train';
        }
        return;
      }
      const kind = importData(data);
      importMsg.textContent = kind === 'backup'
        ? 'Backup imported — check Gym and History.'
        : 'Gym template imported — check Gym.';
      refreshData();
    } catch (err) {
      importMsg.textContent = `Nothing imported: ${err.message}`;
    }
  });
}

// What was pasted is an LLM's ANSWER, rarely bare JSON: a sentence, a
// ```json fence, a closing remark. The whole text is tried first (a bare
// file, as before); else every balanced {…} in it, strings respected, and
// the first one that is a gymii file wins — the first that parses at all
// is kept as a fallback so "Not a gymii file" still names the real problem.
// Exported for the logic tests.
export function extractGymiiJson(text) {
  try {
    return JSON.parse(text);
  } catch { /* not bare JSON — look inside */ }
  let fallback;
  for (let from = text.indexOf('{'); from >= 0; from = text.indexOf('{', from + 1)) {
    let depth = 0;
    let inStr = false;
    for (let i = from; i < text.length; i++) {
      const c = text[i];
      if (inStr) {
        if (c === '\\') i++;
        else if (c === '"') inStr = false;
      } else if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) {
        try {
          const data = JSON.parse(text.slice(from, i + 1));
          if (data?.app === 'gymii') return data;
          fallback ??= data;
        } catch { /* not this one */ }
        break;
      }
    }
  }
  if (fallback !== undefined) return fallback;
  throw new Error('this text holds no gymii JSON — an answer without a plan has nothing to import');
}

// One num space: the export names a machine by its CURRENT layout num,
// looked up by machineId while the machine exists. Entries and visits carry
// the num they were logged under, which drifts after a renumbering; a
// machine deleted since is the only case where that snapshot is still the
// best name there is. Stored data is never touched — only the export.
function machineName(layout, machineId, snapshot) {
  const m = machineId ? layout?.machines.find((x) => x.id === machineId) : null;
  return { num: m ? m.num : snapshot?.num ?? null, label: m ? m.label : snapshot?.label };
}

// A workout's route as [num, inSec, outSec, busyNum?] — numbers, not ids
// (the LLM joins on num), seconds since the start like the set tuples. A
// visit names a machine id; the layout knows its current num, else the
// workout's own entry snapshot does, and a machine neither knows is dropped.
// `visits` arrives through backups and sync unchecked, so anything that is
// not a list of objects counts as no route — never a dead AI tab.
function visitTuples(w, layout) {
  if (!Array.isArray(w.visits)) return [];
  const numOf = (id) => machineName(layout, id, w.entries.find((e) => e.machineId === id)).num;
  const sec = (t) => (Number.isFinite(t) ? Math.round((t - w.startedAt) / 1000) : null);
  return w.visits.flatMap((v) => {
    const num = v && typeof v === 'object' ? numOf(v.machineId) : null;
    if (num == null) return [];
    const busy = v.busy ? numOf(v.busy) : null;
    return [[num, sec(v.in), sec(v.out), ...(busy != null ? [busy] : [])]];
  });
}

// JSON.stringify(…, null, 1) puts every number of every set on its own line
// (~3300 lines for the demo gym). Same valid JSON, but whatever fits within
// WIDTH columns stays on one line — tuples, machines, entries — and only
// containers that do not fit break, one child per line. Exported for the
// logic tests.
const WIDTH = 160;
export function compactJson(v, indent = '') {
  const flat = JSON.stringify(v);
  if (flat === undefined || flat.length + indent.length <= WIDTH || v === null || typeof v !== 'object') return flat;
  const inner = `${indent} `;
  if (Array.isArray(v)) {
    return `[\n${v.map((x) => inner + compactJson(x, inner)).join(',\n')}\n${indent}]`;
  }
  const rows = Object.entries(v).filter(([, x]) => x !== undefined && typeof x !== 'function')
    .map(([k, x]) => `${inner}${JSON.stringify(k)}: ${compactJson(x, inner)}`);
  return `{\n${rows.join(',\n')}\n${indent}}`;
}

// Compact, LLM-friendly snapshot: machines + saved plans + full log, no
// floor layout.
// `range` cuts the log to the last 4/12 weeks or year before `now` (RANGES);
// what was cut is named in `omitted`, so no answer mistakes the first
// exported workout for the first one ever.
export function buildAiExport({ range = 'all', now = Date.now() } = {}) {
  const layout = getLayout();
  const settings = getSettings();
  const plans = getPlans();
  const everything = getWorkouts();
  const from = rangeStart(range, now);
  const workouts = everything.filter((w) => w.startedAt >= from);
  const cut = everything.length - workouts.length;
  return compactJson({
    app: 'gymii',
    kind: 'ai-export',
    // an LLM rarely knows the date: "tomorrow" and "this week" need it
    today: `${dateValue(now)} (${new Date(now).toLocaleDateString('en-GB', { weekday: 'long' })})`,
    unit: settings.unit,
    ...(cut ? { omitted: `${plural(cut, 'older workout')} before ${dateValue(from)} left out of this export` } : {}),
    note: `every num is the machine's current num in gym.machines (a machine deleted since keeps ` +
      `the num it was logged under); sets are [weight, reps] (null = not recorded: a set logged as ` +
      `just the weight has no reps); entries with cardio:true use [distance, seconds], distance in ${
      distUnit(settings)}; bodyweight:true entries log ADDED weight (0 = bodyweight only); ` +
      'assisted:true entries log the ASSISTANCE (less = stronger, 0 = unassisted); ' +
      'a third element, when present, is the second the set was finished, since the workout started (sets logged before ' +
      'timing was added lack it; null = no timestamp); a fourth element, when present, is RIR ' +
      '(reps in reserve, 0-3, 3 = three or more; absent = not rated) — on a cardio entry it is the ' +
      'level instead (the machine\'s resistance step, a whole number from 1; absent = none logged); ' +
      'a workout\'s visits are ' +
      '[num, seconds in, seconds out, busy num?] — the machines walked to, in order, seconds since ' +
      'the workout started, the fourth the num of a machine skipped as busy',
    // `gym` is the frozen wire name for the layout — the prompt teaches it
    // and pasted-back answers use it (see store.js exportGymTemplate)
    gym: layout ? {
      name: layout.name,
      // the gym's own brand; a machine lists one only where it differs
      ...(layout.meta?.brand ? { brand: layout.meta.brand } : {}),
      machines: layout.machines.map((m) => ({
        num: m.num,
        label: m.label,
        ...(ownBrand(layout, m) ? { brand: m.brand } : {}),
        ...(m.model ? { model: m.model } : {}),
        ...(m.cardio ? { cardio: true } : {}),
        ...(m.bodyweight ? { bodyweight: true } : {}),
        ...(m.assisted ? { assisted: true, ...(m.assistGoal ? { assistGoal: m.assistGoal } : {}) } : {}),
        ...(m.exercises?.length ? { exercises: m.exercises } : {}),
        ...(m.grips?.length ? { grips: m.grips } : {}),
        settings: m.settingsFields,
        muscles: m.muscles?.length ? m.muscles : undefined,
        secondaryMuscles: m.secondaryMuscles?.length ? m.secondaryMuscles : undefined,
        doc: m.docUrl || undefined,
      })),
    } : null,
    // saved plans, in the same wire shape the prompt teaches for answers —
    // the id is what lets a revised plan replace its original on paste-back
    ...(plans.length ? {
      plans: plans.map((p) => ({
        id: p.id,
        name: p.name,
        ...(p.days?.length ? { days: p.days } : {}),
        items: p.items.map((it) => {
          const m = it.machineId ? layout?.machines.find((x) => x.id === it.machineId) : null;
          if (it.machineId && !m) return null; // machine deleted since
          return {
            ...(m ? { num: m.num } : { name: it.name, ...(it.num ? { num: it.num } : {}) }),
            ...(it.exercise ? { exercise: it.exercise } : {}),
            ...(it.grip ? { grip: it.grip } : {}),
            ...(it.target ?? {}),
          };
        }).filter(Boolean),
      })),
    } : {}),
    workouts: workouts.map((w) => {
      const visits = visitTuples(w, layout);
      return {
        date: dateValue(w.startedAt),
        ...(visits.length ? { visits } : {}), // absent rather than empty
        entries: w.entries.map((e) => {
          const { num, label } = machineName(layout, e.machineId, e);
          return {
            machine: label,
            num,
            ...(e.exercise ? { exercise: e.exercise } : {}),
            ...(e.grip ? { grip: e.grip } : {}),
            ...(e.cardio ? { cardio: true } : {}),
            ...(e.bodyweight ? { bodyweight: true } : {}),
            ...(e.assisted ? { assisted: true } : {}),
            ...(Object.keys(e.settings || {}).some((k) => String(e.settings[k]).trim() !== '')
              ? { settings: e.settings } : {}),
            // the fourth element is a strength set's rating and a cardio
            // set's level — one slot serves both, since a cardio set is
            // never rated; null holds the third slot when the set has no `at`
            sets: e.sets.map((st) => {
              // reps are optional (Minimal mode logs the weight alone) and a
              // Minimal bodyweight set may carry no added weight: a missing
              // value is null in its place, which the prompt and the note
              // read as "not recorded" — never a guessed 0
              const base = e.cardio ? [st.distance, st.seconds] : [st.weight ?? null, st.reps ?? null];
              const fourth = e.cardio ? (st.level >= 1 ? st.level : null)
                : st.rir != null ? st.rir : null;
              if (st.at == null && fourth == null) return base;
              const sec = st.at == null ? null : Math.round((st.at - w.startedAt) / 1000);
              return fourth == null ? [...base, sec] : [...base, sec, fourth];
            }),
          };
        }),
      };
    }),
  });
}
