# Testing — logic suites, smoke suite, device notes

Split out of AGENTS.md so the always-read file stays a map (its budget is
~1500 words) while this detail loads when the work touches it — read it before writing or changing a test.
Moved verbatim. Tracked on purpose: `.claude/` is gitignored here, so a doc
there would be invisible to a fresh clone, to CI and to cloud agents.

- Dev server: `python3 serve.py [port]` → http://localhost:8437. It serves
  `app/` — the directory Pages publishes — from any cwd, so a URL names the
  same file locally and live, and tests/docs are unreachable from the
  browser, as they are on Pages. It sends
  `Cache-Control: no-store`; plain `http.server` made Chrome serve stale
  modules — don't go back to it). It also raises the listen backlog from
  5 to 64: parallel local Playwright workers overflowed it, macOS refused
  the overflow, and ~half the specs failed on "Failed to fetch dynamically
  imported module" — local-only, CI never saw it.
- Logic tests: `pnpm test`, i.e. `node --test --test-reporter=spec
  'test/*.test.mjs'` — Node's built-in runner, no dependency, so it also
  runs before any install. Each file is still a plain script: the runner
  starts it in its own process (the stub below stays per file), every file
  runs even after one fails, and the summary names the failures;
  `node test/<module>.test.mjs` runs one alone. The glob is QUOTED so node
  expands it, not the shell — `test/helpers/` never matches. CI runs the
  same glob, so a new `test/<module>.test.mjs` is picked up without a
  workflow edit. Supported Node: `engines` says ≥22 (the glob needs ≥21);
  CI runs `.node-version` (24, the LTS line), and the suite was green on
  26 as well (2026-10-23). The localStorage stub lives ONCE, in
  `test/helpers/localstorage.mjs`: importing it installs it, which is why it
  must be a test's FIRST import — ESM evaluates a dependency completely
  before the importing module's own body runs, so the stub is in place ahead
  of every `await import('../app/js/store.js')`. It exports `mem` (the backing
  Map, a live binding) and `useStore(map)` to point the stub at another Map;
  one call is a device switch, which is how sync.test.mjs runs two devices in
  one process. `failWritesAfter(n)` lets `n` writes through and then throws
  a real `QuotaExceededError` from `setItem` (Infinity by default, so tests
  that ignore it see the plain stub); `removeItem` stays exempt, because
  deleting frees space and the store depends on that. `limitBytes(n)` is the byte budget: a `setItem` that
  would take key + value lengths past `n` throws the same error. The helper is deliberately outside the CI glob — neither the
  `helpers/` directory nor the name matches `test/*.test.mjs`, so it never
  runs as a suite of its own.
  The view tests share their stub DOM the same way, `test/helpers/dom.mjs`
  (`stubEl`, `stubRoot` for stable per-selector nodes, `deepStubEl`).
  `store` (store roundtrips, outline migration,
  template validation, locker carry-over, sync groundwork: stamps,
  tombstones, v1/v2 backup compat, the refused-write path and
  `storedBytes` across gyms), `persist` (origin durability over a stubbed
  StorageManager: no API, already-granted, ask-once, refusal, rejections), `merge` (the pure sync merge matrix —
  union by id, LWW, tombstones), `sync` (the client sync engine: protocol
  conformance over a stubbed fetch, WebCrypto roundtrip, sync-code parsing,
  wire unit conversion, synckey-never-in-backup, plain mode, and the M2
  ambient matrix — coalescing, suppression, dirty/304, offline replay,
  queued deletes, tab lock, throttle, another tab's edit mid-push via a
  stub `window` storage event — plus M3 devices/discovery: fresh
  pairing tokens, revoke→401, last-token, adopt plain/with-pass/wrong-pass),
  `settings` (the Sync
  card's states over the stub DOM), `qr` (the encoder: pinned reference
  matrix, RS vectors, full decode round-trip, penalty rules, overflow), `train` (guided-plan
  construction, hub/start/plans navigation), `tour` (step walk, seen
  mark without a sync stamp, the unit question and its default step,
  `isFirstRun`), `minimal` (Minimal mode: series chips, the record per kind,
  the one-liners with an injected chance, extras incl. junk, the set shapes
  real taps log — `{weight, at}` without reps — the auto-close at the last
  set, "+ New" without twins, the fun switch through a recorder stage
  (`setFunStage`), the remove guard; the view writes a workout renderTrain
  renders), `plan` (stored plans, the note parser/serialiser, AI
  import, binding, targets), `history` (the two screens and the
  entry reset, name filter, week card, hints, progress chips/range/pick,
  walking paths, muscle card + filter, heatmap state, full editor,
  back-logging, the seven `keepFocus` call sites over a made-up
  `document.activeElement`), `map` (the shared renderer: px-sized touch
  targets, viewBox clamping, wall/door geometry, the usage ramp, collision
  and placement, the walking-path overlay, and ids escaped into attributes), `chart` (tick math, the time axis, both
  charts' markup and the tap/scrub/keyboard selection over a stub container
  — chart.js imports nothing, so NO localStorage stub), `stats` (the pure
  History analytics: weekly buckets, series, route, every insight rule at
  its threshold and one step short; its DST pin compares its `startOfDay`
  copy with weekday.js's — both storage-free, so NO localStorage stub),
  `ui` (the shared
  helpers, `keepFocus`'s positional stand-in, incl. the four DOM-facing ones over hand-made stubs — the file
  runs under Pacific/Auckland, where local-vs-UTC actually differs),
  `gym` (editor wiring, drag integration, staged text vs. another control's save, undo/redo and `save()` against another writer), `layoutdiff` (the pure undo
  engine: diff/apply round trip, `foreignOnly` keeping another writer's
  keys, undo/redo onto a layout a merge replaced — no localStorage stub),
  `demo` (generator determinism, entry invariants, weekday plan states,
  unit conversion, load-replaces-gym), `ai` (export plans section,
  paste-back new-vs-replace flow), `templates` (the community-library
  gate: manifest ↔ files ↔ real import validation), `untrusted` (crafted
  templates, backups and AI pastes refused or repaired at entry, and
  hostile values seeded straight into storage rendering escaped in every
  view — the sync half is sync.test.mjs block 19), `regressions` (the
  2026-12-09 bug hunt, one block per bug on a storage of its own: the
  refused delete-queue write, the stale profile registry, crafted
  muscles/shape kind/grid/visits/plan items/settings, a gym deleted
  mid-sync, junk tombstones, the delete queue's stale snapshot, the
  unstamped-layout tie, plan-text names ending in "x", `#1000`, odd
  seconds, back-logged cardio and twin lines, the DST midnight in
  `America/Santiago`, the assisted rep trend, the cardio prefill, and
  four view pins over a stub DOM — a new cross-module regression goes
  there when no module suite has the harness for it), `sw` (the real
  `app/sw.js` run in a `node:vm` sandbox: method/origin gate, cache writes,
  offline fallback, the head script that must agree with `applyTheme` (`app/js/theme-boot.js`), and the stalled-network timeout — the sandbox owns
  `setTimeout`, so 2.5 s are proven in microseconds). Modules import
  fine in Node as long as none touches the DOM at top level; the stub DOM
  hands back EVERY selector, rendered or not, so a test must drive view
  switches explicitly rather than assume a branch was skipped. Two traps
  that each cost a round of debugging (2026-10-01): a block appended to
  `train`/`plan`/`history` inherits the STATE of every block above it —
  earlier blocks replace the gym, so `m1` may be gone and the log screen
  renders "machine no longer exists"; seed the block's own layout
  (`store.newLayout` + `saveLayout`, restore the old one at the end). And
  markup a handler writes into one element (`noteEl.innerHTML = …`) never
  reaches `root.innerHTML` in that stub — assert on
  `root.querySelector('#id').innerHTML`, or the pin passes vacuously.
- Browser smoke tests: `pnpm install` once, then `pnpm exec playwright
  install chromium` once (~170 MB, deliberately NOT an install script —
  Playwright is kept off `onlyBuiltDependencies`), then `pnpm run smoke`.
  The scenarios in `smoke/*.spec.mjs`: the app boots at all (app/js/app.js is
  loaded by no Node test and `static-checks` does not resolve imports), a
  logged set survives a reload, the rest keeps running inline after the
  overlay closes and across a reload, no route scrolls sideways at 320px,
  every touch target is 44px and every field 16px, the service worker
  registers and precaches every SHELL entry, a focused field lands centred
  above a stubbed `visualViewport` keyboard (the log form with its button,
  the locker field, a field-to-field hop, the last field on Settings; a
  re-focused field, a pinch-zoom and a too-tall field do NOT scroll, and
  --kb drops on keyboard close and on return to the app), and the
  standalone/PWA safe-area padding scales correctly under a CDP-emulated notch inset,
  a rest overlay closed after Browser Back paints nothing of Train under
  another tab's pill, a grip switch on the demo's cable tower logs a
  second entry that History names, a finish refused by a stubbed quota
  error leaves the countdown ticking, a RIR chip in the overlay rates the
  set just logged, and a finish mid-rest leaves no timer and no tone at the
  old zero (`workout.spec.mjs`),
  and the History tab (`history.spec.mjs`, demo gym): a Progress row names
  the chart, a bar tap opens that week, the period switch drives the bars, a row of the Workouts card opens that workout, the Workouts screen and the
  workout editor pass the same 44px / 16px / no-overflow measures, and the
  path card draws a route; the True black theme (`layout.spec.mjs`: the
  chip flips `html[data-theme]`, survives a reload, is on `<html>` with
  app.js aborted — the first paint — every route still
  passes the measures), the desktop window (`desktop.spec.mjs`, 1280px —
  the project emulates a phone, so the spec sets its own viewport: the
  tabbar is a left rail, no route overflows, History's cards sit side by
  side and stack again at 900px, the Train hub shows plans and latest
  workouts under its tiles and hides them again at 900px, the log screen
  carries the workout's exercises beside the form and the keys work
  (↑, Enter, Escape), the rail has its Gym entry, the floor plan editor keeps the rail and
  puts the item card beside the plan), the picker's 🎲 (fills the number, starts
  nothing) and an assisted log screen (the demo's #17: "Assist", 44px Goal
  chips, a tap says the goal on the machine); and the Gym's folded parts (`gym.spec.mjs`,
  320px): the machine list editor and the machine card's brand fold-out
  pass them too; and the 2026-10-22 review pins (`review.spec.mjs`, each
  checked to FAIL on the build before it): a label tap no longer presses a
  stepper's −, the floor stops at its items, the template browser keeps
  its two taps, the plan builder keeps typed text and its draft, unknown
  or malformed hashes route, the Muscles card folds its open rows without
  moving the toggle, and a new cardio plan line takes the last level;
  and the first start (`tour.spec.mjs`): an empty install boots into the
  tour once, every step and the welcome screen hold the rules at 320px
  with the right tabs marked, the unit asked there sticks (5 lbs step), a
  device with data is never sent there and its Settings → Help repeat
  asks no unit, a tab tap takes the marks along, the demo button lands on
  the hub, and an empty gym floor explains itself without moving
  "+ Machine". `seedDemoGym` starts on `#settings` for that reason: on
  `#train` an empty install redirects to `#tour`, and the reload after
  seeding would boot back into it. And the pairing scanner
  (`scan.spec.mjs`, a `canvas.captureStream()` standing in for
  `getUserMedia`): a pairing QR fills the field, stops the camera and
  pairs nothing; another QR keeps it looking, the open panel passes the
  320px measures, Cancel stops the camera; leaving the tab mid-scan stops
  it too. And Minimal mode (`minimal.spec.mjs`): the hub's switch
  swaps #train in place and hides the tabbar, "+ New" Leg press picks the
  demo's #5 instead of a twin, sets land as `{weight, at}` and with "+ Reps"
  as `{weight, reps, at}`, the screen passes the 44px / 16px / no-overflow
  measures, the switch back continues the workout in the full view
  and History reads it without "undefined"; the fun layer takes no tap (a
  trial click through a running effect), its motifs leave the DOM, reduced
  motion leaves the line and no running animation, fun off leaves nothing;
  leaving mid-effect pauses every animation with its clock still (headless
  Chromium never reports a page hidden, so the spec sets `visibilityState`
  and fires the event — read the clock after each animation's `ready`, a
  pause lands a frame late), return plays it out, and a real CDP freeze
  (`Page.setWebLifecycleState`) or a reload mid-effect replays nothing.
  And pairing a gym that holds records (`pair.spec.mjs`): Pair
  unfolds the merge / separate / replace choice with the server named, the
  open choice passes the 320px measures, Replace's first tap only arms,
  and nothing reaches the server before a choice (the pairings themselves
  run against fake servers in test/sync.test.mjs § 23 and
  test/settings.test.mjs).
  And pairing from a REAL QR (`pair-qr.spec.mjs`): device A turns sync on
  and shows "Pair another device"; its QR, screenshotted, reaches device B
  three ways — decoded and opened as a camera app would, filmed by the
  in-app scanner, pasted — and each pairs without a Pair tap, A's workout
  arrives, and "Connected devices" lists both. The fake server keeps the
  real token semantics (invite, `self`, `lastSeenAt` after the answer,
  retire). `scan.spec.mjs` pins the scanner's own cases.
  A NEW browser spec goes in
  `smoke/` as `*.spec.mjs`, NEVER in `test/` — `testMatch` is pinned
  because Playwright's collector imports whatever it matches and would run
  the Node suites as a side effect. Sandbox notes: `serve.py` cannot bind a
  port under the sandbox (run it un-sandboxed), and `registry.npmjs.org` /
  `cdn.playwright.dev` are unreachable (a sandboxed `playwright install`
  after a Dependabot bump stalls silently; run it un-sandboxed, ~1 min, and
  note it prunes the previous build). The suite itself needs the sandbox
  off too, as measured on 2026-10-01 from two independent runs: Chromium's
  launch dies with `bootstrap_check_in … Permission denied` (a mach-port
  check-in the Seatbelt profile refuses), before the app is ever loaded —
  a failure that reads like a broken browser and is neither the browser
  nor the app. The durable fix is two project-local switches in
  `.claude/settings.local.json` (gitignored, a user decision):
  `sandbox.network.allowLocalBinding: true` lets `serve.py` bind, and
  `sandbox.excludedCommands: ["pnpm run smoke *"]` runs the suite outside
  the sandbox — the suite call only, and only as a BARE command line: the
  pattern is matched against the whole line, so `pnpm run smoke > log;
  tail log` is not excluded and dies at the mach port again (both measured
  2026-10-01, no restart needed). An ad-hoc probe script still needs its
  own per-call bypass. OPERATING RULE: a spec that flakes twice in a month
  is rewritten or deleted — a quarantined smoke test is worse than none.
  Hygiene: `grep -rn` now needs `--exclude-dir=node_modules`. In a git
  WORKTREE never run `pnpm run smoke` against a symlinked `node_modules`:
  pnpm's pre-run dependency check decides the install is foreign and tries
  to purge the modules directory THROUGH the symlink — the main checkout's
  install was saved only by the missing TTY (2026-10-01,
  `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`). Call the script's own
  command instead: `node_modules/.bin/playwright test -c <worktree>/playwright.config.mjs`.
