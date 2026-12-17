import {
  getLayout, saveLayout, newLayout, uid, importData, defaultOutline, exportGymTemplate,
  getSettings, saveSettings, usageByMachine, getActive, ownBrand, setGymBrand, matchBrand,
  MUSCLE_REGIONS, MUSCLE_GROUPS, COMMON_SETTINGS, ZONE_LABELS, MACHINE_BRANDS, MAP_LAYERS, nextNum,
  COMMON_GRIPS, webUrl,
} from './store.js';
import { freeSpot, WALL_SNAPPED, SNAP } from './geometry.js';
import {
  layoutDiff, applySide, foreignOnly, clone, same,
} from './layoutdiff.js';
import {
  esc, download, twoTapConfirm, keepInView, preserveFocus, machineIcon, fieldValue,
} from './ui.js';
import {
  drawLayout, usagePayload, findMachineByNum, findItem, fits,
  snapDoorToWall, snap, clamp, FIXTURES, ITEM_COLORS, OUTLINE_ID,
} from './map.js';

// --- editor view ---

// Lets Train hand a machine over for the Gym to preselect before
// switching the hash to #gym (module state survives; the app never
// reloads between tabs).
let pendingFocus = null;

// The gym's address as one search string, in postal order — empty when
// nothing is filled in, which is what hides the link.
function osmQuery(meta = {}) {
  const town = [meta.postcode, meta.city].filter(Boolean).join(' ');
  return [meta.address, town, meta.country].filter(Boolean).join(', ');
}

// A search link, not a pin: gymii stores an address, never coordinates, so
// OpenStreetMap does the geocoding. Opens in a new tab (target=_blank),
// because losing an unsaved layout to a map lookup would be absurd.
// Exported for the logic tests (same precedent as train's nextSetDefaults).
export function osmUrl(meta = {}) {
  return `https://www.openstreetmap.org/search?query=${encodeURIComponent(osmQuery(meta))}`;
}

// Two taps on the same item within this window unlock it for editing.
// Deliberately generous: a thumb on a phone is slower than a mouse.
const DOUBLE_TAP_MS = 450;
// How far a contact may travel and still count as a TAP, in grid units
// (~2.5% of the floor width, so roughly a finger's worth of wobble). Beyond
// it the contact was a DRAG, and a drag must not pair with the next one into
// a double tap — otherwise pushing an item twice in quick succession would
// lock it again mid-arrangement.
const TAP_SLOP = 1.5;

// A labelled whole-number stepper. The <label for> names the INPUT and sits
// BESIDE the stepper, never around it: a label wrapping the stepper hands a
// tap on its text to its first labelable descendant — the "−" button — so
// tapping "Floor width" used to shrink the floor. The shape of ui.js's
// stepperField, as a type=number field; the ± say what they change.
const numberStepper = (label, id, value, { step = 1, min = 1 } = {}) => `
  <div class="field"><label for="${id}">${label}</label>
    <div class="stepper" data-step="${step}" data-min="${min}">
      <button type="button" class="step-down" aria-label="Decrease ${label.toLowerCase()}">−</button>
      <input id="${id}" type="number" inputmode="numeric" value="${esc(value)}">
      <button type="button" class="step-up" aria-label="Increase ${label.toLowerCase()}">+</button>
    </div>
  </div>`;

// How far the plan's items reach, in grid units — the floor cannot shrink
// below it, or a machine past the new edge is drawn off the floor where no
// tap reaches it. Lines may run backwards (negative w/h), hence the max of
// both ends. A door, entrance or window is CENTRED on its wall, so half of
// it lies past the edge by design: it reaches as far as its centre — read
// by its box, one on the bottom wall of a 40-deep floor "reached to 41" and
// a tap on "−" made the floor LARGER. An item without a position (a
// hand-written template) reaches nowhere, instead of turning the size NaN.
function itemsExtent(layout) {
  let w = 0;
  let h = 0;
  const reach = (...ends) => Math.max(0, ...ends.filter(Number.isFinite));
  [...(layout.machines ?? []), ...(layout.shapes ?? [])].forEach((it) => {
    const half = WALL_SNAPPED.has(it.fixture) ? 0.5 : 1;
    w = Math.max(w, reach(it.x, it.x + (it.w || 0) * half));
    h = Math.max(h, reach(it.y, it.y + (it.h || 0) * half));
  });
  // 59.4 + 0.6 is not always exactly 60
  return { w: Math.ceil(w - 1e-6), h: Math.ceil(h - 1e-6) };
}

// How a machine's text field is written, for the card and the list alike:
// trimmed text in, what the field shows afterwards out.
const MACHINE_TEXT = {
  label: (m, v) => { m.label = v || `Machine ${m.num}`; return m.label; },
  // absent, never empty: exports and templates stay clean
  model: (m, v) => { if (v) m.model = v; else delete m.model; return v; },
  // a web page or nothing (store.js webUrl) — what the link will open
  docUrl: (m, v) => { m.docUrl = webUrl(v); return m.docUrl; },
};

// The same for the gym's own text fields on the overview card. They stage
// under GYM, a stand-in for the machine: the layout object itself is
// replaced by an undo, so its writers take the live one at commit time.
const GYM = { id: 'gym' };
const metaText = (key) => (layout, v) => {
  layout.meta = { ...(layout.meta || {}), [key]: v };
  return v;
};
const GYM_TEXT = {
  address: metaText('address'),
  postcode: metaText('postcode'),
  city: metaText('city'),
  country: metaText('country'),
  name: (layout, v) => { layout.name = v || 'My gym'; return layout.name; },
};

// Swatch row for picking an item accent color (empty = default look).
const colorRow = (current) => `<div class="swatch-row">
    <button type="button" class="swatch none${!current ? ' sel' : ''}" data-color="" aria-label="default color"></button>
    ${ITEM_COLORS.map((c) => `<button type="button" class="swatch${current === c ? ' sel' : ''}"
      data-color="${c}" style="background:${c}" aria-label="color ${c}"></button>`).join('')}
  </div>`;

// Layer chips, for every shape that can end up under another one: zones,
// walls and free-standing furniture. Wall-snapped fixtures are left out —
// they glue to a wall in their own layer, where stacking means nothing.
// Machines are left out too: fits() keeps them from overlapping at all.
const layerRow = (item) => `
    <div class="field-block"><span>Layer — what sits in front of what</span>
      <div class="chip-select" id="item-layer">
        ${MAP_LAYERS.map((l) => `<button type="button"
          class="chip${(item.z ?? 0) === l.z ? ' sel' : ''}" data-z="${l.z}">${esc(l.label)}</button>`).join('')}
      </div>
    </div>`;

// --- the machine list editor's pure parts (its wiring lives in renderGym) ---
// how many rows the Machines card's overview shows before it folds
const OVERVIEW_ROWS = 8;
const TYPE_OPTIONS = [['', 'Strength'], ['cardio', 'Cardio'], ['bodyweight', 'Bodyweight'], ['assisted', 'Assisted']];
// ids from a template are untrusted text; `CSS` does not exist in the
// logic tests' Node, where the selector is never resolved anyway
const cssId = (id) => (typeof CSS === 'undefined' ? id : CSS.escape(id));
const machineType = (m) => (m.cardio ? 'cardio' : m.bodyweight ? 'bodyweight' : m.assisted ? 'assisted' : '');
// A muscle tap cycles off → primary → secondary → off. Primary muscles
// live in `muscles` (the list everything has always read), secondary ones
// in `secondaryMuscles` — worth half a set in History, absent when empty
// (exercises' lifecycle), so older clients just ignore them.
const cycleMuscle = (m, mu) => {
  const primary = m.muscles ?? [];
  const secondary = m.secondaryMuscles ?? [];
  if (primary.includes(mu)) {
    m.muscles = primary.filter((x) => x !== mu);
    // never twice: a muscle may already sit in both lists (a client that
    // knows no secondary muscles tagged it primary again)
    m.secondaryMuscles = [...secondary.filter((x) => x !== mu), mu];
  } else if (secondary.includes(mu)) {
    m.secondaryMuscles = secondary.filter((x) => x !== mu);
  } else {
    m.muscles = [...primary, mu];
  }
  if (!m.secondaryMuscles?.length) delete m.secondaryMuscles;
};
// chip state for a muscle: ' sel' primary, ' secondary' (dashed) secondary
const muscleClass = (m, mu) => ((m.muscles ?? []).includes(mu) ? ' sel'
  : (m.secondaryMuscles ?? []).includes(mu) ? ' secondary' : '');
// ...and for a screen reader: aria-pressed alone says the state (mixed =
// secondary), so a chip's name stays its muscle's whatever the state
const musclePressed = (m, mu) => ((m.muscles ?? []).includes(mu) ? 'true'
  : (m.secondaryMuscles ?? []).includes(mu) ? 'mixed' : 'false');
// A list row's muscles in ONE fixed order (the pick list's, others
// after, by name), whatever their state: a chip turning secondary stays
// where the thumb is, so the second tap — removing it — lands on it.
const rowMuscles = (m) => [...new Set([...(m.muscles || []), ...(m.secondaryMuscles || [])])]
  .sort((a, b) => {
    const ia = MUSCLE_GROUPS.indexOf(a);
    const ib = MUSCLE_GROUPS.indexOf(b);
    return (ia === -1) - (ib === -1) || ia - ib || a.localeCompare(b);
  });
// the type flags are mutually exclusive; absent = strength, and a flag is
// deleted (never set false) to keep exports clean
const TYPE_FLAGS = ['cardio', 'bodyweight', 'assisted'];
const setType = (m, flag) => {
  TYPE_FLAGS.forEach((f) => delete m[f]);
  if (TYPE_FLAGS.includes(flag)) m[flag] = true;
};
// Focus is handed on only when the control HAD it — a keyboard or screen-
// reader user, whom a re-render would drop onto <body>. A tap on a phone
// never focuses a chip (iOS), and a programmatic focus there could pop
// the "+ Muscle" picker nobody asked for, or close the keyboard of a
// field still being typed in.
const hadFocus = (el) => typeof document !== 'undefined' && document.activeElement === el;
const option = (value, label, selected) =>
  `<option value="${esc(value)}"${selected ? ' selected' : ''}>${esc(label)}</option>`;

export function focusMachine(id) {
  pendingFocus = id;
}

