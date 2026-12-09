// Pure merge logic for cross-device sync — no DOM, no localStorage, no
// imports. The transport (js/sync.js, M1) decides WHEN to reconcile and
// hands whole per-gym states in; these functions only decide WHAT the
// reconciled state is. Conflict ordering between devices is the server's
// revision counter (never client clocks); `updatedAt` client stamps are
// used solely as the last-writer-wins tie-break WITHIN a merge, so a
// skewed phone clock can misorder one edit, never hijack the protocol.
//
// Shared model: every collection merges by stable id — union of both
// sides, whole-record LWW when both carry the same id, tombstones so a
// delete on one device cannot be resurrected by the other's copy. Records
// from before the sync groundwork carry no `updatedAt` and count as
// epoch 0: a never-restamped legacy record loses to any stamped edit.

export const stamp = (x) => x?.updatedAt ?? 0;

// Generic id-keyed collection merge. Returns the merged items (order
// unspecified — writers like saveWorkouts re-sort on save), the combined
// tombstones (max `at` per id), and whether LOCAL needs a rewrite
// (`changed`); whether the REMOTE needs a push is the caller's own
// comparison of merged vs remote.
export function mergeById(localItems, remoteItems, localTomb = [], remoteTomb = []) {
  const tombAt = new Map();
  [...localTomb, ...remoteTomb].forEach((t) => {
    tombAt.set(t.id, Math.max(tombAt.get(t.id) ?? -Infinity, t.at));
  });

  const local = new Map(localItems.map((i) => [i.id, i]));
  const remote = new Map(remoteItems.map((i) => [i.id, i]));

  const items = [];
  let changed = false;
  new Set([...local.keys(), ...remote.keys()]).forEach((id) => {
    const l = local.get(id);
    const r = remote.get(id);
    // ties (equal stamps — including the one-time both-unstamped legacy
    // ambiguity) resolve to LOCAL, deterministically
    const winner = l && r ? (stamp(r) > stamp(l) ? r : l) : (l ?? r);
    const deletedAt = tombAt.get(id);
    if (deletedAt !== undefined && deletedAt >= stamp(winner)) {
      if (l) changed = true; // local had it; the merge drops it
      return;
    }
    items.push(winner);
    if (JSON.stringify(l) !== JSON.stringify(winner)) changed = true;
  });

  const tombstones = [...tombAt].map(([id, at]) => ({ id, at }));
  return { items, tombstones, changed };
}

export function mergeWorkouts(local, remote, localTomb = [], remoteTomb = []) {
  // Two ids with near-identical content (a workout logged live on one
  // device and back-logged on another) are NOT content-deduped — identity
  // is the id, full stop. Deduping is a UX question, never a merge rule.
  return mergeById(local, remote, localTomb, remoteTomb);
}

export function mergePlans(local, remote, localTomb = [], remoteTomb = []) {
  // whole-record LWW also carries the winner's createdAt — first-write-wins
  // semantics survive because the field always travels with its record
  return mergeById(local, remote, localTomb, remoteTomb);
}

// Layout is a hybrid: machines and shapes are id-keyed collections (machines
// are created outside the gym too — quick start, create-on-miss, plan
// binding — so two offline workouts adding machines is an everyday case
// that a whole-layout LWW would silently half-discard). The structural rest
// (name, grid, meta, outline) has no per-item ids and merges as one blob
// via the layout-level `updatedAt`.
const LAYOUT_STRUCTURAL = ['v', 'name', 'grid', 'meta', 'outline', 'updatedAt'];

