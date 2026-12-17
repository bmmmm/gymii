// Pure History analytics — no DOM, no localStorage, NO imports (like
// merge.js). Everything takes the workouts, the layout and `now` as
// arguments, so it tests without a clock or a browser, and every string it
// returns is RAW: the UI escapes.
//
// Time: only DIFFERENCES between stamps of the same kind are used (`at` to
// `at`, visit `in` to `out`), never `at − startedAt` — workouts whose date
// was edited before shiftWorkout existed moved `startedAt` alone, so that
// difference is garbage for them while `at`-to-`at` stays true. `at` is the
// END of a set and optional: older and typed-in sets carry none, and every
// reader here guards for it.
//
// Insight rules, thresholds and their sources are documented in
// docs/insights.md — change both together.

const DAY_MS = 86400000; // only to ROUND calendar-day differences, never to step

// Local midnight as a Date. A COPY of weekday.js's startOfDay — weekday.js
// holds THE definition; this module imports nothing, so test/stats.test.mjs
// pins the two equal across a DST day. Exported for that pin only: callers
// import weekday.js's.
export const startOfDay = (date) => {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
};

// Local midnight of the Monday of t's week. Days step via setDate(), never
// DAY_MS multiples, which drift an hour across DST transitions.
export const mondayOf = (t) => {
  const d = startOfDay(t);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d;
};

// Whole calendar days from t to now (0 = today). Rounding absorbs the DST hour.
const daysBetween = (t, now) => Math.round((startOfDay(now) - startOfDay(t)) / DAY_MS);

const finite = Number.isFinite;
const setVolume = (st) => st.reps * st.weight || 0;
const isRir = (v) => v === 0 || v === 1 || v === 2 || v === 3;
// Ascending by start. A list already in order (store keeps it so — the
// common case) comes back AS IS, so the series and goal helpers that
// insights() feeds its sorted list can call this again for free; nothing
// here mutates the result.
const byStart = (workouts) => (workouts.every((w, i) => !i || workouts[i - 1].startedAt <= w.startedAt)
  ? workouts : [...workouts].sort((a, b) => a.startedAt - b.startedAt));
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
// up to `d` decimals, trailing zeros dropped: 57.5, 60, 1.75
const num = (n, d = 1) => String(Math.round(n * 10 ** d) / 10 ** d);

// Linear-interpolation quantile over an ascending array (q = 0.5 is the
// median; history.js's path card reads it too).
export function quantile(sorted, q) {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

// machineId -> [[muscle, weight]], for RESISTANCE machines only: a
// treadmill tagged Calves is not a calf set. A primary muscle
// (`machine.muscles`) counts a set as 1, a secondary one
// (`machine.secondaryMuscles`) as ½ — the triceps on a chest press work,
// but not like on a pushdown. Resolved against the live layout, like
// store's usageByMuscle (entries don't snapshot muscles).
const resistanceMuscles = (layout) => new Map((layout?.machines ?? [])
  .filter((m) => !m.cardio && (m.muscles?.length || m.secondaryMuscles?.length))
  .map((m) => [m.id, [
    ...(m.muscles ?? []).map((mu) => [mu, 1]),
    ...(m.secondaryMuscles ?? []).filter((mu) => !(m.muscles ?? []).includes(mu)).map((mu) => [mu, 0.5]),
  ]]));

// `weeks` Monday starts, oldest first, ending with the week holding `now`,
// plus the exclusive end of that last week.
function weekRange(weeks, now) {
  const starts = [mondayOf(now)];
  while (starts.length < weeks) {
    const d = new Date(starts[0]);
    d.setDate(d.getDate() - 7);
    starts.unshift(d);
  }
  const end = new Date(starts[starts.length - 1]);
  end.setDate(end.getDate() + 7);
  return { starts, end };
}

function weekIndex(t, starts, end) {
  if (!finite(t) || t < starts[0].getTime() || t >= end.getTime()) return -1;
  let i = starts.length - 1;
  while (starts[i].getTime() > t) i--;
  return i;
}

// Per-week rollup, oldest first; a workout belongs to the week its
// startedAt falls in. `sets` counts every set (cardio included), `volume`
// is reps × weight (bodyweight: × ADDED weight) of the sets whose reps are
// known, `volumeOpen` the loaded sets without reps (volumeOf), `minutes` the workouts'
// own durations (absent finishedAt = unknown = 0), `strengthDays` the
// distinct days with at least one non-cardio set, `muscles` resistance sets
// per tagged muscle (empty without a layout).
export function weeklyBuckets(workouts, { weeks = 12, now = Date.now(), layout = null } = {}) {
  const { starts, end } = weekRange(weeks, now);
  const muscles = resistanceMuscles(layout);
  const buckets = starts.map((weekStart) => ({
    weekStart, workouts: 0, sets: 0, volume: 0, volumeOpen: 0, minutes: 0, cardioMinutes: 0,
    strengthDays: 0, muscles: new Map(),
  }));
  const days = buckets.map(() => new Set());
  workouts.forEach((w) => {
    const i = weekIndex(w.startedAt, starts, end);
    if (i === -1) return;
    const b = buckets[i];
    b.workouts += 1;
    if (finite(w.finishedAt) && w.finishedAt > w.startedAt) {
      b.minutes += (w.finishedAt - w.startedAt) / 60000;
    }
    w.entries.forEach((e) => {
      b.sets += e.sets.length;
      if (e.cardio) {
        e.sets.forEach((st) => { b.cardioMinutes += (st.seconds || 0) / 60; });
        return;
      }
      if (!e.sets.length) return;
      days[i].add(startOfDay(w.startedAt).getTime());
      const v = volumeOf([e]); // an assist is help, not load: no volume
      b.volume += v.volume;
      b.volumeOpen += v.open;
      muscles.get(e.machineId)?.forEach(([mu, weight]) => {
        b.muscles.set(mu, (b.muscles.get(mu) ?? 0) + e.sets.length * weight);
      });
    });
  });
  buckets.forEach((b, i) => { b.strengthDays = days[i].size; });
  return buckets;
}

// Estimated one-rep max (Epley), only where it is valid: a real load and
// 1–10 reps (beyond that it overestimates badly — see SOURCES.pmc11435939).
export function e1rm(weight, reps) {
  if (!(weight > 0) || !(reps >= 1 && reps <= 10)) return null;
  if (reps === 1) return weight;
  return Math.round(weight * (1 + reps / 30) * 10) / 10;
}

const kindOf = (e) => (e.cardio ? 'cardio' : e.bodyweight ? 'bodyweight' : e.assisted ? 'assisted' : 'strength');

// Volume (reps × weight) of some entries, and how much of it is OPEN: the
// loaded sets logged without reps (Minimal mode logs the weight alone).
// Their reps are unknown, never 0 and never guessed — so `volume` is a
// lower bound whenever `open` > 0, and every display says so ("≥ 640 kg")
// or, with nothing known at all, shows no volume instead of "0 kg". A
// bodyweight set without added weight carries no load: it is 0, not open.
// Cardio and assisted entries add nothing (an assist is help, not load).
export function volumeOf(entries) {
  let volume = 0;
  let open = 0;
  entries.forEach((e) => {
    const kind = kindOf(e);
    if (kind === 'cardio' || kind === 'assisted') return;
    e.sets.forEach((st) => {
      if (st.weight > 0 && !(st.reps > 0)) open += 1;
      else volume += setVolume(st);
    });
  });
  return { volume, open };
}

// The heaviest set, then the most reps; a tie goes to the LATER set (the
// more fatigued one — its rating is the honest one).
const topSet = (sets) => sets.reduce((a, st) => ((st.weight || 0) > (a.weight || 0)
  || ((st.weight || 0) === (a.weight || 0) && (st.reps || 0) >= (a.reps || 0)) ? st : a));
// Assisted (weight = the counterweight's HELP): the least assist, then the
// most reps; a tie goes to the later set, as above.
const topAssist = (sets) => sets.reduce((a, st) => ((st.weight || 0) < (a.weight || 0)
  || ((st.weight || 0) === (a.weight || 0) && (st.reps || 0) >= (a.reps || 0)) ? st : a));
// The longest distance, then the shorter time.
const topCardio = (sets) => sets.reduce((a, st) => ((st.distance || 0) > (a.distance || 0)
  || ((st.distance || 0) === (a.distance || 0) && (st.seconds || 0) < (a.seconds || 0)) ? st : a));

// A SERIES is one (machine, exercise, grip) triple: a rope and a V-bar on
// the same cable tower carry different loads, so their numbers never mix.
// A missing exercise or grip is null — old entries without a grip are the
// gripless series, and match it. seriesKey is the one string form (History
// keys its chips on it); sameSeries compares an entry with a selection.
export const seriesKey = (x) => JSON.stringify([x.machineId, x.exercise ?? null, x.grip ?? null]);
export const sameSeries = (e, sel) => e.machineId === sel.machineId
  && (e.exercise ?? null) === (sel.exercise ?? null) && (e.grip ?? null) === (sel.grip ?? null);

// [{w, e, kind}] ascending: the first entry with sets per workout matching
// (machineId, exercise, grip) — null matches entries without one — kept
// only when it has the NEWEST entry's kind (a machine's type can be toggled
// over time; history.js's chart plots the latest shape the same way).
function seriesEntries(workouts, machineId, exercise = null, grip = null) {
  const sel = { machineId, exercise, grip };
  const rel = byStart(workouts)
    .map((w) => ({
      w, e: w.entries.find((e) => sameSeries(e, sel) && e.sets.length),
    }))
    .filter((x) => x.e);
  if (!rel.length) return [];
  const kind = kindOf(rel[rel.length - 1].e);
  return rel.filter((x) => kindOf(x.e) === kind).map((x) => ({ ...x, kind }));
}

// --- walking distance on the floor (wall-aware, user decision 2026-10-13) ---
// A Dijkstra flood over the grid's whole-unit points, 8 neighbours. Blocked:
// a point outside the floor outline or on its rim (without an outline the
// grid's border is the rim — the outer wall is a wall), strictly inside a solid item (machines and free-standing fixtures) other
// than the machine the walk starts AT, on the seam where two solid
// items touch (flush machines are a barrier, not a corridor), and on an
// interior wall — except where a door or entrance stands in it (map.js
// draws the gap; snapDoorToWall puts the door's width along the wall). A
// step is blocked when it crosses a wall or its midpoint is blocked the
// same way. Returns the length in grid units, or null when no way exists.
// The floor is rasterised ONCE per geometry onto a half-unit grid (points
// and step midpoints alike), so a walk costs lookups, not item scans.
// The recommender and "Busy?" read it; the walking-path card keeps its
// straight legs (user decision). A grid the editor could never make
// (`walkableGrid`: not 1…400 units a side — only a file can carry one) has
// no floor to walk: every walk is null and "Busy?" falls back to centres.
const WALL_FIXTURES = new Set(['entrance', 'door', 'window']);
const inPolygon = (x, y, poly) => {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i];
    const b = poly[j];
    if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) c = !c;
  }
  return c;
};
// a point ON a wall is in the wall — or a step could pass through it
// node by node, touching it twice without ever "crossing" it
const onSegment = (p, a, b) => Math.abs((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)) < 1e-9
  && p.x >= Math.min(a.x, b.x) - 1e-9 && p.x <= Math.max(a.x, b.x) + 1e-9
  && p.y >= Math.min(a.y, b.y) - 1e-9 && p.y <= Math.max(a.y, b.y) + 1e-9;
