// Small shared UI helpers.

import { distUnit, MUSCLE_REGIONS, getSettings, saveSettings } from './store.js';
import { SOURCES, volumeOf } from './stats.js'; // stats.js imports nothing: no cycle

// Local-time values for the date/time inputs — toISOString would shift a
// late-evening workout onto the previous day for anyone west of UTC.
export const pad2 = (n) => String(n).padStart(2, '0');
export const dateValue = (ts) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};
export const timeValue = (ts) => {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};

// Distinct machine nums of a workout's entries, in entry order — dedup so a
// workout with two exercises at one machine reads '#16', not '#16 → #16'.
// HTML-ready, like setStr and workoutTotals: every caller interpolates it
// into markup, and a stored record may predate store.js § untrusted input.
export const machineChain = (workout) =>
  [...new Set(workout.entries.map((e) => `#${esc(e.num)}`))].join(' → ');

// What a field shows — the typed value, or, while initNumericOverwrite has
// it armed and empty, the value it showed before focus. Every reader of a
// stepper field goes through this: on iOS a tap on a button does not
// reliably blur the field first, so its own restore may land after the
// click that reads it (see initSteppers), and '' would log as 0.
export const fieldValue = (input) =>
  (input.value !== '' ? input.value : input.dataset?.prevValue ?? '');

// "Triceps pushdown · Rope" — what was done at a machine, beyond the machine
// itself: the exercise and the grip, whichever are set. RAW text: the
// caller escapes it.
export const variantStr = (x) => [x?.exercise, x?.grip].filter(Boolean).join(' · ');

// One delegated handler powers every .stepper on the page:
// <div class="stepper" data-step="2.5" data-min="0"><button class="step-down">−</button><input><button class="step-up">+</button></div>
export function initSteppers() {
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('.step-up, .step-down');
    if (!btn) return;
    const wrap = btn.closest('.stepper');
    const input = wrap.querySelector('input');
    const step = parseFloat(wrap.dataset.step || '1');
    const min = wrap.dataset.min !== undefined ? parseFloat(wrap.dataset.min) : -Infinity;
    const dir = btn.classList.contains('step-up') ? 1 : -1;
    // A field initNumericOverwrite emptied on focus stashes its old value in
    // dataset.prevValue and restores it on blur — but on iOS tapping this
    // button does not reliably blur the input first (the restore can land
    // AFTER this click, or not before the keyboard finishes animating away).
    // Fall back to the stashed value instead of trusting that ordering: an
    // emptied-but-armed field steps from what it showed before focus, not 0.
    // A half-typed invalid number ('1e', '4-') also reads as '' per the
    // type=number value IDL, so it takes this same fallback and steps from
    // the pre-focus value rather than the (unparsed) partial input — an
    // acceptable, if incidental, side effect of the same guard.
    const base = fieldValue(input);
    if (input.dataset?.kind === 'time') {
      // a clock field steps in seconds and shows m:ss, never a decimal
      input.value = fmtDuration(Math.max(min, (parseDuration(base) ?? 0) + dir * step));
    } else {
      const kind = input.dataset?.kind;
      const cur = kind === 'distance' || kind === 'decimal'
        ? parseDistance(base, input.dataset.metric === '1') : parseFloat(base);
      const next = (cur || 0) + dir * step;
      input.value = String(Math.max(min, Math.round(next * 100) / 100));
    }
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

// A keyboard on the desk, handled ONCE for every screen (delegated, like
// the steppers): nothing here is a second way to do a thing — each key
// presses the control that is already on screen.
//   Escape      closes an overlay, else leaves a field, else goes back
//               (the innermost visible `.back-row`)
//   ↑ / ↓       in a stepper field: its own + and − (the field may be
//               armed and empty — the buttons know how to read it)
//   Enter       in a stepper field of the log form: log the set
export function initKeyboard() {
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    const el = e.target;
    const stepper = el?.closest?.('.stepper');
    if (e.key === 'Escape') {
      const overlay = document.querySelector('.overlay');
      if (overlay) { overlay.click(); return; }
      if (el?.matches?.('input, textarea, select')) { el.blur(); return; }
      const backs = [...document.querySelectorAll('#view .back-row')].filter((b) => b.offsetParent !== null);
      backs.pop()?.click();
    } else if (stepper && el.matches('input') && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      stepper.querySelector(e.key === 'ArrowUp' ? '.step-up' : '.step-down')?.click();
    } else if (stepper && el.matches('input') && e.key === 'Enter') {
      const log = el.closest('[data-focus-context]')?.querySelector('#log-set');
      if (!log) return;
      e.preventDefault();
      el.blur(); // an armed field takes its value back, a typed one commits
      log.click();
    }
  });
}