// Two devices that each add a machine offline both take "one past the
// highest" (store.js nextNum) — two ids, one number, and a number is how a
// machine is found (the picker, a plan's "#14"): the second one could never
// be reached again. Identity stays the id, so nothing is fused and nothing
// is lost: the smaller id keeps the number, every other twin moves past the
// highest number in use. Everything here is a function of the merged set
// alone — ids compared as plain strings (never by locale), the new stamp
// derived from the old one (never from a clock) — so any device that meets
// the same twins writes the same record, and the result is one stamp newer
// than the stale copy it has to beat on the other side.
function renumberTwins(machines) {
  const byNum = new Map();
  machines.forEach((m) => {
    if (!Number.isFinite(m.num)) return;
    if (!byNum.has(m.num)) byNum.set(m.num, []);
    byNum.get(m.num).push(m);
  });
  const byIdAsc = (a, b) => (a.id < b.id ? -1 : 1);
  const losers = [];
  byNum.forEach((twins) => {
    if (twins.length > 1) losers.push(...twins.sort(byIdAsc).slice(1));
  });
  if (!losers.length) return machines;
  let next = Math.max(...byNum.keys());
  const moved = new Map(losers.sort(byIdAsc).map((m) => {
    next += 1;
    return [m.id, { ...m, num: next, updatedAt: stamp(m) + 1 }];
  }));
  return machines.map((m) => moved.get(m.id) ?? m);
}

export function mergeLayout(local, remote, localTomb = {}, remoteTomb = {}) {
  const machines = mergeById(local.machines ?? [], remote.machines ?? [],
    localTomb.machines ?? [], remoteTomb.machines ?? []);
  const shapes = mergeById(local.shapes ?? [], remote.shapes ?? [],
    localTomb.shapes ?? [], remoteTomb.shapes ?? []);
  // A side without a grid has no layout at all (a freshly paired or adopted
  // gym), so the other side's frame is the only one there is — stamps or
  // not. On a tie of two UNSTAMPED layouts (made before the sync groundwork)
  // the empty local side used to win: the device never got a floor plan and
  // pushed `gym: null` over the server's copy on every sync.
  const base = stamp(remote) > stamp(local) || (!local.grid && remote.grid) ? remote : local;
  const merged = {};
  LAYOUT_STRUCTURAL.forEach((f) => { if (f in base) merged[f] = base[f]; });
  merged.machines = renumberTwins(machines.items);
  merged.shapes = shapes.items;
  const changed = machines.changed || shapes.changed
    || merged.machines !== machines.items
    || (base === remote && LAYOUT_STRUCTURAL.some(
      (f) => JSON.stringify(local[f]) !== JSON.stringify(remote[f])));
  return {
    merged,
    tombstones: { machines: machines.tombstones, shapes: shapes.tombstones },
    changed,
  };
}

// Registry merge. `activeId` is device-local by definition (two devices
// may look at different gyms at once) — it is never taken from remote,
// only healed when the merge removed the gym it pointed at. A gym
// tombstone supersedes everything under that gym's namespace; callers
// drop the scoped keys, no per-item tombstones needed inside.
export function mergeGyms(local, remote) {
  const { items, tombstones, changed } = mergeById(
    local.list ?? [], remote.list ?? [], local.deleted ?? [], remote.deleted ?? []);
  const merged = { ...local, list: items };
  if (tombstones.length) merged.deleted = tombstones;
  if (!merged.list.some((p) => p.id === merged.activeId)) {
    merged.activeId = merged.list[0]?.id ?? null;
  }
  return { merged, changed: changed || merged.activeId !== local.activeId };
}

// Settings split by FIELD, not by storage key: user-scoped preferences
// follow the newer side, device-scoped ones (map/timer/battery behavior)
// never leave the device. `aiPrompt` is crafted content, not a device
// quirk — user-scoped. `unit` syncing shrinks the mixed-unit window; the
// transport additionally normalizes values via convertWeight/-Distance
// before merging collections when units still differ (see docs).
export const USER_SETTINGS = ['unit', 'weightStep', 'restSeconds', 'defaultSets', 'aiPrompt'];

export function mergeSettings(local, remote) {
  const merged = { ...local };
  if (stamp(remote) > stamp(local)) {
    USER_SETTINGS.forEach((k) => {
      if (k in remote) merged[k] = remote[k];
      else delete merged[k]; // an absent user field (reset prompt) wins too
    });
    merged.updatedAt = remote.updatedAt;
  }
  return { merged, changed: JSON.stringify(merged) !== JSON.stringify(local) };
}