// strict on both sides, with onSegment's tolerance: a step through a wall's
// END touches it (no crossing — a JOINT of two walls is `wallBetween`'s
// business), and a rounding rest of 1e-15 must not say otherwise — it did,
// and a machine at a wall's end was reached one way only. The product of
// two cross products scales with length⁴; on a grid of at most 400 units
// (walkableGrid) the rest stays near 1e-10 and a crossing missed would be
// within 1e-8 units of a wall's end.
const crosses = (p1, p2, p3, p4) => {
  const d = (a, b, c) => (c.x - a.x) * (b.y - a.y) - (b.x - a.x) * (c.y - a.y);
  return d(p3, p4, p1) * d(p3, p4, p2) < -1e-9 && d(p1, p2, p3) * d(p1, p2, p4) < -1e-9;
};
// The interior walls as segments, each cut open where a door or entrance
// stands on it (its centre within half a unit of the wall).
function wallSegments(layout) {
  const doors = (layout.shapes ?? []).filter((s) => s.kind === 'fixture'
    && (s.fixture === 'door' || s.fixture === 'entrance') && [s.x, s.y, s.w, s.h].every(finite));
  return (layout.shapes ?? []).filter((s) => s.kind === 'line' && [s.x, s.y, s.w, s.h].every(finite))
    .flatMap((w) => {
      const a = { x: w.x, y: w.y };
      const len = Math.hypot(w.w, w.h);
      if (!len) return [];
      const gaps = doors.flatMap((d) => {
        const cx = d.x + d.w / 2;
        const cy = d.y + d.h / 2;
        const t = ((cx - a.x) * w.w + (cy - a.y) * w.h) / (len * len);
        const off = Math.abs((cx - a.x) * w.h - (cy - a.y) * w.w) / len;
        return t >= 0 && t <= 1 && off <= 0.5 ? [[t - d.w / 2 / len, t + d.w / 2 / len]] : [];
      }).sort((p, q) => p[0] - q[0]);
      const at = (t) => ({ x: a.x + w.w * t, y: a.y + w.h * t });
      const parts = [];
      let from = 0;
      gaps.forEach(([g0, g1]) => {
        if (g0 > from) parts.push([at(from), at(g0)]);
        from = Math.max(from, g1);
      });
      if (from < 1) parts.push([at(from), at(1)]);
      return parts;
    });
}
// a grid a floor can be walked on: 1 to 400 units each way (a file can
// carry any number, and the raster's arrays grow with it)
export const walkableGrid = (layout) => [layout?.grid?.w, layout?.grid?.h]
  .every((v) => finite(v) && v >= 1 && v <= 400);