// Numeric inputs arm for overwrite on focus: the current value moves into
// the placeholder — greyed out as "(40)" for orientation — so the number
// pad starts on an empty field instead of appending digits to the old
// value. Leaving the field without typing restores it. Delegated like the
// steppers; the stash in dataset.prevValue is also initSteppers's fallback
// for a stepper tap that lands before (or without) the matching blur.
export function initNumericOverwrite() {
  // a time field formats itself while it is typed into: "1230" shows 12:30
  document.addEventListener('input', (e) => {
    const inp = e.target;
    if (inp.tagName !== 'INPUT' || inp.dataset?.kind !== 'time') return;
    const v = clockDigits(inp.value);
    if (v !== inp.value) inp.value = v;
  });
  document.addEventListener('focusin', (e) => {
    const inp = e.target;
    if (inp.tagName !== 'INPUT' || (inp.type !== 'number' && !inp.dataset.kind)
      || inp.value === '') return;
    inp.dataset.prevValue = inp.value;
    inp.dataset.prevPlaceholder = inp.placeholder;
    inp.placeholder = `(${inp.value})`;
    inp.value = '';
  });
  document.addEventListener('focusout', (e) => {
    const inp = e.target;
    if (inp.tagName !== 'INPUT' || inp.dataset.prevValue === undefined) return;
    if (inp.value === '') inp.value = inp.dataset.prevValue;
    inp.placeholder = inp.dataset.prevPlaceholder;
    delete inp.dataset.prevValue;
    delete inp.dataset.prevPlaceholder;
  });
}

// The iOS keyboard shrinks the VISUAL viewport only — the layout viewport
// (innerHeight, and everything scrollIntoView measures against) does not
// move. So `scrollIntoView({block:'center'})` centres against the unshrunk
// height, which is often BEHIND the keyboard, and #view (the app's only
// scroller; the document itself never scrolls) has no room to lift its
// last fields above the keyboard at all — iOS then pans the window
// instead, and the page "jumps". The fix reads `visualViewport` itself:
// while the keyboard is up, `--kb` pads #view's bottom by the keyboard's
// height (room to scroll into), and the focused field is centred in the
// VISIBLE band — together with its context when that fits: the nearest
// `[data-focus-context]` (the log form: steppers AND the log button) or
// `.card`. Pure maths first, so it tests over plain rects.
export function focusScrollDelta(field, context, band) {
  const fits = context && context.bottom - context.top <= band.bottom - band.top;
  const target = fits ? context : field;
  return (target.top + target.bottom) / 2 - (band.top + band.bottom) / 2;
}

const KEYBOARD_MIN = 120; // px of visual viewport lost before it counts as a keyboard
const FOCUSABLE = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

// A pinch-zoom shrinks the visual viewport too, without any keyboard —
// only an unzoomed viewport's lost height counts.
const keyboardHeight = () => (typeof window === 'undefined' || !window.visualViewport
  || window.visualViewport.scale > 1.01
  ? 0 : Math.max(0, window.innerHeight - window.visualViewport.height));

// Centre `el` (and its context) in what the keyboard leaves visible.
// A FIELD taller than that band (a 10-row textarea on a small phone) is
// left alone: centring its middle parks the caret behind the keyboard, and
// undoing iOS's own caret pan would hide it again. keepInView's non-field
// targets carry no caret and still centre.
function centreInVisible(el) {
  const scroller = el.closest?.('#view');
  if (!scroller) return;
  const vv = window.visualViewport;
  const band = () => ({
    top: Math.max(vv.offsetTop, scroller.getBoundingClientRect().top),
    bottom: vv.offsetTop + vv.height,
  });
  const room = band();
  if (FOCUSABLE.has(el.tagName) && el.getBoundingClientRect().height > room.bottom - room.top) return;
  if (window.scrollY) window.scrollTo(0, 0); // undo iOS panning a document that cannot scroll
  const context = el.closest('[data-focus-context], .card');
  const delta = focusScrollDelta(el.getBoundingClientRect(), context?.getBoundingClientRect(), band());
  if (Math.abs(delta) >= 1) scroller.scrollBy(0, delta);
}