- Dependabot watches the two dev dependencies (Playwright, Biome). A bot
  PR does NOT know `minimumReleaseAge` and `--frozen-lockfile` does not
  re-check it, so the existing repo rule (adopt locally, never merge in the
  UI) carries real weight here: adopt via `pnpm add -D <pkg>@latest`, which
  does respect the cooldown (on 2026-10-23 it picked Biome 2.5.15 over the
  two-day-old 2.6.x).
- Lint: `pnpm run lint` — Biome, LINT ONLY (`biome.jsonc`: the formatter
  is off, so there was no reformat commit and blame is intact). The
  recommended preset is on; each rule turned off carries its reason in the
  config, and all of them flag a deliberate idiom (`forEach((x) =>
  set.add(x))`, `(cache ??= build())`, the stylesheet's cascade order),
  never a defect. What stays on found real dead code when it came in: an
  unused store.js import in the stats suite, a `vol()` option no case read,
  unused destructured bindings. A deliberately unused parameter takes a
  `_` prefix (`(_r, c) => c % 3 === 0`). CI's `lint` job runs `biome ci`
  and gates the deploy.
- Touch targets are 44px, as real boxes (`min-height`/`min-width`), never
  as an invisible pseudo-element. Two documented exceptions, both commented
  in the stylesheet: `.hm-cell` (seven columns of a week don't fit 44px at
  320px — 34px still clears the 24px minimum, WCAG's essential-layout
  exception) and `.linkish` (a button reading as a word inside a sentence).
  Anything focusable and text-shaped stays ≥16px, or iOS zooms the page on
  focus — a `font:` shorthand silently beats that rule, so split it.
- UI changes: verify in a real browser (claude-in-chrome). Editor
  interactions are best tested with scripted PointerEvents + localStorage
  asserts — pixel coordinates shift with window size. `setPointerCapture`
  is wrapped in try/catch so synthetic events work.
- `navigator.wakeLock` cannot be verified via claude-in-chrome (the
  automation window is hidden → NotAllowedError); verify the denial path
  live and the acquire/release logic by review.
- Node ≥21 ships a global `navigator` (without `wakeLock`, `vibrate` or
  `Audio`), so a headless guard must test the specific API — `typeof
  navigator === 'undefined'` is false here and asserting it fails. `document`
  genuinely is undefined: an unguarded `document.*` throws a ReferenceError
  no try/catch around a browser API will catch, which is what makes it the
  gate worth probing.