// The floor rasterised at half units: for every point (2x, 2y) the solids
// it lies strictly inside and on whose boundary it lies — at most two of
// each kept, which is all the blocking test needs.
function walkFloor(layout) {
  const W = Math.round(layout.grid?.w ?? 0);
  const H = Math.round(layout.grid?.h ?? 0);
  const outline = (layout.outline?.length ?? 0) >= 3 ? layout.outline : null;
  const solids = [...(layout.machines ?? []), ...(layout.shapes ?? [])
    .filter((s) => s.kind === 'fixture' && !WALL_FIXTURES.has(s.fixture))]
    .filter((it) => [it.x, it.y, it.w, it.h].every(finite));
  const walls = wallSegments(layout);
  // joints: a segment's end that another segment shares or runs through (a
  // room's corner, a partition in two strokes, a stub ending on a wall). A
  // step exactly through one touches each wall at its end only, so
  // `crosses` sees nothing; the flood's raster caught it on the half-unit
  // grid alone (a template's walls sit at tenths), the straight step's not
  // at all once it read walls exactly (review 2026-10-13). `wallBetween`
  // asks for them by name, for the flood's steps and the straight step.
  const joints = walls.flatMap(([a, b]) => [a, b])
    .filter((e, k, all) => walls.some(([a, b]) => !(a === e || b === e) && onSegment(e, a, b))
      && all.findIndex((o) => Math.abs(o.x - e.x) < 1e-9 && Math.abs(o.y - e.y) < 1e-9) === k);
  const CW = 2 * W + 1;
  const n = CW * (2 * H + 1);
  const inA = new Int32Array(n).fill(-1);
  const inB = new Int32Array(n).fill(-1);
  const edgeA = new Int32Array(n).fill(-1);
  const edgeB = new Int32Array(n).fill(-1);
  const edgeC = new Int32Array(n).fill(-1);
  const add = (arrs, i, v) => { const slot = arrs.find((arr) => arr[i] === -1); if (slot) slot[i] = v; };
  solids.forEach((it, k) => {
    const i0 = Math.max(0, Math.ceil(2 * it.x));
    const i1 = Math.min(2 * W, Math.floor(2 * (it.x + it.w)));
    const j0 = Math.max(0, Math.ceil(2 * it.y));
    const j1 = Math.min(2 * H, Math.floor(2 * (it.y + it.h)));
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const x = i / 2;
        const y = j / 2;
        const strict = x > it.x && x < it.x + it.w && y > it.y && y < it.y + it.h;
        add(strict ? [inA, inB] : [edgeA, edgeB, edgeC], j * CW + i, k);
      }
    }
  });
  // the floor's rim (the outline, else the grid's border) is a wall too: a
  // point on it is in it, or a row of machines flush against it would leave
  // a lane of zero width along the wall
  const ring = outline ?? [{ x: 0, y: 0 }, { x: W, y: 0 }, { x: W, y: H }, { x: 0, y: H }];
  const rim = ring.map((a, k) => [a, ring[(k + 1) % ring.length]]);
  const offFloor = new Uint8Array(n);
  const onWall = new Uint8Array(n); // the interior-wall part of offFloor alone
  for (let j = 0; j <= 2 * H; j++) {
    for (let i = 0; i <= 2 * W; i++) {
      const p = { x: i / 2, y: j / 2 };
      if (walls.some(([a, b]) => onSegment(p, a, b))) onWall[j * CW + i] = 1;
      if (onWall[j * CW + i] || (outline && !inPolygon(p.x + 1e-6, p.y + 1e-6, outline))
        || rim.some(([a, b]) => onSegment(p, a, b))) {
        offFloor[j * CW + i] = 1;
      }
    }
  }
  // fast paths: a point blocked for SOME walk (refined per walk — the
  // start machine is no obstacle), and the grid points within a step of a
  // wall (only their steps can cross one)
  const anyBlock = new Uint8Array(n);
  for (let c = 0; c < n; c++) {
    anyBlock[c] = offFloor[c] || inA[c] !== -1 || edgeB[c] !== -1 ? 1 : 0;
  }
  const nearWall = new Uint8Array((W + 1) * (H + 1));
  walls.forEach(([a, b]) => {
    for (let y = Math.max(0, Math.floor(Math.min(a.y, b.y)) - 1); y <= Math.min(H, Math.ceil(Math.max(a.y, b.y)) + 1); y++) {
      for (let x = Math.max(0, Math.floor(Math.min(a.x, b.x)) - 1); x <= Math.min(W, Math.ceil(Math.max(a.x, b.x)) + 1); x++) {
        nearWall[y * (W + 1) + x] = 1;
      }
    }
  });
  return { W, H, CW, solids, walls, joints, inA, inB, edgeA, edgeB, edgeC, offFloor, onWall, anyBlock, nearWall };
}
let floorMemo = { key: null, floor: null };
// how many floods ran — the tests pin one per log screen (a flood per stop
// would answer the same and cost the walk once per machine) — and how many
// grid points they settled (the tests pin the early stop with it)
let floods = 0;
let settledPoints = 0;
export const floodCount = () => floods;
export const floodSettled = () => settledPoints;
const floorKey = (layout) => JSON.stringify([layout.grid, layout.outline,
  (layout.shapes ?? []).map((s) => [s.kind, s.fixture, s.x, s.y, s.w, s.h]),
  (layout.machines ?? []).map((m) => [m.id, m.x, m.y, m.w, m.h])]);
function floorOf(layout) {
  const key = floorKey(layout);
  if (floorMemo.key !== key) floorMemo = { key, floor: walkFloor(layout) };
  return floorMemo.floor;
}