// Wired once from app.js. `focus` fires too early to act on (the keyboard
// is still animating in); visualViewport's `resize` fires once it has
// settled. A field-to-field hop with the keyboard already open fires no
// resize, so focusin also schedules one late settle. Without a keyboard
// (desktop, and the keyboard going down) nothing scrolls — only `--kb`
// drops back to 0. The hop settle skips a field that merely came BACK:
// preserveFocus re-focuses the same id after a re-render (a chip tap on
// iOS does not blur the field), and re-centring then would scroll the chip
// out from under the thumb. Coming back to the app re-settles too: iOS may
// deliver no resize for a keyboard that vanished in the background, which
// would leave the --kb padding behind. No-op without visualViewport.
export function initFocusCentering() {
  if (typeof window === 'undefined' || !window.visualViewport) return;
  let timer = 0;
  let lastId = null;
  const settle = () => {
    clearTimeout(timer);
    const kb = keyboardHeight();
    const up = kb >= KEYBOARD_MIN;
    document.documentElement.style.setProperty('--kb', up ? `${Math.round(kb)}px` : '0px');
    const field = document.activeElement;
    lastId = up ? field?.id || null : null;
    if (up && FOCUSABLE.has(field?.tagName)) centreInVisible(field);
  };
  window.visualViewport.addEventListener('resize', settle);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') settle();
  });
  document.addEventListener('focusin', (e) => {
    if (e.target.id && e.target.id === lastId) return; // re-focused after a re-render
    clearTimeout(timer);
    timer = setTimeout(settle, 300);
  });
}

export function download(filename, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  // WebKit (iOS) reads the file AFTER click() returns — revoked at once, the
  // download can fail. A minute is plenty; unref (Node only — a browser
  // timer id is a number) keeps a test run from waiting for it
  const url = a.href;
  setTimeout(() => URL.revokeObjectURL(url), 60_000).unref?.();
}

export const fmtDate = (ts) =>
  new Date(ts).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });

// "Thu 1 Oct" — a day inside a range the reader already has in view (a
// heatmap month, a chart). Fixed English names, not toLocaleDateString:
// en-GB reads "Sept" on newer ICU builds, and a label must not change with
// the runtime (chart.js has its own month table — it imports nothing — and
// formats WITHOUT the weekday, so the two are not copies of each other).
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const fmtDay = (ts) => {
  const d = new Date(ts);
  return `${DAY_NAMES[d.getDay()]} ${d.getDate()} ${MONTH_NAMES[d.getMonth()]}`;
};
// "8 Sep": the same without the weekday
export const fmtDayMonth = (ts) => fmtDay(ts).replace(/^\S+ /, '');

// The periods History and the AI export offer, and where one starts:
// -Infinity for 'all' (and for anything unknown). One definition, so "12 wk"
// is the same twelve weeks everywhere.
export const RANGES = [['4w', '4 wk'], ['12w', '12 wk'], ['1y', '1 yr'], ['all', 'All']];
export function rangeStart(range, now = Date.now()) {
  if (range === 'all' || !RANGES.some(([k]) => k === range)) return -Infinity;
  const from = new Date(now); // calendar steps, not ms multiples (DST)
  if (range === '1y') from.setFullYear(from.getFullYear() - 1);
  else from.setDate(from.getDate() - (range === '4w' ? 28 : 84));
  return from.getTime();
}