export function renderGym(root) {
  let layout = getLayout();
  if (!layout) {
    layout = newLayout();
    saveLayout(layout); // fresh layout: persist directly, history starts from it
  }
  let selectedId = null;
  let selectedVertex = null; // outline corner index, for deletion
  let drag = null; // { mode: 'move'|'resize'|'vertex', item?, index?, offX, offY, moved }
  let findHighlightId = null; // "find a machine by number" pulse — cleared on the next svg pointerdown
  // EVERYTHING STARTS LOCKED. A plain tap only selects an item and opens
  // its card; moving and resizing need a deliberate double tap on it first
  // (`lastTap` remembers the previous one). A tap that drifts a few pixels
  // used to shove a whole zone across the floor, and the resize handle sat
  // under the same thumb that pushes an item around. At most one item is
  // unlocked at a time, and nothing survives a re-entry into the editor —
  // opening the Gym is always a read-only starting point.
  let unlockedId = null;
  let lastTap = null; // { id, t, x, y } — the last contact that still counts as a tap
  let mapOpen = false; // the floor plan editor mode (see setMapOpen)
  // The Machines card's list editor: open stays open while you hop between
  // the map and the card, so a round of "tap machine, fix it, back" never
  // re-expands it by hand. Dies with the editor like everything else here.
  let listOpen = false;
  // The Machines card's overview folds past OVERVIEW_ROWS rows, so a big
  // gym does not push the Floor plan card a screen down; unfolded it stays
  // so for this visit (allOpen), like listOpen.
  let allOpen = false;
  // One-shot hint for a refused machine number, shown on the next card render.
  let numMsg = '';
  let numMsgShown = false; // a stale hint goes with the next accepted number
  // +1/-1 while a stepper's own click is being handled, else 0 (changeNum)
  let stepDir = 0;
  const numTaken = (n, self) => layout.machines.some((m) => m !== self && m.num === n);
  const takenMsg = (n, self) => `#${n} is already ${
    layout.machines.find((m) => m !== self && m.num === n).label} — every number names one machine.`;
  // The machine card's brand picker is folded away behind "Different
  // brand?" — a gym has ONE brand of machines nearly everywhere, so the
  // row of nineteen chips earned its place on the gym, not on every
  // machine. Reset on every selection change (see select()).
  let brandOpen = false;
  // The list editor's "Other…" brand rows: id -> text typed so far. A
  // muscle tap in ANOTHER row re-renders the whole list; without this the
  // half-typed brand would be gone and the row folded.
  const otherText = new Map();
  // The Templates card's browser is opened on demand; the Layout view now
  // re-renders itself (brand chips, list edits), so it has to come back.
  let tplOpen = false;

  root.innerHTML = `
    <div class="spread gym-head">
      <h1>Gym</h1>
      <div class="undo-group">
        <button id="undo" class="btn btn-inline" aria-label="Undo" disabled>↩</button>
        <button id="redo" class="btn btn-inline" aria-label="Redo" disabled>↪</button>
      </div>
    </div>
    <div id="gym-back">${getActive()
    ? '<p class="muted"><a href="#train">← Back to your workout</a></p>'
    : '<a href="#train" class="back-row">‹ Train</a>'}</div>
    <!-- THE FLOOR PLAN EDITOR is a mode of this screen, not the screen
         itself: the Gym opens on its machines and details, and the plan
         takes the whole view (no tabbar) only behind "Edit floor plan". -->
    <div id="map-editor" class="map-editor" hidden>
      <button type="button" id="map-done" class="back-row">‹ Done — back to the gym</button>
      <div class="toolbar">
        <button id="add-machine" class="btn btn-primary">+ Machine</button>
        <button id="add-other" class="btn" aria-expanded="false" aria-controls="add-menu">+ Zone, wall, more…</button>
      </div>
      <div class="toolbar toolbar-sub" id="add-menu" hidden>
        <button id="add-room" class="btn">▭ Zone</button>
        <button id="add-wall" class="btn">▬ Wall</button>
        ${Object.entries(FIXTURES).map(([key, f]) =>
          `<button class="btn add-fixture" data-fixture="${key}">${f.icon} ${f.label}</button>`).join('')}
      </div>
      <div class="floor-wrap"><svg id="floor" class="floor" xmlns="http://www.w3.org/2000/svg"></svg>
        <div class="floor-empty" id="floor-empty" hidden>
          <p>An empty floor. Add the machines you use with <strong>+ Machine</strong>,
            or start from a ready-made gym — zones, walls and the rest are optional.</p>
          <button type="button" id="floor-empty-tpl" class="btn btn-inline">Load a ready-made gym</button>
        </div>
      </div>
      <!-- the item bar first: on a short phone the arrows must not sit
           below the view toggles, a whole row further off-screen -->
      <div id="item-bar" class="item-bar"></div>
      <div class="map-mode" id="map-mode">
        <button type="button" class="chip" data-mode="custom">Colors</button>
        <button type="button" class="chip" data-mode="usage">Usage</button>
      </div>
    </div>
    <div class="row" id="find-row">
      <input id="find-num" type="number" inputmode="numeric" min="1" placeholder="Machine #">
      <button id="find-go" class="btn btn-inline">Find</button>
    </div>
    <p class="muted" id="find-err"></p>
    <div id="props"></div>
  `;

  const svg = root.querySelector('#floor');
  const props = root.querySelector('#props');
  // redraw() runs on EVERY pointermove of a drag, so it reads nothing from
  // storage: the map mode is read once per editor render (the chips below
  // keep it current), and the Usage counts — a walk over the whole workout
  // history — are computed once, on the first draw that needs them. A drag
  // in the editor logs no set, so they cannot go stale while it is open.
  let usageMode = getSettings().mapColors === 'usage';
  let usageCache = null;
  const usageOn = () => usageMode;
  // An empty floor explains itself ON the floor: an overlay, so it comes
  // and goes with the first item (and with an undo back to nothing)
  // without moving the toolbar the thumb just used.
  const floorEmpty = root.querySelector('#floor-empty');
  const itemBar = root.querySelector('#item-bar');
  const findRow = root.querySelector('#find-row');
  // The read-only preview on the Floor plan card (page mode, nothing
  // selected): renderPropsCard hands its node over, a re-render of the
  // card replaces it.
  let previewSvg = null;
  const redraw = () => {
    floorEmpty.hidden = !!(layout.machines.length || layout.shapes?.length);
    drawLayout(svg, layout, {
      selectedId, editor: true, selectedVertex,
      usage: usageMode ? (usageCache ??= usagePayload(usageByMachine())) : null,
      highlightId: findHighlightId, unlockedId,
    });
    if (previewSvg && !mapOpen) {
      drawLayout(previewSvg, layout, {
        usage: usageMode ? (usageCache ??= usagePayload(usageByMachine())) : null,
      });
    }
  };

  // --- page mode vs. map mode ---
  // The Gym opens on its machines and details; the floor plan is one card
  // there. Editing the plan is a mode that takes the whole view — no
  // tabbar (body.map-editing), the plan at the top, the selected item's
  // tools right under it — and "Done" brings the page back. Never
  // persisted: re-entering the Gym always starts on the page.
  const mapEditor = root.querySelector('#map-editor');
  const gymBack = root.querySelector('#gym-back');
  const title = root.querySelector('h1');
  const setMapOpen = (open) => {
    mapOpen = open;
    mapEditor.hidden = !open;
    gymBack.hidden = open;
    title.textContent = open ? 'Floor plan' : 'Gym';
    if (typeof document !== 'undefined') document.body.classList.toggle('map-editing', open);
    if (!open) {
      // the page shows machines only; a zone or a corner has no card there
      if (selectedId && !layout.machines.some((m) => m.id === selectedId)) selectedId = null;
      selectedVertex = null;
      unlockedId = null;
      findHighlightId = null;
    }
    drag = null;
    lastTap = null;
    addMenu.hidden = true;
    addOther.setAttribute?.('aria-expanded', 'false');
    root.scrollTo?.(0, 0);
    redraw();
    renderProps();
  };
  root.querySelector('#map-done').addEventListener('click', () => {
    selectedId = null;
    setMapOpen(false);
  });
  const addMenu = root.querySelector('#add-menu');
  const addOther = root.querySelector('#add-other');
  addOther.addEventListener('click', () => {
    addMenu.hidden = !addMenu.hidden;
    addOther.setAttribute?.('aria-expanded', String(!addMenu.hidden));
  });
  // the Templates card is on the page, below the Floor plan card
  root.querySelector('#floor-empty-tpl').addEventListener('click', () => {
    selectedId = null;
    setMapOpen(false);
    const load = props.querySelector('#load-template');
    if (!load) return;
    load.click();
    load.closest?.('.card')?.scrollIntoView?.({ block: 'start' });
  });
  // Touch targets are sized from the SVG's on-screen width, so re-render
  // on resize/orientation change. Observing the element (not window)
  // means the observer dies with it on the next route change.
  new ResizeObserver(redraw).observe(svg);

  const modeBar = root.querySelector('#map-mode');
  const updateModeBar = () => modeBar.querySelectorAll('.chip').forEach((c) =>
    c.classList.toggle('sel', (c.dataset.mode === 'usage') === usageOn()));
  modeBar.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    saveSettings({ ...getSettings(), mapColors: chip.dataset.mode });
    usageMode = chip.dataset.mode === 'usage';
    updateModeBar();
    redraw();
  });
  updateModeBar();

  // --- staged text ---
  // A text field commits on `change`, which fires only on blur or Enter —
  // and iOS does not blur a field when a chip next to it is tapped. Typed
  // text waits here (`${machine id}:${field}` -> { m, field, text }), so a
  // re-render prints it back as typed, spaces and all; and save() commits
  // every waiting field first, so whichever control saves, a field is
  // written exactly as its own `change` writes it — never '' or untrimmed.
  const staged = new Map();
  // `saved`: save() already wrote this text — written again it would undo
  // whatever another writer stored for that key since (a sync rename)
  const stageText = (m, field, text) => staged.set(`${m.id}:${field}`, { m, field, text, saved: false });
  const stagedText = (m, field, value) => staged.get(`${m.id}:${field}`)?.text ?? value;
  const writeText = (m, field, v) => (m === GYM ? GYM_TEXT[field](layout, v) : MACHINE_TEXT[field](m, v));
  const commitText = (m, field, text) => {
    staged.delete(`${m.id}:${field}`);
    return writeText(m, field, text.trim());
  };

  // --- undo/redo: one entry per completed edit (see layoutDiff) ---
  const history = [];
  let hIndex = 0; // entries applied; history[hIndex - 1] is the one undo takes back
  let lastSaved = clone(layout); // the layout as this editor last wrote it
  const undoBtn = root.querySelector('#undo');
  const redoBtn = root.querySelector('#redo');

  const updateUndoButtons = () => {
    undoBtn.disabled = hIndex === 0;
    redoBtn.disabled = hIndex === history.length;
  };

  // A text field's `change` fires inside the NEXT tap — the focus moves on
  // its pointerdown — so a card re-render from save() right there would
  // detach the control that tap is about to click, or the field it is
  // about to focus (the tap is lost, the keyboard drops). The refresh a
  // foreign change asks for therefore waits for the gesture to end: with a
  // pointer held on the card, until after its pointerup; otherwise until
  // the current event sequence is through (touch raises pointerup BEFORE
  // the synthesized mousedown that moves the focus, a mouse after it). Any
  // explicit renderProps() in between satisfies it. Only a tap ON the card
  // can hit a node the re-render detaches, so the pointer is watched from
  // `props` (which dies with this mount — `root` is the app's persistent
  // #view, and a listener there would outlive the editor), and its release
  // from `window` for the gesture only, so a mouse let go outside the card
  // still ends it.
  const releaseTarget = typeof window === 'undefined' ? props : window;
  let pointerHeld = false;
  let cardRefreshDue = false;
  const refreshCard = () => { if (cardRefreshDue) renderProps(); };
  const requestCardRefresh = () => {
    cardRefreshDue = true;
    if (!pointerHeld) setTimeout(refreshCard, 0);
  };
  const pointerReleased = () => {
    pointerHeld = false;
    releaseTarget.removeEventListener('pointerup', pointerReleased);
    releaseTarget.removeEventListener('pointercancel', pointerReleased);
    if (cardRefreshDue) setTimeout(refreshCard, 0);
  };
  // The machine number's ± (ui.js initSteppers, a document-level click
  // handler) raises `change` synchronously inside the click: seen here on
  // the way DOWN, the direction is known by then, and gone right after.
  props.addEventListener('click', (e) => {
    const btn = e.target.closest?.('.step-up, .step-down');
    if (!btn) return;
    stepDir = btn.classList.contains('step-up') ? 1 : -1;
    setTimeout(() => { stepDir = 0; }, 0);
  }, true);
  props.addEventListener('pointerdown', () => {
    pointerHeld = true;
    releaseTarget.addEventListener('pointerup', pointerReleased);
    releaseTarget.addEventListener('pointercancel', pointerReleased);
  }, true);

  // every gym mutation goes through save(): persist + record what changed
  const save = () => {
    staged.forEach((e) => {
      if (e.saved) return;
      writeText(e.m, e.field, e.text.trim());
      e.saved = true;
    });
    const changes = layoutDiff(lastSaved, layout);
    if (!changes.length) return; // no write, and no undo step that does nothing
    // `layout` is this editor's render-time copy: what another writer
    // stored since (an ambient sync pull, Train teaching a grip) is taken
    // in first, or saveLayout would tombstone its machines and revert its
    // keys. This edit's own keys win; the undo entry stays this edit alone.
    const stored = getLayout();
    if (stored && !same(stored, lastSaved)) {
      const foreign = foreignOnly(layoutDiff(lastSaved, stored), changes);
      applySide(layout, foreign, 'after');
      redraw();
      // the open card shows it too (a grip synced onto it, the gym's brand)
      // — many handlers re-render it anyway, a text field's `change` does
      // not; after the gesture (above). renderProps never calls save(), so
      // this cannot recurse
      if (foreign.some((c) => c.field || c.id === selectedId)) requestCardRefresh();
    }
    saveLayout(layout);
    lastSaved = clone(layout);
    history.length = hIndex; // editing kills the redo branch
    history.push(changes);
    if (history.length > 60) history.shift();
    hIndex = history.length;
    updateUndoButtons();
  };

  const restore = (changes, side) => {
    staged.clear(); // half-typed text belongs to the state being left
    const next = getLayout() ?? layout; // read in the tap
    applySide(next, changes, side);
    layout = next;
    saveLayout(layout); // persist without recording — undo/redo just moves the pointer
    lastSaved = clone(layout);
    selectedId = null; // the selected item may not exist in this state
    selectedVertex = null;
    unlockedId = null;
    redraw();
    renderProps();
    updateUndoButtons();
  };

  undoBtn.addEventListener('click', () => {
    if (hIndex === 0) return;
    hIndex--;
    restore(history[hIndex], 'before');
  });
  redoBtn.addEventListener('click', () => {
    if (hIndex === history.length) return;
    hIndex++;
    restore(history[hIndex - 1], 'after');
  });

  function svgPoint(e) {
    return new DOMPoint(e.clientX, e.clientY).matrixTransform(svg.getScreenCTM().inverse());
  }

  function select(id) {
    if (selectedId === id) return;
    selectedId = id;
    unlockedId = null; // one item at a time; picking another locks the old
    brandOpen = false;
    renderProps();
  }

  svg.addEventListener('pointerdown', (e) => {
    // any real editing gesture ends the "find #N" pulse so it doesn't
    // linger dimming other machines while the user works
    findHighlightId = null;
    // outline corner / midpoint handles sit on top of everything
    const handle = e.target.closest('[data-vertex], [data-mid]');
    // handles only render while the outline is unlocked; the guard also
    // stops a stale one from a render that raced the re-lock
    if (handle && unlockedId === OUTLINE_ID) {
      if (handle.dataset.vertex !== undefined) {
        const i = parseInt(handle.dataset.vertex, 10);
        if (selectedVertex !== i) {
          selectedVertex = i;
          renderProps();
        }
        drag = { mode: 'vertex', index: i, moved: false };
      } else {
        // tapping a midpoint inserts a corner there and starts dragging it
        const i = parseInt(handle.dataset.mid, 10);
        const p = layout.outline[i];
        const q = layout.outline[(i + 1) % layout.outline.length];
        layout.outline.splice(i + 1, 0, { x: snap((p.x + q.x) / 2), y: snap((p.y + q.y) / 2) });
        selectedVertex = i + 1;
        drag = { mode: 'vertex', index: i + 1, moved: true };
        renderProps();
      }
      try { svg.setPointerCapture(e.pointerId); } catch { /* synthetic events have no active pointer */ }
      redraw();
      e.preventDefault();
      return;
    }

    const target = e.target.closest('[data-id]');
    // DRAG FROM ANYWHERE. While an item is unlocked, a contact anywhere
    // else on the plan moves THAT item, relative to the finger — like a
    // trackpad: a 2×3 machine on a phone is smaller than the thumb that
    // would have to land on it, and then hides under it. Whether it was a
    // drag is only known once it travels past TAP_SLOP; a contact that
    // never does is a TAP after all, and pointerup hands it to tapOn()
    // (select that item, or empty floor deselects). A contact ON the
    // unlocked item, or on its resize handle, takes the path below as ever.
    const free = unlockedId && unlockedId !== OUTLINE_ID ? findItem(layout, unlockedId) : null;
    if (free && target?.dataset.id !== free.id) {
      const p = svgPoint(e);
      drag = {
        mode: 'move', item: free, offX: p.x - free.x, offY: p.y - free.y, moved: false,
        pending: { target, x: p.x, y: p.y, clientX: e.clientX, clientY: e.clientY },
      };
      try { svg.setPointerCapture(e.pointerId); } catch { /* synthetic events have no active pointer */ }
      e.preventDefault();
      return;
    }
    tapOn(target, e);
  });

  // A contact that selects, toggles the lock, or (on an unlocked item)
  // starts its own move or resize. `deferred`: the contact already ended
  // (a drag-from-anywhere that turned out to be a tap), so it starts no drag.
  function tapOn(target, e, deferred = false) {
    if (!target) {
      lastTap = null;
      if (selectedId !== null || selectedVertex !== null) {
        selectedId = null;
        selectedVertex = null;
        unlockedId = null;
        renderProps();
      }
      redraw();
      e.preventDefault(); // stop the browser from text-selecting on empty-area drags
      return;
    }
    if (target.dataset.id === OUTLINE_ID) {
      // the outline takes the same lock as every item — a tap on the outer
      // wall used to hand over draggable corners straight away
      const wasUnlocked = unlockedId === OUTLINE_ID;
      const t = Date.now();
      const dbl = lastTap?.id === OUTLINE_ID && t - lastTap.t < DOUBLE_TAP_MS;
      const q = svgPoint(e);
      lastTap = { id: OUTLINE_ID, t, x: q.x, y: q.y };
      if (selectedId !== OUTLINE_ID) {
        selectedId = OUTLINE_ID;
        selectedVertex = null;
        unlockedId = null;
      }
      if (dbl) {
        unlockedId = wasUnlocked ? null : OUTLINE_ID;
        lastTap = null;
      }
      renderProps();
      redraw();
      e.preventDefault();
      return;
    }
    const item = findItem(layout, target.dataset.id);
    if (!item) return;
    selectedVertex = null;
    // read the lock BEFORE select(), which re-locks on a selection change
    const wasUnlocked = unlockedId === item.id;
    const now = Date.now();
    const doubleTap = lastTap?.id === item.id && now - lastTap.t < DOUBLE_TAP_MS;
    const down = svgPoint(e);
    lastTap = { id: item.id, t: now, x: down.x, y: down.y };
    select(item.id);
    if (doubleTap && !target.dataset.handle) {
      // the gesture TOGGLES: the same double tap that unlocked the item
      // locks it again, so getting back to a safe map never requires
      // hunting for empty floor to tap
      unlockedId = wasUnlocked ? null : item.id;
      lastTap = null; // a third tap opens a fresh pair, not a rolling toggle
      renderProps(); // the card's hint line names the state it just entered
    }
    // LOCKED IS THE DEFAULT: a single tap selects and opens the card, but
    // starts no drag at all — neither a move nor a resize. Reading the lock
    // from before select() also means a stale handle from a render that
    // raced the re-lock cannot stretch anything.
    if (!wasUnlocked || deferred) {
      drag = null;
      redraw();
      e.preventDefault();
      return;
    }
    const p = down;
    drag = target.dataset.handle
      ? { mode: 'resize', item, moved: false }
      : { mode: 'move', item, offX: p.x - item.x, offY: p.y - item.y, moved: false };
    try { svg.setPointerCapture(e.pointerId); } catch { /* synthetic events have no active pointer */ }
    redraw();
    e.preventDefault();
  }

  svg.addEventListener('pointermove', (e) => {
    // A contact that travels is a drag, not a tap — drop it from the
    // double-tap pairing. Checked before the drag guard, because a LOCKED
    // item starts no drag at all and would otherwise keep pairing.
    if (lastTap && Date.now() - lastTap.t < DOUBLE_TAP_MS) {
      const q = svgPoint(e);
      if (Math.hypot(q.x - lastTap.x, q.y - lastTap.y) > TAP_SLOP) lastTap = null;
    }
    if (!drag) return;
    const p = svgPoint(e);
    if (drag.pending) {
      // a drag from elsewhere on the plan: a tap until it travels
      if (Math.hypot(p.x - drag.pending.x, p.y - drag.pending.y) <= TAP_SLOP) return;
      drag.pending = null;
    }
    if (drag.mode === 'vertex') {
      const v = layout.outline[drag.index];
      const nx = clamp(snap(p.x), 0, layout.grid.w);
      const ny = clamp(snap(p.y), 0, layout.grid.h);
      if (nx === v.x && ny === v.y) return; // sub-snap wiggle: nothing changed
      layout.outline[drag.index] = { x: nx, y: ny };
      drag.moved = true;
      redraw();
      return;
    }
    const it = drag.item;
    const before = { x: it.x, y: it.y, w: it.w, h: it.h };
    if (drag.mode === 'move') {
      if (WALL_SNAPPED.has(it.fixture)) {
        // wall pieces ignore the grid and glue themselves to the nearest wall
        it.x = p.x - drag.offX;
        it.y = p.y - drag.offY;
        snapDoorToWall(layout, it);
      } else {
        // clamp so the item's bounding box stays on the floor (works for
        // rects and for lines with negative w/h)
        const nx = clamp(snap(p.x - drag.offX), -Math.min(it.w, 0), layout.grid.w - Math.max(it.w, 0));
        const ny = clamp(snap(p.y - drag.offY), -Math.min(it.h, 0), layout.grid.h - Math.max(it.h, 0));
        // when the target spot collides with another machine, try each
        // axis alone so the item slides along the neighbor's edge
        if (fits(layout, it, nx, ny, it.w, it.h)) {
          it.x = nx;
          it.y = ny;
        } else if (fits(layout, it, nx, it.y, it.w, it.h)) {
          it.x = nx;
        } else if (fits(layout, it, it.x, ny, it.w, it.h)) {
          it.y = ny;
        }
      }
    } else if (it.kind === 'line') {
      it.w = clamp(snap(p.x - it.x), -it.x, layout.grid.w - it.x);
      it.h = clamp(snap(p.y - it.y), -it.y, layout.grid.h - it.y);
    } else {
      const minSize = it.kind === 'fixture' ? 1 : 2; // mirrors etc. may be slim
      const nw = clamp(snap(p.x - it.x), minSize, layout.grid.w - it.x);
      const nh = clamp(snap(p.y - it.y), minSize, layout.grid.h - it.y);
      // growing into a neighboring machine is blocked per axis
      if (fits(layout, it, it.x, it.y, nw, nh)) {
        it.w = nw;
        it.h = nh;
      } else if (fits(layout, it, it.x, it.y, nw, it.h)) {
        it.w = nw;
      } else if (fits(layout, it, it.x, it.y, it.w, nh)) {
        it.h = nh;
      }
    }
    // sub-snap wiggles and fully blocked drags change nothing — don't
    // mark the drag as moved, or endDrag would record a no-op undo entry
    if (it.x === before.x && it.y === before.y && it.w === before.w && it.h === before.h) return;
    drag.moved = true;
    redraw();
  });

  const endDrag = (e) => {
    if (!drag) return;
    if (drag.pending) {
      // it never travelled: a tap on whatever was under it
      const { target, clientX, clientY } = drag.pending;
      drag = null;
      if (e?.type !== 'pointercancel') tapOn(target, { clientX, clientY, preventDefault() {} }, true);
      return;
    }
    const it = drag.item;
    if (it && drag.mode === 'resize' && it.kind === 'line' && Math.abs(it.w) < 1 && Math.abs(it.h) < 1) {
      // never leave an invisible zero-length wall behind — and grow it
      // back INTO the floor, not past its right edge
      it.w = it.x + 3 <= layout.grid.w ? 3 : -3;
    }
    if (drag.moved) {
      save();
      redraw();
    }
    drag = null;
  };
  svg.addEventListener('pointerup', endDrag);
  svg.addEventListener('pointercancel', endDrag);

  function addItem(kind, fixtureType = null) {
    const g = layout.grid;
    const off = ((layout.shapes.length + layout.machines.length) % 6); // cascade new items
    let item;
    if (kind === 'machine') {
      const num = nextNum(layout);
      const pos = freeSpot(layout, snap(g.w / 2 - 2 + off), snap(g.h / 2 - 1.5 + off), 4, 3);
      item = {
        id: uid(), num, label: `Machine ${num}`,
        x: pos.x, y: pos.y,
        w: 4, h: 3, settingsFields: [], muscles: [], docUrl: '',
      };
      layout.machines.push(item);
    } else if (kind === 'rect') {
      item = { id: uid(), kind: 'rect', label: '', x: snap(g.w / 2 - 6 + off), y: snap(g.h / 2 - 4 + off), w: 12, h: 8 };
      layout.shapes.push(item);
    } else if (kind === 'fixture') {
      const f = FIXTURES[fixtureType];
      const wx = snap(g.w / 2 - f.w / 2 + off);
      const wy = snap(g.h / 2 - f.h / 2 + off);
      // wall pieces snap to a wall anyway; solid furniture lands on a
      // free spot like machines do
      const pos = WALL_SNAPPED.has(fixtureType) ? { x: wx, y: wy } : freeSpot(layout, wx, wy, f.w, f.h);
      item = {
        id: uid(), kind: 'fixture', fixture: fixtureType,
        x: pos.x, y: pos.y,
        w: f.w, h: f.h,
      };
      if (WALL_SNAPPED.has(fixtureType)) snapDoorToWall(layout, item); // born on a wall
      layout.shapes.push(item);
    } else {
      // A wall is no solid item — it may cross anything — but born across
      // the machine just added (both start mid-floor) it reads as a strike
      // through it. So it looks for the nearest clear strip, one unit of
      // air on either side, the way a machine looks for its free spot.
      const pos = freeSpot(layout, snap(g.w / 2 - 4 + off), snap(g.h / 2 + off) - 1, 8, 2);
      item = { id: uid(), kind: 'line', x: pos.x, y: pos.y + 1, w: 8, h: 0 };
      layout.shapes.push(item);
    }
    save();
    select(item.id);
    // you just created this on purpose, so it starts unlocked — otherwise
    // every new item would need a double tap before it could be placed.
    // Added from the page (the Machines card), it only opens its card.
    if (mapOpen) unlockedId = item.id;
    lastTap = null;
    renderProps();
    redraw();
  }

  root.querySelector('#add-room').addEventListener('click', () => addItem('rect'));
  root.querySelector('#add-wall').addEventListener('click', () => addItem('line'));
  root.querySelector('#add-machine').addEventListener('click', () => addItem('machine'));
  root.querySelectorAll('.add-fixture').forEach((btn) => {
    btn.addEventListener('click', () => addItem('fixture', btn.dataset.fixture));
  });
  // the menu folds away once it has done its job, so the plan moves up again
  root.querySelector('#add-menu').addEventListener('click', (e) => {
    if (e.target.closest?.('.btn')) {
      addMenu.hidden = true;
      addOther.setAttribute?.('aria-expanded', 'false');
    }
  });

  // --- the item bar: Move, the arrows and the size steps ---
  // A drag on a phone is coarse: a grid unit is ~5 px on a 320 px screen.
  // The arrows move the unlocked item by exactly one unit per tap and the
  // size steps grow or shrink it by one — all 44 px buttons, independent of
  // how small the item is drawn. Same rules as a drag: the floor's edge
  // stops it, and a solid item never lands on another one (an arrow hops
  // OVER a neighbour to the next free spot instead of sticking to it,
  // which a one-unit step otherwise could never get past).
  const unlockedItem = () => (unlockedId && unlockedId !== OUTLINE_ID && unlockedId === selectedId
    ? findItem(layout, unlockedId) : null);

  const nudge = (dx, dy) => {
    if (selectedId === OUTLINE_ID) {
      if (unlockedId !== OUTLINE_ID || selectedVertex === null) return;
      const v = layout.outline[selectedVertex];
      layout.outline[selectedVertex] = {
        x: clamp(v.x + dx * SNAP, 0, layout.grid.w), y: clamp(v.y + dy * SNAP, 0, layout.grid.h),
      };
    } else {
      const it = unlockedItem();
      if (!it) return;
      if (WALL_SNAPPED.has(it.fixture)) {
        // along its wall it moves; across, it glues itself back on
        it.x += dx * SNAP;
        it.y += dy * SNAP;
        snapDoorToWall(layout, it);
      } else {
        const minX = -Math.min(it.w, 0);
        const maxX = layout.grid.w - Math.max(it.w, 0);
        const minY = -Math.min(it.h, 0);
        const maxY = layout.grid.h - Math.max(it.h, 0);
        let { x, y } = it;
        do {
          x += dx * SNAP;
          y += dy * SNAP;
          if (x < minX || x > maxX || y < minY || y > maxY) return; // the edge, nothing free before it
        } while (!fits(layout, it, x, y, it.w, it.h));
        it.x = x;
        it.y = y;
      }
    }
    save(); // a step that changed nothing writes nothing
    redraw();
  };

  const resize = (dw, dh) => {
    const it = unlockedItem();
    if (!it) return;
    if (it.kind === 'line') {
      // a wall grows along its own direction, from its start
      const alongX = Math.abs(it.w) >= Math.abs(it.h);
      const len = alongX ? it.w : it.h;
      const next = len + (Math.sign(len) || 1) * dw;
      if (Math.abs(next) < 1) return; // never an invisible wall
      if (alongX) it.w = clamp(next, -it.x, layout.grid.w - it.x);
      else it.h = clamp(next, -it.y, layout.grid.h - it.y);
    } else if (WALL_SNAPPED.has(it.fixture)) {
      // wider or narrower around its own middle, still on its wall
      const w = Math.max(1, it.w + dw);
      it.x += (it.w - w) / 2;
      it.w = w;
      snapDoorToWall(layout, it);
    } else {
      const minSize = it.kind === 'fixture' ? 1 : 2; // as the corner handle
      const w = clamp(it.w + dw, minSize, layout.grid.w - it.x);
      const h = clamp(it.h + dh, minSize, layout.grid.h - it.y);
      if (!fits(layout, it, it.x, it.y, w, h)) return;
      it.w = w;
      it.h = h;
    }
    save();
    redraw();
  };

  // A wall turns a quarter clockwise around its start: right → down → left
  // → up. Its corner handle used to be the only way to change direction,
  // and a short wall on a phone has none (map.js, HANDLE_MIN_ITEM_PX). A
  // turn that would end off the floor is refused rather than shortened —
  // four turns always bring back the wall it started as.
  const turn = () => {
    const it = unlockedItem();
    if (it?.kind !== 'line') return;
    const w = -it.h;
    const h = it.w;
    const ex = it.x + w;
    const ey = it.y + h;
    if (ex < 0 || ex > layout.grid.w || ey < 0 || ey > layout.grid.h) return;
    it.w = w || 0; // never -0 in the stored layout
    it.h = h || 0;
    save();
    redraw();
  };

  // Lock and unlock from the bar — the same state the double tap toggles.
  const toggleMove = () => {
    if (!selectedId) return;
    unlockedId = unlockedId === selectedId ? null : selectedId;
    lastTap = null;
    // arranging is a real editing gesture too: the "find #N" pulse dims
    // every other machine, exactly the ones to steer around
    findHighlightId = null;
    redraw();
    renderProps();
  };

  const itemName = (item) => {
    if (!item.kind) return `#${item.num}${item.label ? ` ${item.label}` : ''}`;
    if (item.kind === 'rect') return item.label ? `Zone · ${item.label}` : 'Zone';
    if (item.kind === 'line') return 'Wall';
    return FIXTURES[item.fixture]?.label ?? 'Element';
  };
  const arrowsHtml = `
    <div class="dpad" role="group" aria-label="Move one step">
      <button type="button" class="btn dp-up" data-dx="0" data-dy="-1" aria-label="Move up">↑</button>
      <button type="button" class="btn dp-left" data-dx="-1" data-dy="0" aria-label="Move left">←</button>
      <button type="button" class="btn dp-right" data-dx="1" data-dy="0" aria-label="Move right">→</button>
      <button type="button" class="btn dp-down" data-dx="0" data-dy="1" aria-label="Move down">↓</button>
    </div>`;
  const sizeRow = (label, what, dw, dh) => `
    <span>${label}</span>
    <button type="button" class="btn" data-dw="${-dw}" data-dh="${-dh}" aria-label="Decrease ${what}">−</button>
    <button type="button" class="btn" data-dw="${dw}" data-dh="${dh}" aria-label="Increase ${what}">+</button>`;

  function renderItemBar() {
    if (!mapOpen) {
      itemBar.innerHTML = '';
      return;
    }
    const outline = selectedId === OUTLINE_ID;
    const item = outline ? null : selectedId && findItem(layout, selectedId);
    if (!outline && !item) {
      itemBar.innerHTML = `<p class="muted item-hint">Tap an item on the plan to select it —
        or find a machine by its number below.</p>`;
      return;
    }
    const unlocked = unlockedId === selectedId;
    let tools = '';
    if (unlocked && outline) {
      tools = selectedVertex === null
        ? '<p class="muted">Drag a white corner to reshape the floor, or tap one to move it with the arrows. A hollow dot between two corners adds one.</p>'
        : `<div class="nudge">${arrowsHtml}</div>`;
    } else if (unlocked) {
      const sizes = item.kind === 'line' ? `${sizeRow('Length', 'length', 1, 0)}
          <button type="button" class="btn sizer-wide" data-turn="1"
            aria-label="Turn the wall a quarter clockwise">↻ Turn</button>`
        : WALL_SNAPPED.has(item.fixture) ? sizeRow('Width', 'width', 1, 0)
          : sizeRow('Width', 'width', 1, 0) + sizeRow('Height', 'height', 0, 1);
      tools = `<div class="nudge">${arrowsHtml}<div class="sizer">${sizes}</div></div>
        <p class="muted">Or drag anywhere on the plan to move it${WALL_SNAPPED.has(item.fixture)
    ? ' along its wall' : ''}.</p>`;
    }
    itemBar.innerHTML = `
      <div class="item-head">
        <span class="item-name">${esc(outline ? 'Floor outline' : itemName(item))}</span>
        <button type="button" id="item-move" class="chip${unlocked ? ' sel' : ''}"
          aria-pressed="${unlocked}">${unlocked ? '🔓 Moving' : '🔒 Move'}</button>
      </div>
      ${tools}`;
  }

  // ONE delegated listener on the persistent bar: its contents are
  // replaced on every selection or lock change
  itemBar.addEventListener('click', (e) => {
    const btn = e.target.closest?.('button');
    if (!btn) return;
    if (btn.id === 'item-move') toggleMove();
    else if (btn.dataset.dx !== undefined) nudge(Number(btn.dataset.dx), Number(btn.dataset.dy));
    else if (btn.dataset.dw !== undefined) resize(Number(btn.dataset.dw), Number(btn.dataset.dh));
    else if (btn.dataset.turn !== undefined) turn();
  });

  // "find a machine by number" — mirrors the Train picker's number lookup.
  // No enterkeyhint on the field: a type=number keypad has no return key on
  // iOS, so the hint would be a promise the keyboard can't keep — the Go
  // button beside it is the way in.
  const findInput = root.querySelector('#find-num');
  const findErr = root.querySelector('#find-err');
  const findGo = () => {
    // fieldValue: the field is armed for overwrite while focused (empty,
    // its number in the placeholder), and on iOS a tap on Find does not
    // reliably blur it first
    const n = Math.round(parseFloat(fieldValue(findInput)));
    if (!n || n < 1) return;
    const machine = findMachineByNum(layout, n);
    if (!machine) {
      findErr.textContent = `No machine #${n}`;
      return;
    }
    findErr.textContent = '';
    findHighlightId = machine.id;
    select(machine.id);
    redraw();
  };
  root.querySelector('#find-go').addEventListener('click', findGo);
  findInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') findGo(); });

  // The library manifest, fetched once per open: the Layout card re-renders
  // itself (brand chips, list edits) and brings the browser back each time,
  // which must not cost a network round-trip — and a "Loading…" flash —
  // per chip tap. "Load template…" asks again (tplManifest = null).
  let tplManifest = null; // Promise of the template list
  const templateList = () => (tplManifest ??= fetch('templates/index.json', { cache: 'no-store' })
    .then((r) => r.json())
    .then((idx) => idx.templates || [])
    .catch(() => [])); // no manifest reachable — file import below still works

  async function openTemplateBrowser(panel) {
    // Wired ONCE per panel node, delegated: "Load template…" tapped again
    // while open re-fills the same panel, and a second click listener there
    // would arm AND confirm a template in one tap — the two-tap guard gone.
    if (!panel.dataset.wired) {
      panel.dataset.wired = '1';
      wireTemplatePanel(panel);
    }
    panel.innerHTML = '<p class="muted">Loading library…</p>';
    const list = await templateList();

    const blank = !(layout.machines.length || layout.shapes?.length);
    panel.innerHTML = `
      ${list.length ? '<p class="muted tpl-head">Ready-made gyms — tap one to load it:</p>' : ''}
      ${list.map((t) => {
        const where = [t.city, t.country].filter(Boolean).join(', ');
        return `<button class="btn tpl-load" data-file="${esc(t.file)}"
          data-label="${esc(t.name)}${where ? ` — ${esc(where)}` : ''}">
          ${esc(t.name)}${where ? `<span class="sub">${esc(where)}</span>` : ''}</button>`;
      }).join('') || '<p class="muted">Library is empty.</p>'}
      <button class="btn" id="tpl-file-btn">From file…</button>
      <input type="file" hidden accept=".json,application/json" id="tpl-file-input">
      <p class="muted" id="tpl-msg">${blank ? 'Your workout history stays as it is.'
    : 'Loading a template replaces the current layout (workout history stays).'}</p>
      <p class="muted"><a class="linkish" target="_blank" rel="noopener"
        href="https://github.com/bmmmm/gymii/issues/new?template=01-gym-template.yml">Share
        your gym</a> — send in your floor plan and it becomes part of this library.</p>`;
  }

  // Delegated, so the panel's contents can be replaced at will: every node
  // is looked up at event time, never captured from one fill.
  function wireTemplatePanel(panel) {
    const say = (text) => {
      const msg = panel.querySelector('#tpl-msg');
      if (msg) msg.textContent = text;
    };
    const apply = (data) => {
      importData(data);
      renderGym(root);
      // the Templates card is the page's last: show what was loaded, from
      // the top, not the foot of the new gym
      root.scrollTo?.(0, 0);
    };
    // nothing to replace, nothing to guard: on a fresh gym the second tap
    // was a hurdle with a warning about a layout that did not exist
    const nothingToLose = () => !(layout.machines.length || layout.shapes?.length);
    panel.addEventListener('click', async (e) => {
      if (e.target.closest('#tpl-file-btn')) {
        panel.querySelector('#tpl-file-input').click();
        return;
      }
      const btn = e.target.closest('.tpl-load');
      if (!btn) return;
      if (!nothingToLose()
        && !twoTapConfirm(btn, 'Tap again to replace current layout', btn.dataset.label)) return;
      try {
        apply(await fetch(btn.dataset.file, { cache: 'no-store' }).then((r) => r.json()));
      } catch (err) {
        say(`Load failed: ${err.message}`);
      }
    });
    panel.addEventListener('change', async (e) => {
      if (e.target.id !== 'tpl-file-input') return;
      const file = e.target.files[0];
      if (!file) return;
      try {
        apply(JSON.parse(await file.text()));
      } catch (err) {
        say(`Import failed: ${err.message}`);
      }
    });
  }

  const wireLayerRow = (item) => {
    props.querySelector('#item-layer').addEventListener('click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      const z = parseInt(chip.dataset.z, 10);
      if (z) item.z = z;
      else delete item.z; // absent = Normal, so exports stay clean
      save();
      redraw();
      renderProps();
    });
  };

  const wireColorRow = (sel, item) => {
    props.querySelector(sel).addEventListener('click', (e) => {
      const sw = e.target.closest('.swatch');
      if (!sw) return;
      if (sw.dataset.color) item.color = sw.dataset.color;
      else delete item.color;
      save();
      redraw();
      renderProps();
    });
  };

  // --- the list editor: every machine as one row of dropdowns ---
  // The map is where a machine gets PLACED; this is where sixteen of them
  // get their type, brand and muscles fixed in one pass without a tap on
  // the plan per machine. Same fields, same invariants (absent flags,
  // brand only when it differs from the gym's), same save().

  // A machine's number from its field, the card's or a list row's: a number
  // is a machine's identity in plans and on the map, so a taken one is
  // refused and the field shows the old one again.
  const changeNum = (m, field) => {
    let n = Math.max(1, Math.round(parseFloat(field.value) || 1));
    // A ± STEP walks on to the next free number: in a gym numbered 1–17
    // every single step lands on a neighbour's number, and the stepper did
    // nothing but refuse. A TYPED number is meant exactly, so that one is
    // still refused when taken. Downwards there may be nothing free.
    const dir = stepDir;
    stepDir = 0;
    while (dir && n >= 1 && numTaken(n, m)) n += dir;
    if (n < 1) n = m.num; // nothing free below: stay, silently — its own number is never "taken"
    if (numTaken(n, m)) {
      field.value = m.num;
      numMsg = takenMsg(n, m);
      renderProps();
      return;
    }
    m.num = n;
    field.value = m.num;
    save();
    redraw();
    if (numMsgShown) renderProps();
  };
  // Every brand in use anywhere in this gym plus the pick list — the eighth
  // Panatta must be a pick, not a typing exercise. The gym's own brand is
  // what "no own brand" means, so it is no option.
  const brandChoices = (gymBrand) => [...new Set([...MACHINE_BRANDS, ...layout.machines.map((m) => m.brand)])]
    .filter((b) => b && b !== gymBrand);

  function machineListHtml() {
    if (!layout.machines.length) return '<p class="muted">No machines yet — tap + Machine above.</p>';
    const gymBrand = layout.meta?.brand || '';
    const brands = brandChoices(gymBrand); // like the machine card
    const rows = [...layout.machines].sort((a, b) => a.num - b.num).map((m) => {
      // one row in a fixed order, tap to cycle
      const muscles = rowMuscles(m);
      const own = ownBrand(layout, m);
      const other = otherText.get(m.id);
      const groups = MUSCLE_REGIONS
        .map((r) => ({ label: r.label, muscles: r.muscles.filter((mu) => !muscles.includes(mu)) }))
        .filter((r) => r.muscles.length); // a region fully assigned is no header
      return `<div class="mrow" data-id="${esc(m.id)}">
        <div class="mrow-head">
          <input class="mrow-num" type="number" inputmode="numeric" min="1" data-field="num"
            value="${esc(m.num)}" aria-label="Number">
          <span class="machine-icon" aria-hidden="true">${machineIcon(m)}</span>
          <input id="ml-label-${esc(m.id)}" class="mrow-label" type="text" data-field="label"
            value="${esc(stagedText(m, 'label', m.label))}" aria-label="Label">
        </div>
        <div class="mrow-selects">
          <select data-field="type" aria-label="Type">
            ${TYPE_OPTIONS.map(([v, l]) => option(v, l, machineType(m) === v)).join('')}
          </select>
          <select data-field="brand" aria-label="Brand">
            ${option('', gymBrand ? `${gymBrand} (gym)` : 'No brand', !own && other === undefined)}
            ${brands.map((b) => option(b, b, own === b)).join('')}
            ${option('__other', 'Other…', other !== undefined)}
          </select>
        </div>
        <div class="row mrow-other"${other === undefined ? ' hidden' : ''}>
          <input id="ml-other-${esc(m.id)}" type="text" enterkeyhint="done" data-field="other"
            placeholder="Other brand…" aria-label="Other brand" value="${esc(other || '')}">
          <button type="button" class="btn btn-inline mrow-other-set">Set</button>
        </div>
        <input id="ml-model-${esc(m.id)}" class="mrow-model" type="text" data-field="model"
          value="${esc(stagedText(m, 'model', m.model || ''))}" placeholder="Model (optional)" aria-label="Model">
        <div class="mrow-muscles">
          ${muscles.map((mu) => `<button type="button" class="chip sm${muscleClass(m, mu)}" data-muscle="${esc(mu)}"
            aria-pressed="${musclePressed(m, mu)}" aria-label="${esc(mu)}">${esc(mu)}${
    (m.muscles || []).includes(mu) ? '' : ' ½ ✕'}</button>`).join('')}
          <select id="ml-muscle-${esc(m.id)}" data-field="muscle" aria-label="Add muscle">
            ${option('', '+ Muscle', true)}
            ${groups.map((r) => `<optgroup label="${esc(r.label)}">${
              r.muscles.map((mu) => option(mu, mu, false)).join('')
            }</optgroup>`).join('')}
          </select>
        </div>
      </div>`;
    }).join('');
    return `<div class="mlist" id="machine-list">${rows}</div>`;
  }

  // THE OVERVIEW: every machine as one tappable row — number, label, its
  // primary muscles — on the Machines card. A machine's card (grips,
  // exercises, settings: nothing the list editor has) was reachable only
  // by knowing its number for Find, or by hitting it on the plan.
  function machineOverviewHtml() {
    if (!layout.machines.length) return '';
    const all = [...layout.machines].sort((a, b) => a.num - b.num);
    // one row more than the fold would show is no reason for a fold
    const shown = allOpen || all.length <= OVERVIEW_ROWS + 1 ? all : all.slice(0, OVERVIEW_ROWS);
    return `<div class="mach-list" id="machine-overview">
      ${shown.map((m) => `<button type="button" class="mach-row" data-id="${esc(m.id)}">
        <span class="mach-num">${esc(m.num)}</span>
        <span class="mach-text"><span class="mach-label">${esc(m.label)}</span>${m.muscles?.length
    ? `<span class="mach-sub">${esc(m.muscles.join(', '))}</span>` : ''}</span>
        <span class="mach-go" aria-hidden="true">›</span>
      </button>`).join('')}
      ${shown.length < all.length
    ? `<button type="button" id="overview-all" class="btn">Show all ${all.length} machines</button>` : ''}
    </div>`;
  }

  // One delegated listener per event on the list, not one per control —
  // the rows are re-rendered whole whenever a muscle changes.
  function wireMachineList() {
    const list = props.querySelector('#machine-list');
    if (!list) return;
    const rowMachine = (target) => {
      const row = target.closest('.mrow');
      return row ? layout.machines.find((m) => m.id === row.dataset.id) : null;
    };
    // typing is staged like the card's text fields: a re-render from
    // another row must not eat a half-typed label
    list.addEventListener('input', (e) => {
      const m = rowMachine(e.target);
      if (!m) return;
      const { field } = e.target.dataset;
      if (field === 'label' || field === 'model') stageText(m, field, e.target.value);
      if (field === 'other') otherText.set(m.id, e.target.value);
    });
    list.addEventListener('change', (e) => {
      const m = rowMachine(e.target);
      if (!m) return;
      const v = e.target.value;
      switch (e.target.dataset.field) {
        case 'num':
          changeNum(m, e.target);
          return;
        case 'label':
          e.target.value = commitText(m, 'label', v);
          save();
          redraw();
          return;
        case 'model': // absent, never empty — the card's rule (MACHINE_TEXT)
          e.target.value = commitText(m, 'model', v);
          save();
          return;
        case 'type':
          setType(m, v);
          save();
          return;
        case 'brand': {
          const other = e.target.closest('.mrow').querySelector('.mrow-other');
          if (v === '__other') {
            // reveal the text row of THIS row and hand it the keyboard —
            // no re-render, the select must keep showing "Other…"
            otherText.set(m.id, otherText.get(m.id) ?? '');
            other.hidden = false;
            other.querySelector('input')?.focus?.();
            return;
          }
          otherText.delete(m.id);
          other.hidden = true;
          if (v) m.brand = v;
          else delete m.brand; // the gym's brand — absent, never a copy
          save();
          return;
        }
        case 'muscle': {
          if (!v) return;
          const focused = hadFocus(e.target);
          m.muscles = [...(m.muscles || []), v];
          // added as primary: it is no secondary any more
          if (m.secondaryMuscles) m.secondaryMuscles = m.secondaryMuscles.filter((x) => x !== v);
          if (!m.secondaryMuscles?.length) delete m.secondaryMuscles;
          save();
          renderProps();
          // the chip row above the select grew — keep the select under the
          // thumb, and its focus on it (the row was re-rendered)
          keepInView(props, `#ml-muscle-${cssId(m.id)}`, { focus: focused });
          return;
        }
        default:
      }
    });
    const setOther = (target) => {
      const m = rowMachine(target);
      const input = target.closest('.mrow-other')?.querySelector('input');
      const v = input?.value.trim();
      if (!m || !v) return;
      const gymBrand = layout.meta?.brand || '';
      const b = matchBrand(v, [gymBrand, ...layout.machines.map((x) => x.brand)]);
      if (b === gymBrand) delete m.brand;
      else m.brand = b;
      otherText.delete(m.id);
      save();
      renderProps();
    };
    list.addEventListener('click', (e) => {
      const chip = e.target.closest('.chip[data-muscle]');
      if (chip) {
        const m = rowMachine(chip);
        if (!m) return;
        const mu = chip.dataset.muscle;
        const rowOrder = () => rowMuscles(m);
        const focused = hadFocus(chip);
        const was = rowOrder().indexOf(mu);
        cycleMuscle(m, mu); // primary → secondary → gone
        const now = rowOrder().indexOf(mu);
        save();
        renderProps();
        // a focused chip keeps the focus on its muscle while it is still on
        // the row (now secondary), else hands it to the chip that moved into
        // its place, else to the select of the same row — never to <body>
        const next = focused ? props.querySelector(`.mrow[data-id="${cssId(m.id)}"]`)
          ?.querySelectorAll('.chip[data-muscle]')[now === -1 ? was : now] : null;
        keepInView(props, `#ml-muscle-${cssId(m.id)}`, { focus: focused && !next });
        next?.focus?.({ preventScroll: true });
        return;
      }
      if (e.target.closest('.mrow-other-set')) setOther(e.target);
    });
    list.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.closest('.mrow-other')) setOther(e.target);
    });
  }

  function bindFloorSize() {
    // The floor shrinks only down to what is on it (itemsExtent): past
    // that a machine would sit off the floor, drawn where no tap reaches.
    // The field stops there and says why, without a re-render.
    const floorMsg = props.querySelector('#floor-msg');
    const onFloor = (inputId, key) => {
      props.querySelector(inputId).addEventListener('change', (e) => {
        const want = clamp(Math.round(parseFloat(e.target.value) || 20), 20, 200);
        // never past the size it has: an item already off the floor refuses
        // the shrink, it must not turn a "−" into a larger floor
        const min = Math.min(clamp(itemsExtent(layout)[key], 20, 200),
          Math.max(layout.grid[key], 20));
        const v = Math.max(want, min);
        floorMsg.hidden = v === want;
        floorMsg.textContent = v === want ? ''
          : `The plan's items reach to ${min} — move them in first to make the floor ${
            key === 'w' ? 'narrower' : 'shorter'}.`;
        e.target.value = v;
        if (layout.grid[key] === v) return; // refused down to where it was: nothing to save
        layout.grid[key] = v;
        layout.outline.forEach((p) => { // keep the outline on the shrunk floor
          p.x = Math.min(p.x, layout.grid.w);
          p.y = Math.min(p.y, layout.grid.h);
        });
        save();
        redraw();
      });
    };
    onFloor('#floor-w', 'w');
    onFloor('#floor-h', 'h');
  }

  // A label nobody chose — "Machine 7", what addItem gives — selects itself
  // on focus, so the first key replaces it: on a phone it otherwise takes
  // nine backspaces before the name can be typed. A label somebody typed
  // is left alone (the caret goes where the tap was). One delegated
  // listener for the card's field and the list's rows.
  props.addEventListener('focusin', (e) => {
    const el = e.target;
    if (el?.id !== 'm-label' && el?.dataset?.field !== 'label') return;
    if (/^Machine \d+$/.test(el.value)) el.select?.();
  });

  // Every props re-render replaces the whole card, and a chip tap is a
  // re-render — so the text field you were typing in would lose the caret
  // and the keyboard mid-word. preserveFocus puts both back (the fields
  // stage their value on `input`, so nothing typed is lost either).
  function renderProps() {
    cardRefreshDue = false;
    previewSvg = null; // the card that held it is about to be replaced
    preserveFocus(props, renderPropsCard);
    renderItemBar();
    // in the editor, a selected item's tools and card follow the bar
    findRow.hidden = mapOpen && !!selectedId;
  }

  function renderPropsCard() {
    const refused = numMsg;
    numMsg = '';
    numMsgShown = !!refused;
    const refusedHtml = refused ? `<p class="notice" role="status">${esc(refused)}</p>` : '';
    if (selectedId === OUTLINE_ID) {
      const canDelete = selectedVertex !== null && layout.outline.length > 3;
      props.innerHTML = `
        <section class="card">
          <h2>Floor outline</h2>
          <p class="muted">${layout.outline.length} corners. ${unlockedId === OUTLINE_ID
    ? '🔓 Unlocked — drag a white corner to reshape the floor, tap a hollow dot between two corners to add one. Turn off Move above to lock it again.'
    : '🔒 Locked so the floor cannot be reshaped by accident. Turn on Move above to unlock its corners.'}</p>
          <button id="del-vertex" class="btn btn-danger" ${canDelete ? '' : 'disabled'}>
            ${selectedVertex === null
              ? 'Tap a corner to delete it'
              : canDelete ? 'Delete selected corner' : 'A floor needs at least 3 corners'}
          </button>
          <button id="reset-outline" class="btn">Reset outline to full rectangle</button>
        </section>`;
      props.querySelector('#del-vertex').addEventListener('click', () => {
        if (selectedVertex === null || layout.outline.length <= 3) return;
        layout.outline.splice(selectedVertex, 1);
        selectedVertex = null;
        save();
        redraw();
        renderProps();
      });
      props.querySelector('#reset-outline').addEventListener('click', () => {
        layout.outline = defaultOutline(layout.grid);
        selectedVertex = null;
        save();
        redraw();
        renderProps();
      });
      return;
    }

    const item = selectedId ? findItem(layout, selectedId) : null;

    if (!item) {
      const gymBrand = layout.meta?.brand || '';
      // brands machines carry on their own — a template's per-machine
      // brands, or deliberate exceptions
      const own = new Map();
      layout.machines.forEach((m) => {
        const b = ownBrand(layout, m);
        if (b) own.set(b, (own.get(b) || 0) + 1);
      });
      const ownList = [...own].sort((a, b) => b[1] - a[1]);
      const gymBrandOptions = [...new Set([...MACHINE_BRANDS, gymBrand, ...own.keys()])].filter(Boolean);
      const ownText = ownList.map(([b, c]) => `${esc(b)} ×${c}`).join(', ');
      const brandHint = !gymBrand && ownList.length
        ? `${ownList[0][1]} of ${layout.machines.length} machines carry ${esc(ownList[0][0])} — tap
            it to make it the gym's brand; the others keep their own.`
        : gymBrand && ownList.length
          ? `Every machine is ${esc(gymBrand)} unless its own card says otherwise — ${ownText} do.`
          : gymBrand
            ? `Every machine is ${esc(gymBrand)} unless its own card says otherwise.`
            : 'Set once — every machine is that brand unless its own card says otherwise.';
      const emptyFloor = !(layout.machines.length || layout.shapes?.length);
      // In the editor, nothing selected: the floor itself. Everything else
      // about the gym lives on the page.
      if (mapOpen) {
        props.innerHTML = `
        <section class="card">
          <h2>Floor</h2>
          ${numberStepper('Floor width', 'floor-w', layout.grid.w, { step: 5, min: 20 })}
          ${numberStepper('Floor height', 'floor-h', layout.grid.h, { step: 5, min: 20 })}
          <p class="muted" id="floor-msg" role="status" hidden></p>
          <p class="muted">Everything on the plan starts 🔒 locked: a tap only
          selects an item and opens its card. Turn on Move (or double-tap the
          item) to move it — with the arrows, or by dragging anywhere on the
          plan. Tap the outer wall to reshape the floor outline.</p>
        </section>`;
        bindFloorSize();
        return;
      }
      // .cols: two columns in a desktop window, plain blocks on a phone
      props.innerHTML = `
        <div class="cols"><div class="col">
        <section class="card">
          <h2>Machines</h2>
          <button id="machines-add" class="btn btn-primary">+ Machine</button>
          <button id="edit-machines" class="btn">${listOpen
    ? 'Hide the list' : `Edit all machines (${layout.machines.length})`}</button>
          ${listOpen ? refusedHtml + machineListHtml() : machineOverviewHtml()}
        </section>
        <section class="card">
          <h2>Floor plan</h2>
          ${emptyFloor
    ? `<p class="muted">No floor plan yet — and gymii works without one. Drawn,
              it shows where each machine stands, finds a free one nearby and
              traces your walking paths.</p>`
    : `<div class="floor-preview"><svg id="floor-preview" xmlns="http://www.w3.org/2000/svg"
              role="img" aria-label="Floor plan — tap to edit it"></svg></div>`}
          <button id="map-open" class="btn">${emptyFloor ? 'Draw the floor plan' : 'Edit floor plan'}</button>
        </section>
        </div><div class="col">
        <!-- the brand below the plan: a set-once choice of ~16 chips, and
             above it the plan sat a whole screen down where nobody found it -->
        <section class="card" id="gym-brand-card">
          <h2>Brand</h2>
          <div class="field-block"><span>Tap to set, tap again to clear</span>
            <div class="chip-select" id="gym-brands">
              ${gymBrandOptions.map((b) => `<button type="button"
                class="chip${gymBrand === b ? ' sel' : ''}" data-value="${esc(b)}">${esc(b)}</button>`).join('')}
            </div>
            <div class="row">
              <input id="gym-brand-custom" type="text" enterkeyhint="done" placeholder="Other brand…">
              <button type="button" id="gym-brand-set" class="btn btn-inline">Set</button>
            </div>
            <p class="muted">${brandHint}</p>
          </div>
        </section>
        <section class="card">
          <h2>Location</h2>
          <label class="field"><span>Address</span><input id="gym-address" type="text"
            value="${esc(stagedText(GYM, 'address', layout.meta?.address || ''))}"></label>
          <label class="field"><span>Postcode</span><input id="gym-postcode" type="text"
            inputmode="numeric" autocomplete="postal-code"
            value="${esc(stagedText(GYM, 'postcode', layout.meta?.postcode || ''))}"></label>
          <label class="field"><span>City</span><input id="gym-city" type="text"
            value="${esc(stagedText(GYM, 'city', layout.meta?.city || ''))}"></label>
          <label class="field"><span>Country</span><input id="gym-country" type="text"
            value="${esc(stagedText(GYM, 'country', layout.meta?.country || ''))}"></label>
          <a id="gym-osm" class="linkish" target="_blank" rel="noopener"
            href="${esc(osmUrl(layout.meta))}" ${osmQuery(layout.meta) ? '' : 'hidden'}>Find
            this address on OpenStreetMap ↗</a>
          <p class="muted">Travels with the template so others can find this gym when you share it.</p>
        </section>
        <section class="card">
          <h2>Templates</h2>
          <!-- "Layout name", not "Gym name": Settings owns the gym's own name
               (the one you switch between) — this one travels with the
               exported template. Two different names, so they say so. -->
          <label class="field"><span>Layout name</span><input id="gym-name" type="text" value="${esc(stagedText(GYM, 'name', layout.name))}"></label>
          <button id="load-template" class="btn">Load template…</button>
          <button id="save-template" class="btn">Save as template</button>
          <div id="template-browser"></div>
        </section>
        </div></div>`;

      // The card is not re-rendered on a meta edit (that would fight the
      // keyboard), so the link has to be refreshed by hand. Typing is
      // staged like a machine's text fields (see `staged`): a brand chip
      // tapped mid-word re-renders this card, and iOS has not blurred the
      // field by then — the old value came back and the typed one was gone.
      const osmLink = props.querySelector('#gym-osm');
      const bindMeta = (sel, key) => {
        const el = props.querySelector(sel);
        el.addEventListener('input', () => stageText(GYM, key, el.value));
        el.addEventListener('change', () => {
          el.value = commitText(GYM, key, el.value);
          save();
          osmLink.href = osmUrl(layout.meta);
          osmLink.hidden = !osmQuery(layout.meta);
        });
      };
      bindMeta('#gym-address', 'address');
      bindMeta('#gym-postcode', 'postcode');
      bindMeta('#gym-city', 'city');
      bindMeta('#gym-country', 'country');

      // Gym brand: same chips as the machine card used to have, once.
      const applyGymBrand = (v) => {
        setGymBrand(layout, v);
        save();
        renderProps();
      };
      props.querySelector('#gym-brands').addEventListener('click', (e) => {
        const chip = e.target.closest('.chip');
        if (!chip) return;
        applyGymBrand(gymBrand === chip.dataset.value ? '' : chip.dataset.value);
      });
      const setGymBrandCustom = () => {
        const v = props.querySelector('#gym-brand-custom').value.trim();
        if (!v) return;
        applyGymBrand(matchBrand(v, [...own.keys()]));
        // the chip row above grew by one — keep the field where it was
        keepInView(props, '#gym-brand-custom');
      };
      props.querySelector('#gym-brand-set').addEventListener('click', setGymBrandCustom);
      props.querySelector('#gym-brand-custom').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') setGymBrandCustom();
      });
      props.querySelector('#edit-machines').addEventListener('click', () => {
        listOpen = !listOpen;
        renderProps();
      });
      if (listOpen) wireMachineList();

      props.querySelector('#save-template').addEventListener('click', () => {
        const slug = [layout.name, layout.meta?.city].filter(Boolean).join('-')
          .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'gym';
        download(`gymii-template-${slug}.json`, exportGymTemplate());
      });

      props.querySelector('#load-template').addEventListener('click', () => {
        tplOpen = true;
        tplManifest = null; // asked for: the library as it is now
        openTemplateBrowser(props.querySelector('#template-browser'));
      });
      if (tplOpen) openTemplateBrowser(props.querySelector('#template-browser'));
      const nameEl = props.querySelector('#gym-name');
      nameEl.addEventListener('input', () => stageText(GYM, 'name', nameEl.value));
      nameEl.addEventListener('change', () => {
        nameEl.value = commitText(GYM, 'name', nameEl.value);
        save();
      });
      // the overview: a row opens its machine's card, where the overview began
      props.querySelector('#machine-overview')?.addEventListener('click', (e) => {
        if (e.target.closest?.('#overview-all')) {
          allOpen = true;
          renderProps();
          return;
        }
        const id = e.target.closest?.('.mach-row')?.dataset.id;
        if (!id || !layout.machines.some((m) => m.id === id)) return;
        select(id);
        root.scrollTo?.(0, 0);
      });
      props.querySelector('#machines-add').addEventListener('click', () => {
        addItem('machine');
        root.scrollTo?.(0, 0); // its card stands where the overview began
      });
      props.querySelector('#map-open').addEventListener('click', () => setMapOpen(true));
      // A tap on the preview opens the PLAN, with the machine it hit
      // selected (its tools and card under it). It used to swap the page
      // for that machine's card: the plan the thumb had just tapped
      // vanished and the view jumped to the top of something else.
      previewSvg = props.querySelector('#floor-preview');
      previewSvg?.addEventListener('click', (e) => {
        const id = e.target.closest?.('[data-id]')?.dataset.id;
        selectedId = id && layout.machines.some((m) => m.id === id) ? id : null;
        unlockedId = null;
        brandOpen = false;
        setMapOpen(true);
      });
      if (previewSvg) redraw();
      return;
    }

    if (!item.kind) { // machine
      const muscles = item.muscles || [];
      // one chip row per body region; muscles typed in elsewhere (an
      // imported template's own vocabulary) keep a row of their own
      const custom = [...new Set([...muscles, ...(item.secondaryMuscles || [])])]
        .filter((m) => !MUSCLE_GROUPS.includes(m));
      const muscleGroups = [...MUSCLE_REGIONS, ...(custom.length ? [{ label: 'Other', muscles: custom }] : [])];
      const settingsOptions = [...new Set([...COMMON_SETTINGS, ...item.settingsFields])];
      const gripOptions = [...new Set([...COMMON_GRIPS, ...(item.grips ?? [])])];
      const gymBrand = layout.meta?.brand || '';
      const own = ownBrand(layout, item); // '' when it follows the gym
      const brandOptions = brandChoices(gymBrand);
      const brandLine = own
        ? `<strong>${esc(own)}</strong> — this machine's own${gymBrand
          ? `; the gym's is ${esc(gymBrand)}` : ''}.`
        : gymBrand
          ? `<strong>${esc(gymBrand)}</strong> — the gym's brand.`
          : 'No brand — set the gym\'s on the Brand card, or this machine\'s own.';
      const chipRow = (options, selected) => options.map((o) =>
        `<button type="button" class="chip${selected.includes(o) ? ' sel' : ''}"
          data-value="${esc(o)}">${esc(o)}</button>`).join('');
      // muscles: three states — see cycleMuscle; ½ marks a secondary one
      const muscleChips = (options) => options.map((o) =>
        `<button type="button" class="chip${muscleClass(item, o)}" aria-pressed="${musclePressed(item, o)}"
          data-value="${esc(o)}">${esc(o)}${muscleClass(item, o) === ' secondary' ? ' ½' : ''}</button>`).join('');

      // On the page a machine's card stands in for the whole overview, so
      // it says the way back; in the editor the plan is right above it.
      props.innerHTML = `
        ${mapOpen ? '' : '<button type="button" id="props-back" class="back-row">‹ All of the gym</button>'}
        <section class="card">
          <h2>Machine <span class="machine-icon" aria-hidden="true">${machineIcon(item)}</span></h2>
          ${numberStepper('Number', 'm-num', item.num)}
          ${refusedHtml}
          <label class="field"><span>Label</span><input id="m-label" type="text"
            value="${esc(stagedText(item, 'label', item.label))}"></label>
          <div class="field-block"><span>Brand</span>
            <p class="brand-line">${brandLine}
              <button type="button" id="m-brand-other" class="linkish">${brandOpen
    ? 'Keep it' : 'Different brand?'}</button></p>
            ${brandOpen ? `
            <input id="m-brand-search" type="text" enterkeyhint="done" placeholder="Search or type a brand…">
            <div class="chip-select" id="m-brands">
              ${brandOptions.map((b) => `<button type="button"
                class="chip${own === b ? ' sel' : ''}" data-value="${esc(b)}">${esc(b)}</button>`).join('')}
            </div>
            <button type="button" id="m-brand-set" class="btn btn-inline" hidden>Set</button>` : ''}
            ${own ? `<button type="button" id="m-brand-clear" class="btn">${gymBrand
    ? `Use the gym's brand (${esc(gymBrand)})` : 'Clear the brand'}</button>` : ''}
          </div>
          <label class="field"><span>Model</span><input id="m-model" type="text"
            placeholder="e.g. Selection Pro Chest Press"
            value="${esc(stagedText(item, 'model', item.model || ''))}"></label>
          <div class="field-block"><span>Type</span>
            <div class="chip-select">
              <button type="button" id="m-cardio"
                class="chip${item.cardio ? ' sel' : ''}">Cardio — distance + time</button>
              <button type="button" id="m-bodyweight"
                class="chip${item.bodyweight ? ' sel' : ''}">Bodyweight — reps + extra weight</button>
              <button type="button" id="m-assisted"
                class="chip${item.assisted ? ' sel' : ''}">Assisted — reps + counterweight</button>
            </div>
          </div>
          ${item.cardio ? '' : `
          <label class="field"><span>Sets per visit</span>
            <input id="m-sets" type="number" inputmode="numeric" min="1"
              placeholder="(${esc(getSettings().defaultSets)})" value="${esc(item.targetSets ?? '')}"></label>
          <p class="muted" id="m-sets-pinned"${item.targetSets === undefined ? ' hidden' : ''}>Set for this
            machine. <button type="button" id="m-sets-default" class="linkish">Use the default
            (${esc(getSettings().defaultSets)})</button></p>
          ${item.exerciseSets ? `<p class="muted">Per exercise: ${Object.entries(item.exerciseSets)
    .map(([x, n]) => `${esc(x)} ${esc(n)}`).join(' · ')}</p>` : ''}`}
          <div class="field-block"><span>Color on the plan</span>
            <div id="m-color">${colorRow(item.color)}</div>
          </div>
          <div class="field-block"><span>Muscles — tap: primary, again: secondary (½), again: off</span>
            <div id="m-muscles">
              ${muscleGroups.map((g) => `<div class="chip-group">
                <span class="chip-group-label">${esc(g.label)}</span>
                <div class="chip-select">${muscleChips(g.muscles)}</div>
              </div>`).join('')}
            </div>
          </div>
          <div class="field-block"><span>Settings — the machine's adjustable parts</span>
            <div class="chip-select" id="m-fields">${chipRow(settingsOptions, item.settingsFields)}</div>
            <div class="row">
              <input id="m-field-custom" type="text" enterkeyhint="done" placeholder="Other setting…">
              <button type="button" id="m-field-add" class="btn btn-inline">Add</button>
            </div>
          </div>
          <div class="field-block"><span>Exercises — for free-weight or multi-exercise machines</span>
            <div class="chip-select" id="m-exercises">${chipRow(item.exercises ?? [], item.exercises ?? [])}</div>
            <div class="row">
              <input id="m-exercise-custom" type="text" enterkeyhint="done" placeholder="e.g. Biceps curls…">
              <button type="button" id="m-exercise-add" class="btn btn-inline">Add</button>
            </div>
          </div>
          <div class="field-block"><span>Grips — attachments or hand positions it takes</span>
            <div class="chip-select" id="m-grips">${chipRow(gripOptions, item.grips ?? [])}</div>
            <div class="row">
              <input id="m-grip-custom" type="text" enterkeyhint="done" placeholder="Other grip…">
              <button type="button" id="m-grip-add" class="btn btn-inline">Add</button>
            </div>
          </div>
          <label class="field"><span>Doc link</span><input id="m-doc" type="text" inputmode="url"
            placeholder="https://…" value="${esc(stagedText(item, 'docUrl', item.docUrl || ''))}"></label>
          ${mapOpen ? '' : '<button id="props-map" class="btn">🗺 Show on the floor plan</button>'}
          <!-- the card is three screens long and its way back was only at
               its top: the foot gets one too -->
          <button type="button" id="props-close" class="btn">${mapOpen
    ? 'Done with this machine' : 'Done — all of the gym'}</button>
          <button id="del-item" class="btn btn-danger">Delete machine</button>
        </section>`;

      if (!mapOpen) {
        props.querySelector('#props-back').addEventListener('click', () => select(null));
        props.querySelector('#props-map').addEventListener('click', () => {
          findHighlightId = item.id; // pulse it, so the eye finds it on the plan
          setMapOpen(true);
        });
      }
      props.querySelector('#props-close').addEventListener('click', () => {
        select(null);
        redraw(); // the editor's plan drops the selection outline
        root.scrollTo?.(0, 0);
      });
      props.querySelector('#m-num').addEventListener('change', (e) => changeNum(item, e.target));
      // "Sets per visit": a whole number from 1 up pins the machine's set
      // goal (store's `targetSets`); empty — or anything else — inherits the
      // app default again, so the key is deleted. Hidden for cardio (no goal
      // there, store's setGoalFor), hence optional. Per-exercise goals are
      // written on the log screen ("Keep N sets for #7 · Curl"), only read here.
      // An armed field restores its number on a blur without input, so
      // "empty" is out of reach by typing — "Use the default (3)" below the
      // field is the way back to inheriting. Both update in place, no
      // re-render: a `change` fires inside the NEXT tap's pointerdown, and a
      // card replaced right then would swallow that tap.
      const setsPinned = props.querySelector('#m-sets-pinned');
      const setsField = props.querySelector('#m-sets');
      const writeSets = (n, field = setsField) => {
        if (Number.isFinite(n) && n >= 1) item.targetSets = n;
        else delete item.targetSets;
        field.value = item.targetSets ?? '';
        setsPinned.hidden = item.targetSets === undefined;
        save();
      };
      setsField?.addEventListener('change', (e) => writeSets(Math.round(parseFloat(e.target.value)), e.target));
      props.querySelector('#m-sets-default')?.addEventListener('click', () => writeSets(NaN));
      // Text fields commit on `change` — which only fires on blur or Enter,
      // while a chip tap right next to them re-renders the card. Every
      // keystroke is staged (see `staged`), so the re-render prints back
      // what was typed instead of eating it; `change` commits it.
      const bindText = (sel, field) => {
        const el = props.querySelector(sel);
        el.addEventListener('input', () => stageText(item, field, el.value));
        el.addEventListener('change', () => {
          el.value = commitText(item, field, el.value);
          save();
        });
      };
      bindText('#m-label', 'label');
      bindText('#m-model', 'model');

      // Brand: the gym's unless this machine says otherwise. Typed text
      // lands on an existing spelling (matchBrand), and picking or typing
      // the gym's brand is the same as clearing — absent, never a copy.
      const setBrand = (text) => {
        const v = matchBrand(text, [gymBrand, ...brandOptions]);
        if (v && v !== gymBrand) item.brand = v;
        else delete item.brand;
        brandOpen = false;
        save();
        renderProps();
      };
      props.querySelector('#m-brand-other').addEventListener('click', () => {
        brandOpen = !brandOpen;
        renderProps();
        if (brandOpen) keepInView(props, '#m-brand-search', { focus: true });
      });
      props.querySelector('#m-brand-clear')?.addEventListener('click', () => setBrand(''));
      if (brandOpen) {
        const search = props.querySelector('#m-brand-search');
        const setBtn = props.querySelector('#m-brand-set');
        // filter the chips in place — a re-render per keystroke would fight
        // the keyboard; the Set button appears once the text matches no chip
        search.addEventListener('input', () => {
          const q = search.value.trim().toLowerCase();
          let exact = false;
          props.querySelectorAll('#m-brands .chip').forEach((c) => {
            const hit = c.dataset.value.toLowerCase();
            c.hidden = !hit.includes(q);
            if (hit === q) exact = true;
          });
          setBtn.hidden = !q || exact;
          setBtn.textContent = `Set "${search.value.trim()}"`;
        });
        search.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && search.value.trim()) setBrand(search.value);
        });
        setBtn.addEventListener('click', () => { if (search.value.trim()) setBrand(search.value); });
        props.querySelector('#m-brands').addEventListener('click', (e) => {
          const chip = e.target.closest('.chip');
          if (!chip) return;
          setBrand(own === chip.dataset.value ? '' : chip.dataset.value);
        });
      }

      // One chip per type flag; the selected one again means strength.
      TYPE_FLAGS.forEach((flag) => {
        props.querySelector(`#m-${flag}`).addEventListener('click', () => {
          setType(item, item[flag] ? null : flag);
          save();
          renderProps();
        });
      });

      wireColorRow('#m-color', item);

      const toggleIn = (arr, v) => (arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v]);
      props.querySelector('#m-muscles').addEventListener('click', (e) => {
        const chip = e.target.closest('.chip');
        if (!chip) return;
        cycleMuscle(item, chip.dataset.value);
        save();
        renderProps();
      });
      props.querySelector('#m-fields').addEventListener('click', (e) => {
        const chip = e.target.closest('.chip');
        if (!chip) return;
        item.settingsFields = toggleIn(item.settingsFields, chip.dataset.value);
        save();
        renderProps();
      });

      const addCustomField = () => {
        const input = props.querySelector('#m-field-custom');
        const v = input.value.trim();
        if (!v) return;
        if (!item.settingsFields.includes(v)) item.settingsFields.push(v);
        save();
        renderProps();
        // the chip row above grew by one — keep the field where it was
        keepInView(props, '#m-field-custom', { focus: true });
      };
      props.querySelector('#m-field-add').addEventListener('click', addCustomField);
      props.querySelector('#m-field-custom').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') addCustomField();
      });

      // Exercises: tap a chip to remove it, add via the text row. The field
      // is deleted when emptied so plain machines export without it.
      props.querySelector('#m-exercises').addEventListener('click', (e) => {
        const chip = e.target.closest('.chip');
        if (!chip) return;
        const next = (item.exercises ?? []).filter((x) => x !== chip.dataset.value);
        if (next.length) item.exercises = next;
        else delete item.exercises;
        // its set goal goes with it (store.js: exerciseSets is locker-style,
        // absent when empty)
        if (item.exerciseSets) {
          const goals = { ...item.exerciseSets };
          delete goals[chip.dataset.value];
          if (Object.keys(goals).length) item.exerciseSets = goals;
          else delete item.exerciseSets;
        }
        save();
        renderProps();
      });
      const addExercise = () => {
        const input = props.querySelector('#m-exercise-custom');
        const v = input.value.trim();
        if (!v) return;
        item.exercises = item.exercises ?? [];
        if (!item.exercises.includes(v)) item.exercises.push(v);
        save();
        renderProps();
        keepInView(props, '#m-exercise-custom', { focus: true });
      };
      props.querySelector('#m-exercise-add').addEventListener('click', addExercise);
      props.querySelector('#m-exercise-custom').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') addExercise();
      });

      // Grips toggle like the settings chips; the list is deleted when it
      // empties, like exercises. A typed grip loses its brackets — "[…]"
      // is how a plan line names the grip, so a name may not contain one.
      const setGrips = (list) => {
        if (list.length) item.grips = list;
        else delete item.grips;
        save();
        renderProps();
      };
      props.querySelector('#m-grips').addEventListener('click', (e) => {
        const chip = e.target.closest('.chip');
        if (!chip) return;
        setGrips(toggleIn(item.grips ?? [], chip.dataset.value));
      });
      const addGrip = () => {
        const input = props.querySelector('#m-grip-custom');
        const typed = input.value.replace(/[[\]]/g, '').replace(/\s+/g, ' ').trim();
        if (!typed) return;
        const list = item.grips ?? [];
        // "rope" is the Rope already listed or offered, not a second grip (train.js takeGrip)
        const v = [...list, ...COMMON_GRIPS].find((x) => x.toLowerCase() === typed.toLowerCase()) ?? typed;
        setGrips(list.includes(v) ? list : [...list, v]);
        keepInView(props, '#m-grip-custom', { focus: true });
      };
      props.querySelector('#m-grip-add').addEventListener('click', addGrip);
      props.querySelector('#m-grip-custom').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') addGrip();
      });

      bindText('#m-doc', 'docUrl');
    } else if (item.kind === 'rect') {
      const zoneOptions = [...ZONE_LABELS,
        ...(item.label && !ZONE_LABELS.includes(item.label) ? [item.label] : [])];
      props.innerHTML = `
        <section class="card">
          <h2>Zone</h2>
          <div class="field-block"><span>Label — tap to set, tap again to clear</span>
            <div class="chip-select" id="z-labels">
              ${zoneOptions.map((z) => `<button type="button"
                class="chip${item.label === z ? ' sel' : ''}" data-value="${esc(z)}">${esc(z)}</button>`).join('')}
            </div>
            <div class="row">
              <input id="z-custom" type="text" enterkeyhint="done" placeholder="Custom label…">
              <button type="button" id="z-set" class="btn btn-inline">Set</button>
            </div>
          </div>
          <div class="field-block"><span>Color on the plan</span>
            <div id="z-color">${colorRow(item.color)}</div>
          </div>
          ${layerRow(item)}
          <button id="del-item" class="btn btn-danger">Delete</button>
        </section>`;
      wireColorRow('#z-color', item);
      wireLayerRow(item);
      props.querySelector('#z-labels').addEventListener('click', (e) => {
        const chip = e.target.closest('.chip');
        if (!chip) return;
        item.label = item.label === chip.dataset.value ? '' : chip.dataset.value;
        save();
        redraw();
        renderProps();
      });
      const setCustom = () => {
        const v = props.querySelector('#z-custom').value.trim();
        if (!v) return;
        item.label = v;
        save();
        redraw();
        renderProps();
      };
      props.querySelector('#z-set').addEventListener('click', setCustom);
      props.querySelector('#z-custom').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') setCustom();
      });
    } else {
      const isDoor = item.fixture === 'door';
      const isEntrance = item.fixture === 'entrance';
      // doors/windows/entrances ride their own layer on the wall
      const stackable = !WALL_SNAPPED.has(item.fixture);
      props.innerHTML = `
        <section class="card">
          <h2>${item.kind === 'line' ? 'Wall' : (FIXTURES[item.fixture]?.label ?? 'Element')}</h2>
          ${isDoor ? `
            <button id="flip-swing" class="btn">Flip swing side (in/out)</button>
            <button id="flip-hinge" class="btn">Flip hinge side (left/right)</button>` : ''}
          ${isEntrance ? '<button id="flip-swing" class="btn">Flip direction (in/out)</button>' : ''}
          ${stackable ? layerRow(item) : ''}
          <button id="del-item" class="btn btn-danger">Delete</button>
        </section>`;
      if (stackable) wireLayerRow(item);
      if (isDoor || isEntrance) {
        props.querySelector('#flip-swing').addEventListener('click', () => {
          item.flipV = !item.flipV;
          save();
          redraw();
        });
      }
      if (isDoor) {
        props.querySelector('#flip-hinge').addEventListener('click', () => {
          item.flipH = !item.flipH;
          save();
          redraw();
        });
      }
    }

    // two-tap even though undo exists — fat fingers happen faster than
    // people notice the undo button
    const delBtn = props.querySelector('#del-item');
    delBtn.addEventListener('click', () => {
      if (!twoTapConfirm(delBtn, 'Tap again to delete', delBtn.textContent)) return;
      layout.machines = layout.machines.filter((m) => m.id !== item.id);
      layout.shapes = layout.shapes.filter((s) => s.id !== item.id);
      save();
      select(null);
      redraw();
      // The button sits at the foot of a long card, and what replaces the
      // card is short: the view was left on its lower end, the plan the
      // item just vanished from and the Undo that brings it back both out
      // of sight.
      root.scrollTo?.(0, 0);
    });
  }

  // Train may have handed a machine over via focusMachine() before switching
  // tabs — preselect it here and reuse the find-by-number pulse to point it
  // out, then clear the handoff so it doesn't stick on the next render.
  if (pendingFocus) {
    if (findItem(layout, pendingFocus)) {
      selectedId = pendingFocus;
      findHighlightId = pendingFocus;
    }
    pendingFocus = null;
  }

  redraw();
  renderProps();
}