// One Dijkstra flood from `from` that answers for every target at once (a
// log screen asks for every open stop): a target is reached at the first
// free point on or next to its box — where you stand to use it — plus the
// straight step from there to its centre; several such points at the same
// flood distance take the shortest step, so a tie never falls to the heap's
// order. Stops as soon as every target is answered; an unreachable one
// leaves its null. → Map(id → length | null).
export function walksFrom(layout, from, targets) {
  const out = new Map(targets.map((t) => [t.id, null]));
  if (!walkableGrid(layout) || !from || ![from.x, from.y, from.w, from.h].every(finite)) return out;
  const { W, H, CW, solids, walls, joints, inA, inB, edgeA, edgeB, edgeC, offFloor, onWall, anyBlock, nearWall } = floorOf(layout);
  const wallBetween = (p1, p2) => walls.some(([a, b]) => crosses(p1, p2, a, b)) || joints.some((j) => onSegment(j, p1, p2));
  const own = solids.findIndex((it) => it.id === from.id);
  const other = (v) => v !== -1 && v !== own;
  // a half-grid point is blocked off the floor, strictly inside another
  // solid, or on the seam of two other solids (flush machines)
  const blocked = (i, j) => {
    const c = j * CW + i;
    if (!anyBlock[c]) return false;
    return offFloor[c] === 1 || other(inA[c]) || other(inB[c])
      || (other(edgeA[c]) + other(edgeB[c]) + other(edgeC[c])) >= 2;
  };
  const key = (x, y) => y * (W + 1) + x;
  // A ring point counts only if the straight step from it towards the
  // target's centre is clear up to a quarter unit into the target's box —
  // no wall crossed, nothing off the floor or inside another solid on the
  // way (read off the raster every half unit): a machine flush against a
  // wall or behind a mirror is not "reached" from the other side. Walls are
  // `wallBetween`'s (exact: `crosses`, plus the joints), not the raster's —
  // a half-unit sample that rounds onto a wall's end, or onto a corner the
  // step passes outside, is no wall. What lies
  // deeper is the machine itself — a wall drawn through it or a centre past
  // the outline blocks nothing (user decision 2026-10-13: a machine cut by a
  // wall stays reachable from its floor side, and one the editor pushed a
  // whole unit through a partition is reached from the other room too;
  // checking up to the centre would make both unreachable). A step that
  // leaves the grid ends its samples there (it never comes back), so a
  // file's machine of any size costs no more than the grid it lies on.
  const into = (p, c, lo, hi) => (p < lo ? (lo - p) / (c - p) : p > hi ? (hi - p) / (c - p) : 0);
  const clearStep = (px, py, t, cx, cy) => {
    const len = Math.hypot(cx - px, cy - py);
    const f = len ? Math.min(1, Math.max(into(px, cx, t.x, t.x + t.w), into(py, cy, t.y, t.y + t.h)) + 0.25 / len) : 0;
    const ex = px + (cx - px) * f;
    const ey = py + (cy - py) * f;
    if (wallBetween({ x: px, y: py }, { x: ex, y: ey })) return false;
    const tk = solids.findIndex((it) => it.id === t.id);
    const steps = Math.max(1, Math.ceil(len * f * 2));
    for (let s = 1; s < steps; s++) {
      const i = Math.round(2 * (px + ((ex - px) * s) / steps));
      const j = Math.round(2 * (py + ((ey - py) * s) / steps));
      if (i < 0 || j < 0 || i > 2 * W || j > 2 * H) break;
      const c = j * CW + i;
      if (!anyBlock[c]) continue;
      if (offFloor[c] === 1 && !onWall[c]) return false;
      if ([inA[c], inB[c]].some((v) => v !== -1 && v !== own && v !== tk)) return false;
    }
    return true;
  };
  // A box's ring: the points on or one step outside it whose straight step
  // towards its centre is clear, each with that step's length — where a
  // target is reached from, and where a start is left from when its centre
  // will not do (below)
  const ring = (t) => {
    const cx = t.x + t.w / 2;
    const cy = t.y + t.h / 2;
    const pts = [];
    for (let y = Math.max(0, Math.floor(t.y) - 1); y <= Math.min(H, Math.ceil(t.y + t.h) + 1); y++) {
      for (let x = Math.max(0, Math.floor(t.x) - 1); x <= Math.min(W, Math.ceil(t.x + t.w) + 1); x++) {
        const inside = x > t.x && x < t.x + t.w && y > t.y && y < t.y + t.h;
        const near = x >= t.x - 1 && x <= t.x + t.w + 1 && y >= t.y - 1 && y <= t.y + t.h + 1;
        if (!inside && near && clearStep(x, y, t, cx, cy)) pts.push([x, y, Math.hypot(cx - x, cy - y)]);
      }
    }
    return pts;
  };
  const goals = new Map();
  const open = new Set(); // ids, so a target listed twice is still answered once
  targets.forEach((t) => {
    if (![t.x, t.y, t.w, t.h].every(finite)) return;
    const pts = ring(t);
    pts.forEach(([x, y, rest]) => {
      const k = key(x, y);
      if (!goals.has(k)) goals.set(k, []);
      goals.get(k).push([t.id, rest]);
    });
    if (pts.length) open.add(t.id);
  });
  // The start: the machine's rounded centre — when that point is on the
  // floor for this walk with no wall between it and the true centre. A thin
  // machine flush against a partition rounds ONTO it (or past it) and walked
  // into the other room from there; a machine flush against the rim rounds
  // onto the rim, one in a corner of the outline past it. Then the walk
  // starts from every free point of its ring, each at its straight step
  // from the centre: a machine is left the way it is reached. A true centre
  // ON a wall is no good centre either. With a good centre the ring points
  // a wall separates from the true centre start too: a machine cut by a
  // partition is reached from both rooms, so it is left into both. Walks
  // from a machine no wall enters are unchanged; one a wall stub enters can
  // get shorter. What is left one-sided is structural: a walk LEAVES
  // through the start's own body (its edges and seam points are free for
  // it) but ARRIVES by a straight step, so a seam point with a flush
  // neighbour or a corner three machines share can be left and not reached
  // (measured in docs/architecture.md § stats.js).
  const fx = from.x + from.w / 2;
  const fy = from.y + from.h / 2;
  const sx = Math.round(fx);
  const sy = Math.round(fy);
  const free = (x, y) => x >= 0 && y >= 0 && x <= W && y <= H && !blocked(2 * x, 2 * y);
  const cut = (x, y) => wallBetween({ x, y }, { x: fx, y: fy });
  const centre = free(sx, sy) && !cut(sx, sy)
    && !walls.some(([a, b]) => onSegment({ x: fx, y: fy }, a, b));
  const seeds = ring(from).filter(([x, y]) => free(x, y) && (!centre || cut(x, y))).map(([x, y, d]) => [d, x, y]);
  if (centre) seeds.push([0, sx, sy]);
  if (!open.size || !seeds.length) return out;
  floods += 1;
  const answered = new Set();
  const g = new Float64Array((W + 1) * (H + 1)).fill(Infinity);
  seeds.forEach(([d, x, y]) => { g[key(x, y)] = d; });
  const done = new Uint8Array((W + 1) * (H + 1));
  const heap = []; // binary heap of [g, x, y]
  const push = (e) => {
    heap.push(e);
    for (let i = heap.length - 1; i > 0;) {
      const p = (i - 1) >> 1;
      if (heap[p][0] <= heap[i][0]) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      for (let i = 0; ;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  seeds.forEach(push);
  // A target's first ring point holds its answer until the flood moves past
  // that distance: another ring point at the same distance with a shorter
  // step wins (the heap pops equal distances in no meaningful order).
  const tied = new Map(); // id → [d, d + rest]
  const settle = (d) => tied.forEach(([d0, best], id) => {
    if (d - d0 <= 1e-9) return;
    out.set(id, best);
    answered.add(id);
    tied.delete(id);
  });
  while (heap.length && answered.size < open.size) {
    const [d, x, y] = pop();
    settle(d);
    const k = key(x, y);
    if (done[k]) continue;
    done[k] = 1;
    settledPoints += 1;
    (goals.get(k) ?? []).forEach(([id, rest]) => {
      if (answered.has(id)) return;
      const t = tied.get(id);
      if (!t) tied.set(id, [d, d + rest]);
      else t[1] = Math.min(t[1], d + rest);
    });
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const nx = x + dx;
        const ny = y + dy;
        if ((!dx && !dy) || nx < 0 || ny < 0 || nx > W || ny > H) continue;
        if (blocked(2 * nx, 2 * ny) || blocked(2 * x + dx, 2 * y + dy)) continue; // point, then the step's midpoint
        if (nearWall[k] && wallBetween({ x, y }, { x: nx, y: ny })) continue;
        const nk = key(nx, ny);
        if (done[nk]) continue;
        const ng = d + (dx && dy ? Math.SQRT2 : 1);
        if (ng < g[nk]) {
          g[nk] = ng;
          push([ng, nx, ny]);
        }
      }
    }
  }
  settle(Infinity); // the heap ran dry with a tie still open
  return out;
}

export const walkLength = (layout, from, to) => (to ? walksFrom(layout, from, [to]).get(to.id) : null);

// The next-machine recommender (user decisions 2026-10-13): among the open
// stops of a workout, the one worth walking to instead of the plan's
// "Next" — said only when it saves at least 30 % of the walk and is not
// usually busy at this hour (nor marked busy in this workout). Score = walk
// (grid units, walkLength) × 1.25 when it trains a muscle of the machine
// just left (recovery; primary or secondary on either side), plus half a
// unit per place in the plan (its order is a bonus, never overruled for a
// step). Only stops under the 30 % line compete, so a far one can never
// silence a near one. `candidates` [{machine, slot}] in plan order.
// → { machine, slot, ratio } (walk to it ÷ walk to Next) or null. It never
// replaces "Next".
// Walks are MEMOISED per floor geometry and pair: a log screen re-renders
// on every set, the floor changes only in the Gym.
let walkMemo = { key: null, walks: new Map() };
const pairKey = (from, to) => `${from.id}\u0000${to.id}`;
// the walks from `from` to all `targets`, one flood for the ones not known yet
export function walksCached(layout, from, targets) {
  const key = floorKey(layout);
  if (walkMemo.key !== key) walkMemo = { key, walks: new Map() };
  const missing = targets.filter((t) => !walkMemo.walks.has(pairKey(from, t)));
  if (missing.length) {
    const found = walksFrom(layout, from, missing);
    missing.forEach((t) => walkMemo.walks.set(pairKey(from, t), found.get(t.id)));
  }
  return new Map(targets.map((t) => [t.id, walkMemo.walks.get(pairKey(from, t))]));
}

const musclesOf = (m) => [...(m?.muscles ?? []), ...(m?.secondaryMuscles ?? [])];
export function closerStop({ layout, from, next, candidates = [], busyNow = new Set(), recentMuscles = musclesOf(from) }) {
  if (!from || !next || from.id === next.id) return null;
  const walks = walksCached(layout, from, [next, ...candidates.map((c) => c.machine)]);
  const toNext = walks.get(next.id);
  if (!toNext) return null;
  const recent = new Set(recentMuscles);
  let best = null;
  candidates.forEach(({ machine, slot }, i) => {
    if (machine.id === next.id || machine.id === from.id || busyNow.has(machine.id)) return;
    const d = walks.get(machine.id);
    if (d == null || d > 0.7 * toNext) return;
    const same = musclesOf(machine).some((mu) => recent.has(mu));
    const score = d * (same ? 1.25 : 1) + i * 0.5;
    if (!best || score < best.score) best = { machine, slot, d, score };
  });
  return best ? { machine: best.machine, slot: best.slot, ratio: best.d / toNext } : null;
}

// how much shorter, in words a glance can take: "half the walk"
export const walkSaving = (ratio) => (ratio <= 0.15 ? 'a fraction of the walk'
  : ratio <= 0.28 ? 'a quarter of the walk'
    : ratio <= 0.36 ? 'a third of the walk'
      : ratio <= 0.55 ? 'half the walk'
        : `${Math.round((1 - ratio) * 100)} % less walk`);

// One point per workout for a machine's progress chart. `volume` is
// reps × weight (cardio: total distance); `e1rm` the best valid estimate
// across the sets, strength only; `rir` the top set's rating when it has one;
// `repless: true` on a strength workout logged by weight alone (no set has
// reps — Minimal mode), absent otherwise.
export function machineSeries(workouts, machineId, exercise = null, grip = null) {
  return seriesEntries(workouts, machineId, exercise, grip).map(({ w, e, kind }) => {
    if (kind === 'cardio') {
      const top = topCardio(e.sets);
      return {
        t: w.startedAt, workoutId: w.id, kind,
        top: { distance: top.distance || 0, seconds: top.seconds || 0 },
        e1rm: null,
        volume: sum(e.sets.map((st) => st.distance || 0)),
        sets: e.sets.length,
      };
    }
    const top = (kind === 'assisted' ? topAssist : topSet)(e.sets);
    const est = kind === 'strength'
      ? e.sets.map((st) => e1rm(st.weight, st.reps)).filter((v) => v != null) : [];
    return {
      t: w.startedAt, workoutId: w.id, kind,
      top: { weight: top.weight || 0, reps: top.reps || 0 },
      e1rm: est.length ? Math.max(...est) : null,
      volume: kind === 'assisted' ? 0 : sum(e.sets.map(setVolume)),
      sets: e.sets.length,
      ...(isRir(top.rir) ? { rir: top.rir } : {}),
      ...(kind === 'strength' && e.sets.every((st) => !(st.reps > 0)) ? { repless: true } : {}),
    };
  });
}

// Resistance sets per muscle per week, oldest first; every muscle tagged on
// a resistance machine of the layout is present, zeros included, and each
// set counts once for EACH muscle its machine is tagged with (attribution,
// like store's usageByMuscle).
export function muscleWeekly(workouts, layout, { weeks = 12, now = Date.now() } = {}) {
  const out = new Map();
  [...new Set([...resistanceMuscles(layout).values()].flat().map(([mu]) => mu))]
    .sort((a, b) => a.localeCompare(b))
    .forEach((mu) => out.set(mu, new Array(weeks).fill(0)));
  weeklyBuckets(workouts, { weeks, now, layout }).forEach((b, i) => {
    b.muscles.forEach((n, mu) => { out.get(mu)[i] = n; });
  });
  return out;
}

// The machine sequence of a workout, consecutive repeats NOT yet collapsed:
// its visits when it has any (the order the log screen actually showed),
// else its stamped sets by `at`. [{machineId, at, end}] — `end` is the
// visit's `out`, for a set its own `at`.
function rawStops(workout) {
  if (Array.isArray(workout.visits) && workout.visits.length) {
    return workout.visits
      .filter((v) => v?.machineId && finite(v.in))
      .map((v) => ({ machineId: v.machineId, at: v.in, end: finite(v.out) ? v.out : v.in }))
      .sort((a, b) => a.at - b.at);
  }
  const sets = [];
  workout.entries.forEach((e) => e.sets.forEach((st) => {
    if (finite(st.at)) sets.push({ machineId: e.machineId, at: st.at, end: st.at });
  }));
  return sets.sort((a, b) => a.at - b.at);
}

// Consecutive stops at the same machine become one; `seconds` spans its
// first `at` to its last `end` (sets: first to last set; visits: in to out).
function collapse(raw) {
  const out = [];
  raw.forEach((s) => {
    const prev = out[out.length - 1];
    if (prev && prev.machineId === s.machineId) {
      prev.end = Math.max(prev.end, s.end);
    } else {
      out.push({ ...s });
    }
  });
  return out.map((s) => ({ machineId: s.machineId, at: s.at, seconds: Math.max(0, (s.end - s.at) / 1000) }));
}

// A leg back to a machine already visited — except the immediate A→B→A,
// which is a superset or a quick look next door, not a detour.
function backtrackLegs(stops) {
  const legs = [];
  const seen = new Set([stops[0]?.machineId]);
  for (let i = 1; i < stops.length; i++) {
    const to = stops[i].machineId;
    if (seen.has(to) && stops[i - 2]?.machineId !== to) {
      legs.push({ from: stops[i - 1].machineId, to });
    }
    seen.add(to);
  }
  return legs;
}

const centre = (item) => ({ x: item.x + item.w / 2, y: item.y + item.h / 2 });
const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);