export const fmtTime = (ts) =>
  new Date(ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

export const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// "3 sets", "1 workout" — count plus s-pluralized noun, in one spelling.
export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// One number format for a weekly metric (History's 'workouts' | 'sets' |
// 'volume' | 'minutes'): the This-week tile and the selected bar say the
// same thing — "2:29 h", "3,873 kg", "12". Minutes read in hours from 60.
export const fmtMinutes = (m) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')} h`);
export const fmtMetric = (v, metric, unit) => (metric === 'volume' ? `${v.toLocaleString('en-GB')} ${unit}`
  : metric === 'minutes' ? fmtMinutes(v) : String(v));

// "5 min ago", "2 h ago", "4 days ago" — how long since a moment, rounded
// DOWN (a day is only "1 day" once it has fully passed). A future moment —
// a server clock ahead of this one — reads as "just now".
export const fmtAgo = (ts, now = Date.now()) => {
  const min = Math.floor((now - ts) / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  if (min < 1440) return `${Math.floor(min / 60)} h ago`;
  return `${plural(Math.floor(min / 1440), 'day')} ago`;
};

// How long a workout took, in whole minutes and never zero — three
// places said this in three slightly different ways.
export const minsBetween = (from, to) => Math.max(1, Math.round((to - from) / 60000));

// Serves two roles: a cardio duration and the rest countdown. The hour is
// therefore named only from 3600 s on — below that every string stays
// character-for-character what it was, so a 72 s rest still reads "1:12"
// and only a 90-minute ride stops claiming to be "90:00".
export const fmtDuration = (sec) => {
  const s = Math.max(0, Math.round(sec) || 0); // imported data may be fractional/absent
  const mins = Math.floor(s / 60) % 60;
  const secs = String(s % 60).padStart(2, '0');
  if (s < 3600) return `${Math.floor(s / 60)}:${secs}`;
  return `${Math.floor(s / 3600)}:${String(mins).padStart(2, '0')}:${secs}`;
};

// Shared two-tap confirm for destructive actions (AGENTS.md convention).
// Call inside any click handler (works delegated too): arms the button on
// the first tap, returns true on the confirming second tap within 4 s.
export function twoTapConfirm(btn, armedLabel, restLabel) {
  if (!btn.classList.contains('armed')) {
    btn.classList.add('armed');
    btn.textContent = armedLabel;
    clearTimeout(btn._armTimer);
    btn._armTimer = setTimeout(() => {
      btn.classList.remove('armed');
      btn.textContent = restLabel;
    }, 4000);
    return false;
  }
  clearTimeout(btn._armTimer);
  btn.classList.remove('armed');
  // restore the label here too — callers that don't re-render afterwards
  // would otherwise keep showing the armed text forever
  btn.textContent = restLabel;
  return true;
}

// Cardio time is typed the way the machine's display shows it: m:ss. The
// iPhone's pads have no colon, so time is typed like a microwave: digits
// only, the last two are seconds — "1230" is 12:30, "130" is 1:30, five or
// six digits are h:mm:ss — and clockDigits() puts the colon in as you type.
// One or two digits are whole minutes ("20" = 20:00, a treadmill's "20 min").
// Outside a live field (which keeps digits only) a comma or dot separates
// like the colon ("12,30" is 12:30, never 12.3 minutes) and a lone seconds
// digit after one reads as the display would ("12,5" = 12:50). Anything else — letters, seconds past 59 — is
// null, so the caller keeps what was there instead of guessing.
export function parseDuration(str) {
  // "12," is a thumb that stopped early; "12,30," or "1,,2" is not a clock
  let t = String(str ?? '').replace(/\s/g, '').replace(/^(\d+)[:.,]$/, '$1');
  if (/^\d{7,}$/.test(t)) return null;
  if (/^\d{3,6}$/.test(t)) t = clockDigits(t);
  if (!/^\d+([:.,]\d+){0,2}$/.test(t)) return null;
  const parts = t.split(/[:.,]/);
  if (parts.length === 2 && parts[1].length === 1) parts[1] += '0';
  const nums = parts.map(Number);
  if (nums.length === 1) return nums[0] * 60;
  if (nums.slice(1).some((n) => n > 59)) return null;
  return nums.reduce((acc, n) => acc * 60 + n, 0);
}

// The live form of a time field: digits in, m:ss (or h:mm:ss) out, the
// last two digits always the seconds. Everything but digits is dropped, so
// whatever the pad offers, what the field shows is what gets logged.
export function clockDigits(str) {
  const d = String(str ?? '').replace(/\D/g, '').slice(0, 6);
  if (d.length <= 2) return d;
  const ss = d.slice(-2);
  const rest = d.slice(0, -2);
  return rest.length <= 2 ? `${rest}:${ss}` : `${rest.slice(0, -2)}:${rest.slice(-2)}:${ss}`;
}

// Distance accepts a comma as the decimal mark (the German number pad has
// no dot), and in metres a separator before exactly three digits is a
// thousands mark: a display reading "2.000 m" is 2000 m, never 2 m. Miles
// keep the separator as a decimal ("1,5" = 1.5 mi). null when unreadable.
export function parseDistance(str, metric) {
  let t = String(str ?? '').trim().replace(/\s/g, '');
  if (metric && /^\d{1,3}([.,]\d{3})+$/.test(t)) t = t.replace(/[.,]/g, '');
  if (!/^\d*[.,]?\d*$/.test(t) || !/\d/.test(t)) return null;
  return parseFloat(t.replace(',', '.'));
}

// One labeled stepper row — the logging screen and the plan builder both
// render several and the markup is identical apart from label/id/step.
// Pairs with initSteppers()'s delegated +/− handling. `kind` 'time' (value
// in seconds, step in seconds, shown as m:ss, typed on the digit pad — see
// clockDigits), 'distance' and 'decimal' (a weight: decimal pad, the comma
// read as a decimal mark by parseDistance) render a text field, because
// type=number refuses a comma or a colon outright in some locales and
// reports the field as empty.
export const stepperField = (label, id, { step, min, value, mode = 'decimal', kind, metric }) => `
  <div class="spread"><span class="label">${label}</span>
    <div class="stepper" data-step="${esc(step)}" data-min="${min}">
      <button type="button" class="step-down" aria-label="decrease ${label.toLowerCase()}">−</button>
      ${kind ? `<input id="${id}" type="text" inputmode="${kind === 'time' ? 'numeric' : 'decimal'}" autocomplete="off" data-kind="${kind}"${
    metric ? ' data-metric="1"' : ''} value="${esc(kind === 'time' ? fmtDuration(value) : value)}">`
    : `<input id="${id}" type="number" inputmode="${mode}" value="${esc(value)}">`}
      <button type="button" class="step-up" aria-label="increase ${label.toLowerCase()}">+</button>
    </div>
  </div>`;

// A labelled stepper field (Settings, the Gym's cards). The <label for> names
// the INPUT and sits BESIDE the stepper, never around it: a label wrapping the
// stepper hands a tap on its text to its first labelable descendant — the "−"
// button. type=number unless `decimal` (a comma must survive, see
// stepperField); the ± say what they change.
export const numberStepper = (label, id, value, { step = 1, min = 1, decimal = false } = {}) => `
  <div class="field"><label for="${id}">${label}</label>
    <div class="stepper" data-step="${step}" data-min="${min}">
      <button type="button" class="step-down" aria-label="Decrease ${label.toLowerCase()}">−</button>
      <input id="${id}" ${decimal ? 'type="text" inputmode="decimal" autocomplete="off" data-kind="decimal"'
    : 'type="number" inputmode="numeric"'} value="${esc(value)}">
      <button type="button" class="step-up" aria-label="Increase ${label.toLowerCase()}">+</button>
    </div>
  </div>`;

// An entry's (or machine's) type from its flags: the four set shapes.
// Bodyweight and assisted share {reps, weight} with strength — weight is
// ADDED weight or the ASSISTANCE there — so the flag, never the shape, says
// which it is.
export const entryKind = (e) => (e?.cardio ? 'cardio' : e?.bodyweight ? 'bodyweight'
  : e?.assisted ? 'assisted' : 'strength');

// One set, rendered compactly; the entry's kind is passed in rather than
// sniffed from the shape (`true` is the old bodyweight flag). An assisted
// set reads as a minus: the counterweight takes that much off. A cardio
// set's resistance step, when logged, trails as "L5". Reps are OPTIONAL on
// a weighted set (Minimal mode logs the weight alone): such a set reads
// "80", never "80×undefined" — the unit is setsSummary's to add. HTML-ready.
const timesReps = (st) => (st.reps != null ? `×${st.reps}` : '');
export const setStr = (st, settings, kind = 'strength') => esc(st.distance != null
  ? `${st.distance} ${distUnit(settings)} · ${fmtDuration(st.seconds)}${st.level ? ` · L${st.level}` : ''}`
  : kind === true || kind === 'bodyweight'
    ? (st.weight ? `BW+${st.weight}${timesReps(st)}` : `BW${timesReps(st)}`)
    : kind === 'assisted'
      ? `${st.weight ? `−${st.weight}` : 0}${timesReps(st)}`
      : `${st.weight ?? 0}${timesReps(st)}`);

// --- machine icons ---
// One glyph per machine so it is recognised at a glance in every list.
// DECORATIVE: every place that shows it keeps the number and the label as
// the information and renders the span aria-hidden, so nothing here needs
// a 44px box or a text alternative. Data-driven, nothing stored: a cardio
// machine is told by its label (first pattern that matches wins, in this
// order), a strength machine by the REGION of its first primary muscle —
// the machine's own `muscles[0]`, so one tagged Lats then Biceps reads as
// back. No primary muscle in the pick list: bodyweight → 🤸, else 🏋️.
// The pattern list and the region table are exported for the tests.
export const CARDIO_ICONS = [
  [/treadmill|run/i, '🏃'],
  [/row/i, '🚣'], // before the bike group: a "rowing ergometer" rows
  [/bike|cycle|spin|ergometer/i, '🚴'],
  [/stair|step|climb/i, '🪜'],
  [/ski/i, '⛷️'],
  [/swim/i, '🏊'],
  [/elliptical|cross/i, '🏃'],
];
export const CARDIO_FALLBACK_ICON = '❤️';
export const REGION_ICONS = {
  Chest: '🫁', Back: '🧗', Shoulders: '🤷', Arms: '💪', Core: '🧘', Legs: '🦵', 'Full body': '🏋️',
};
// muscle -> region label, derived from the pick list (store.js keeps its
// own copy private; this one serves the icon only)
const MUSCLE_REGION = Object.fromEntries(
  MUSCLE_REGIONS.flatMap((r) => r.muscles.map((mu) => [mu, r.label])));

// The name of a machine or of a workout entry, for a screen. An entry
// snapshots its label, and one from a file may carry none (cleanWorkout
// drops a label that is no text) — printed as it stood, that was
// "undefined". The fallback is the editor's own for a nameless machine.
export const labelOf = (x) => (typeof x?.label === 'string' && x.label
  ? x.label : `Machine${Number.isFinite(x?.num) ? ` ${x.num}` : ''}`);

export function machineIcon(machine) {
  if (machine?.cardio) {
    const label = String(machine.label ?? '');
    return CARDIO_ICONS.find(([re]) => re.test(label))?.[1] ?? CARDIO_FALLBACK_ICON;
  }
  const region = MUSCLE_REGION[machine?.muscles?.[0]];
  if (region) return REGION_ICONS[region];
  return machine?.bodyweight ? '🤸' : '🏋️';
}

// A re-render replaces whole subtrees, so the control you JUST used drifts
// down whenever the list above it grew by a row — log a set and the log
// button walks off the bottom of the screen, add a plan line and the input
// does. Call this after such a render with that control's selector and it
// lands back in view. Instant, never smooth: this is a place-keeping
// correction, and an animation here fights the thumb that is already moving.
// `focus` is for text fields you are likely to fill again (a second plan
// line, another settings field) — never for number inputs, where it would
// pop the keyboard and hand the field to initNumericOverwrite empty.
// With the keyboard up it centres in the VISIBLE band instead (see
// focusScrollDelta). Guarded throughout: the logic tests' stub DOM has
// neither method.
export function keepInView(root, selector, { focus = false } = {}) {
  const el = root.querySelector?.(selector);
  if (!el) return;
  // With the keyboard up, scrollIntoView would centre behind it.
  if (keyboardHeight() >= KEYBOARD_MIN) centreInVisible(el);
  else el.scrollIntoView?.({ block: 'center' });
  if (focus) el.focus?.();
}

// These views re-render by replacing whole subtrees, so a text field that
// TRIGGERED the render is a different node afterwards: the keyboard drops
// and the caret is gone mid-word. Wrap such a render and the field comes
// back focused, with its selection where it was — found again by id, which
// is what every one of them already has. Only text-ish fields are restored:
// a number input handed back focused would pop the keyboard and hand
// initNumericOverwrite an empty field (see keepInView above).
// `document` genuinely does not exist in the logic tests, so the whole
// thing degrades to "just render".
const RESTORABLE = new Set(['text', 'search', 'url', 'email', 'tel', 'textarea']);

export function preserveFocus(root, render) {
  if (typeof document === 'undefined') return render();
  const el = document.activeElement;
  const kind = el?.tagName === 'TEXTAREA' ? 'textarea' : el?.type;
  const keep = el?.id && RESTORABLE.has(kind) && root?.contains?.(el)
    ? { id: el.id, start: el.selectionStart, end: el.selectionEnd }
    : null;
  render();
  if (!keep) return;
  const next = root.querySelector?.(`#${CSS.escape(keep.id)}`);
  if (!next || next === el) return;
  next.focus?.();
  // setSelectionRange throws on inputs that don't support selection (email,
  // number); the focus alone is the part that matters.
  try { next.setSelectionRange(keep.start, keep.end); } catch { /* not selectable */ }
}

// --- re-routing in place ---
// app.js's router owns what a route renders, and app.js imports every view —
// so a view that changes WHICH renderer a route uses (Train's Minimal switch)
// cannot call the router without an import cycle. It asks through this event
// instead; app.js listens once and runs route() again: no hash change, no
// reload. A no-op in Node, where there is no window.
export const REROUTE = 'gymii:reroute';
export function reroute() {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(REROUTE));
  }
}

