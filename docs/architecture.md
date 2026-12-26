# Architecture — modules, invariants and why

Split out of AGENTS.md so the always-read file stays a map (its budget is
~1500 words) while this detail loads when the work touches it — read a module's section BEFORE changing that module.
Moved verbatim. Tracked on purpose: `.claude/` is gitignored here, so a doc
there would be invisible to a fresh clone, to CI and to cloud agents.

One section per module — the data layer first, then the shell, the shared
UI and the views — between two cross-cutting rules: naming at the top, the
rest timer at the end.

## Naming — one term per concept

A **gym** is the CONTAINER (its own
layout, workouts, plans, history; what Settings lists under "Your gyms").
A **layout** is the floor plan plus machine list inside one gym — what
the Gym screen edits. Machines are called machines, never "stations";
training sessions are called workouts, never "sessions". The ONE
exception is the wire format: backup and template files keep the field
`gym` and the kind `gym-template`, because files in the wild read them
that way — see `exportGymTemplate()`. Don't "fix" that.

## `app/js/store.js`

The ONLY data layer. Gym registry `gymii.gyms`
(`{v, list:[{id,name}], activeId}`); layout/workouts/active live under
per-gym keys `gymii.<gid>.layout|workouts|active`, settings stay global
(`gymii.settings`). Two historical shapes migrate lazily in
`ensureGyms()`: the profile era (`gymii.profiles`, and a `gym` part per
id) and pre-profile top-level keys. Parts move before the registry, so
a crash mid-migration replays instead of orphaning a layout. The
pre-profile move mints the gym's id, so it writes that id down first
(`gymii.migrating`, dropped once the registry is committed): a replay
after a refused write carries on under the SAME gym instead of leaving
the parts already moved under an id no registry lists.
Untrusted input (§ untrusted input in the file): a backup, a gym
template, an AI-pasted plan and a sync blob may come from someone else,
and the views put stored ids, numbers, colors and the unit into
innerHTML. So every entry point holds those fields to their shape —
ids `^[\w-]+$` (every id ever minted passes), numbers finite, colors
hex, unit `kg`/`lbs`. Files refuse what they cannot repair (a layout or
a workout with a bad id: "Invalid gym template" / "Invalid backup"),
repair numbers (`"40"` → 40, markup → dropped; a plan item's `num`
survives `planItemsFrom` only as a whole number from 1 up), hold a
workout to a finite `startedAt` (no record without one — the list sorts
by it) and its text fields (`name`, `locker`, an entry's
`label`/`exercise`/`grip`) to strings or nothing — a number there
crashed History's `localeCompare` — drop bad plans as plans
always were; sync drops bad records one by one (`cleanRemote` in
sync.js) and gives a bad layout frame the local one — or a fresh
layout's, never none: a gridless layout is not written, and the push
back would empty the server's machines. The views escape the same
fields anyway, for records stored before the checks (map.js draws
geometry through `Number()`), and app/index.html's CSP keeps any inline
handler that slips through from running. A plan's `days` are whole 0–6
or absent (`cleanPlan`, as `planFromImport` keeps them — a string there
crashed the Train hub). A machine's `docUrl` is the one stored value that
becomes a LINK: esc() keeps it inside its href but not its scheme, so it
renders, and the editor stores it, through `webUrl()` — http(s) as it is,
a bare host as https, anything with another scheme (`javascript:`,
`data:`) or a leading `/` as no link at all. Pinned by test/untrusted.test.mjs and
sync.test.mjs block 19. Stored
weights are always in the current display
unit — `setUnit()` converts ALL gyms' data in one shot. The unit is
global and the data per gym, so a backup NEVER sets it: importData keeps
the device's unit and converts the file's workouts, plan targets and
weight step from the file's unit into it. `convertRecords()` is the ONE
field-walk — setUnit, that import and sync's wire normalization share
it, so a new unit-bearing field is added there once. Set shapes:
strength `{reps, weight}`, cardio `{distance, seconds}` (distance in the
display unit, m/mi via `distUnit()`; seconds unit-less), bodyweight
reuses `{reps, weight}` with weight = ADDED weight, assisted with weight =
the ASSIST of a counterweight machine (less is stronger; it counts as no
volume anywhere — ui.js `workoutTotals`, stats.js `weeklyBuckets`, the
heatmap; `setUnit` converts it like any weight). REPS ARE OPTIONAL on a
strength or assisted set: Minimal mode (app/js/minimal.js) logs `{weight,
at}` alone unless "+ Reps" is on for that series, and a Minimal bodyweight
set is `{reps, at}` without a weight unless "+ Weight" is — a field not on
screen is ABSENT, never 0 or null. Every reader guards: ui.js `setStr` reads
"80" (never "80×undefined"), train.js `setWords` "80 kg", History's editor
shows an empty field and writes reps (or a weight) only once one is typed,
the AI export puts `null` in the tuple's place (the prompt and the note say
null = not recorded), `nextSetDefaults` prefills 10 reps, and stats.js
derives nothing from absent reps: no e1RM, no beaten target, no assist rep
range or rep record (docs/insights.md) — and no volume, which is UNKNOWN
for such a set, not 0, and never guessed. stats.js `volumeOf()` is the one
volume rule (workoutTotals, weeklyBuckets and the heatmap all call it): it
returns the known volume and `open`, the loaded sets without reps, and
every display says what that means — "≥ 640 kg" next to known volume, no
volume part at all for a workout logged by weight alone (workoutTotals
returns '' then, and each caller drops its " · "), "—" for a week whose
load is all open. A bodyweight set without added weight carries no load
(0, not open); an assist is never volume. Pinned in
test/ui, history, ai, stats, train and minimal. Live-logged sets also
carry `at` (epoch ms, stamped at log time) — older sets lack it, and so
must sets added by editing or back-logging; every consumer must guard.
Strength, bodyweight and assisted sets may also carry `rir` (0..3, 3 = "3 or more";
absent = not rated, never `null`), written only by `rateLastSet()`.
Workouts may carry `visits: [{machineId, in, out, busy?}]` — the walking
route: `in` is the moment that machine's log screen became current, `out`
when it stopped being current, `busy` the plan's next machine that was
skipped for this one. Visits are per MACHINE (a new exercise on the same
machine moves none), absent rather than empty, and NEVER carry an `id`:
sync's `canon()` sorts arrays whose items all have one before comparing,
so a changed ORDER — the route itself — would look like no change.
`switchMachine(active, machineId, exercise, {busy, now, grip, slot})` is THE one way
to change the current machine (it closes the open visit and opens the
next; `slot` = the plan index of the very block meant, kept as
`active.chosenSlot` and dropped by any switch without one); `closeVisits(visits, now, entries)` runs in `finishWorkout()`, closes the
open one at the finish and drops tap-throughs under 15 s unless they carry
`busy` or a set stamped at that machine inside them (a burst-logger's
stop stays in the route; the demo calls it without entries); `rateLastSet(active, rir)` rates the newest `at`-stamped non-cardio
set (the same value again clears it) — picked by `newestStampedSet(active,
keep)`, the ONE selection rule (newest `at`, a tie to the later set) that
train.js's "Reps left?" rows use too; `shiftWorkout(w, delta)` moves every
timestamp a workout holds — `startedAt`, `finishedAt`, each set's `at`,
each visit's `in`/`out` — so the gaps between them survive a date edit
(`updatedAt` is a sync stamp, not a moment, and stays).
`saveWorkouts()` sorts by `startedAt`: chronological order is an
INVARIANT (repeat-last reads the tail, `lastEntryFor` walks it
backwards, history renders it reversed), and back-logging a workout or
editing a date would silently break it. Workouts may carry an optional `name`
(locker-style lifecycle: dropped when emptied; start screen groups
routines by name when present). Machine type flags
`cardio`/`bodyweight`/`assisted` are mutually exclusive and absent for
strength (ui.js `entryKind` turns them into one kind, in that order); an
assisted machine may carry `assistGoal` ('strength' = less assist,
'endurance' = more reps at the same assist, `ASSIST_GOALS`), said on the
log screen and written by `setAssistGoal(machineId, goal|null)` on the
layout read in the tap — absent means "not said", and stats.js
`assistGoal()` observes it instead. A file whose machine carries a
non-boolean `assisted` or an unknown `assistGoal` is refused like a bad
`grips`; SET GOALS: `setGoalFor(machine, exercise, settings)` is THE
resolution of how many sets a visit holds — `machine.exerciseSets[exercise]`
→ `machine.targetSets` → `settings.defaultSets` (3; a `USER_SETTINGS`
field, so it syncs) → 3, whole numbers from 1 up, and `null` for a cardio
machine (a bout is one set, never a tally); `setTargetSets(machineId,
exercise|null, n|null)` writes either field on the layout read in the
tap (the `setAssistGoal` pattern), `null` deletes, an emptied
`exerciseSets` is absent (locker-style; the gym editor prunes an
exercise's entry when the exercise goes). A non-finite `targetSets` is
refused like a bad `restSeconds`, an `exerciseSets` that is no plain
object of finite numbers like a bad `grips`. A cardio set may carry
`level` (its resistance step, a whole number from 1; absent = none,
never 0 or null) — in `SET_NUMBERS`, so untrusted input repairs it, and
unit-less, so `setUnit` leaves it alone; ui.js `setStr` trails it as
"L5"; one flagged `bodyweight` AND `assisted` is healed to bodyweight
(`healKind`) on sync (`cleanLayout`), template and backup import; an entry's non-true `assisted` is dropped;
optional `machine.exercises: [string]` (deleted when emptied) splits a
machine into per-exercise entries, `machine.secondaryMuscles: [string]`
(the same lifecycle — absent when empty; older clients ignore it) holds
the muscles a machine works LESS than its `muscles` (half a set in
stats.js, "+ N secondary" on History's Muscles card, "½" on Train's
"Muscles today" rows and log head, listed after the primary machines in the
picker's muscle filter; the editors cycle a chip off → primary →
secondary → off), and `machine.grips: [string]` (the
same lifecycle; `COMMON_GRIPS` seeds the editor's chips) into per-grip
ones — a rope and a V-bar carry different loads, so a grip is part of
what was lifted. A SERIES is the triple (machineId, exercise, grip):
`lastEntryFor(machineId, exercise, grip)` matches it strictly via stats.js's
`sameSeries` (absent = null, so every entry from before grips is the
gripless series and keeps its prefill) — with `{ anyGrip }` (passed by
the log screen and the builder's target seed when the machine has NO
grips left) a gripless lookup that finds nothing falls back to the
newest entry of (machine, exercise) under any grip, so clearing a
machine's grips does not reset its prefill to the default; `lastGripIn(workouts,
machineId, exercise)` returns the grip last trained there, and `seriesKey()` is its
one string form (a JSON triple — History's chip and heatmap keys).
Readers write `m.grips ?? []`; `getLayout` heals nothing here.
Other lazy migrations live in `getLayout()` (outline, meta).
SYNC GROUNDWORK (docs/sync-protocol.md is the contract; app/js/merge.js the
pure merge layer): every interactive write stamps `updatedAt`
(`savePlan`, `updateWorkout`, `finishWorkout`, `workoutFromText`,
`saveSettings` — only when a `USER_SETTINGS` field changed, a device-local
key keeps the stamp it had — `createGym`/`renameGym`); absence means epoch 0
and is MEANINGFUL (legacy loses any merge), so there is deliberately no
heal-on-read for it. Deletes leave tombstones — sidecar
`gymii.<gid>.tombstones` (`{v, workouts, plans, machines, shapes}` via
`get/saveTombstones`) and `gyms.deleted` — never in-object flags, so
read functions keep their contracts. `saveLayout()` is diff-aware (stamps
changed machines/shapes, tombstones vanished ids, one structural stamp
for name/grid/meta/outline — the editor's mutate-then-save needs no change);
bulk restore goes through `restoreLayout()` verbatim (a backup, sync
apply — re-diffing would forge stamps). A GYM TEMPLATE is not a restore
but an edit that replaces the layout: importData hands a copy to
`saveLayout()`, so the machines it drops are tombstoned, what it brings
is stamped fresh and sync hears of it — restored verbatim, the next merge
resurrected the old machines and the remote's older structure won.
Because of that diff, A RENDER
CLOSURE IS A DELETE COMMAND after an ambient pull: a screen's
render-time layout lacks whatever synced in since (`restoreLayout`
re-renders nothing), and saving it tombstones those machines on every
device after the next merge. A tap that changes the layout reads it IN
THE TAP — `ensureMachine(num, name, target)` (bind-or-create + save),
`addMachineVariant(id, { exercises, grips })`, or `getLayout()` right there;
the gym editor's `save()` and its undo/redo both read the stored layout IN
THE TAP (`foreignOnly`/`applySide`, app/js/layoutdiff.js). `uid()` is crypto-random, 16
chars; legacy 8-char ids stay valid, and ids deliberately carry no
device marker (they travel into AI exports). Backups are `v: 2`
(tombstones included, deletes stay dead across restore); v1 files import
unchanged. A backup's tombstones MERGE with the local ones (max `at` per
id) while every other part overwrites: a local tombstone may not be
pushed yet, and replacing the sidecar brought an offline-deleted workout
back on the next sync. The future sync key (`gymii.<gid>.synckey`) must NEVER enter
a backup.
`suggestWorkoutNames(machineIds, layout)` proposes names from what was
trained (each machine contributes ONE unit split across its muscles, so
a three-muscle machine can't outvote two others; a Push/Pull/Leg split
needs a ≥70% share, else it falls back to region names) and
`recentWorkoutNames()` returns the names already in use — together they
fill the name chips on the overview and in the builder. A name is
proposed, never asked for. Pick lists:
`MUSCLE_REGIONS` (`{label, muscles}` per body region — the ONE source:
`MUSCLE_GROUPS` is it flattened, and the name suggester's region table is
derived from it, so a muscle can never sit in two regions),
`COMMON_SETTINGS`, `ZONE_LABELS` (its 'Cardio' string
is a room label — unrelated to the `machine.cardio` flag),
`MACHINE_BRANDS`, `MAP_LAYERS` (map stacking as three named layers —
`{z, label}`, stored as `shape.z`, absent = 0 = Normal). THE BRAND LIVES
ON THE GYM: `layout.meta.brand` (optional); a machine's own `brand` is
the exception for the odd rower or rack, and absent on the machine means
"the gym's". `machineBrand(layout, machine)` resolves it (train's log
header); `ownBrand(layout, machine)` is the machine's brand or '' when it
follows the gym — INCLUDING a machine that carries the gym's brand by
name (an imported template lists it per machine; the editors and the AI
export treat that copy exactly like "none"). `setGymBrand(layout, brand)`
sets or clears the gym's and TOUCHES NO MACHINE — folding the copies
would sync as two separate parts (meta is one LWW blob, machines merge
per id; a lost race would strip every folded machine of its brand) and a
mis-tapped chip would erase overrides. `matchBrand(text, extra)` maps
typed text onto the spelling already in use (pick list + the gym's
brands), case-insensitively, so free text never produces a second chip
that toggles the first. `model` stays per machine (absent when empty).
`layout.meta` is thus `{address, postcode, city, country, brand?}` — meta
lives INSIDE the layout, so template/backup/sync carry it for free (and
merge.js needs no new structural field). Stored plans
live under `gymii.<gid>.plans`: `{id, name, createdAt, days?, skippedOn?,
items:[{machineId?, name?, num?, exercise|null, grip?, target?}]}` with target
`{sets,reps,weight}` or `{distance,seconds}`; `days` is getDay()-coded
weekday ints (locker-style: dropped when emptied), today's plans sort
first on the start screen; part of backups, wiped with the gym.
`savePlan()` stamps `createdAt` on FIRST store only — weekday tracking
must not report the Monday before a plan existed as missed; plans from
backups carry none and count as always-there. It stamps `daysAt` whenever
a stored plan GAINS a weekday, for the same reason: a due day before
`max(createdAt, daysAt)` is `clear`, so Monday added on a Thursday is not
this week's missed Monday (one stamp for the list — only the most recent
due day is ever judged). Finished workouts carry
`planId` (set by `finishWorkout` from `active.planId`), so "was this
plan trained?" is exact; older workouts fall back to a name match.
WEEKDAY STATE (`planDayState`, all pure date maths over an injectable
`now`, so it tests without waiting for a Tuesday): `due` (today, open),
`done` (today, trained), `missed`, `skipped`, `clear`. Two guards keep
the tone reporting rather than nagging — a day before `createdAt` was
never missed, and `missed` needs the PREVIOUS cycle to have been
trained, so a plan never started (or dropped weeks ago) goes quiet
instead of accusing every week. `skipPlanDay()` writes `skippedOn` for
exactly one cycle. `todayStatus()` picks the one thing to say
(due ▸ missed ▸ done ▸ rest). `usualWeekday()` spots a rhythm (≥3
workouts, ≥60% on one day) for the builder to offer.
PLAN ITEM INVARIANT: an item carries a `machineId` (bound) or a `name`
(UNBOUND — the movement is known, the machine isn't). Unbound items are
what lets a plan exist before a gym does; `num` on one is a hint from
its source note that prefills the bind prompt, never a binding. A bound
item's type comes from its machine, an unbound one's from its target
shape (`distance` ⇒ cardio) — `isUnbound()` is the check.
SHARED INVARIANTS live as store helpers — extend these, never re-inline
a copy: `bindOrCreateMachine(layout, num, name, target)` (an unknown num
creates the machine under the item's own name, fallback `Machine ${num}`,
and inherits `cardio: true` from a distance-shaped target; persists
nothing — callers keep their own saveLayout timing; used by
`workoutFromText` and, through `ensureMachine`, train's renderBind, the
picker's create-on-miss and the builder's bind), `bindItemTo(items, i,
machine, name)` (binds a slot or plan item; a SECOND line on one machine
becomes a second exercise there — its own exercise part, else its name,
and the machine's whole-machine siblings take its label, unless the
machine was already trained whole (`machineTrainedWhole`): relabelling
would cut those sets off their slot and their prefill, so there the line
stays a whole-machine twin (the twins share the sets, § app/js/train.js) — or the two
would be one slot twice: Next pointing at itself, "✓ 3/3" on both rows,
the second target gone on restart; unbound items keep their exercise
part for this; an unbound slot carries `itemIdx` so the write-back hits
ITS OWN plan item when two lines share a name), `nextNum(layout)` (one
past the highest — quick start used length + 1 and hit a synced
number; the gym editor refuses a taken number outright), `newEntry(machine,
exercise, sets)` (THE entry snapshot shape incl. type flags; callers add
settings prefills themselves) and `nameChipsFor(machineIds, layout,
limit = 5)` (suggested + recent names, deduped — train/history pass one
id per logged set for weighting, the builder passes item machineIds).
`setUnit()` also converts a RUNNING workout's plan-slot targets
(`active.plan[i].target` — startWorkoutFrom copies targets onto slots),
not just stored plans; leaving them out silently turned an 80 kg goal
into an 80 lbs one mid-workout.
The plan text lives in `app/js/plantext.js` (split off store.js; it writes
only through store's helpers):
`parsePlanLine()`/`parsePlanText()` read a trainer's note ("Leg press
3x10 80", "#7 Chest press 3x8-12 40kg", "Treadmill 20min"): set and
weight terms are cut FIRST so a leftover leading number is unambiguous,
and only a MARKED num (`#7`, `7.`, `7)`) counts — "45 degree leg press"
keeps its 45. Rep ranges target the low end; foreign units convert.
A cardio line may carry its level — `L5`, `level 5`, `lvl 5`,
case-insensitive, a whole number — before or after the duration/distance:
in the cardio branch it is cut out FIRST, so neither term reads it and it
never joins the name; it lands as `target.level`, `L0` names none, and a
level alone makes no cardio line (the token stays in the name, visible,
as on a strength line). `normalizeTarget` keeps a cardio level whole from
1 up — a pasted `workout-plan` cardio item may carry `"level"` — and
`planToText()` writes ` L5` after the distance/time, never alone (it
would read back as a name).
`planItemsFrom()` binds raw items against a gym (num, then exact label,
then a SINGLE substring match) and leaves the rest unbound;
`planFromText()` and `planFromImport()` both go through it, so a typed
note and an AI `workout-plan` file behave identically. planFromImport
returns `{plan, unbound}` — an unknown num no longer drops its item.
`planToText()` is the exact inverse of `parsePlanText()` (bound items
lead with `#num`, which is what makes the round-trip bind again) and
backs the builder's Text view. `#2 Dumbbells: Biceps curls` names a
movement AT a machine — only a marked num unlocks that reading, or
"Day A: Leg press" would lose half its name to a false heading.
`#9 Cable tower: Triceps pushdown [Rope] 3x12 25` names the GRIP: the
LAST `[…]` is cut out before anything else (empty brackets name none), so
a name that carries brackets of its own — from an AI file, a template or
a sync — keeps them (`Curl [EZ] [Rope]` = exercise `Curl [EZ]`, grip
`Rope`). `planToText()` writes empty brackets after a bracketed name that
has no grip, so an unbound `Curl [EZ]` survives List → Text → List (the
LAST `[…]` is the grip, and `[]` names none). A bound item whose machine knows no such grip but does know
`exercise [grip]` as an exercise gets that exercise back and no grip
(`Curl [EZ] 3x10`).
Every other separator was rejected — `/` sits in real names ("Lat
pulldown / row"), `()` and "with" collide with the trailing weight, `·`
is not on a phone keyboard — which is why the gym editor strips `[` and
`]` from a typed grip. A bound item keeps a grip only if its machine
offers it; an unbound one keeps it (and its exercise part), and binding
teaches both to the machine (`bindItemTo` → `addMachineVariant`).
Everywhere on screen a variant reads `Exercise · Grip` (ui.js
`variantStr`, raw — the caller escapes).
Grips need no sync protocol bump: `cleanLayout`/`cleanWorkout`/`cleanPlan`
spread unknown fields and merge.js works on whole records, so an older
client stores and passes them on untouched — it only shows a machine's
grip series mixed (its prefill and charts ignore the grip), and its
plan Text view would drop a `[grip]` it cannot parse. A non-string grip
is repaired away on entry (entry and plan item), a machine whose
`grips` is not a string array is refused like a bad `exercises`.
WRITE FAILURES: every write goes through the one `write()` (a refused
`setItem` — quota gone, private mode — is a synchronous `DOMException`).
It ANNOUNCES over `onWriteError(fn)` and RETHROWS; do not "fix" that by
swallowing it. A swallowed failure would let `touched()` hand the sync
layer a state that is nowhere on disk, and let callers tidy up after
data they never saved. Only the transition is announced, so a run of
failing writes raises one banner and the next good write reports `null`;
`getWriteError()` reads the current state. No retry, no queue, no second
store — `app/js/app.js` shows `#storage-alert` and the user acts.
`finishWorkout(active, { now })` takes the moment the workout ENDED
(default `Date.now()`, every older call unchanged): Minimal mode's
auto-close passes its last set's `at`, so a workout left open for hours
reads as what it was; `finishedAt` and the open visit's `out` take it, the
`updatedAt` stamp stays the write's (sync's clock, not a moment — the
`shiftWorkout` rule).
ORDER INVARIANT in `finishWorkout()`: `saveWorkouts()` FIRST, then
`clearActive()`. `removeItem` cannot fail, `setItem` can — the other
order deletes a finished workout that never reached history. Same rule
as the gym migrations (parts before the registry). Two writers stay
knowingly outside it: `deleteWorkout` (tombstone before list — a half
failure resolves to "deleted" on the next merge, which is what was
wanted) and `setUnit` (writes across all gyms and can stop midway; the
banner makes it visible, a transaction would be a framework).
`storedBytes()` is the honest occupancy figure: every gymii key across
EVERY gym plus the global ones (`gymii.sync.pendingDeletes` included —
and `clearAll()` takes that queue too), `key.length + value.length` in
UTF-16 units. It exists
because `navigator.storage.estimate()` cannot answer it — that API
covers IndexedDB and the Cache API and leaves Web Storage out of its
numbers entirely, so it is shown as context beside this count, never
instead of it.

## `app/js/geometry.js`, `app/js/weekday.js`, `app/js/plantext.js`

Split off store.js
(2026-10-22) so the data layer holds storage and its invariants, not
every rule that happens to read a plan. geometry.js (placement:
`WALL_SNAPPED`, `isSolid`, `overlapsSolid`, `SNAP`, `freeSpot`) and
weekday.js (`startOfDay`, `dayKey`, `planDueDay`, `planNextDay`,
`planDayState`, `todayStatus`, `usualWeekday`) are pure and import
nothing; their one writer stays in store.js (`addMachine`,
`skipPlanDay`). plantext.js reads and prints plan text and persists only
through store's helpers; store.js imports `planFromImport` back for
`importData` — an ES-module cycle that is safe because neither module
calls the other while it loads. Keep it that way: no top-level call
across the two.

## `app/js/persist.js`

Origin DURABILITY, deliberately not part of store.js
(that file is the localStorage layer; this one asks the browser to keep
it, and stubs `navigator.storage` rather than `localStorage`). It
imports nothing. Running out of room is not the risk — a workout costs
~890 bytes against a ~5 MB budget — being CLEARED is: WebKit's ITP wipes
script-writable storage after seven days without interaction, on every
site, and Home Screen web apps are the documented exemption. So
`ensurePersisted()` is called from `finish()` in train.js, once a
workout has actually been saved: the first moment something exists that
cannot be reconstructed, and a user gesture, which Firefox's permission
prompt requires — never on load, or Firefox prompts unasked. At most one
`persist()` per page load, guarded on the StorageManager's IDENTITY, so
a test stub is a fresh load for free. Everything returns `null` rather
than throwing.

## `app/js/sync.js`

The cross-device sync engine (M1; docs/sync-protocol.md
is the wire contract, docs/sync-plan.md the decision log, gymii-sync the
reference server in its own repo). Public API is a FROZEN contract the
Settings Sync card consumes: `getSyncState`, `enableSync`,
`pairWithCode`, `getSyncCode`, `syncNow`, `disableSync`. `syncNow` runs
GET → decrypt → merge (app/js/merge.js) → apply → encrypt → PUT If-Match,
with a max-3 re-merge loop on 409; merged state is applied through the
bulk writers plus store's `restoreGymEntry`/`restoreSettings` — restore
twins exist because re-stamping with Date.now() would forge edits that
beat genuinely newer ones. Unit normalization happens at the wire, stamp-
driven: the newer userSettings stamp picks the winning unit (remote wins
⇒ `setUnit()` converts local, local wins ⇒ the remote blob is converted
in memory before merging). Crypto: AES-256-GCM, PBKDF2-SHA256 (600k
iterations), per-gym salt in the outer envelope (a paired device adopts
it from the blob), fresh 12-byte IV per push. Server URL + account token +
passphrase + the blob's gymId travel as ONE sync code (`gymii-sync:v1:` +
base64url JSON; M1 shares one account token — sync-plan decision 13).
The gymId is load-bearing (decision 14): gym ids never travel between
devices, so a paired device keeps its LOCAL id and maps onto the blob
via `remoteId` in the sync config — every wire request speaks the remote
id, the store only ever sees the local one. Config lives in
`gymii.<gid>.sync`, key material in `gymii.<gid>.synckey` — both wiped
with the gym and NEVER in a backup (test-pinned). The demo gym never
syncs. PLAIN MODE (decision 15): pages without a secure context have no
`crypto.subtle`, so `enableSync(gid, {…, plain: true})` runs sync
unencrypted — envelope `{v:1, gymId, plain: <payload>}`, sync code
carries `plain: true` and no passphrase, no synckey is stored. The mode
is explicit on both ends: `no-crypto` (nothing silently unencrypted),
`crypto-available` (no downgrade where E2E works), `mode-mismatch`
(client mode vs envelope shape). The Settings card renders its
unencrypted variant exactly when `e2eAvailable()` is false; pairing
follows the code's mode either way.
AMBIENT SYNC (M2): `initAmbientSync()` (called once from app.js) wires
visibilitychange/online plus the store notifier; edits debounce 8 s into
a push (one timer PER GYM — a shared one let an edit in gym B cancel gym
A's push, and every other trigger syncs the active gym only), pulls throttle to one per minute, `ambientFinished()` /
`ambientWorkoutStart()` are called from train.js. One sync in flight per
gym ever (a mid-run trigger sets `again`, the run repeats once); across
tabs Web Locks picks one winner. THE DIRTY FLAG is load-bearing: raised
by a module-load `onStoreChange` subscription on any interactive write
(so manual "Sync now" sees edits too), lowered by a completed sync — a
304 with the flag down ends the run, which is what keeps idle pulls
from re-pushing and bumping the revision forever. It comes down ONLY if
no edit landed after the pushed state was taken: the same subscription
bumps a per-gym edit generation (module state, per tab), runSync reports
the generation its payload was reconciled at, and syncNow compares —
an edit made during the PUT's await kept the flag lowered over it
before, and the follow-up run's 304 then never pushed it. ANOTHER TAB's
edit moves the counter too, through the window `storage` event (fired
in every other tab on a localStorage write — no extra write per edit):
a `layout`/`workouts`/`plans`/`tombstones` key bumps its own gym,
`gymii.settings`/`gymii.gyms` the active one, like the notifier; the
bookkeeping keys (`sync`, `synckey`, the pending-deletes queue) and
`active` (its writer does not notify) never count, or syncNow's own
records would read as edits (test-pinned, sync block 22). The 304 check
reads the flag fresh, not from the config the run started with.
syncNow's bookkeeping writes (`rev`, `lastError`, …) never throw: a
refused one is the store's banner, the caller still gets `{status}`.
reconcile brackets
its synchronous apply with `applying` so its own bulk writes neither
re-trigger nor re-dirty. Offline outcomes set `syncPending`
(`getSyncState().pending`); `deleteGym` queues the blob's DELETE in
`gymii.sync.pendingDeletes` BEFORE its sweep wipes the config, and the
ambient layer drains it. Gym deletion does not propagate to other
devices (documented in the protocol).
DEVICES & DISCOVERY (M3): pairing mints a FRESH named token per device
over `POST /v1/tokens` (`mintPairingCode`) — a device's own token never
leaves it, revoking one (`revokeDevice`, Devices list in the Sync card)
never cuts the others, and the server refuses the last token (409 →
`last-token`). `renameDevice(gid, hash, name)` is the
`PATCH /v1/tokens/{hash}` of the protocol: it cleans the name the way the
server does (line breaks → space, trim, ≤`DEVICE_NAME_MAX` code points —
longer throws `bad-name` before any request), answers the server's entry,
and maps 404 → `unknown-device`, 405/501 → `rename-unsupported` (a server
from before the endpoint) and 400/413 → `bad-name`. `self` in `listDevices` is server-computed, and its
`lastSeenAt`/`kind` pass through untouched. A minted pairing code carries
`invite: true`; `getSyncCode` (this device's OWN token) never does — a
redeemer retires an invite token once its own works, so a flag on an own
code would cut a live device off (test-pinned). The browser is such a
redeemer (since `2026-11-05c`, like gymii-cli): on an invite
`pairWithCode`'s FIRST request is `GET /v1/tokens` — the server records a
sighting only after answering, so `self.lastSeenAt` there means someone
used the code before — then it mints its own token under the invite's
name, syncs with it and retires the invite, so a code left on a screen or
in a terminal's scrollback is dead once it paired. A seen invite is
shared, never cut: the browser mints alongside ("… (another device)"),
leaves the invite alone and answers `shared: true` for the card to say
so. A sighting this page caused itself (a try that failed further on, e.g.
Replace refused) is no second device: the module's `askedInvites` set
remembers the invites asked about here, so the retry still retires (a
reload forgets — then it mints alongside, the cautious side). The retire
is a debt in the config (`cfg.retire`, the invite's hash, never in a
code): `syncNow` pays it after every sync that works until the server
answers 2xx, 404 or 409, so an offline moment right after pairing leaves
no second token under the same name for good. A server without the token
API, one that records no sightings (no `lastSeenAt` on ANY token — the
inviting device's own is always seen; there a used invite cannot be told
from a fresh one, and an older-build device may hold it), or an answer it
cannot read falls back to adopting the code's token as before — only a
refusal is final.
So a code can be dead when it arrives: `pairWithCode` keeps nothing when
its first sync answers `auth` — config and key go back to what they were
and it throws `code-used`, never a "paired" gym on a dead token.
`pairWithCode(gid, code, { mode })` also says what becomes of the records
the gym already holds (`PAIR_MODES`; the card asks only when there are
any): `merge`, the default, is the union; `separate` pairs a NEW gym
(epoch-0 placeholder entry as in adoption, active afterwards) and leaves
the old one untouched and unsynced; `replace` probes the blob first
(missing → `gone`, unreadable → `decrypt`, unreachable → `offline` — and
nothing local touched), then empties the gym through store's
`clearGymData` — NO tombstones, so the server loses nothing, and pending
local ones go with the rest; the workout in progress stays — and
re-stamps its entry to epoch 0 so the server's name wins. A refusal after
that puts the records back (`separate`: the new gym goes again). Every
mode answers `gid`, the gym that syncs now. `describeSyncCode` reads a
code's server and mode for the card without its token or passphrase. The Sync
card's backup hint (settings.js `backupHint`) reads that list at most
once per 10 min per gym, cached in module state so re-renders neither
refetch nor drop it; only `kind:"backup"` ever triggers it. The same
cached answer paints "Connected devices" — every token on the account,
always on the card (no fold since 2026-12-17: the user wants the overview
in sight), with a count, ONE "Edit" per row and "Refresh device list" for
a fresh answer. Edit unfolds that row in place (`editingDevice`, module
state — one row at a time): a name field with chips, Save / Cancel, and
for every device but this one the two-tap "Revoke this device" — the
destructive action is hidden behind Edit, never on the row. Save calls
`renameDevice` and writes the server's answer into the cache; an
unchanged name just folds. The list is re-painted whole by every writer,
so its clicks are ONE delegated listener on `#sync-devices-body`, and
`paintDevices()` carries the typed name, focus and caret across a repaint
of the row being edited (a background refresh must not eat a word).
THIS DEVICE comes first in the list (`selfFirst`, whatever order the
server lists tokens in), carries a "This device" badge and a tinted row
(`.device.self`): knowing which row you are holding is what makes the
other rows readable.
THE CODE PANEL (`#sync-codebox`, pairing code or this device's own code)
replaces the two buttons that opened it, so it carries its own way out:
"Done — hide the code" re-renders the card and reloads the device list
after a pairing. Copy answers in the panel's own status line
(`#sync-code-msg`), under the button — never in `#sync-msg` above the QR. Both writers
(the background refresh and Refresh) write only into the cache
slot that was current when their request went out — sync off empties it,
so a late answer never comes back under a new setup — and paint only
while their gym is still active. The QR on the
pairing code is `app/js/qr.js` (hand-written encoder, byte mode, EC M, SVG
string — hard black/white, cameras need the contrast) wrapping
`<app-url>#pair=<code>`; app.js intercepts `#pair=` BEFORE the route
lookup, parks the code via `setPendingPairCode` (the focusMachine
handoff) and `location.replace('#settings')` so the credential never
enters browser history — Settings prefills the field and runs Pair
itself (since 2026-12-17, the user's call: a camera scan should pair),
except in an Apple browser tab (below). The camera opens that link in the BROWSER, and on Apple
devices a Home Screen web app keeps its storage apart from the browser's
(WebKit, by design): pairing the Safari tab leaves the Home Screen gymii
unpaired. So in an Apple browser tab (`navigator.standalone === false`,
Apple's own flag, absent elsewhere — Android's installed PWAs share the
browser's storage) Settings also renders a "Sync code received" card on
top with the code and "Copy sync code", the bridge into the Home Screen
app; the tab only prefills and can still pair itself below — never by
itself, because pairing the tab would REDEEM an invite, retiring its
token before the copied code reaches the Home Screen app. There
"Paste sync code" (`canPaste`: `navigator.clipboard.readText`) closes the
loop in one tap: it reads the clipboard, takes the code out
(`pairCodeFrom`) and runs Pair. The card lives one render, like
`codeOnce`, and its Copy never re-renders, so the on-screen code stays as
the fallback for a refused clipboard. The way around that detour is the
in-app scanner (§ app/js/settings.js, decoder § app/js/qrscan.js): the
gymii that scans is the gymii that pairs, so a Home Screen app reads the
QR itself — another device's, or the one `gymii-cli invite` prints in a
terminal. Discovery (`listRemoteGyms`/`adoptRemoteGym`): unknown blobs
probe-first — plain adopts directly, encrypted needs that gym's own
passphrase (per-gym keys), a wrong one leaves no local state; the
adopted placeholder entry is re-stamped to epoch 0 so the blob's real
name wins the LWW merge instead of being pushed back out. The
Settings-tab badge (`#sync-badge`, app.js `updateSyncBadge`) feeds on
`syncHealth()`/`onSyncActivity` — accent = pending, danger = error.

## `app/js/qrscan.js`

The reading half of qr.js, for Settings → Sync → "Scan QR code". Pure —
an RGBA frame in, text or null out — and its only import is qr.js: the
GF tables, the block table, the masks, the format and version words and
the function-pattern map are qr.js's exported ones, so a symbol qr.js
draws is one this reads by construction, and the spec lives in one place.
Hand-written because Safari has no `BarcodeDetector` and an iPhone is the
device that needs it; a library would be the shipped app's first
dependency. Scope is what gymii and gymii-cli write — byte mode, level M,
versions 1–15; anything else answers null like a blurred frame, and the
scanner keeps looking.

The pipeline is ZXing's shape. Binarisation is jsQR's (8 px blocks, a
black point per block, the mean of the 5×5 around it), so glare and a
vignette are fine, plus a 1 px vertical closing. Finders by the 1:1:3:1:1
run signature, cross-checked down and across — and the cross-check first
closes light gaps under 45 % of a module inside dark runs: a terminal
whose line spacing leaves a hairline between text rows runs it straight
through every finder's core (the row boundary falls inside the core),
several pixels high once the QR fills the frame. Trios are ranked by
size, legs and right angle; the cross product gives the orientation, and
a mirrored symbol reads transposed. The bottom-right alignment pattern is
found by 5×5 template score (≥ 22 of 25) around two guesses: the
parallelogram, and a perspective one built from the finders' own module
sizes (projective weight √(size at TL / size there)) at the module size
predicted there — under keystone the parallelogram alone was 7–11 modules
off, and a symbol held at an angle read nothing. Then a homography from
the four points, module-centre sampling, format info by Hamming distance
≤ 3 (BCH keeps L/Q/H words out of reach), version info from v7 (a
mismatch retries at the size it names), unmask, de-interleave,
Reed-Solomon (Berlekamp-Massey, Chien, Forney, syndromes re-checked, so a
miscorrection never returns text), and the byte segment via TextDecoder.

Cost: 15–40 ms per 640 px frame on a desktop, sensor static the slowest.
test/qrscan.test.mjs is the contract: every symbol comes out of qr.js and
through a synthetic camera — rotation, keystone, noise, a glare gradient,
mirror, inversion, a terminal's half blocks with hairlines and tall
cells, scratches up to and past what Reed-Solomon carries.

## `app/js/app.js`

FRAMED, IT DOES NOT RUN. A meta CSP cannot carry `frame-ancestors` and
GitHub Pages sends no headers of ours, so app.js checks
`top !== self` before anything else and, inside someone else's frame,
replaces the shell with one "Open gymii" link (`target="_top"`) — no
router, no sync, no storage writes. An invisible gymii under a decoy page
could otherwise collect the two taps of a guarded delete or of "Show sync
code". `smoke/boot.spec.mjs` frames it and pins that.

Hash-router, renders views into `#view`. `#view` spans the WINDOW and makes
its 560px column with padding (`--gutter`, style.css): the scrollbar sits
on the window's edge and the wheel works over the side gutters — a
centred `max-width` scroller put its bar mid-window on a desktop. The
tabbar pads by the same gutter, so its tabs stay under the column.

A DESKTOP WINDOW (from 960px wide; style.css § "desktop window" — CSS only,
no JS knows about it) is the same app with three changes. The tabbar is a
RAIL down the left edge: the same `#tabbar` element, `body` gives it room
with `padding-left: var(--rail)`, so `#view` still ends at the window's
right edge. A view that brings `.cols` gets a wide column (`--col: 1120px`
via `#view:has(.cols)`) and sets the wrapper's children side by side:
History's card rows (`overviewRows`), AI, and — with `.col` wrappers that
each hold several cards — Settings, the Gym page, the start screen, the
workout overview, the plan builder (plan left, "Add from your gym" and the
save buttons right) and Workouts (the calendar `.side-stick` left, the list
right). The LOG screen is `.cols` too: its form, and beside it `.log-side`
— the workout's exercise rows (`planRows` / `wirePlanRows`, the overview's
own card, the block being logged marked `.here`), `display: none` on a
phone like the hub's `.hub-desk`. On a
phone `.cols` / `.col` are plain blocks, so SOURCE ORDER is the phone's
order: put a card where it belongs on the phone and pick its column by
which wrapper it sits in. Every other screen (a machine's card, the bind
screen, the plans list, the tour) stays one 640px column — and starts at
the WIDE column's left edge (`--edge`), not centred: going from a
two-column screen into a form must not move the page's left edge. The rail
carries one entry the phone's tabbar does not: `#gym` (`a.rail-only`) —
on a phone the Gym stays a tile of the hub. The Train HUB is the one screen that renders
more for a desktop than a phone shows: under its tiles `renderHub` appends
`.cols.hub-desk` — the shared "Planned workouts" card (`planListCard`, the
start screen's own) beside the latest five workouts — which is
`display: none` below 960px. Still no JS reads the width: the markup is
always there, CSS decides. On a phone the tiles ARE the hub; the rest would
only push them apart. The floor plan editor keeps the rail (it costs
the plan no height) and, from 1200px, is a grid on `#view`: plan left,
`#props` right, both sticky, rows NAMED because `#gym-back` is
`display: none` there and an auto-placed Find row would take its free row.
`--gutter` is restated on `#view` in that block: a custom property resolves
where it is declared, so the `:root` one never sees a view's own `--col`.
Hover feedback is a separate `(hover: hover)` block — on a touch screen a
`:hover` sticks to the last thing tapped. `smoke/desktop.spec.mjs` pins the
rail, the columns, the breakpoint and the editor's grid. A KEYBOARD is
handled once (`initKeyboard()`, ui.js, delegated): Escape closes an
overlay, else leaves a field, else clicks the innermost visible
`.back-row`; ↑/↓ in a stepper field click its own + and −; Enter in a
stepper field of the log form clicks `#log-set`. Every key presses a
control that is on screen — no second code path. Focus rings for buttons
and links sit behind `(hover: hover) and (pointer: fine)`. MINIMAL MODE swaps the Train
ROUTE's renderer: with the device-local `settings.minimal` on, `#train`
renders app/js/minimal.js's `renderMinimal(view, { entry: true })` instead
of `renderTrain`, and route() puts `body.minimal-mode` on, which hides the
tabbar (and drops #view's bottom room for it); every other route — #history,
#settings, #gym, a `#pair=…` deep link, #tour — renders as ever, with the
tabbar, and the class comes off. The switch (ui.js `minimalToggleHtml` /
`wireMinimalToggle`: the Train hub, the workout overview, the Minimal view's
head) writes the setting and calls ui.js `reroute()`, which dispatches
`gymii:reroute` on window; app.js listens once and runs route() again —
same hash, no reload, no history entry. An event and not a call because
app.js imports every view: a view importing the router back would be a
cycle, and train.js must not import minimal.js either (minimal.js imports
train.js). The overview carries the switch as well as the hub because a
running workout never shows the hub: without it, a workout continued in the
full view could not go back. The `#gym`
route is deliberately NOT in the tabbar (the map is a setup tool, not a
daily surface — user decision); it is reached via links in onboarding,
Settings and the Train hub's Gym tile. Don't re-add the tab. `#tour`
(app/js/tour.js) is a route without a tab too. On a device's FIRST start —
the route would open Train, `settings.tourSeen` is unset and train.js's
`isFirstRun()` holds (no workout, plan, builder or machine) — route()
`location.replace('#tour')`s instead, so the tour comes before the
first-run screen exactly once; a deep link (#gym, a pairing QR's
#settings) goes where it points. route() clears the tour's tab marks
(`spotTabs([])`) on every route change, so a tab tap out of the tour
takes them along. A route is
an OWN key of `routes` (`Object.hasOwn` — `#toString` found the
prototype's and rendered blank), anything else is Train; a malformed
`#pair=%E0` is caught (URIError) and scrubbed to `#settings` like a good
one, instead of throwing before the first render. The
tabbar shows an emoji icon over each label with a Material-style pill
behind the active tab's icon — pure CSS off the existing `.active`
toggle, no router logic involved. Before the first render it calls ui.js's
`applyTheme(getSettings())`: `settings.theme === 'black'` (Settings →
Display, "True black") stamps `html[data-theme="black"]`, whose CSS block
only redefines `--bg`/`--surface`/`--surface-2`/`--border` (plus a black
rest overlay) and paints `meta[name=theme-color]`; anything else is the
default dark theme. Device-local — not in merge.js's `USER_SETTINGS`, so
it neither syncs nor moves the settings stamp. Chart and map colors were
re-validated against #0a0a0a and #000 (same single deutan WARN as on
#171c22, covered by numbers and labels). The FIRST paint is covered by
`app/js/theme-boot.js`, a classic (non-module) script loaded synchronously in
`<head>` before the stylesheet: for `settings.theme === "black"` it stamps
`html[data-theme="black"]` and paints `meta[name=theme-color]` `#000000`
before the deferred app.js runs; any other value, corrupt JSON or blocked
storage does nothing (never throws). It repeats ONE decision of
`applyTheme`, which stays the owner; `test/sw.test.mjs` pins that both
agree, so a new theme value must change both.

## `app/js/tour.js`

The guided tour: six steps (`TOUR_STEPS` — welcome,
the training loop as a four-line strip, plans, the optional map, History +
AI, Settings), a screen in `#view` like every route — NOT an overlay,
so nothing traps focus or blocks a tap, and the tabbar stays usable.
The tab a step talks about pulses (`#tabbar a.tour-spot`, `spotTabs`).
Opening it (route entry) resets to step one and marks
`settings.tourSeen` — device-local, not in merge.js `USER_SETTINGS`, so
no sync stamp moves; whoever leaves by a tab tap has met it, and the
first-run screen offers it again. Step one asks kg/lbs only when the
caller passes `askUnit` (app.js: `isFirstRun()`): with data on the
device the question would convert a whole history from inside a
walkthrough. The chip goes through `setUnit`; an untouched DEFAULT step
follows the unit (2.5 kg ⇄ 5 lbs) where setUnit's conversion would give
5.5 — a step someone chose converts as usual. Skip (every step but the
last) and "Let's go" call `onExit` — app.js `location.replace('#train')`,
so Back never walks into the tour again. Reached again from Settings →
Help (`#tour-again`) and the first-run screen's "Other ways in".

## `app/js/ui.js`

Shared helpers; owns the keyboard. `initFocusCentering()`
(wired once in app.js) centres every focused field in the VISIBLE band
once `visualViewport` settles — a field-to-field hop fires no resize, so
focusin settles 300 ms later, skipping a field `preserveFocus` merely
handed back — with its context when that fits (`[data-focus-context]`,
else the nearest `.card`; the log form carries the attribute so steppers
AND the log button land together), and pads #view by `--kb` while the
keyboard is up: #view is the only scroller, without that room iOS pans
the window ("the page jumps"). `keepInView` switches to the same centring
while the keyboard is up. The Train tab renders hub, start, plans,
builder, bind, log, overview and onboarding into one container, so
`screenKey()` detects a screen CHANGE and resets the scroll to the top;
an unchanged key is an in-place update whose scroll belongs to the user.
`hintHtml()` renders one stats.js hint (see § app/js/stats.js).
`machineIcon(machine)` is the one glyph a machine is recognised by in
every list — PRESENTATION, nothing stored, so it lives here and not in
store.js (it imports `MUSCLE_REGIONS` from there; ui.js imported store.js
already). Data-driven: a cardio machine by its label (`CARDIO_ICONS`,
first pattern that matches wins — treadmill/run 🏃, bike/cycle/spin/
ergometer 🚴, row 🚣, stair/step/climb 🪜, ski ⛷️, swim 🏊,
elliptical/cross 🏃, none ❤️), a strength machine by the REGION of its
FIRST primary muscle (`REGION_ICONS`: Chest 🫁, Back 🧗, Shoulders 🤷,
Arms 💪, Core 🧘, Legs 🦵, Full body 🏋️ — the machine's own
`muscles[0]`, never the pick list's order), with no muscle in the pick
list bodyweight 🤸, else 🏋️. DECORATIVE: every surface renders it as
`<span class="machine-icon" aria-hidden="true">` and keeps the number and
the label as the information, so neither the 44px rule nor a text
alternative applies. In a badge row it follows the badge (the overview's
`.plan-row`, the builder's `.plan-item-head`, the list editor's row after
the number field) and in History's entry lines the number ("#14 🦵 Leg
press", read from the LIVE machine while it exists, else from the entry's
own type flags — entries snapshot no muscles); on the log screen's
`.machine-head` it opens the title LINE rather than standing as another
flex item; on the two sentence-like
controls — the Next button and the ↩ quick-switch chips — it TRAILS the
label, because "Next: #3 Leg press" is pinned as one text by a dozen
tests and B's "Try next:" reads the same way. The Gym card's `<h2>`
carries it too, so a chip tap shows the region change live.

## `app/js/map.js`

The shared floor-map renderer, split out of the editor so
train.js/plan.js never import from gym.js. `drawLayout()` draws every
map surface (editor, train mini-maps, builder); its `highlightId` opt
marks one machine `.locate` (white stroke, CSS pulse) and dims the rest
— visual machine state belongs here, never as post-render DOM pokes in
train.js. STACKING ORDER of the floor shapes comes from each shape's own
`z` (store's `MAP_LAYERS`), sorted stably so a shared layer keeps creation
order — never from the array order, because merge.js's `mergeById` returns
its items in unspecified order and a stack kept that way would not survive
the first sync (pinned in test/merge.test.mjs). Machines are deliberately
outside it: `fits()` keeps them from ever overlapping, and their number
must stay readable above every zone. Wall-snapped fixtures keep their own
layer on the wall. Layering also decides HIT-TESTING, which is the other
half of the feature — `hitPadSvg` only pads items under 44px, so a small
zone under a big one was unreachable until the big one moved back.
Its `unlockedId` opt is the EDIT LOCK: a selected item draws its
outline (dashed, `.selected-outline`) and nothing else; only the unlocked
one gets the solid outline (`.unlocked`) and the corner handle, and the
floor outline only hands out its vertex/midpoint handles while it is the
unlocked one. On a phone a tap that drifts used to shove a whole zone
across the floor, and the resize handle sat exactly where the thumb grabs
an item — both now need a deliberate unlock first (a double tap, or the
editor's Move toggle), and the same gesture takes it back (gym.js owns it).
The RESIZE HANDLE only goes on an item at least `HANDLE_MIN_ITEM_PX` (88px,
twice its hit circle) on screen — for a wall, its length. Its 44px circle
sits on the corner, and on a 22×18px machine (a 5×4 box on a 320px phone)
it covered the whole body: every grab RESIZED instead of moving, and the
thumb was blamed. A smaller item is sized by the item bar's −/+. Also exports `findMachineByNum`, the collision helpers
(`fits`, plus `overlapsSolid`/`freeSpot`/`WALL_SNAPPED` re-exported from
geometry.js, which owns the placement geometry because store.js's
`addMachine` places machines too; `snap()` rounds to geometry.js's `SNAP`, the
same constant `freeSpot` steps by, so a placed item lands where a drag
would), `snapDoorToWall`, `FIXTURES`, `ITEM_COLORS`. Its `path` and `pathWeights` opts draw the
walking-path overlay (view-only: the editor ignores them) — one line plus
arrowhead polygon per leg from stats.js's `workoutPath`, or, with
`pathWeights` (a `transitionCounts` map), one leg per transition whose
width follows its count. Legs are clipped at the machine boxes and
shifted to the right of travel so A→B and B→A run side by side. The
colour `#c08327` and every presentation attribute are inline, so the
overlay renders without the stylesheet; there is deliberately NO
`<marker>` (`url(#id)` collides when two maps share a page) — the
arrowhead is a plain polygon. In path mode machines drop custom colours,
as in usage mode, and those off the path dim. The machine's icon (ui.js
`machineIcon`, a constant glyph) sits as a small `<text>` in the box's
top-left corner in EVERY mode — editor, colors, usage, path, highlight —
at 0.55 × the number's font size, `pointer-events="none"`, and only where
the box is at least 3 units on BOTH sides (a 2×2 box has no room beside
its number). Its class is `.machine-glyph`, deliberately not the span's
`.machine-icon`: that CSS rule's 18px font-size would size an SVG text in
user units. It imports `esc` and `machineIcon` from ui.js and the
placement geometry from geometry.js (which imports nothing) — keep it
free of gym/train/plan imports so the cycle cannot reappear. Every id
interpolated into an attribute goes through `esc()`, and so do colors
and machine numbers; geometry is drawn from a `Number()` copy
(`numericGeometry`): ids arrive from community template FILES off the
network, and a layout stored before `isValidLayout()` checked them
(store.js § untrusted input) may still hold one that ends the attribute.
`snapDoorToWall` rounds its result to one decimal — an unrounded float
would be a new value on every save, and `saveLayout` stamps what changed,
so sync would see edits nobody made.
train.js additionally imports ONE thing straight from gym.js — the
`focusMachine` edit handoff — which is fine exactly as long as
gym.js never imports from train.js/plan.js (the direction the map
split exists to prevent).

## `app/js/gym.js`

The Gym screen and its floor-plan editor (renderer imported from map.js).
TWO MODES, one closure (`mapOpen`, `setMapOpen()`): the PAGE — Machines
card first (`#machines-add` leads it, as "+ Machine"), then a Floor plan
card holding a read-only `#floor-preview` (a tap there opens the EDITOR,
with the machine it hit selected — swapping the page for that machine's
card made the plan the thumb had just tapped vanish) and `#map-open`, then the Brand card (~16 chips: above the plan
they pushed it a whole screen down), Location and Templates (the layout
name lives there) — and the EDITOR, `#map-editor`, shown in its place: add
buttons, the plan, the item bar, the find row and the Floor card. The
plan was the screen's first thing and the least important one, and on
a 320px phone a 3×2 machine is ~13×9 px — a drag on it was a lottery.
`setMapOpen` puts `map-editing` on `<body>` (CSS hides the tabbar, app.js
`route()` drops the class on EVERY route, so leaving the Gym from the
editor never strands the app without its tabbar), resets drag/tap state,
and on the way out drops a selection that only exists on the plan
(zones, walls, outline) and every lock. The machine card on the page
starts with "‹ All of the gym", ends with the same way back (`#props-close`,
in the editor "Done with this machine": deselects — the card is three
screens long), and offers "Show on the floor plan"
(`#props-map`: opens the editor on it, pulsed). Unlocking happens only in
the editor: `addItem` from the page just opens the card. A new wall asks
`freeSpot` for an 8×2 strip and sits on its middle line: a wall is no
solid item and may cross anything, but born mid-floor like the machine
before it, it read as a strike through that machine.
THE ITEM BAR (`#item-bar`, ONE delegated click listener, contents
replaced per render) sits right under the plan — above the Colors/Usage
chips, so the arrows fit a 568px-tall screen — and names the selection
with a `#item-move` chip (`aria-pressed`) that toggles `unlockedId`, the
same state as the double tap. While unlocked it shows a D-pad (`nudge`:
one `SNAP` unit per tap; a machine/zone that would overlap hops over the
neighbour to the next spot that `fits()`, stopping at the floor's edge;
wall-snapped fixtures re-snap to their wall; for the outline it moves the
picked corner `selectedVertex`) and −/+ size buttons (`resize`: a wall's
length along its axis, a wall piece's width around its centre, else
width/height, refused when it would not fit) — and for a wall a Turn
(`turn`: a quarter clockwise around its start, refused rather than
shortened when the end would leave the floor, so four turns give back the
wall it was; a short wall has no end handle any more, so this is its way
to change direction). Every step is one `save()`,
so one undo entry. DRAG FROM ANYWHERE: with an item unlocked, a
pointerdown that misses it starts a RELATIVE move of that item
(`drag.pending` holds the down point); only once the contact travels past
`TAP_SLOP` does it move — a contact that never travels is replayed as an
ordinary tap (`tapOn(..., deferred = true)`, which selects but never
counts toward a double tap), and a `pointercancel` replays nothing.
An empty floor (no machine, no shape) explains itself ON the floor:
`#floor-empty`, an overlay inside `.floor-wrap` toggled by `redraw()`,
so it goes with the first item and comes back with an undo to nothing
without shifting the toolbar the thumb just used; its "Load a
ready-made gym" closes the editor, presses the Templates card's
`#load-template` (the page shows while nothing is selected) and scrolls
to it.
Polygon outline with vertex/midpoint editing; wall-snapped fixtures
(entrance/door/window) glue to the nearest wall segment with rotation +
flips. EVERYTHING ON THE MAP STARTS LOCKED — machines, zones, walls,
fixtures AND the floor outline. A single tap only selects an item and opens
its card; `unlockedId` (TOGGLED by a double tap within `DOUBLE_TAP_MS` on
the item BODY — the same gesture locks it again, so getting back to a safe
map never means hunting for empty floor to tap; also cleared by `select()`
on any selection change, and never persisted: re-entering the Gym is always
a read-only starting point) drives map.js's handles AND the pointerdown
guard, which starts no drag at all — neither move nor resize — on a locked
item. A freshly added item is unlocked (`addItem`): you just made it on
purpose — in the editor; from the page it only opens its card. The item
bar's Move chip names the current state.
A DRAG IS NOT A TAP: `lastTap` carries the down point and pointermove drops
it once the contact travels past `TAP_SLOP`, or two quick drags on the same
item would pair into a double tap and lock it again mid-arrangement.
The Layer chips (`layerRow`/`wireLayerRow`, shared by the zone and
wall/furniture cards) write `item.z` — deleted when Normal, so exports stay
clean. Machines and wall-snapped fixtures deliberately have no layer row.
The machine's text fields (the card's label, model and doc link; the
list's label and model) stage every keystroke in `staged`
(`${id}:${field}` → text), NOT in the machine, and commit on `change`
through one table, `MACHINE_TEXT` (trimmed; an empty label falls back to
"Machine N"; the model is absent when empty). A re-render prints the
staged text back as typed, because a chip tap re-renders the card and iOS
does not blur the field on it. `save()` commits every staged field first,
so whichever control saves, a field is persisted exactly as its own
`change` would write it, never `''` or untrimmed; the later `change` then
changes nothing and records no undo step. Undo/redo drop staged text. A
field abandoned without a blur keeps its raw text until its next `change`
or an undo. The gym's own text fields on the overview card (address,
postcode, city, country, layout name) stage the same way under the
stand-in `GYM` and commit through `GYM_TEXT`, which writes into the LIVE
layout (an undo replaces the layout object).
BRAND: the page's Brand card (below the plan) owns the `MACHINE_BRANDS` chips +
free text (`#gym-brands`, writes through store's `setGymBrand`; typed
text goes through `matchBrand`; a hint line counts the brands machines
carry as their OWN — `ownBrand`, so a copy of the gym's is not listed).
The page re-renders itself now (brand chips, list edits), so the
Templates card's browser comes back when it was open (`tplOpen`) — from
the manifest fetched once per open (`tplManifest`; "Load template…"
fetches afresh), and its panel is wired ONCE per node (`dataset.wired`,
delegated click/change): a second click listener from a second fill
armed AND confirmed a template in one tap. The two-tap guard protects a
layout: a gym with no machine and no shape loads on the FIRST tap
(`nothingToLose`), and the panel's note drops its "replaces the current
layout" there. A load ends at the top of the page (`apply`), not at the
foot of the new gym where the Templates card is. FLOOR SIZE: the width/height
steppers (and the card's Number) are `numberStepper`s — a `<label for>`
BESIDE the stepper, never a `<label>` around it, which handed a tap on
the text to the "−" button; each ± carries an aria-label ("Decrease
floor width"). The floor shrinks only down to what is on it
(`itemsExtent`, min 20) — an item past the new edge was drawn off the
floor where no tap reaches it — and `#floor-msg` says why in place. A
wall piece (door, entrance, window) reaches only to its CENTRE: it sits
centred on its wall, so its box pokes past the edge by design, and read
by that box a "−" once made the floor larger. The size never grows on a
shrink, and an item without a position reaches nowhere (no NaN floor).
`redraw()` runs per pointermove, so it reads no storage: the map mode is
closure state the Colors/Usage chips keep current, the Usage counts are
computed once per editor render (`usageCache`). The
machine card shows the resolved brand as ONE LINE (`.brand-line`) with a
`.linkish` "Different brand?" inline; `brandOpen` (closure state, reset in
`select()`) folds out a search field that filters the chips IN PLACE on
`input` (no re-render — that would fight the keyboard) plus a Set button
that stays `hidden` until the text matches no chip (case-insensitively —
and the global `[hidden]{display:none !important}` rule in style.css
exists because `.btn`/`.chip` set `display` and an author rule beats the
UA's `[hidden]`, so the button and the filtered chips stayed visible).
Typed text lands on an existing spelling (`matchBrand`); picking or typing
the gym's own brand deletes the machine's field — absent, never a copy;
a machine that already carries the gym's brand by name reads as the gym's
(`ownBrand`). THE NUMBER (`changeNum`, the card's
stepper and a list row's field): a TYPED number that another machine has
is refused, with a line saying whose it is. A ± STEP instead walks on to
the next free number in its direction (`stepDir`, set by a capture-phase
click listener on `props` — ui.js's document-level stepper handler raises
`change` synchronously inside that click — and cleared right after): in a
gym numbered 1–17 every step used to land on a neighbour and be refused.
Below #1 there is nothing free, so "−" stays put. A DEFAULT LABEL
("Machine 7", what `addItem` gives) selects itself on focus — one
delegated `focusin` on `props` for the card's `#m-label` and the list's
label fields — so the first key replaces it; a label somebody typed keeps
its caret. MUSCLES: one chip row
per `MUSCLE_REGIONS` entry (`.chip-group`), muscles outside the pick list
(an imported template's vocabulary) get an "Other" row so they stay
toggleable. SET GOAL: the card's "Sets per visit" number field `#m-sets`
(type number, a plain field and not a stepper — a ± could not say
"inherit") is store's `machine.targetSets`: its placeholder "(3)" is the
app default it inherits while empty, a whole number from 1 up pins it,
empty (or anything else) deletes the key; committed on `change` through
the local `save()` like `#m-num`, hidden for a cardio machine (no goal
there). Typing can NOT empty it (an armed field restores its number on a
blur without input), so a pinned goal shows "Set for this machine. Use
the default (3)" (`#m-sets-pinned`, a `.linkish` `#m-sets-default`) —
the way back to inheriting; field and line update in place, never
through a card re-render (a `change` fires inside the next tap). Per-exercise goals (`exerciseSets`, written on the log screen's
"Keep N sets for #7 · Curl") are only READ here, as one muted line "Per
exercise: Curl 4 · Row 2"; removing an exercise chip prunes its entry
and deletes the map when empty (locker-style, like the list itself).
The list editor gets nothing of this. THE OVERVIEW
(`machineOverviewHtml`, `#machine-overview` on the Machines card while
the list editor is closed): every machine as one `.mach-row` button —
number, label, primary muscles — sorted by number; one delegated listener
opens the tapped machine's card (`select(id)`, view to the top). Before
it a machine's card (grips, exercises, settings — nothing the list editor
has) was reachable only by knowing its number for Find or by hitting it
on the plan. It folds at `OVERVIEW_ROWS` (8) behind `#overview-all`
"Show all N machines" — never for a single extra row — so a big gym does
not sink the Floor plan card; `allOpen` keeps it unfolded for this
renderGym, like `listOpen`. Every label, muscle and id goes through
`esc()`. THE LIST EDITOR (`machineListHtml`/`wireMachineList`, behind
the Machines card's "Edit all machines" button, `listOpen` survives map
round-trips within one renderGym): every machine as one row — number and
label inputs, Type and Brand `<select>`s (the empty brand option IS the
gym's brand; the options are every brand in use anywhere in the gym plus
the pick list; "Other…" reveals the row's own text field without a
re-render, so the select keeps showing it, and the text typed there is
staged in `otherText` (id → text) so a re-render from another row renders
it back into ITS row, still open), a `model` field (staged like the
card's fields, `MACHINE_TEXT`),
its muscles as chips in ONE fixed order (the pick list's, `rowMuscles`)
that a tap cycles primary → secondary ("½ ✕") → removed, named by the
muscle alone (`aria-label`; `aria-pressed` says the state once — true =
primary, mixed = secondary), so the chip stays under the thumb for its
second tap,
plus an add-`<select>` (adding a muscle as primary drops it from the
secondary list) whose `<optgroup>`s are the regions (a region with
nothing left to pick is no header). Four delegated listeners on
`#machine-list` (input/change/click/keydown) instead of one per control,
because a muscle change re-renders the whole list — followed by
`keepInView` on that row's muscle select, which the grown chip row above
would otherwise push down, and — only when the control HAD the focus (a
keyboard or screen-reader user; a phone tap never focuses a chip, and a
programmatic focus there could pop the picker or drop a typing keyboard)
— by a FOCUS that would otherwise fall to `<body>`: after an add the
select keeps it, after a tap the chip of the same muscle while it is
still on the row, else the chip that moved into its place (else the
select); the label is staged like the card's. Same flag/brand invariants as the card (flags deleted, never
false), same `save()` — undo covers it. The
Location card holds `meta.postcode` and an `#gym-osm` search link built by
`osmUrl()` (exported for the tests) — the card is NOT re-rendered on a
meta edit (that would fight the keyboard), so `bindMeta` refreshes the
link's href and `hidden` by hand.
Find-by-number row (on the page under its header, in the editor under the
plan, hidden there while something is selected — the item bar names it):
a hit selects the machine (props open) and pulses it via `highlightId`; the next pointerdown on
the map clears the pulse, and so does the Move chip (`toggleMove`) — the
pulse dims every other machine, exactly the ones to steer around. `focusMachine(id)` is the in-memory handoff
for the log screen's ✏️ button (same pattern as train's
`openPlanBuilder`): the next `renderGym()` consumes it — selects the
machine and pulses it via the same find mechanism, silently dropping a
stale id. While a workout is active the header shows a "← Back to your
workout" link, whichever way the Gym was reached; without one it
shows a plain "‹ Train" back row to the hub instead. Undo/redo =
one entry per completed edit via the local `save()` wrapper — every
mutation must go through `save()`, never `saveLayout()` directly. An
entry is what the edit CHANGED (`layoutDiff`: each machine and shape by
id, each of name/grid/meta/outline), never a snapshot. The engine —
`layoutDiff`, `applySide`, `foreignOnly` — is `app/js/layoutdiff.js`, pure
and import-free like merge.js, pinned directly by
test/layoutdiff.test.mjs; gym.js owns only the history stack and when
to call it. The editor's other pure helpers (`MACHINE_TEXT`, the
colour/layer rows, the list editor's muscle/type helpers) sit at module
scope above `renderGym`, which keeps only what closes over its state. `save()` first
takes in what another writer stored since the editor's render (a sync
pull, Train teaching a grip: `getLayout()` in the tap,
`foreignOnly(layoutDiff(lastSaved, stored), changes)` applied with
`applySide`), so the first edit after a pull no longer tombstones a
machine the pull brought in; the edit's own keys win and its undo entry
stays its own. When what it took in touches the open machine or a gym
field, it re-renders the card too (a text field's `change` saves without
re-rendering; renderProps never calls save(), so this cannot recurse) —
but only once the gesture is over: a text field's `change` fires inside
the NEXT tap's pointerdown (the focus moves there), and a card replaced
right then detaches the control that tap is about to click or the field
it is about to focus (tap lost, keyboard dropped). `requestCardRefresh`
waits for the pointerup while a pointer is held on the card (a mouse),
else for the end of the current event sequence via `setTimeout(0)`
(touch raises pointerup BEFORE the synthesized mousedown that blurs the
field); any explicit renderProps() in between satisfies it, so a chip
tap that draws the card anyway causes no second render. The pointer is
watched on `props` (it dies with the mount; `root` is the persistent
#view, where a listener would outlive the editor and pile up per visit)
and its release on `window` for the gesture only, so a mouse released
outside the card still ends it. An
edit to a machine another device deleted meanwhile brings it back — the
edit wins (user decision 2026-10-13). Undo and redo read the stored
layout IN THE TAP too and write only their parts, objects key by key (`applySide`): a machine
another writer added since survives, a key it changed survives unless the
edit changed that key, a machine it deleted stays deleted, and an undone
delete comes back at its old index. A save that changes nothing writes
nothing and records no step. A two-tap Delete scrolls the view back to
its top: the plan the item left and the Undo button are both there, and
the button itself sits at the foot of a long card.

## `app/js/settings.js`

The Settings tab (units, gyms, backups, the Sync card; the gym's own
screen is a link inside "Your gyms" — "Edit this gym's machines and floor
plan" — no card of its own, the plan is not that important
— the sync half is docs/sync-plan.md; a Help card links `#tour`). `renderSettings()` is wrapped
whole in `preserveFocus` (every field in it is covered once). The Workout
card's steppers write one settings key each on `change`: the rest timer
(`#rest-seconds`, whole seconds from 0) and "Sets per exercise"
(`#default-sets`, step 1, min 1 — `settings.defaultSets`, the last level
of store's `setGoalFor`, so it syncs like `restSeconds`); a whole number
from 1 up, unreadable text keeps the value it had, and the field is read
through `fieldValue` like the weight step (an armed field left empty
still means what it showed). The weight step is a decimal TEXT field
(§ app/js/history.js, "12,5").

The pairing scanner (`#sync-scan`, unconfigured Sync card only) renders
only where `navigator.mediaDevices.getUserMedia` exists — secure contexts,
so never next to the unencrypted variant. One camera session, module-wide
(`scan`): every render stops it first, the decode loop stops it once its
`<video>` has left the DOM (a tab switch), and `visibilitychange` to
hidden stops it — the camera light never outlives the view. The loop
decodes the centred square of the video (≤ 720 px, every 120 ms after the
previous decode), the same square the preview shows (`object-fit:
cover`). A gymii code — `pairCodeFrom`: the bare code or a `#pair=` link —
fills `#sync-code` and presses `#sync-pair` itself: the scan IS the
pairing (2026-12-17 — a phone that had lost its gym needed the extra tap
explained to it). Pair's own path still decides: an empty gym merges at
once, a gym holding records unfolds the choice, a bad code is a message.
A `#pair=` LINK from the camera app pairs the same way (above), and
every result line names the server (`serverName`: "Paired with
sync.example.org."). smoke/pair-qr.spec.mjs runs all three ways in — camera
link, in-app scan, Paste — from a QR that device A really drew, against
a fake server with the real token semantics. Another QR keeps it looking, with a hint; the camera's
refusals (`NotAllowedError`, `NotReadableError`, anything else = no
camera) are messages that fold the panel. smoke/scan.spec.mjs stands a
`canvas.captureStream()` in for the camera.

Pairing a gym that already holds records asks first (`heldRecords()`:
workouts, plans, machines). Pair checks the code (`describeSyncCode`, a bad
one is a message at once), then unfolds `#sync-pair-choice` — rendered
hidden, only for such a gym — with the server it joins written INTO the
choice (the status line sits above the field, out of view once the choice
is) and nothing sent yet. "Merge both" leads as the primary button; "Keep
separate" pairs a new gym and leaves this one as it is; "Replace this
gym's data" is `btn-danger` behind the two-tap (its first tap re-renders
nothing) and downloads a full backup (`exportBackup`) before
`pairWithCode` runs (ui.js `download()` revokes its object URL a minute
later, not at once: WebKit reads the file after `click()` returns). While a
pairing runs, all four buttons (Pair and the three choices) are disabled —
one code, one mode. With the choice open, progress and refusals go to its
own `#sync-pair-msg` under the buttons; the result after success goes to
the re-rendered card's status line. Paired but not synced (offline after
Replace's probe) says the synced data is still on its way, never that it
arrived. Records that appear after the card rendered (another tab) leave
no choice to unfold: Pair re-renders, gives the code back to the field
and unfolds then. An empty gym pairs on Pair, as before. A code that
had been used (`shared`) says so in the result line and points to Devices.
"Turn off sync" says the token stays valid on the server: retire it from
another device. Turning sync off revokes nothing by itself — the token may
be shared (M1, or an own code re-used on a second device), and a copy of
this device's code kept as the "only key" must not die with it.

## `app/js/train.js`

Guided workout; under the log screen's machine head sit
the hints for THIS machine and exercise (progress) and this weekday
(busy, via stats.js `inBusyWindow` — an hour either side of the window,
reaching across midnight into the next weekday) — full width, not inside the head's flex row, where the 44px ↗
would squeeze the text — the rest overlay the rest hint, a plan row "· reorder?" when its
builder has a route hint (`planListCard`). `renderLog` reads the history
ONCE per render and hands that list down — the prefill and grip default
(store's `lastEntryIn` — the walk behind `lastEntryFor` — and
`lastGripIn`, both over a list already read), the hints,
the assist goal, `finishedToday` and `suggestNext`; a test counts the
storage reads. `active.plan` is a list of slots
`{machineId, exercise|null, grip?, target?}` (null = whole machine; no
grip = a WILDCARD that counts every grip, which is why old plans and
slots need no migration) — a repeat plans one slot per (machine,
exercise, grip) triple so "Next:" walks every exercise and grip, and a
slot strictly broader than a sibling is dropped (it would count the same
sets twice). `ensureSlot` can still grow one mid-workout ("no grip"
picked next to grip slots), so `slotEntries` gives each entry to the
NARROWEST slot that covers it — a wildcard counts every grip only while
no sibling names that grip — and such a grown slot (no target) without a
set of its own is idle like an idle free slot: no "Next" stop, no goal in
the tally. The log screen's slot is the exact triple, else the
gripless slot of that exercise, else the machine's first. The grip on
screen is `active.currentGrip`: absent = unresolved (resolveEntry takes
the first open slot here that names a grip, else `lastGripIn`, as long
as the machine still offers it), null = deliberately none (the chosen
chip tapped again), dies with the workout via `finishWorkout`'s
allow-list. A grip the plan does not cover grows a slot after its
siblings, like a fresh exercise; a grip switch is a new entry with its
own prefill. "+ Grip" (every non-cardio log screen — a lone chip where
the machine has no grips, else the Grip card's last chip) opens
`COMMON_GRIPS` minus the machine's own plus an "Other grip…" field; a
pick goes through `addMachineVariant` and becomes `currentGrip` in the
same tap, so a grip never needs a detour through the gym editor; a typed
name matching a known grip case-insensitively IS that grip. A cardio
machine gets no "+ Grip", but grips it already has keep their card —
resolveEntry still records them. The open picker is module state keyed
by workout and machine id (`gripPicker`), dropped by any render
elsewhere. Overview hub, per-machine
`restSeconds` (changed mid-workout it lands on the WORKOUT, see the rest
paragraph below), locker number, two-tap finish guard on TWO surfaces —
the overview's Finish button and 🏁 in the log screen's top line, because the
last set is logged on the log screen and the overview is two taps away. The locker is asked
where the workout actually starts: the start screen offers it up front
(module state `pendingLocker`, no workout exists yet — the next
`startWorkoutFrom` moves it onto the workout and clears it, whichever
way the workout then starts), and the log screen shows the same
one-line `.locker-ask` row (input + Skip) until the first set of the
WORKOUT is logged, the number is noted, or Skip sets
`active.lockerDismissed`
(transient — `finishWorkout`'s allow-list never copies it out). The
overview's locker card leads under the same condition; afterwards both
collapse to a `details.locker` row at the bottom of the overview
(directly above Finish, next to the `details.name-edit` row that
replaced the old leading Name card — naming is optional bookkeeping, so
it reads as "✏️ name" and expands to the same input + chips) — exactly
one `#locker-num` input exists in whichever of the four states renders
(start-screen note, log-screen ask, overview card, collapsed row), the
log-screen 🔒 header badge is unaffected. Both "no set yet" checks
share `workoutSetCount()`. Quick start
(`#qs-label`/`#qs-start`) is wired once
via `wireQuickStart()` — onboarding and the no-machines start screen
share it, incl. the logged-sets backstop. The rest beep plays through ONE
shared HTMLAudioElement (ui.js), deliberately NOT WebAudio: iOS mutes
WebAudio with the ring/silent switch but treats media playback like
music (YouTube keeps playing on silent), so the tones are rendered
into tiny WAV blobs at runtime (`renderWav`, cached per sound — no
audio assets ship) and played like a track. `primeAudio()` must
run inside a user gesture — `startRest()` (the log-set click) primes so
the element may be replayed when the timer fires ~90s later. It plays a
SILENT wav (a zero-frequency note renders pure zeros, asserted in the
tests): the earlier play-then-pause raced the `play()` promise and
audibly leaked the first note, so a tone fired right after "Log set"
and again at zero. The sound must only play at zero. The tone is `settings.timerSound`, picked from the
data-driven `TIMER_SOUNDS` via `playTimerSound()` — the Settings chips
preview each sound on tap (the tap is the gesture).
`ensureSlot(active, machineId, exercise, grip)` is the plan-slot growth the
log screen does on render (a free slot for a machine without one, a sibling
slot for a fresh exercise or grip at a scoped machine), exported so Minimal
mode grows the SAME slots for the sets it logs — the overview lists only
slots; `endRest()` is exported for Minimal mode too (a set logged there ends
a running rest like rest 0 here, and its Done stops the machinery like
finish()). `onTrainTab()` is false under `body.minimal-mode`: the Train pill
is active there, but renderTrain does not own #view.
`nextSetDefaults` is exported for the logic tests (same precedent as
`nearbyAlternative`) and Minimal mode's prefill; its behavior contract is pinned by the
"prefill matrix" block in test/train.test.mjs: once a set is logged
this workout its last set is the prefill — history (or a plan target)
only seeds the first set; a cardio set's `level` rides that same chain
and stays ABSENT when its source has none (the stepper then shows 0).
Quick-switch chips on
the log screen jump to the two most recently trained OTHER machines (by
newest set `at`). Slots started from a stored plan carry its target:
the log header shows it, the first-set prefill uses it (real logged sets
then outrank it). SET GOALS: every slot counts against a goal —
`slotGoal(slot, layout, s)` = `slot.target?.sets`, else store's
`setGoalFor(machine, slot.exercise, s)` (the exercise's, the machine's,
the app default of 3) — COMPUTED, never stored (a stored goal would go
stale when the setting changes mid-workout, and the tests pin the slot
shape by `deepEqual`); null when the slot is unbound, its machine gone,
or cardio (a bout is one set, never a tally). `slotDone` = goal ? count ≥
goal : count > 0, so "Next:" pulls the walk back to unfinished goals in a
free workout as much as in a planned one; every caller of
`slotDone`/`twinShare` (the slot's set count; `nextOpenSlot`, `planSlotIndex`,
`targetTally`, `resolveEntry`, the overview rows and picker, `renderLog`,
the rest's `nextUpLabel`, `nearbyAlternative`'s and the Closer line's
candidates) passes `layout` and the render's settings. `twinShare` deals
unclaimed sets by the goal (one for a slot without one), `targetTally`
counts every live slot with a goal (so a free workout's overview line
and finish message read "6/9 target sets" too), the overview rows read
"1/3 sets" / "✓ 3/3 sets" and the Exercises card header "2 of 5 done".
On the log screen `setGoal` IS the slot's goal: the log button counts
("✓ Log set 1/3"), the head line reads "Target: 3 × 10 @ 50 kg · set 1/3"
with a plan target and "Goal: 3 sets · set 1/3" (`#goal-line`) without
one, and once the goal is met the Next button takes over as the primary
action. A goal changed for THIS workout is the "Sets planned" stepper
`#set-goal` under Rest (not for cardio): `change` writes
`currentSlot.target = { ...target, sets: v }` on the WORKOUT via `saveLog`
— a sets-only `{sets}` is a legal target shape (no reps, so no prefill
from it; `fullTarget` is what the head line, the prefill and a twin's
overview row require), and neither handler re-renders (the + is under the
thumb): `paintGoal` refreshes the head line, the log label, the Keep link
and the Log set / Next roles in place, like `refreshLogLabel`. The "Keep 4
sets for #7 · Curl" link `#sets-keep` (`.linkish`, hidden while the value
equals `setGoalFor(machine, exercise, s)`) writes it through store's
`setTargetSets` — the exercise's when the slot has one, else the
machine's — and a value equal to what the level ABOVE resolves to (the
machine's goal for an exercise, the app default for the machine) DELETES
that entry instead of pinning it: the rest link's rule, one level deeper,
so a later change there still reaches it. TWINS — bound slots
with the same (machine, exercise, grip) triple, e.g. `#14 Leg press 3x10
80` plus `3x6 100` — see the same entries. Each logged set belongs to the
slot on screen when it was logged: the log button records the set's `at`
in `slot.logged` on every log, because a later bind can make any slot a
twin. `twinShare` counts those claims first (one set per stamp) and deals
only unclaimed sets in plan order (workouts started before the claims,
sets without `at`): each twin fills up to its `target.sets` (one set
without a target), the last one takes the surplus. So the heavy block may
go first, and binding a line that becomes the earlier twin takes none of
the sets already logged. `planSlotIndex` honours `active.chosenSlot`
while that block is open or every twin is done; a done chosen block
yields to the first open twin, because Next never offers a twin of the
screen it is on. Otherwise it is the first OPEN twin (all done: the last
one), so the second block's target takes over after the first — and its
first set is prefilled from that target, not from the previous block's
last set in the shared entry. A twin's overview row names its target
("Leg press · 3 × 6 @ 100 kg"), or two rows would read alike and the
heavy one could not be told apart. `active.chosenSlot` is the plan index an
overview row, a bind, Next or Busy? passes through `switchMachine`'s
`slot` option (Next and Busy? hand on the index of the plan line they
name, so a Next pointing at the later twin opens THAT block, not the first
open one); any other switch forgets it, and it dies with the workout via
`finishWorkout`'s allow-list. `nextOpenSlot` skips twins of the slot on screen, so
"Next" and "Busy?" point past the machine you stand at — and it skips a
FREE slot with no set: a slot grown by OPENING a machine (the log
screen's push, the overview picker's, `startWorkoutFrom`'s
`firstMachineId`, and a grip/exercise sibling spliced in after a free
first slot) carries `free: true`, and with nothing logged it is where you
merely stood, not a commitment (the overview still lists it as "open";
slots built from a source — plan or repeat — carry no marker, and the
tests pin both shapes by `deepEqual`). That is the user's ask of
2026-10-21: "Next" in a free workout named whatever machine was opened
last. The predicate is ONE helper, `idleFree(active, slot, layout, s)`
(`slot.free` and a `twinShare` of 0), and "Busy?" (`nearbyAlternative`)
and the "Closer:" candidates skip such a slot through it too (2026-10-22;
the two once still offered a machine merely opened) — a set on it makes
it a stop again for all three. `startWorkoutFrom` drops only exact repeats (same triple AND same
target), so both blocks survive a restart. A plan whose FIRST
slot has no machine yet starts with `binding: 0` — the workout opens on
"which machine is this?" rather than on an overview of rows to assign;
starting at a machine from the picker (`firstMachineId`) overrules it,
and `renderBind`'s stale guard covers a plan edited in between. The plan follower's
happy path is one tap per set: the log button always names what it logs
("✓ Log set 2/3 — 50 kg × 10", steppers update it live), and once a
slot's target is met the Next button takes over as the primary action
(log button demoted). `targetTally()` reports plan-wide progress on the
overview line and in the finish message, which leads with the duration
(`ui.js`'s `minsBetween()` — the overview line and History's `minsPart`
share it; History prints a duration only for a workout that HAS a
`finishedAt`, a back-logged one shows none). The Train tab's ROOT is a
neutral bento hub (`renderHub`): a hero tile into the merged start flow
(machine or plan — the start screen carries both) plus tiles to Plans,
Gym (`#gym`) and History; module state `screen`
(`'hub'|'start'|'plans'`, setters `goToHub`/`goToStart`/`goToPlans`
exported for the tests) is the LOWEST layer of `screenKey(active,
builder, screen)`'s priority — an active workout or open builder
outranks it, which is exactly why the AI import needs no change.
`finish()` resets `screen` to `'hub'`: the hub is the resting point
after the loop closes. The hero's subtitle is `statusText()` —
`statusLine()`'s plain-text twin (the hero is itself a `<button>`, so no
markup and no nested skip button); with no dated plan it falls back to
`lastWorkoutLabel()`, which the History tile always shows. Sub-screens
carry a `.back-row` at the top ("‹ Train" on start/plans, "‹ Workout" on
log/bind — bind's clears `active.binding` like Skip, never
`currentMachineId`; the overview has none, Finish is its exit).
The start screen is
machine-first: the "Start at a machine" picker card leads — its action
button says "Start training", because outside a workout a pick starts
one; the same `machinePicker` renders "Add" on the overview via its
`actionLabel` option, where a pick only appends to the running workout.
Its 🎲 chip (`surpriseMachine(layout, active, { rand })`, exported for the
tests) only SUGGESTS: it fills the number field, highlights the machine
on the map and says which of its muscles are still open — the start
stays a tap on the action button; typing a different number clears the
highlight and the 🎲 line (the handler redraws only the SVG). The draw: machines not trained yet
TODAY (this workout plus the workouts finished today), narrowed to the
picker's muscle filter while that leaves one, weighted by their open
muscles (`trainedMuscles`; a machine
without primary muscle tags counts as ONE open muscle — never starved to 0
while tagged muscles are open, never above a machine known to work two); nearness to the last machine (else the entrance,
else the floor's middle) adds under one muscle's weight, so it only tips
the odds between equals; with every muscle trained it is a plain random
pick among the untrained machines.
Below the picker comes ONE stated sentence about today (`statusLine()`
over `todayStatus()`): what is on, what was missed (with an inline
"Skip this week"), that today's plan is already done, or that it is a
rest day and when the next one lands. Saying "nothing today" is a
feature, not an empty slot. The weekday status picks the primary plan
(due, else missed) and a DONE plan deliberately hands its start button
back rather than pushing the same workout twice; with no weekdays
anywhere the old fallback applies (most recently done plan). Both plan
buttons are plain `.btn` — deliberately demoted: still one tap, no
longer the headline. The "Planned workouts" card is `planListCard()`,
shared byte-identically with the hub's Plans screen (`renderPlans`) —
markup and wiring live once.
"Repeat last workout" moves below it and drops entirely
when the last workout came from that plan. Stored plans list above
history-derived routines. EVERY row is tappable (`.row-open` + chevron —
a row that looks like a row must not be dead). The chevron lives INSIDE
the `.row-open` button, not beside it: the delegated handler only sees
`closest('.plan-start, .row-open')`, so a sibling chevron would be the one
glyph advertising the tap that doesn't answer it (pinned in
`test/plan.test.mjs`): a plan row opens its
settings (the builder), a derived routine row opens the builder SEEDED
from it (`planSeedFrom()` — one item per machine/exercise pair; targets
still come from each machine's own latest workout, not the routine's,
because planning wants the current working weight). Nothing persists
until Save, so the seeded builder doubles as "what IS this routine?".
A plan then OWNS its routine and the derived row is SKIPPED — matched
either by name or by covering exactly the same machine set, which is
what turning a routine into a plan produces.
A slot whose `machineId` is null renders `renderBind()` instead of the
log screen (`active.binding` = its plan index): one question, one number,
bound via store's `bindOrCreateMachine` — so the gym grows out of the
plan instead of gating it. The binding is written back into the stored
plan via `active.planId` — asked once per exercise, not once per workout.
`machine.cardio` flips the log screen to
distance + time + Level (`#set-level`, a plain numeric stepper like reps —
no keyboard special case; 0 = none: `readCardio` writes `level` only from
1 up and an unreadable field keeps the prefill, like distance and time;
`setWords` and `targetStr` trail it as "L5" like ui.js `setStr`, so the
set list, the log button, the Target line and "Last:" all say it; the
stepper's `change` refreshes the label like the other two), `machine.bodyweight` to reps + extra weight,
`machine.assisted` to "Assist" + reps (sets, target and "Last:" read as a
minus: "3 × 8 @ −25 kg", "unassisted" at 0; a Goal card offers "Less
assist" / "More reps" from stats.js `assistGoalAt` — the one goal the
progress and plateau hints use too — and says where an unsaid goal came
from: the history's trend, the reps, or nothing yet; tapping the chip the
history picked SAYS it, the chosen chip again unsays it). A typed or
back-logged line reads the app's own minus back: "3x8 -25" is 8 reps at
25 kg assist (a rep RANGE needs an attached hyphen or a dash, "3x8-12");
type flags
and `exercise` (and `grip`, `newEntry`'s 4th argument) are SNAPSHOTTED onto the entry (like num/label) —
history/edit/chart/AI read the entry, never the live machine.
Multi-exercise machines hold one entry per (machineId, exercise);
`active.currentExercise` tracks the picked one and follows the slot on
Next:/overview-row switches (null when arriving via the picker).
The picker's mini-map is collapsed by default (`settings.pickerMap`,
toggled + persisted via the 🗺 Map chip; Colors/Usage hide with it, the
map draws lazily on first expand). 📍 buttons on the log screen
(top line + next-row) open `showMapOverlay()` — a fullscreen
read-only map, target machine pulsing, others dimmed, any tap closes.
THE TOP LINE (`.log-top`): "‹ Workout" on the left, the machine's three
actions (`.head-actions`: ✏️ 📍 🏁) on the right. They sat inside
`.machine-head` until 2026-12-17, where three 44px boxes left the name
~75px at 320px: "Abdominal crunch" pushed 🏁 past #view's edge (clipped,
so `findOverflow` never saw it) and the armed "Save?" scrolled the view
sideways. The head is now badge + text only, and its text column may
shrink (`min-width: 0`, `overflow-wrap: anywhere`); smoke/layout.spec.mjs
pins the three boxes on screen at 320px, armed too.
TWO FOLDS keep the log form short (2026-12-17, `foldChoice`,
`.log-fold`): "Machine settings" is a `<details class="card">` that
stands open while a field is still empty and is ONE line naming the
values ("Seat 4 · Back 2", escaped) once every field is filled — the
usual case, prefilled from last time; and the "Rest (s)" / "Sets planned"
steppers with their Keep links sit in a closed fold whose summary
(`#tune-sum`, `tuneSummary`) reads "Rest 90 s · 3 sets planned" and is
repainted in place by both steppers. A fold opened or closed by hand
keeps that state for this machine across re-renders (a `toggle` listener
writes `foldChoice`, device-session state, never stored); untouched it
takes the render's default. The inputs stay in the DOM when folded, so
Log set still reads `.m-setting` and `#set-rest`. A CARDIO form has
neither the fold nor a rest field, and its Log set starts no rest
(`readRest` guards the missing field): a countdown after a bout times
nothing.
AFTER A SET the view follows whatever LEADS (`revealLead`, the `LEAD`
reveal of `renderLog` and `dismissRest`): the set form (`.next-set`) while
the goal is open, the Next button once that set met it and Next took the
primary role — on a 568px-high phone the form alone left the primary
action under the tabbar. It reads the role off the rendered button
(`.btn-primary`), so it cannot disagree with what is on screen.
The third action is 🏁: finish from where the work
happens, two-tap like the overview's (🏁 and not ✓ — ✓ is the log-set
icon). `twoTapConfirm` writes the label itself, so the armed button
BECOMES the question ("Save?" / "Discard?") — which is what
`.locate-btn.armed` styles for, a word instead of a glyph.
The ✏️ action hands the machine to the Gym's full
editor (`focusMachine` + `#gym`) — machines stay editable
mid-workout, no Settings detour, and the Gym's back link returns to
the running workout.
WHERE YOU ARE IN THE SETS decides what the Next row offers (`stopDone`
= `slotDone` of the slot on screen, 2026-12-17): with sets still open here
the question is not where to walk, so the row is the plan's quiet Next and
nothing else — "Busy?", "Closer:" and "Try next" all wait until the work
at this machine is done (user: the suggestions read as noise mid-sets).
`nearbyAlternative()` renders a "Busy? #N … is nearby" button under the
next-row: the closest OTHER open machine by the WALK (stats.js
`walksCached`, one flood for every machine of the layout, around walls
and machines, which the "Closer:" line then reads from the memo; a
machine no way leads to is none; straight lines only without a walkable
floor grid (`walkableGrid`); current + plan-next
excluded) as the busy-machine escape hatch —
its tap switches to that machine and records the skipped next slot as
`busy` on the new visit (store's `switchMachine`'s `busy` option), the
skipped slot itself resurfaces via the wrap-around. That mark is the only
stored trace of the button: no other state, and no `busy` on a plain Next.
Under it, the RECOMMENDER (stats.js `closerStop`, docs/insights.md "Not
a hint row") may add ONE hint line — "Closer: #7 Leg curl — half the
walk." — when an open stop saves at least 30 % of the WALL-AWARE walk to
Next, is not usually busy now nor marked busy in this workout, and is not
the machine "Busy?" already offers; it never replaces Next, stores
nothing and has no link (own data). Meters are out on purpose (no `layout.meta.scale`), so the
saving is relative.
THE SUGGESTION: when `nextOpenSlot` finds nothing, `suggestNext(active,
layout, machine, { workouts, earlier })` (exported for the tests) names
what to try next — from YOUR OWN HISTORY or not at all. Candidates are the
layout's machines not trained today (no set in this workout, none in a
workout finished today via `finishedToday()`, not the current machine);
the one you usually walk to from here wins (stats.js
`transitionCounts(workouts, layout)` from this machine, the highest
count, and at least `USUAL_MIN` = 2 workouts — once is not a habit); ties
by the shorter walk (`walksCached`; straight lines between centres when
`walkableGrid(layout)` is false; no way there sorts last), then by `num`.
Without such a habit it is null and the log screen shows "Workout
overview →": the fallback that stood here until 2026-12-17 (most open
primary muscles, then nearness) read as advice and was a guess (user:
"without data, leave it out"); exploring is 🎲's job on the picker. It renders on the SAME
`#next-machine` button as "Try next: #N Label →" with `data-suggested="1"`
— no "Busy?" row, no "Closer:" hint (both describe a plan's next stop),
the 📍 stays — and, shown only once the slot on screen is done, takes
the primary role like a plan's Next; its tap pushes `{machineId, exercise: null,
free: true}` when the machine has no slot yet and goes through
`switchMachine`. The rest overlay's `nextUpLabel` says "try #N Label",
so a resting user can tell a suggestion from a plan.
WALKING ROUTE: every change of the current machine goes through store's
`switchMachine` — nine call sites (the plan-slot tap, a bind, Busy? and Next pass `slot`): workout start (first machine), the
plan-slot tap, the machine picker, binding an unbound slot, a machine
deleted mid-workout (→ null), the quick-switch chips, Busy?, Next (a plan
slot, or a suggestion taken — the same handler), and the
back-to-overview tap (→ null). A bare `active.currentMachineId = …` would
leave the visit list behind, so none exists.
REPS IN RESERVE: after a set the rest overlay shows "Reps left?" chips
(`#rir-opts`, 0 · 1 · 2 · 3+) when the newest stamped set is not cardio;
a tap calls `rateLastSet` on the STORE's copy, saves, and re-renders the
log screen. The re-render is required, not cosmetic: the log screen holds
its own `active` object and saves it on the next Log set, so a rating
left only in the store would be overwritten. The screen key is unchanged
(no scroll reset) and the overlay lives on `body`, so it survives.
With rest 0 there is no overlay: the same chips (`#rir-log`) sit above
Log set while the newest set was logged on that very screen, and rate
through the screen's own `active` — no re-render, the chip just toggles.
The overview's "Muscles today" card is session progress as bar rows
(`muscleProgress(active, layout)`, exported for the tests): one
`.muscle-row` per muscle of `layoutMuscles(layout)` in `MUSCLE_REGIONS`
order (muscles outside the pick list last, alphabetically), its value
the sets this workout — a primary set 1, a secondary ½ (store's
`usageByMuscle([active], layout)` gives both; History's Muscles card and
stats.js weigh them the same) — read live from the layout (entries don't
snapshot muscles; deleted machines contribute none). The bar is relative
to the busiest muscle (History's rule, `.bar-track`/`.bar-fill`), the
label reads "Chest · 3 sets" / "Hamstrings · 1½ sets" / "½ set" and
"open" at 0 (`.open`: muted label, empty track); a line above the rows
counts "4 of 9 muscles trained" (trained = value > 0). The CARD orders
the rows, not `muscleProgress` (whose region order the tests pin):
`muscleCardHtml(progress, shown)` (exported for the tests; user ask
2026-10-22 — 14 rows on a gym that tags every muscle) puts the trained
rows first, most sets first (a stable sort: ties keep region order),
then ONE toggle row `button#muscle-fold.muscle-fold` ("Show N untrained"
/ "Hide untrained", `aria-expanded`, a full-width 44px box), then — only
when unfolded — the untrained rows in region order. The fold is a view
toggle ON the card, persisted as the device-local
`settings.muscleFold` ('shown' | 'folded', absent = folded; not in
merge.js `USER_SETTINGS`, so it never bumps the sync stamp). With
nothing trained yet (or nothing untrained) there is no toggle and every
row shows — folding them all would leave an empty card. The toggle sits
ABOVE what it shows and hides, so a tap moves neither it nor anything
above it: the handler swaps only `#muscle-coverage`'s content (no
`renderTrain`, so the picker's state and the scroll stay), needs no
`keepInView`, and refocuses the new toggle with `preventScroll`.
`#muscle-coverage` keeps its id and ONE delegated click listener (it
survives the swap); the rows double as navigation: a tap calls the
picker's `setMuscle()` to filter machines for that muscle. The log screen's
"Workout overview →" button (the no-Next variant only, `overviewButton`)
carries the same count as a `.sub` ("4/9 muscles"), so the progress is
one glance away without leaving the machine; no sub when the gym has no
muscle tagged (the card hides then too). Set-arithmetic must guard
against other shapes (`st.reps * st.weight || 0`); sets are counted off
against the slot's goal (`setGoal` = `slotGoal`, see SET GOALS above) —
a cardio target is one bout, not a tally, and has no goal. Nothing to
start (`isFirstRun()`, exported — app.js opens the tour on it once) =
an onboarding screen led by ONE action: type in the plan you already
have (`planFromText`), with quick start as the second card and an
"Other ways in" card of real 44px buttons below (prose links were
neither targets nor findable): `#ob-demo` loads the Demo gym
(`loadDemoData`, as Settings → Test data) and lands on the hub with a
notice saying how to get back, then the tour, the Gym, and Settings for
a backup or a second device. The map is the reward for
a gym that exists, never the toll gate before it — a saved plan also
outranks onboarding, and the start screen falls back to quick start
when the gym has no machines. The picker offers create-on-miss for
unknown numbers via `store.addMachine()` — training never requires a
gym visit first. It places through `freeSpot` (a row of five from the top
left as the preferred spot): the old modulo stacked a new machine onto
whatever already stood there, and on a packed floor it may overlap but
— as long as the grid holds the item at all — never lands on another
solid item's exact spot.

## `app/js/minimal.js`

Minimal mode: the Train route as ONE screen (app.js § routing) — tap a
series, confirm one value, ✓ Log. Out of scope by design: rest timer, plans,
weekdays, the map, grips UI, RIR, locker, muscles. Invariants:
- SAME DATA. It writes the one `active` the full view continues — started
  through train.js `startWorkoutFrom(null, machineId)` (so `active` is valid
  there), the current machine moved only through store's `switchMachine`
  (visits stay true), the slot grown through train.js `ensureSlot`, entries
  through store's `newEntry` (machine settings prefilled from the last entry,
  like `resolveEntry`), sets stamped `at: Date.now()`. A workout already
  running — from either view, plan slots and all — goes on. Nothing is
  migrated; the one new shape is a weighted set without reps (§ store.js
  "Set shapes").
- Everything a tap needs is read IN the tap (`getActive`, `getLayout`,
  `getWorkouts`) — never a render-time copy, which would resurrect what a
  rest Skip or a sync changed meanwhile, or tombstone a synced machine.
- THE CHIPS (`seriesChips`): one per SERIES — store's (machine, exercise,
  grip) triple, so a cable tower's rope stays its own progression — newest
  set first over the running workout and the history, each once; then every
  other machine by number (a multi-exercise machine offers each exercise).
  Only loggable series: the machine exists, an exercise it lists, a grip it
  offers. Eight show, the rest behind "+N more" (the selected one always
  shows); "+ New" is last. The pick is module state; on route entry it
  follows the workout's current machine.
- ONE FIELD per kind (`entryKind` of the entry once it holds sets, else of
  the machine): strength/assisted the weight (step `settings.weightStep`),
  bodyweight the reps, cardio time + distance (`distUnit`). Prefill: train.js
  `nextSetDefaults` over this workout's entry and the history's last entry of
  the series — no plan target. Fields are read through `fieldValue` only; an
  unreadable one logs its prefill.
- EXTRAS: one chip per series switches a second field on — "+ Reps"
  (strength/assisted), "+ Weight" (bodyweight, added weight), "+ Level"
  (cardio; 0 = none, written from 1 up). Stored device-local as
  `settings.minimalExtras` = `{"<machineId>|<exercise or empty>": ["reps"]}`;
  a backup may carry someone else's, so `readExtras` takes own keys, arrays
  and known field names only, `toggleExtra` rewrites the map clean
  (`Object.fromEntries`, so "__proto__" stays a plain key), and none of it
  reaches markup. `buildSet` writes exactly what is on screen: a field not
  shown is ABSENT.
- TODAY'S SETS of the series sit above ✓ Log: the running workout's as
  chips, a finished workout's of today read-only. A chip's first tap arms it
  ("✕ remove?", `twoTapConfirm`) and does NOT re-render — the armed node
  must survive to the second tap; the second removes the set by its rendered
  index, checked against its `at` (two sets can share a millisecond). After a
  log or a removal `keepInView('#min-log')`.
- "+ NEW": the only free text in the view. A name matching a machine label
  case-insensitively (spaces collapsed) IS that machine (`machineNamed`) —
  no twin, no retype. Else `ensureMachine(nextNum(layout), name)` and the kind
  chip's flag (`cardio`/`bodyweight`; Weight = strength, no flag) on the
  layout read fresh in the same tap, then saved — the ensureMachine pattern.
- LIFECYCLE: the first set starts the workout; "Done" finishes it, two taps
  (`twoTapConfirm`, never `confirm()`), then `endRest()`, `ensurePersisted()`
  and `ambientFinished()` like train.js `finish()`. AUTO-CLOSE (`autoClose`,
  every render and every log tap): a running workout whose newest set (else
  its start) is older than 3 h is finished at THAT set (`finishWorkout`'s
  `now`), one with no set and that old is dropped (finishWorkout drops an
  empty one); the view says so.
- No rest timer here: a log ends a rest still running from the full view
  (train.js `endRest`), as a set logged there with rest 0 would.
- No plans here either, so what the full view keeps open for them is said or
  answered, never left waiting unseen. A plan in the builder (train.js
  `openBuilder()` — an AI import lands there, a half-built plan stays there)
  gets a line naming it and "Open the plan builder", which turns Minimal off
  and reroutes; not while a workout runs, which outranks the builder in the
  full view too. A bind prompt left open there (`active.binding`, "Which
  machine is this?") is cleared by the next set logged here, as Skip would
  clear it: the plan step stays unbound and is asked again later, never bound
  to the machine just logged by guess.
- THE FUN — decided by pure functions, played on a stage. `occasionFor`
  picks the set's occasion on the state BEFORE it is stored: a new best
  (`isNewBest`: strength the heaviest weight, assisted the least assist,
  bodyweight the most reps, cardio the longest distance, at the same
  distance the shorter time like stats.js `topCardio`; a series' first set
  beats nothing), else the day's first set — a comeback after 14 days
  without any workout — else a plain set. `funPlan` maps it to a motion
  (toss, rain + a walker for a best, a parade for Done, the idle stroller)
  and a line; `settings.minimalFun === false` (device-local, the 🎉 Fun
  chip; absent = on) is nothing at all, reduced motion is the line alone,
  and the stroller says nothing. `pickLine(occasion, { rand, last })` is pure
  with an injectable chance and never repeats the line said last; `LINES` holds
  40+ English one-liners by occasion — friendly-silly, never about bodies or
  weight loss, never guilt or pressure, no real people or brands.
- THE STAGE (`domStage`, swapped for a recorder by the tests via
  `setFunStage`): one `#fun-layer` on <body>, OUTSIDE #view, so no re-render
  cuts a motif off; `pointer-events: none`, `aria-hidden="true"`, fixed and
  clipped — it never takes a tap and never shifts the layout. Emoji only (no
  image files, no colors of its own to validate). Sprites are placed once and
  animated by the Web Animations API on `transform`/`opacity` only, at most 24
  at a time, each removed on finish within ~2.5 s; every animation pauses
  while `document.hidden` and plays on when visible. The idle stroller is
  checked every 15 s while `#min-view` is on screen: visible page, a set in
  the running workout, 45 s since the last motif, then a coin flip. The set
  is stored BEFORE any of it starts.
- `settings.minimal`, `minimalExtras` and `minimalFun` are device-local —
  not in merge.js `USER_SETTINGS`, so nothing syncs and the settings stamp
  stays put.
Pinned by test/minimal.test.mjs (chips, records, lines, extras incl. junk,
set shapes through the real taps, auto-close, "+ New", the fun switch, the
remove guard) and smoke/minimal.spec.mjs (the switch and the hidden tabbar,
sets with and without reps, back to the full view and History, taps
through a running effect, reduced motion).

## `app/js/plan.js`

The plan builder: muscle-filtered machine picking, per-item
targets, reorder, weekday chips, and the route hint of the plan this
name's workouts walk (above the items it reorders). It renders INSIDE the Train tab via
train.js's module state (`openPlanBuilder()`, which ai.js uses for import
review); an active workout always outranks it. It runs WITHOUT a gym:
unbound items get a `📍 Assign machine` prompt (number field prefilled
from `item.num`, plus chips for the machines that exist), binding through
store's `bindOrCreateMachine` (a target the bind had to reset is said
once — `bindNotice`, cleared after the next render; the caller's `notice`
stays), and a one-line `Add an exercise` field
parsing the same note grammar as the onboarding note. List/Text chips
switch between the stepper list and the plain note
(`planToText`/`parsePlanText`); every switch AND `persist()` go through
`fromText()`, so the text is authoritative while it is on screen; the
other re-renders reachable in Text view (name chips, day chips, "Set
<day>") take the note in first via `pullText()` and print it back AS
TYPED (`state.text`, kept on every `input`), never re-serialised. Nothing
persists until Save — which is what lets an imported AI draft, or a
routine seeded from history, be reviewed and trimmed before it sticks.
The draft lives ON the caller's builder state (`opts.draftState`: draft,
view, typed note — train.js's `builder` object, alive until Save/Cancel/
Back), because a tab switch re-renders the Train tab from scratch: a
fresh deep copy per render lost every edit. The name field writes the
draft on `input` for the same reason. Target steppers and the bind
number read through `fieldValue()`. A new line seeds its target from the
last logged set there (`targetDefaults`) — a cardio line its distance,
time AND `level` (absent when that set named none); the list view has
no level stepper, the Text view shows and edits it.

## `app/js/history.js`

Two screens in one module, switched by module state like
train.js (no hash sub-routes; `#history` stays one route). The OVERVIEW is
what a glance needs, under ONE period switch (`#range-chips`, a `.seg`
right under the name filter, sticky while the cards scroll): the week
bars, the Progress rows and the Muscles card all read
`settings.historyRange`, so no card carries range chips of its own and a
tap re-renders the whole overview (`keepFocus`; the picks are module
state and survive). Its cards, in reading order — `overviewRows` holds
rows of COLUMNS of cards, so a desktop window sets [This week | Progress]
and [Muscles | Walking paths + Workouts] side by side, and a column whose
cards all stay away is dropped instead of taking its half: This week (ONE number written large — `weekHeroHtml`,
with the week before under it and a percent trend only between two whole,
known weeks: the running week reads "week in progress", an open volume gets
none — the week's seven days as marks, a BARE bar chart of the period's
weeks (`barWeeks`: 4, 12 or 52, and for "All" every week since the first
workout — at least 12, at most 104; chart.js spaces the date labels by
the column count), the metric switch `#week-tiles` (a `.seg`, four `.seg-btn`),
that week's workouts READ-ONLY — repeat, and "Edit ›" into the editor on
the Workouts screen — and the frequency hint between the days and the bars) →
Progress (ONE ROW PER SERIES in `#machine-chips` — the
id is kept, the chips are gone: name, last day, a trend line of the whole
series (`sparkHtml`), the latest value and its change inside the range, or
"plateau" where stats.js says so. The open row carries `.prog-detail`
right under it — `#chart-title`, the assist view chips, `lineChart`,
`#chart-note` with the plateau hint of the picked machine AND exercise,
`#chart-pick`. `seriesView(ctx, key)` is the one place that turns a series
into points, metric and unit, for the row and the chart alike, so the two
cannot disagree. A tap on the open row closes it (`progressClosed`; the
pick survives, so the next tap reopens on the same point); the first
`ROW_LIMIT` (5) rows show, plus the open one, then "Show all N machines".
The detail is rewritten with the rows, so every click in it — row, assist
chip, "Open workout ›", show-all — is handled by ONE listener on
`#machine-chips`, and `drawProgress` re-queries `#chart` each time) →
Muscles (sets per week, see below; a muscle's gap or volume hint as a line
UNDER its row — a sibling, never inside the button: a link in a button is
no link) → Walking paths (the route of one workout, or all of them
weighted, on the floor map — a FOLD: the heading is the toggle
`#path-toggle` and says how many routes wait, shut by default because the
map is the tallest thing on the page; `settings.historyPathsOpen`,
device-local, and shut it neither renders nor wires the map) → Workouts
(`workoutsCard`: the last `RECENT` (3) of the filtered list as rows — a
tap opens that one on the Workouts screen through the one-shot
`focusWorkoutId` — and `#open-workouts`). The WORKOUTS screen, one tap
from that card, holds the month heatmap (per-machine filter), the full
workout list with repeat and the editor, and `Log a past workout`; its
back row returns to the overview. A tapped heatmap day names its sets AND
offers `Open workout ›` per workout of that day (`#hm-open`, the time on
the button when there are two) — the same one-shot `focusWorkoutId` as the
chart's button, so the day is no dead end. A screen CHANGE resets the scroll to the
top, an in-place update never does (the same rule as train.js's
`screenKey`). `renderHistory(root, {entry})`: app.js passes `entry: true`
when the tab is opened, which resets "where in time" (screen, picked
week, path workout, heatmap month and machine, picked point, the expanded
and the closed state of the Progress rows, a pending `focusWorkoutId`); every other call — save, delete,
filter change — omits it, so the screen, the picked machine/week/route
and the heatmap stay put. The week list has no editor because a bar or
tile tap rebuilds it: a draft open there died unannounced
(`wireWorkoutList(…, { readOnly: true })` neither renders nor consumes an
editor). A tile, chip, Progress row or muscle row that redraws its own container goes
through ui.js's `keepFocus`, so keyboard focus lands on the control's
successor instead of `<body>` (a control that vanishes in its own tap —
"Show all N machines", "All muscles" — has no successor by `data-*`: `keepFocus` then
hands the focus to the control at its old position in the container,
clamped to the last, i.e. the first revealed row or the list's first
row); a Progress row tap `keepInView`s its row — a chart closing above
it would otherwise slide the row out from under the thumb; a muscle-row tap also `keepInView`s the
row (Muscles is the last card, the view resizes above it), and "Log it"
brings a `#past-msg` about skipped lines back on screen. The week's
number reads through ui.js's `fmtMetric` ("2:29 h", "3,873 kg"), split
into digits and unit for the type sizes; a count gets its noun ("15 sets"). The
Workouts screen says "Workouts" once (its h1); an active filter shows as
a "Showing: …" line on the list card. The path card's empty text blames
a name or muscle filter when that is what hid every route. Module
state surviving those re-renders: `screen`, `lastScreen`, `nameFilter`,
`muscleFilter`, `pickedMachine` (a `seriesKey` — the JSON triple), `pickedT`,
`pickedWeek`, `pathWorkoutId` (null = the latest, `'all'` = weighted),
`hmMonth`, `hmMachineKey`, `machinesExpanded`, `progressClosed`; `focusWorkoutId` and
`openEditId` are one-shot — `wireWorkoutList` consumes them on the render
they were set for. The period switch and the metric tiles persist as
`settings.historyRange` ('4w'|'12w'|'1y'|'all', default 12w) and
`settings.historyMetric` ('workouts'|'sets'|'volume'|'minutes', default
sets); both are device-local — deliberately NOT in merge.js's
`USER_SETTINGS` — and validated on read (`rangeOf`/`metricOf`: any unknown
value falls back to the default), store.js knows nothing of them. An
assisted machine's chart plots its least ASSIST ("assist (kg) — lower is
stronger", the line titled "Least assist") or, by the Assist/Reps chips
under the range, the reps at it — `settings.historyAssistView`, device-local
and validated the same way (`assistViewOf`). Past workouts are fully editable: per-set
values, `+ Set` (copies the previous one, minus its `at` and `rir` — it
was neither logged live nor rated), `+ Machine` (snapshots num/label/type
flags like the log screen), remove set or whole machine, date + time and
name chips. A cardio row's third field is `.edit-level` (number, whole
from 1 up; empty, 0 or junk deletes `level` from the draft's set on
`change` — never a stored 0 — and `+ Set` copies it with the rest). A grip chip whose change `gripTaken` refuses (a gripless twin
of the same exercise exists) says so once under that entry's chips
(`gripMsg`, cleared by the next render). The date goes through store's `shiftWorkout`, so the start,
the finish, every set's `at` and every visit move together and the gaps
between them (rest, time per machine) survive the edit. `Log a past
workout` reads the same note grammar via `workoutFromText()` — a past
workout IS a plan that already happened, so `3x10 80` becomes three
real sets — and reopens the result in edit mode (`openEditId`). It
shows even on the empty screen: coming over from paper starts there.
Shared display helpers live in ui.js. `fmtDuration` serves TWO roles —
a cardio duration and the rest countdown — so it names the hour only
from 3600 s on: below that every string is unchanged (a 72 s rest is
still `1:12`), above it a 90-minute ride reads `1:30:00` instead of
claiming to be `90:00`. Its inverse is `parseDuration`: cardio time is
TYPED as m:ss everywhere (log screen, builder targets, History's editor),
and no iPhone pad has a colon — so time fields sit on the DIGIT pad
(`inputmode="numeric"`) and type like a microwave: `clockDigits` inserts
the colon on every `input` event, the last two digits are the seconds
("1230" shows 12:30), one or two digits are whole minutes. In a live
field the listener drops every non-digit, so only digits count there;
`parseDuration` itself still reads `:` `,` `.` as separators (stepper
values, direct calls). The old decimal-minutes field read "12,30" as
12.3 min, or as 12 where `type=number` dropped the comma.
`parseDistance` takes a decimal comma, and in metres a separator before
exactly three digits is a thousands mark ("2.000" = 2000 m). Both return
`null` on unreadable input and the caller keeps the old value — so these
fields are `type=text` with `data-kind` (stepperField's `kind`), which is
what initSteppers/initNumericOverwrite key on. The log screen's WEIGHT is
the same text field (`kind: 'decimal'`, read by `parseDistance(…, false)`):
as `type=number`, Chromium turned a typed "12,5" into 125 kg and Firefox
into an empty field. The builder's target weight, the History editor's
set weight and Settings' weight step are the same decimal text field
(measured 2026-10-13 in Chromium: "12,5" was stored as 125, "2,5" as 25).
Reps and rest stay `type=number` — whole numbers.
Every stepper field is READ through `fieldValue(input)`: a field the
overwrite arming emptied on focus still means the value it showed
(`dataset.prevValue`), because iOS can deliver the Log set tap before the
blur that would restore it — read raw, that was a logged 0 kg × 1 with no
rest. `pad2`/`dateValue`/`timeValue`
build LOCAL-time input values (toISOString is UTC and shifts a
past-midnight workout onto the previous day — ai.js dates its export
via `dateValue` for the same reason) and `machineChain` is the deduping
"#1 → #3" chain used by the start screen and the workout list alike.
Workout-name chips at the top
filter everything but the hints: `workouts` is narrowed once, right
after `getWorkouts()`, so week, heatmap, chart, path and the list all
follow; `ctx.hints` is computed once over `all`, because a rule like
"strength days per week" means nothing for one routine. The filter is
module state (`nameFilter`) because a save or delete re-renders the whole
view, and it self-clears when its last workout is renamed or deleted.
The Muscles card (store's `usageByMuscle`/`workoutsWithMuscle`) shows
SETS PER WEEK per muscle group as tappable bar rows that set a second filter
(`muscleFilter`, ANDed after the name filter, same lifecycle incl.
self-clear and the past-log reset). Muscles resolve against the LIVE gym
— entries don't snapshot them — and a set on a two-muscle machine counts
fully for both (usage is attribution; only naming votes split 1/n).
Both count RESISTANCE machines only — a tagged treadmill neither fills a
row nor turns up under its filter.
Resistance machines only, like the hints (stats.js `resistanceMuscles`):
a treadmill tagged Calves is no calf set, so the card never contradicts
the hint under its row, and the "can't be attributed" note leaves cardio
sets out (they never were muscle sets). The
filter narrows WHOLE workouts, never entries, so the editor's Save can't
drop non-matching machines; the card itself is computed over the
name-only list so every muscle stays reachable while one is selected.
The rows count the window of `settings.historyRange` — the SAME setting
the Progress chart reads (`rangeFrom`, shared with `domainFor`), so "12 wk"
is one period on both cards — and divide by the weeks that period really
covers (`periodWeeks`: never more than there is history, at least one —
three weeks of training must not look undertrained on "1 yr"). A
secondary set is worth half, as in stats.js. With four or more trained
muscles every track carries a band (`.bar-band`, drawn over the fill)
from the first to the third quartile of the trained muscles' rates —
"where most of your muscles sit" — and a trained muscle under half their
median reads "low" in words, amber only repeating it; an untrained muscle
is 0, never low (the same threshold and the same exemption as the
muscle-volume hint, docs/insights.md rule 4, here over the chosen period
instead of four weeks). The volume hint line under a row is that same
rule put to these rates — stats.js `muscleVolumeInsight`, fed all
workouts of the period (a name filter narrows the rows, never a hint) —
so it names the number on its row and follows the period switch; the
four-week line of `insights()` is dropped on this card. The selected row alone says what its rate
is made of ("12 sets + 4 secondary · 3 workouts"). The card's one
listener sits on `#muscle-body`. The muscle FILTER stays unwindowed: it
narrows the workout list, and that list holds every workout.
The editor shows each entry's machine settings as text fields
(`settingFields`: the machine's own `settingsFields` first, then any key
the entry still carries — a field removed from the machine keeps its old
value visible), stored like the logging screen stores them: trimmed, `''`
for none, and only a touched field is written.

## `app/js/stats.js`

Pure History analytics: weekly buckets, per-machine series
with estimated 1RM, muscle sets per week, the walked route, transition
counts, rest gaps, the floor's walking distance (`walksFrom`: one
Dijkstra flood from a machine to all targets over whole grid points, 8
neighbours — the outline, interior walls, machines and free-standing
fixtures block, two touching items are a barrier (the floor's rim counts
as a wall), a door or entrance in an
interior wall opens it, a target is reached on or next to its box from a
point whose straight step towards its centre crosses — up to a quarter
unit into the box, the machine itself is no obstacle — no wall, outline
slit or other solid (user decision: a machine cut by a wall stays
reachable from its floor side); ring points tied on the flood distance
take the shortest step to the centre; the walk starts at the rounded
centre only where that point is on the floor with no wall to the true
centre, else from the machine's ring the same way, so no walk joins two
rooms through a partition (a true centre ON a wall is no good centre
either) — and with a good centre also from the ring points a wall
separates from the true centre, so a machine cut by a partition is left
into both rooms as it is reached from both. Measured on editor-shaped
floors with axis-aligned partitions and doors: 1 133 of 34 456 pairs
walked one way only before, 0 after; walks from a machine no wall enters
are unchanged, one a wall stub enters can get shorter. A wall between
two points is `wallBetween`: `crosses`, strict with onSegment's 1e-9
tolerance (a step through a wall's END touches it, and a rounding rest
of 1e-15 once made that a crossing), plus the `joints` — a segment's end
another segment shares or runs through (a room's corner, a partition in
two strokes, a stub ending on a wall), which a step passes touching both
walls at their ends only, so `crosses` alone lets it through (the flood's
half-unit raster caught such a joint only on the half grid; a template's
walls sit at tenths). The straight step reads walls from `wallBetween`
alone, not from the raster (a half-unit sample rounding onto a wall's end
blocked a machine that was left past that end). Measured against the
build before on editor-shaped floors with flush pairs and single-stroke
wall stubs with doors (3 × 11 250 pairs): 0.5–0.8 % of walks shorter,
7–13 per 22 500 newly found, none lost, one-sided pairs 11→4, 30→24,
11→4. What is left one-sided is structural: a walk
LEAVES through the start's own body (its edges and seam points are free
for it) but ARRIVES by a straight step, so a seam point with a flush
neighbour or the corner three machines share can be left and not reached
— 0.2–0.4 % of pairs with a diagonal partition and flush machines, a
tenth of that axis-aligned; a symmetric arrival (no goal inside the
start, or the start's own edges counting as seams) changes about 10 % of
all walks and loses some, so it stays a decision (TODO.md);
`walkableGrid` keeps the grid to 1–400
units, else no walk; `floodCount` and `floodSettled` let the tests pin one flood
per log screen and its early stop; the
floor is rasterised once per geometry on a half-unit grid, walks are
memoised per floor and pair (`walksCached`); null when no way exists; the
walking-path card keeps its straight legs, user decision) with the
recommender `closerStop` on top, and the hint rules (`insights()`: every observation
that fires, as an instruction with a `source` and its target — no card,
no cap; docs/insights.md says which screen shows which). `hintHtml()` in
ui.js renders one: the text, a ↗ to the study, nothing from `own`. NO
imports, like merge.js (history.js, train.js, plan.js and ui.js import it,
never the other way) — workouts, layout, settings and `now` come in as
arguments, so it tests
without a clock or a browser. Every string it returns is RAW; the UI
escapes. It reads time only as DIFFERENCES between stamps of the same kind
(`at` to `at`, visit `in` to `out`), never `at − startedAt`: a workout
whose date was edited before `shiftWorkout` existed moved `startedAt`
alone, so that gap is garbage for it while `at`-to-`at` stays true. It
keeps a COPY of weekday.js's `startOfDay` (weekday.js holds the definition;
importing it would end the no-imports rule) and test/stats.test.mjs pins
the two equal across a DST day. Weeks start on Monday and are stepped with
`setDate()`, never 7 × 86400000. The rules, their thresholds and their
sources live in docs/insights.md — change both together.

## `app/js/chart.js`

The History charts, `lineChart` (time on x, an optional
dashed second series) and `barChart`; it imports nothing and escapes
every caller string (labels, units, keys) itself. One point or column is
selected at a time: tap, drag to scrub, or ArrowLeft/Right, and the
selection STAYS when the finger lifts — there is no tooltip, since one
vanishes with the finger; the value is drawn in the chart and `onSelect`
hands the point back (`barChart`'s `bare` option draws bars and dates
only — no grid, no axis, no value: for a caller that writes the selected
value large itself, as History's week card does; `BARE_PAD` is exported
for the test that taps a bar). The handlers are assigned as PROPERTIES of the
container (`onpointerdown` …), because a redraw replaces them where
`addEventListener` would stack one more set per redraw. The CONTAINER
(`.chart-wrap`) is measured, never the svg — the svg is replaced on every
selection change. An empty chart clears the handlers so a stale one cannot
redraw the old chart over the empty text. A caller must never re-render the
chart's ancestors from `onSelect`: the captured container would die.
`niceTicks` and `timeTicks(x0, x1, span)` (Mondays up to six weeks, month
starts beyond) are exported.

## `app/js/demo.js`

"Load test data" (Settings card, and the first-run
screen's "Look around in a demo gym"): fills a separate "Demo"
gym with a 16-machine gym (the example template plus cardio,
bodyweight and a multi-exercise machine), ~8 weeks of Push/Pull/Legs
history and three weekday plans built so `due`, `missed` and `done` all
show at once, relative to the injected `now`. Fully deterministic —
fixed `demo-*` ids, seeded PRNG, no `uid()`/`Date.now()` inside
`buildDemoData` — so a reload REPLACES the Demo gym instead of
duplicating it. The gym is found by its `demo` flag, NEVER by name
(names are user-editable — matching one would let a reload overwrite a
real gym called "Demo"), and stays deletable even as the last gym
(Settings promises removal; the registry self-heals). Data is authored
in kg/metres and converted in one pass through store's
`convertWeight`/`convertDistance` when the display unit is lbs (plan
targets included). Day maths goes through weekday.js's `startOfDay` +
`setDate()`, never fixed 86400000-ms steps (DST). The last four weeks
are stamped like a live-logged workout — `at` on every set, `visits`
(one carries `busy`) and `rir` on strength sets — so the insight rules
and the walking paths have something to show; older weeks stay bare (no
`at`, no visits), which keeps the "older sets lack `at`" paths exercised.
Five machines carry `secondaryMuscles` (chest press: Shoulders; seated row:
Biceps; leg press: Hamstrings; pull-up bar: Upper back; dip station:
Shoulders), only muscles the demo already trains as primaries, so the
secondary UI shows there; `test/demo.test.mjs` strips them before the old
layout digest pin.

## `app/js/ai.js`

Copy request+data / paste-import. Deliberately NO AI API.
What Copy puts on the clipboard is three parts in this order: the DATA
GUIDE (`settings.aiPrompt ?? DEFAULT_PROMPT` — how to read the export and
the one thing gymii imports back, a workout-plan; it holds NO task), the
export, and `My request: …` LAST (a request after its material is
followed more closely than one above 20k of JSON). The request is free
text under chips (`QUESTIONS`: review, next, balance, timing, and
`revise`, offered only with a saved plan); a chip is `sel` while the field
holds exactly its text; `settings.aiQuestion` is device-local, an empty
request copies nothing. `settings.aiPrompt` keeps its key and its sync
(merge.js `USER_SETTINGS`): a prompt edited before the split simply stays
as that user's guide, with Reset one fold away. Guide and data sit in the
"What gets copied" fold. `settings.aiRange` ('4w'|'12w'|'1y'|'all',
default all, device-local, validated like History's) cuts the log in
`buildAiExport({ range, now })`; the export then carries `omitted`
("3 older workouts before 2026-09-24 left out…"), and always `today`
("2026-12-17 (Thursday)") — an LLM rarely knows the date. `#ai-size` says
what Copy will carry ("11 of 21 workouts · 16,568 characters"). The guide
no longer asks for a gym-template: the export has no floor plan and an
imported template REPLACES the layout (the import still reads one).
Checked 2026-12-17 against fresh model instances on the demo export —
plan, revision and next-workout answers went back through the import
unedited; rerun that when the guide changes.
Export set tuples are `[w, r]`, gain a third element (seconds offset from
the workout's startedAt) when the set has `at`, and a fourth, `rir`, when a
strength or bodyweight set was rated: `[w, r, sec|null, rir]` — `null`
holds the third slot for a rated set without `at`; cardio never carries
`rir`, its fourth element is the set's `level` instead — `[distance,
seconds, sec|null, level]`, same null rule, absent without a level (one
slot serves both because a cardio set is never rated). A pasted
`workout-plan` cardio item may carry `"level"` (store's `normalizeTarget`
keeps it). A workout with `visits` exports them as `[num, inSec, outSec,
busyNum?]` (one num space: every num and label in the export — entries,
visits and their busy marks — is the layout machine's CURRENT one, looked
up by `machineId` (`machineName()`), so a renumbering or rename never
leaves two numbers for one machine; only a machine deleted since falls
back to the num and label the entry or visit was logged under, a visit
neither layout nor entries know is dropped, an unknown busy mark only
loses its slot; stored data is never rewritten, only the export;
`visits` that is no list of objects — backups and sync pass it on
unchecked — exports as none; absent rather than empty). The prompt and the export `note` teach all of it. The output is compact JSON
(`compactJson`, WIDTH 160): whatever fits in 160 columns stays on one line,
larger containers break one child per line (demo export 38.5k chars / 3300
lines → 17.8k / 305); it is still plain JSON, `JSON.parse` reads it
unchanged.
Saved plans ride along in the export (same wire shape the prompt
teaches for answers, plus their `id`) — measured at ~5% of a demo-sized
export, omitted entirely when no plans exist. Pasting a `workout-plan`
JSON saves the plan and opens the builder for review (mid-workout it
just saves); an answer that KEEPS an exported id is a revision and
replaces its original in place — but only behind a two-tap confirm
naming the plan (`planFromImport` only reports `replacesId`, it never
reuses an id itself; the Settings file-import path always creates new).
The default prompt tells the LLM the exact plan shape to answer with.
What is pasted is an LLM's ANSWER, rarely bare JSON: `extractGymiiJson`
tries the whole text first, then every balanced `{…}` in it (strings
respected) and takes the first that is a gymii file — prose, a ```json
fence and a closing remark are all fine; the first object that parses at
all is the fallback, so "Not a gymii file" still names the real problem.
An empty field says so. `Paste from clipboard` shows only where
`navigator.clipboard.readText` exists. `Reset guide to default` sits
under the guide and shows only while the guide differs from the default
— a final action stays out of the way of Copy, whose message lands
directly under it.

## `app/sw.js` + `app/manifest.webmanifest`

PWA. Network-first with cache
fallback (online always fresh, no cache bump per deploy), capped by
`NET_TIMEOUT_MS` (2.5 s) so a stalled gym wifi never spins forever: once
the timer fires, a cached copy answers — but only one that EXISTS and
does NOT carry `Cache-Control: no-store`, which keeps `serve.py` honest
(a slow localhost is never masked by a stale module). With no usable hit
the timeout promise never settles at all and the network wins, so first
loads and on-demand template files still work on a slow line; a network
REJECTION beats the timer immediately, so hard offline stays instant.
A request carrying `Authorization` is left to the browser entirely: that
is every sync request and nothing else. In same-origin mode
(`gymii-sync -app-dir`) the sync API shares the app's origin, and caching
its answers kept the gym blob and the device list in Cache Storage —
keyed by URL whatever token asked, past a factory reset (which clears
localStorage only), and served as a stale revision on a slow server.
`test/sw.test.mjs` pins it.
IMPORTANT:
new static files (js modules, css, icons) must be added to the SHELL
list in `app/sw.js` — EXCEPT template files: they are on-demand content the
fetch handler caches on first load, only `app/templates/index.json` is
precached (so a community template PR never touches app/sw.js). CI's
`shell-list` job goes red on a forgotten one, and the `CACHE` constant is
bumped IN THE SAME COMMIT as any SHELL edit — the precache is filled once
per cache name, so a new entry under the old name never gets fetched.
`app/js/theme-boot.js` (the first-paint theme script, see app.js) is in SHELL
too.
The service worker deliberately imports nothing: a module worker
(`register(..., { type: 'module' })`) fails on Safari < 16.4, so
`app/js/version.js` is duplicated into SHELL as a plain path rather than
shared as code. `settings.keepAwake` names the
screen wake lock's SCOPE: `break` (default), `workout` (held while an
active workout exists — battery cost, never the default) or `off`; a
stored pre-scope boolean migrates in `getSettings()`. The lock lives in
a module-level manager in train.js (two independent reasons —
break/workout — reconciled via `syncWakeLock()`, so a re-render
mid-break cannot drop it). The workout reason is set by the exported
`syncWorkoutLock()`, which BOTH renderers of the Train route call first —
`renderTrain` and minimal.js's `renderMinimal`; with only renderTrain
doing it, a workout started in Minimal took no lock and one finished
there kept it (`smoke/minimal.spec.mjs` counts the sentinels of a stubbed
`navigator.wakeLock`). The lock is re-acquired on visibilitychange and
released when nothing wants it; denial is silently ignored. There is no
web API for device BRIGHTNESS, so dimming can only ever mean our own
pixels: `settings.timerDim` (`10s` default, `now`, `off`) darkens the
rest overlay via `.dim`, and the countdown ticks — each passing second
adds `.lit` for ~130 ms, which signals a live timer at a fraction of
the lit area. A touch buys 4 s of full brightness, the last 5 s never
dim, and the same chips sit in the overlay itself. ±15s goes through
`adjustRest()`: giving a FINISHED timer more time revives it (cancels the
pending close, clears `done`, so the new zero sounds again) — the overlay
lingers ~900 ms after the tone, and a tap in that window used to extend a
countdown that was already scheduled to close. Both the close and the
jerk-removal timers are held and cleared, never left to stack.

## The rest belongs to the WORKOUT, not to the rest screen

The fact is
`active.restUntil`, an epoch deadline that survives a reload and dies
with the workout (`finishWorkout` is an allow-list). The overlay and the
`.rest-inline` row above the log button are two views of it, painted by
one `paintRest()` that looks `#cd`/`#rest-cd` up by id EVERY tick and
never holds a node — `renderLog` replaces them. A tap on the backdrop
calls `dismissRest()`: screen away, timer running (deliberately narrower
than `showMapOverlay`'s "any tap closes" — every button in this overlay
keeps its own job). Skip and zero call `endRest()`, which removes the
inline row BY ID rather than re-rendering, so a half-typed field
survives. `ensureRestTicking()` picks a live deadline up after a reload
(no overlay, and the tone may be blocked without a gesture).
`restUntil` has ONE writer on the log screen's side: `startRest`. Skip,
the tone and ±15s change the STORE's copy (the overlay outlives the
screen that opened it), so every other save from the log screen goes
through `saveLog(active)`, which takes the deadline over from the store
first — a plain `saveActive` of the screen's render-time object wrote a
skipped rest back (countdown and tone returned) and undid a +15s. A set
logged with rest 0 ends a running rest, and `finish()` stops the timer
only AFTER `finishWorkout` succeeded, so a refused write leaves it
running instead of frozen (`smoke/workout.spec.mjs` proves both: a
stubbed quota error keeps `#rest-cd` ticking, a finish mid-rest leaves no
timer and no tone). Whether the overlay may re-render Train
(`onTrainTab`) is read off the tab pill `route()` marks active — after
Browser Back under the overlay that pill belongs to another tab.
`restNextUp()` is what the overlay promises next, set by `renderLog`
from the values it already has and keyed on `slotDone`, not `targetDone`.
A rest CHANGED mid-workout goes to `active.restOverrides[machineId]`,
never straight to the machine: writing the machine per ± marked the gym
dirty for sync on every tap. The "Keep 75 s for #3" link under the
stepper is the only way it reaches `machine.restSeconds` — and back at
the app default it DELETES that value instead of pinning it. Neither
handler re-renders (the + is under the thumb).

## Closed decisions (user)

Settled, so not to be reopened as findings. 2026-10-13:

Unbound items and the muscle filter: fine as is. Template browser filters:
the library holds one template.

The review leftovers of the 2026-10-13 round are all worked off (2026-10-13m:
twins via Next / Busy?, editor grips case-insensitive, the open card after a
foreign change, a red-capable AI-export test, a cut machine left into both
rooms). Decided: `assistGoal` is per machine and travels in gym templates
like `restSeconds`; metres and kcal stay out; a machine cut by a wall is
reached from its floor side; an editor edit beats another device's delete
(it brings the machine back); busy marks either side of midnight do not
cluster; a machine entirely outside the outline gets no walk (an editor
error); two identical blocks (same target) stay one slot. The half-unit
raster's tolerances (wall ends, slits, 1-unit lanes) are accepted.

2026-11-09, from the real-iPhone checks: the rest tone stays silent while
the app is in the background and sounds when it is opened again — no
notification. Whether the camera light stays on after an in-app scan does
not matter.