// The route walked through the gym: machine centres in visit order. Legs are
// straight lines in grid units (walls ignored — the card keeps straight
// legs, a user decision; walksFrom is the walk) — relative, never metres. Machines no longer in the
// layout drop out before collapsing. The first leg starts at the entrance
// nearest the first machine (`from: null`) when the layout has one.
// null when fewer than two stops remain.
export function workoutPath(workout, layout) {
  const machines = new Map((layout?.machines ?? []).map((m) => [m.id, m]));
  const stops = collapse(rawStops(workout).filter((s) => machines.has(s.machineId)))
    .map((s) => ({ machineId: s.machineId, ...centre(machines.get(s.machineId)), at: s.at, seconds: s.seconds }));
  if (stops.length < 2) return null;
  const entrances = (layout.shapes ?? []).filter((s) => s.fixture === 'entrance').map(centre);
  const start = entrances.length
    ? entrances.reduce((a, b) => (dist(b, stops[0]) < dist(a, stops[0]) ? b : a)) : null;
  const legs = start ? [{ from: null, to: stops[0].machineId, len: dist(start, stops[0]) }] : [];
  for (let i = 1; i < stops.length; i++) {
    legs.push({ from: stops[i - 1].machineId, to: stops[i].machineId, len: dist(stops[i - 1], stops[i]) });
  }
  return { start, stops, legs, switches: stops.length - 1, backtracks: backtrackLegs(stops).length };
}