// The Minimal switch — a view toggle ON the view it changes (AGENTS.md): the
// Train hub, the workout overview and the Minimal view itself carry it, one
// 44px chip with the same id. `settings.minimal` is device-local (NOT in
// merge.js USER_SETTINGS): each device decides for itself, nothing syncs,
// and the settings stamp does not move. Off is the key's ABSENCE.
export const minimalToggleHtml = (on) => `<button type="button" id="minimal-toggle"
    class="chip mode-toggle${on ? ' sel' : ''}" aria-pressed="${on}">Minimal</button>`;
export function wireMinimalToggle(root) {
  root.querySelector('#minimal-toggle')?.addEventListener('click', () => {
    const { minimal, ...rest } = getSettings();
    saveSettings(minimal ? rest : { ...rest, minimal: true });
    reroute();
  });
}

// --- display theme ---
// `settings.theme` is device-local (NOT in merge.js's USER_SETTINGS): an
// OLED phone and a laptop want different things. Anything but 'black' is
// the default dark theme, so a crafted value can only ever fall back.
export const THEMES = [['dark', 'Dark'], ['black', 'True black']];
export const themeOf = (settings) => (settings?.theme === 'black' ? 'black' : 'dark');
const THEME_COLOR = { dark: '#0f1216', black: '#000000' };
export function applyTheme(settings) {
  if (typeof document === 'undefined') return;
  const theme = themeOf(settings);
  if (theme === 'dark') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_COLOR[theme]);
}