// How many workouts walked each machine-to-machine transition — counted once
// per workout, so one workout's back-and-forth cannot outweigh a habit.
export function transitionCounts(workouts, layout = null) {
  const counts = new Map();
  // with a layout, machines missing from it drop out BEFORE collapsing —
  // the same stops workoutPath draws, so the weighted map matches it
  const known = layout ? new Set((layout.machines ?? []).map((m) => m.id)) : null;
  workouts.forEach((w) => {
    const stops = collapse(rawStops(w).filter((s) => !known || known.has(s.machineId)));
    const seen = new Set();
    for (let i = 1; i < stops.length; i++) {
      const from = stops[i - 1].machineId;
      const to = stops[i].machineId;
      const key = `${from}>${to}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const c = counts.get(key) ?? { from, to, n: 0 };
      c.n += 1;
      counts.set(key, c);
    }
  });
  return counts;
}

const MAX_GAP_S = 600; // longer is a break or a machine change, not a rest

// Seconds between consecutive stamped sets of the SAME entry, in workout
// order — any other set in between (another machine, cardio) breaks the
// pair. `at` is the END of a set, so a gap includes the next set itself.
export function restGaps(workout) {
  const stamped = [];
  workout.entries.forEach((e, ei) => e.sets.forEach((st) => {
    if (finite(st.at)) stamped.push({ ei, cardio: !!e.cardio, at: st.at });
  }));
  stamped.sort((a, b) => a.at - b.at);
  const gaps = [];
  for (let i = 1; i < stamped.length; i++) {
    const a = stamped[i - 1];
    const b = stamped[i];
    if (a.ei !== b.ei || a.cardio) continue;
    const gap = (b.at - a.at) / 1000;
    if (gap > 0 && gap <= MAX_GAP_S) gaps.push(gap);
  }
  return gaps;
}

// --- insights ---

export const SOURCES = {
  who2020: {
    label: 'WHO 2020 guidelines',
    url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC7719906/',
  },
  acsm2009: {
    label: 'Ratamess et al. 2009 (ACSM)',
    url: 'https://doi.org/10.1249/MSS.0b013e3181915670',
  },
  garber2011: {
    label: 'Garber et al. 2011 (ACSM)',
    url: 'https://doi.org/10.1249/MSS.0b013e318213fefb',
  },
  schoenfeld2016: {
    label: 'Schoenfeld et al. 2016',
    url: 'https://doi.org/10.1007/s40279-016-0543-8',
  },
  schoenfeld2017: {
    label: 'Schoenfeld et al. 2017',
    url: 'https://doi.org/10.1080/02640414.2016.1210197',
  },
  pelland2025: {
    label: 'Pelland et al. 2025',
    url: 'https://doi.org/10.1007/s40279-025-02344-w',
  },
  pmc11435939: {
    label: 'e1RM validity (PMC11435939)',
    url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC11435939/',
  },
  pmc11349676: {
    label: 'Rest intervals (PMC11349676)',
    url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC11349676/',
  },
  detraining: {
    label: 'Detraining (Scand J Med Sci Sports)',
    url: 'https://doi.org/10.1111/sms.14739',
  },
  // rules 6 and 7 rest on the user's own records, not on a study
  own: { label: 'Your own logged workouts', url: null },
};

// Ranking weight per kind; a rule adds a magnitude term of 0–9 on top.
const WEIGHT = {
  progress: 50, plateau: 40, busy: 35, 'muscle-gap': 30, route: 30,
  frequency: 25, rest: 20, 'muscle-volume': 15,
};
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const insight = (kind, magnitude, fields) => ({
  kind, ...fields, score: WEIGHT[kind] + Math.max(0, Math.min(9, Math.round(magnitude))),
});

// Whether the live layout still has the machine — a busy mark can name
// one that was deleted since, and a hint about it has no screen to sit on.
const inLayout = (layout, machineId) => !!layout?.machines?.find((x) => x.id === machineId);

// Every series (machineId, exercise, grip) trained.
function trainedPairs(workouts) {
  const pairs = new Map();
  workouts.forEach((w) => w.entries.forEach((e) => {
    if (!e.sets.length) return;
    pairs.set(seriesKey(e), { machineId: e.machineId, exercise: e.exercise ?? null, grip: e.grip ?? null });
  }));
  return [...pairs.values()];
}

// The plan's target reps for this machine: the plan the latest session came
// from first, else the first plan that targets it. A plan item without a
// grip targets every grip of its exercise.
function targetReps(plans, machineId, exercise, planId, grip = null) {
  const item = (p) => p.items?.find((it) => it.machineId === machineId
    && (it.exercise ?? null) === exercise && (it.grip == null || it.grip === grip)
    && it.target?.reps > 0);
  const own = plans.find((p) => p.id === planId);
  const hit = (own && item(own)) || plans.map(item).find(Boolean);
  return hit ? hit.target.reps : null;
}

// The goal at an assisted machine. What the user SAID wins
// (`machine.assistGoal`); else what the history SHOWS over the last (up
// to six) workouts — the least assist went down: strength; it held while
// the reps went up: endurance; else the rep range — a target (or the last
// top set) of 12 reps or more is endurance work; with neither, strength.
// { goal, observed, basis: 'said' | 'trend' | 'reps' | 'none' } — the log
// screen says which, so it never claims a history it does not have.
export function assistGoal(machine, points = [], targetReps = null) {
  const said = machine?.assistGoal;
  if (said === 'strength' || said === 'endurance') return { goal: said, observed: false, basis: 'said' };
  const pts = points.filter((p) => p.kind === 'assisted').slice(-6);
  if (pts.length >= 2) {
    const [a, b] = [pts[0].top, pts[pts.length - 1].top];
    if (b.weight < a.weight) return { goal: 'strength', observed: true, basis: 'trend' };
    // …from KNOWN reps: a top set logged without them reads 0 here, and
    // "0 → 6" is no rep trend, just the first time they were written down
    if (b.weight === a.weight && a.reps > 0 && b.reps > a.reps) return { goal: 'endurance', observed: true, basis: 'trend' };
  }
  // a top set without reps (Minimal mode logs the assist alone) reads 0 in
  // the series: it says nothing about the rep range, so it is no basis
  const lastReps = pts[pts.length - 1]?.top.reps;
  const reps = targetReps ?? (lastReps > 0 ? lastReps : null);
  if (reps == null) return { goal: 'strength', observed: true, basis: 'none' };
  return { goal: reps >= 12 ? 'endurance' : 'strength', observed: true, basis: 'reps' };
}

// THE goal of one assisted series, the same answer for every screen and
// rule (log screen, progress, plateau): the target reps are the plan's the
// latest session of that series came from, else the first plan's.
export function assistGoalAt(workouts, layout, plans, { machineId, exercise = null, grip = null }) {
  const sel = { machineId, exercise, grip };
  const ws = byStart(workouts); // sorted once, for the latest and the series
  const latest = ws.findLast((w) => w.entries.some((e) => sameSeries(e, sel) && e.sets.length));
  return assistGoal(layout?.machines.find((m) => m.id === machineId),
    machineSeries(ws, machineId, exercise, grip),
    targetReps(plans ?? [], machineId, exercise, latest?.planId, grip));
}

// A machine counts as "still being trained" for this many days (rules 1, 8).
const RECENT_DAYS = 21;

// 1 — the target is beaten twice at the same load: time to add weight.
// At an assisted machine the same test runs at the same ASSIST, and the
// next step follows the goal: less assist (strength) or more reps
// (endurance) — an unassisted machine (assist 0) has no step left.
function progressRule(ws, settings, plans, now, layout = null) {
  const unit = settings?.unit ?? 'kg';
  const step = settings?.weightStep ?? 2.5;
  return trainedPairs(ws).flatMap(({ machineId, exercise, grip }) => {
    const series = seriesEntries(ws, machineId, exercise, grip);
    if (series.length < 2 || !['strength', 'assisted'].includes(series[0].kind)) return [];
    const assisted = series[0].kind === 'assisted';
    const top = assisted ? topAssist : topSet;
    const [p, q] = series.slice(-2);
    // a machine not trained in three weeks is not "due" for more load —
    // the same recency window as the plateau rule
    if (daysBetween(q.w.startedAt, now) >= RECENT_DAYS) return [];
    const W = top(q.e.sets).weight;
    if (!(W > 0) || top(p.e.sets).weight !== W) return [];
    const T = targetReps(plans, machineId, exercise, q.w.planId, grip) ?? 12;
    const repsAt = (e) => Math.max(...e.sets.filter((st) => st.weight === W).map((st) => st.reps || 0));
    const beaten = (e) => repsAt(e) >= T + 2
      || e.sets.some((st) => st.weight === W && st.reps >= T && st.rir >= 2);
    if (!beaten(p.e) || !beaten(q.e)) return [];
    const reps = Math.min(repsAt(p.e), repsAt(q.e));
    const goal = assisted ? assistGoalAt(ws, layout, plans, { machineId, exercise, grip }).goal : null;
    const next = goal === 'endurance' ? 'add 2 reps at this assist'
      : goal === 'strength' ? `try ${num(Math.min(step, W), 2)} ${unit} less assist`
        : step > 0.1 * W ? 'add 1–2 reps first' : `try ${num(W + step, 2)} ${unit}`;
    return [insight('progress', reps - T, {
      text: `Target beaten twice — ${next}.`,
      source: 'acsm2009',
      machineId,
      exercise,
      grip,
    })];
  });
}

// 2 — fewer than two strength days a week over the last four full weeks.
function frequencyRule(ws, now) {
  if (daysBetween(ws[0].startedAt, now) < 28) return [];
  const full = weeklyBuckets(ws, { weeks: 5, now }).slice(0, 4);
  // a first workout INSIDE the oldest week leaves that week partial — it
  // would read as a low week that never was one
  if (ws[0].startedAt > full[0].weekStart.getTime()) return [];
  const mean = sum(full.map((b) => b.strengthDays)) / 4;
  if (!(mean < 2)) return [];
  return [insight('frequency', (2 - mean) * 4.5, {
    text: `Aim for 2 strength days a week — ${num(mean, 2)} over the last 4 weeks.`,
    source: 'who2020',
  })];
}

// 3 — a muscle that was part of the routine has dropped out of it while
// training goes on (two workouts in the last 10 days: not a holiday).
function muscleGapRule(ws, layout, now) {
  const muscles = resistanceMuscles(layout);
  const last = new Map();
  ws.forEach((w) => w.entries.forEach((e) => {
    if (e.cardio || !e.sets.length) return;
    // only a PRIMARY muscle was trained: a chest press does not tick off
    // the triceps for this rule
    muscles.get(e.machineId)?.forEach(([mu, weight]) => { if (weight === 1) last.set(mu, w.startedAt); });
  }));
  if (ws.filter((w) => daysBetween(w.startedAt, now) < 10).length < 2) return [];
  return [...last].flatMap(([muscle, t]) => {
    const d = daysBetween(t, now);
    if (d < 10 || d >= 42) return [];
    return [insight('muscle-gap', d - 10, {
      text: `Train it this week — last trained ${d} days ago.`,
      source: 'schoenfeld2016',
      muscle,
    })];
  });
}

// 4 — one muscle gets far less weekly volume than the others. Over the
// last four full weeks here; History's Muscles card puts the same test to
// the weekly rates of the period picked on its page (muscleVolumeInsight),
// so the line under a row and the row's own number are one figure.
function muscleVolumeRule(ws, layout, now) {
  if (daysBetween(ws[0].startedAt, now) < 28) return [];
  return muscleVolumeInsight([...muscleWeekly(ws, layout, { weeks: 5, now })]
    .map(([muscle, weeks]) => ({ muscle, mean: sum(weeks.slice(0, 4)) / 4 })));
}

// The test itself, over any [{muscle, mean}] of sets per week: [] or the
// one insight naming the lowest trained muscle. The caller owns the window
// and the "enough history" gate.
export function muscleVolumeInsight(weekly) {
  // a muscle the layout tags but nobody trains is not low volume, it is
  // untrained — nagging about it would never stop (tone rule)
  const means = weekly.filter((m) => m.mean > 0);
  if (means.length < 4) return [];
  const median = quantile(means.map((m) => m.mean).sort((a, b) => a - b), 0.5);
  const lowest = means.reduce((a, b) => (b.mean < a.mean ? b : a));
  // The plan's "≤ 25th percentile" clause is not checked: the minimum is
  // always at or below any percentile, so it could never decide anything.
  if (!(lowest.mean < median / 2)) return [];
  return [insight('muscle-volume', 9 * (1 - lowest.mean / (median / 2)), {
    text: `Add a set or two — ${num(lowest.mean)} sets/week, your median muscle gets ${num(median)}.`,
    source: 'schoenfeld2017',
    muscle: lowest.muscle,
  })];
}

// 5 — short rests across the recent live-logged workouts.
function restRule(ws) {
  const stamped = ws.filter((w) => w.entries.some((e) => e.sets.some((st) => finite(st.at)))).slice(-5);
  const gaps = stamped.flatMap(restGaps).sort((a, b) => a - b);
  if (gaps.length < 10) return [];
  const median = quantile(gaps, 0.5);
  if (!(median < 90)) return [];
  return [insight('rest', (90 - median) / 10, {
    text: `Hold 90 s — your median is ${Math.floor(median)} s (incl. the set).`,
    source: 'pmc11349676',
  })];
}

// 6 — the same walk back to a machine keeps recurring.
function routeRule(ws, layout) {
  // the last eight workouts that HAVE a path, walked from the newest — no
  // path is built for the older history
  const paths = [];
  for (let i = ws.length - 1; i >= 0 && paths.length < 8; i--) {
    const p = workoutPath(ws[i], layout);
    if (p) paths.unshift({ w: ws[i], p });
  }
  const hits = new Map();
  paths.forEach(({ w, p }) => {
    const seen = new Set();
    backtrackLegs(p.stops).forEach(({ from, to }) => {
      const key = `${from}>${to}`;
      if (seen.has(key)) return;
      seen.add(key);
      const h = hits.get(key) ?? { from, to, ws: [] };
      h.ws.push(w);
      hits.set(key, h);
    });
  });
  const numOf = (id) => layout.machines.find((m) => m.id === id).num;
  return [...hits.values()].filter((h) => h.ws.length >= 3).map(({ from, to, ws: hw }) => {
    // the name these workouts go by most often; walked newest first, so a
    // tie goes to the name of the most recent workout
    const names = new Map();
    [...hw].reverse().forEach((w) => w.name && names.set(w.name, (names.get(w.name) ?? 0) + 1));
    const name = [...names].reduce((a, b) => (b[1] > a[1] ? b : a), [null, 0])[0];
    return insight('route', (hw.length - 3) * 2, {
      text: `Reorder — back to #${numOf(to)} after #${numOf(from)} in ${hw.length} workouts.`,
      source: 'own',
      machineId: to,
      workout: name, // the plan this belongs to goes by this name, or null
    });
  });
}

// 7 — a machine that keeps being busy at the same weekday and hour.
function busyRule(ws, layout, now) {
  const groups = new Map();
  ws.forEach((w) => {
  // one mark per workout per machine: three "Busy?" hops in one evening are
  // one busy evening, not a weekday pattern
  const marked = new Set();
  (w.visits ?? []).forEach((v) => {
    if (!v?.busy || !finite(v.in) || daysBetween(v.in, now) >= 56) return;
    if (marked.has(v.busy)) return;
    marked.add(v.busy);
    const d = new Date(v.in);
    const key = `${v.busy}|${d.getDay()}`;
    const g = groups.get(key) ?? { machineId: v.busy, day: d.getDay(), mins: [] };
    // wall-clock minutes, so a mark before and after a DST switch compare
    g.mins.push(d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60);
    groups.set(key, g);
  });
  });
  return [...groups.values()].flatMap(({ machineId, day, mins }) => {
    if (!inLayout(layout, machineId)) return [];
    mins.sort((a, b) => a - b);
    // the largest run of marks within a two-hour span
    let best = { n: 0 };
    for (let i = 0, j = 0; j < mins.length; j++) {
      while (mins[j] - mins[i] > 120) i++;
      if (j - i + 1 > best.n) best = { n: j - i + 1, lo: mins[i], hi: mins[j] };
    }
    if (best.n < 3) return [];
    const h0 = Math.floor(best.lo / 60);
    const h1 = Math.max(h0 + 1, Math.ceil(best.hi / 60));
    return [insight('busy', best.n - 3, {
      text: `Usually busy ${WEEKDAYS[day]}s ${h0}–${h1} h — start elsewhere.`,
      source: 'own',
      machineId,
      weekday: day,
      // the window the text names — inBusyWindow says when the line
      // applies: around it, not on that weekday's morning
      h0,
      h1,
    })];
  });
}