// A chip row or tile grid that redraws itself on its own click drops
// keyboard focus to <body> — touch never notices, a keyboard user starts
// over at the top of the page. The focused control is remembered by the id
// of its nearest [id] ancestor plus its data-* attributes, and the control
// that took its place gets the focus back — without scrolling: where the
// screen sits is keepInView's business.
// A control that VANISHES in its own click ("+N more", "All muscles") has no
// successor by data-*: the stand-in is then the control at its old position
// among its row's focusable controls (clamped to the last) — after "+N more"
// that is the first chip it revealed, after "All muscles" the list's first row.
// A value made safe inside a double-quoted CSS attribute selector — quotes,
// backslashes AND newlines (a raw newline ends the string and querySelector
// throws). CSS.escape where the browser has it; Node's tests have no CSS.
export const cssStr = (v) => (typeof CSS !== 'undefined' && CSS.escape
  ? CSS.escape(String(v)) : String(v).replace(/["\\]/g, '\\$&').replace(/\n/g, '\\a '));

const CONTROLS = 'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled])';

export function keepFocus(root, render) {
  if (typeof document === 'undefined') return render();
  const el = document.activeElement;
  const box = el && root?.contains?.(el) ? el.parentElement?.closest?.('[id]') : null;
  const data = box ? Object.entries(el.dataset ?? {}) : [];
  const at = data.length ? [...(box.querySelectorAll?.(CONTROLS) ?? [])].indexOf(el) : -1;
  render();
  if (!box?.id || !data.length) return;
  const attr = (k) => k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
  let next = root.querySelector?.(`#${box.id} ${data
    .map(([k, v]) => `[data-${attr(k)}="${cssStr(v)}"]`).join('')}`);
  if (!next && at >= 0) {
    const row = [...(root.querySelector?.(`#${box.id}`)?.querySelectorAll?.(CONTROLS) ?? [])];
    next = row[Math.min(at, row.length - 1)];
  }
  if (next && next !== el) next.focus?.({ preventScroll: true });
}

// --- rest-timer sound ---
// Played through ONE shared HTMLAudioElement, deliberately NOT WebAudio:
// iOS mutes WebAudio with the ring/silent switch, but treats media-element
// playback like music (YouTube keeps playing on silent). The tones are
// rendered into tiny WAV blobs at runtime, so no audio assets ship.
let soundEl = null;
const wavUrls = new Map(); // sound name -> blob URL, rendered once

// Selectable timer sounds: label + sine notes as [start offset s, Hz].
// Every note shares one envelope (see renderWav), so a sound is pure
// data — a new entry here shows up in Settings by itself.
export const TIMER_SOUNDS = {
  double: { label: 'Double', notes: [[0, 880], [0.35, 880]] },
  triple: { label: 'Triple', notes: [[0, 880], [0.2, 880], [0.4, 880]] },
  rise: { label: 'Rise', notes: [[0, 660], [0.18, 880], [0.36, 1100]] },
  low: { label: 'Low', notes: [[0, 440], [0.35, 440]] },
};

// Renders notes into 16-bit mono PCM WAV bytes (44.1 kHz), with the same
// envelope the old WebAudio path shaped live: 20 ms attack to 0.35,
// exponential decay to ~0.001 at 250 ms, note over at 300 ms. Exported
// for the logic tests (audible output is device-only territory).
export function renderWav(notes) {
  const rate = 44100;
  const noteSecs = 0.3;
  const len = Math.ceil((Math.max(...notes.map(([at]) => at)) + noteSecs) * rate);
  const samples = new Float32Array(len);
  notes.forEach(([at, freq]) => {
    const start = Math.round(at * rate);
    for (let i = 0; i < noteSecs * rate && start + i < len; i++) {
      const t = i / rate;
      const amp = t < 0.02 ? 0.35 * (t / 0.02) : 0.35 * Math.exp(-25.5 * (t - 0.02));
      samples[start + i] += amp * Math.sin(2 * Math.PI * freq * t);
    }
  });
  const buf = new ArrayBuffer(44 + len * 2);
  const v = new DataView(buf);
  const ascii = (off, str) => [...str].forEach((c, i) => v.setUint8(off + i, c.charCodeAt(0)));
  ascii(0, 'RIFF'); v.setUint32(4, 36 + len * 2, true); ascii(8, 'WAVE');
  ascii(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  ascii(36, 'data'); v.setUint32(40, len * 2, true);
  samples.forEach((s, i) => v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s)) * 0x7fff, true));
  return buf;
}

// Blob URL per sound, rendered on first use. Unknown names fall back to
// `double`, so a stale settings value can never mute the timer.
const soundUrl = (name) => {
  const key = TIMER_SOUNDS[name] ? name : 'double';
  if (!wavUrls.has(key)) {
    wavUrls.set(key, URL.createObjectURL(
      new Blob([renderWav(TIMER_SOUNDS[key].notes)], { type: 'audio/wav' })));
  }
  return wavUrls.get(key);
};

// Must be called from inside a user gesture: iOS only lets a media element
// START in one, but an element that has once played in a gesture may be
// replayed programmatically later — startRest() primes here in the log-set
// click so the timer can fire ~90s after the tap. The prime plays a short
// SILENT wav (a zero-frequency note renders pure zeros) to completion:
// pausing the real sound mid-play raced the play() promise and audibly
// leaked its first note; silent content cannot leak, whatever lands when.
let silenceUrl = null;
export function primeAudio() {
  try {
    if (!soundEl) soundEl = new Audio();
    if (!silenceUrl) {
      silenceUrl = URL.createObjectURL(
        new Blob([renderWav([[0, 0]])], { type: 'audio/wav' }));
    }
    soundEl.src = silenceUrl;
    soundEl.play().catch(() => {});
    return soundEl;
  } catch {
    return null; // audio is best-effort
  }
}

// Plays a TIMER_SOUNDS entry through the shared element. In a gesture
// (Settings preview chips) this works unprimed; the timer path relies on
// primeAudio having blessed the element inside the log-set tap.
export function playTimerSound(name) {
  try {
    if (!soundEl) soundEl = new Audio();
    const url = soundUrl(name);
    if (soundEl.src !== url) soundEl.src = url;
    soundEl.currentTime = 0;
    soundEl.play().catch(() => {});
  } catch {
    // audio is best-effort; browsers may block it before any interaction
  }
}

// "500 kg · 3.2 km"-style rollup of a workout's strength volume and cardio
// distance; parts appear only when non-zero so pure-cardio workouts don't
// read "0 kg". Sets logged without reps (Minimal mode) are unknown, not 0
// (stats.js volumeOf): the known volume reads "≥ 500 kg" next to them, and
// a workout logged by weight alone gets NO volume part — '' when nothing
// else is there either, so every caller drops its " · " then. HTML-ready.
export function workoutTotals(workout, settings) {
  const { volume, open } = volumeOf(workout.entries); // an assist adds none
  const distance = workout.entries.reduce(
    (v, e) => v + e.sets.reduce((x, st) => x + (st.distance || 0), 0), 0);
  const unit = esc(settings.unit);
  const parts = [];
  if (volume) parts.push(`${open ? '≥ ' : ''}${Math.round(volume)} ${unit}`);
  if (distance) parts.push(`${Math.round(distance * 100) / 100} ${distUnit(settings)}`);
  return parts.join(' · ') || (open ? '' : `0 ${unit}`);
}

// The same rule for the weekly Volume figure: "3,873 kg", "≥ 3,873 kg" with
// sets open, "—" when the week's load is only sets without reps.
export const fmtVolume = (volume, open, unit) => (open
  ? (volume > 0 ? `≥ ${fmtMetric(volume, 'volume', unit)}` : '—')
  : fmtMetric(volume, 'volume', unit));

// One insight (stats.js `insights()`) as a hint line: the instruction, and
// a ↗ to the study it rests on — the row's own subject (machine, muscle,
// plan) is on the screen already, so the text names none. A hint from the
// user's own records (`own`, url null) gets no link. Never inside a
// button: a link in a button is no link.
export function hintHtml(it, cls = '') {
  const src = SOURCES[it.source];
  return `<p class="hint${cls ? ` ${cls}` : ''}"><span>${esc(it.text)}</span>${src?.url
    ? `<a href="${esc(src.url)}" target="_blank" rel="noopener" aria-label="Source: ${esc(src.label)}" title="${esc(src.label)}">↗</a>`
    : ''}</p>`;
}