// Whether a busy row applies at `at`: from an hour before its window to an
// hour after the window ends (h1 is the END hour: "18–19 h" shows
// 17:00–19:59). Counted in wall-clock hours of the WEEK, so a window that
// touches midnight reaches into the neighbouring weekday: "Mondays 23–24 h"
// still shows at 00:30 on Tuesday, "Mondays 0–1 h" from 23:00 on Sunday.
export function inBusyWindow(row, at) {
  const d = new Date(at);
  const from = row.weekday * 24 + row.h0 - 1;
  return (((d.getDay() * 24 + d.getHours() - from) % 168) + 168) % 168 <= row.h1 - row.h0 + 1;
}

// 8 — no new best estimated 1RM for six or more workouts on a machine that
// is still being trained. A series logged by weight alone (Minimal mode) has
// no e1RM; there the record is the TOP WEIGHT, over the workouts whose sets
// ALL lack reps — a workout with reps stays out, since 80 × 5 → 80 × 10 is
// progress a top weight cannot see (weightPlateau).
function plateauRule(ws, settings, now, layout = null, plans = []) {
  const unit = settings?.unit ?? 'kg';
  return trainedPairs(ws).flatMap(({ machineId, exercise, grip }) => {
    const series = machineSeries(ws, machineId, exercise, grip);
    if (series[series.length - 1]?.kind === 'assisted') {
      return assistPlateau(series, assistGoalAt(ws, layout, plans, { machineId, exercise, grip }).goal, unit, now)
        .map((extra) => insight('plateau', extra.score, { ...extra.row, machineId, exercise, grip }));
    }
    const pts = series.filter((p) => p.kind === 'strength' && p.e1rm != null);
    if (pts.length < 8) {
      return weightPlateau(series, unit, now)
        .map((row) => insight('plateau', row.score, { ...row.row, machineId, exercise, grip }));
    }
    const best = Math.max(...pts.slice(0, -6).map((p) => p.e1rm));
    if (Math.max(...pts.slice(-6).map((p) => p.e1rm)) > best) return [];
    if (daysBetween(pts[pts.length - 1].t, now) >= RECENT_DAYS) return [];
    const since = pts.length - 1 - pts.findIndex((p) => p.e1rm === best);
    return [insight('plateau', since - 6, {
      text: `No new best in ${since} workouts (${num(best)} ${unit} e1RM) — vary reps or load.`,
      source: 'pmc11435939',
      machineId,
      exercise,
      grip,
    })];
  });
}

// 8, weight alone — the same windows as the e1RM rule (eight workouts, none
// of the last six past the best of the earlier ones, trained in the last 21
// days) on the top weight of the rep-less workouts. Only reached when the
// e1RM rule has too few points, so one series never gets two plateaus.
function weightPlateau(series, unit, now) {
  const pts = series.filter((p) => p.kind === 'strength' && p.repless && p.top.weight > 0);
  if (pts.length < 8 || daysBetween(pts[pts.length - 1].t, now) >= RECENT_DAYS) return [];
  const best = Math.max(...pts.slice(0, -6).map((p) => p.top.weight));
  if (Math.max(...pts.slice(-6).map((p) => p.top.weight)) > best) return [];
  const since = pts.length - 1 - pts.findIndex((p) => p.top.weight === best);
  return [{
    score: since - 6,
    row: {
      text: `No new top weight in ${since} workouts (${num(best)} ${unit}) — vary reps or load.`,
      source: 'acsm2009',
    },
  }];
}

// 8, assisted — no e1RM to compare: the record is the LEAST assist
// (strength goal) or the MOST reps at the least assist (endurance goal),
// with the same windows: eight workouts, none of the last six past the best
// of the earlier ones, trained in the last 21 days. Reps compare within ONE
// assist step — 14 reps with 30 kg of help say nothing about 10 with 25 kg —
// so the endurance record counts only the workouts at the latest one's least
// assist (not necessarily in a row: a block at another step in between
// does not reset it).
function assistPlateau(series, goal, unit, now) {
  const all = series.filter((p) => p.kind === 'assisted');
  const step = all[all.length - 1]?.top.weight;
  // the rep record needs reps: a workout logged as the assist alone (Minimal
  // mode, top.reps 0) would otherwise read as eight "0 reps" in a row
  const pts = goal === 'endurance' ? all.filter((p) => p.top.weight === step && p.top.reps > 0) : all;
  if (pts.length < 8 || daysBetween(pts[pts.length - 1].t, now) >= RECENT_DAYS) return [];
  // unassisted already (0 kg): no lower to reach — not a plateau
  if (goal === 'strength' && pts.slice(-6).some((p) => p.top.weight === 0)) return [];
  // one number per workout where HIGHER is better
  const val = (p) => (goal === 'strength' ? -p.top.weight : p.top.reps);
  const best = Math.max(...pts.slice(0, -6).map(val));
  if (Math.max(...pts.slice(-6).map(val)) > best) return [];
  const since = pts.length - 1 - pts.findIndex((p) => val(p) === best);
  return [{
    score: since - 6,
    row: {
      text: goal === 'strength'
        ? `No new low in ${since} workouts (${num(-best)} ${unit} assist) — vary reps or assist.`
        : `No new rep best in ${since} workouts (${best} reps) — vary assist or reps.`,
      source: 'acsm2009',
    },
  }];
}

// Every observation that fires, as a one-line instruction (`text`, raw —
// the UI escapes) with its `source` key and its target (`machineId` +
// `exercise` + `grip`, `muscle`, `workout` name, `weekday`), ordered by kind weight
// plus a 0–9 magnitude, ties on the text. No cap and no one-per-machine
// pick: each screen shows only the rows about the thing on it, so a cap
// would silence the third machine. Nothing with fewer than three workouts.
// MEMOISED on everything a rule reads — the workouts, the layout, the unit
// and weight step, the plans and the DAY of `now` (every rule counts whole
// days). Callers re-read storage on every render, so a reference would
// never repeat; the content does. A miss keeps a structuredClone of its
// input (a copy, so a caller editing its own array in place afterwards
// cannot fake a hit), and a call compares against that copy field by field
// (`sameData`, out at the first difference) — no serialising on every call,
// which the memo did before (measured, 435 workouts × 7 entries, node on
// garage: a hit 8.2 ms with the serialised key, 3.2 ms now; a miss pays
// the clone, 63 → 66 ms cold). One entry is enough: the screens that
// ask twice in a row (log screen, then the rest overlay) ask the same
// question. The answer is FROZEN — every caller gets the same objects, so
// a caller that sorted or edited them in place would corrupt the next
// one's; it throws instead.
const sameData = (a, b) => {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
    return Number.isNaN(a) && Number.isNaN(b);
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameData(a[i], b[i])) return false;
    return true;
  }
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const k of keys) if (!Object.hasOwn(b, k) || !sameData(a[k], b[k])) return false;
  return true;
};
let memo = null;
export function insights(workouts, layout, settings, { now = Date.now(), plans = [] } = {}) {
  if (workouts.length < 3) return [];
  const day = startOfDay(now).getTime();
  if (memo && memo.day === day && memo.unit === settings?.unit && memo.step === settings?.weightStep
    && sameData(memo.input.workouts, workouts) && sameData(memo.input.layout, layout ?? null)
    && sameData(memo.input.plans, plans)) return memo.value;
  const input = structuredClone({ workouts, layout: layout ?? null, plans });
  const value = Object.freeze(rules(workouts, layout, settings, now, plans).map(Object.freeze));
  memo = { day, unit: settings?.unit, step: settings?.weightStep, input, value };
  return value;
}

function rules(workouts, layout, settings, now, plans) {
  const ws = byStart(workouts);
  return [
    ...progressRule(ws, settings, plans, now, layout),
    ...frequencyRule(ws, now),
    ...(layout ? muscleGapRule(ws, layout, now) : []),
    ...(layout ? muscleVolumeRule(ws, layout, now) : []),
    ...restRule(ws),
    ...(layout ? routeRule(ws, layout) : []),
    ...(layout ? busyRule(ws, layout, now) : []),
    ...plateauRule(ws, settings, now, layout, plans),
  ].sort((a, b) => b.score - a.score || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
}
