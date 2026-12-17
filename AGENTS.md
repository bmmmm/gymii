# gymii — agent notes

Minimal gym workout tracker. Vanilla HTML/CSS/JS (ES modules), **no build
step**, all data in localStorage. Mobile-first, dark-only.

**Everything that ships lives in `app/`** — what Pages publishes and
`serve.py` serves (`app/js/store.js` is `js/store.js` in the browser). The
root holds tests, docs and tooling; none of it deploys.

**The shipped app stays dependency-free; its tooling is not.** Dev
dependencies: `@playwright/test` (smoke suite, `smoke/`) and
`@biomejs/biome` (lint). Two CI tripwires hold the line: no file in `app/`
may mention `node_modules`, and the deploy refuses an install in `app/`.

## Run & verify

Full detail — what each suite covers, the localStorage/DOM stubs, Playwright
setup and sandbox notes — lives in [docs/testing.md](docs/testing.md). Read
it before writing or changing a test.

- Dev server: `python3 serve.py [port]` → http://localhost:8437, serving
  `app/` (sends `no-store`; plain `http.server` served stale modules).
- Logic tests: `pnpm test` (Node's own runner over `test/*.test.mjs`; one
  file: `node test/x.test.mjs`). `test/helpers/localstorage.mjs` must be a
  test's FIRST import. The stub DOM hands back EVERY selector — drive view
  switches explicitly.
- Browser smoke: `pnpm run smoke` with the sandbox OFF — Chromium's launch
  (mach-port check-in) and `serve.py`'s port both die in it. A new browser
  spec goes in `smoke/` as `*.spec.mjs`, NEVER in `test/`. A spec that flakes twice in a month is
  rewritten or deleted. `grep -rn` needs `--exclude-dir=node_modules`.
- Lint: `pnpm run lint` (Biome, no formatter). Fix findings, don't silence
  them — a rule off in `biome.jsonc` states why; an unused parameter takes `_`.
- Dependabot: adopt locally via `pnpm add -D <pkg>@latest` (respects the
  cooldown), never merge in the UI.
- Touch targets are 44px as real boxes (documented exceptions `.hm-cell`,
  `.linkish`); anything focusable and text-shaped stays ≥16px — split a
  `font:` shorthand, it silently beats that rule.
- UI changes: verify in a real browser (claude-in-chrome), editor
  interactions via scripted PointerEvents + localStorage asserts.
  `navigator.wakeLock` cannot be verified there (hidden window).
- Node ≥21 ships a global `navigator`: guard the specific API. `document`
  genuinely is undefined in Node.

## Architecture

Every module, its invariants and the reasons behind them live in
[docs/architecture.md](docs/architecture.md). Read the module's section
BEFORE changing it — the invariants there are test-pinned, and most of them
exist because breaking them was once a real bug.

- **Naming — one term per concept.** A **gym** is the container (layout,
  workouts, plans, history); a **layout** is the floor plan plus machine
  list inside one gym. Machines, never "stations"; workouts, never
  "sessions". The wire format keeps `gym` / `gym-template` — files in the
  wild read them that way. Don't "fix" that.
- `app/js/store.js` — the ONLY data layer (per-gym localStorage keys, lazy
  migrations, sync stamps + tombstones, shared invariant helpers, write
  failures announce AND rethrow). Shared invariants live as store helpers
  (`bindOrCreateMachine`, `newEntry`, `nameChipsFor`) — extend, never
  re-inline. `app/js/persist.js` — origin durability. Pure logic split off
  it, all storage-free: `app/js/geometry.js` (placement),
  `app/js/weekday.js` (due/missed/done date maths, no imports), and
  `app/js/plantext.js` (the plan-text parser/printer — it imports store.js,
  which imports `planFromImport` back, call-time only).
- Cross-module traps: sets are strength `{reps, weight}`, cardio
  `{distance, seconds}`, bodyweight = ADDED weight, assisted = the ASSIST
  (less is stronger, no volume; ui.js `entryKind` reads the flag), and `at`
  is optional — every consumer guards (`st.reps * st.weight || 0`). Reps are
  optional too: Minimal mode logs `{weight, at}` — a field not on screen is
  ABSENT, never 0/null (`setStr` "80", AI export `null`). Stored
  weights and distances are in the DISPLAY unit: a new such field must be
  converted by `setUnit()` too. A stepper field is read only via `fieldValue()` (ui.js)
  — an armed field is empty while it still shows its value.
- `app/js/sync.js` + `app/js/merge.js` — cross-device sync (E2E, or
  explicit plain mode without a secure context); frozen public API;
  `docs/sync-protocol.md` is the wire contract.
- `app/js/app.js` — hash-router; `#gym` is deliberately NOT in the phone's
  tabbar (a rail entry from 960px only, `a.rail-only`), nor is `#tour` (`app/js/tour.js`, the guided tour — once on a device's
  first start, again from Settings → Help).
- `app/js/map.js` — shared floor-map renderer (imports only `esc` and the
  placement geometry of `app/js/geometry.js` — `freeSpot`, `overlapsSolid`,
  `WALL_SNAPPED` are re-exported; every id
  into an attribute goes through `esc()` — template files are untrusted);
  `app/js/gym.js` — the editor (everything starts locked, every mutation via
  `save()`) and never imports from train.js/plan.js; `app/js/layoutdiff.js` —
  its pure undo diff engine, no imports.
- `app/js/train.js` — hub, guided workout, rest timer (the rest belongs to the
  WORKOUT); `app/js/plan.js` — the plan builder, works without a gym.
- `app/js/minimal.js` — Minimal mode: `#train` as one screen, no tabbar,
  while device-local `settings.minimal` is on (app.js swaps the renderer,
  ui.js `reroute()`). Same `active` and helpers; imports train.js, never the
  reverse; its fun sits on `#fun-layer`, outside #view.
- `app/js/history.js` — overview (week, progress, paths, muscles, with the hints
  of stats.js where they apply) +
  Workouts screen (list, editor, back-logging); `app/js/chart.js` — its charts;
  `app/js/stats.js` — pure History analytics, no imports (like merge.js); rules,
  thresholds and sources live in docs/insights.md — change both together;
  `app/js/ui.js` — shared helpers (formatting, steppers,
  keyboard centring, timer sound).
- `app/js/settings.js` — the Settings tab (units, gyms, backups, Sync card);
  `app/js/qr.js` — hand-written QR encoder for pairing, `app/js/qrscan.js` its
  decoder (the in-app scanner; it reads qr.js's own tables); `app/js/version.js` —
  `APP_VERSION`, bumped with every deploy.
- `app/js/demo.js` — deterministic demo gym, found by its `demo` flag, never by
  name; `app/js/ai.js` — copy/paste export, deliberately NO AI API.
- `app/sw.js` — network-first PWA. A new static file goes into SHELL and bumps
  `CACHE` in the SAME commit (CI's `shell-list` checks the first half) —
  template files excepted: only `app/templates/index.json` is precached.

## Conventions (user-set, follow them)

- Everything in code English, incl. UI strings. German only in chat.
- Destructive/final actions: hidden + two-tap guard (never `confirm()` —
  it blocks browser automation). Frequent actions visually dominant. The
  set-row ✕ follows this rule too: it sits a thumb's width from the
  steppers and a logged set has no undo. Its first tap must NOT re-render,
  or the armed node dies before the second tap reaches it. History's editor
  keeps an unguarded ✕ — nothing there is written until Save.
- Icon row actions are 44px boxes (`.set-row .x`, `.plan-item-actions .x`).
- Enumerable input = tappable chips, never free text (typo avoidance).
- Keep the control you just used under the thumb. These views re-render by
  replacing whole subtrees, so any action that grows a list ABOVE its own
  control pushes that control off-screen (log a set, add a plan line, add a
  settings field / exercise, `+ Set`, `+ Machine`). Such a handler calls
  `keepInView(root, selector)` from ui.js after the re-render — instantly,
  never smooth, and with `focus: true` only for text fields likely to be
  filled again (never number inputs: the keyboard would pop and
  `initNumericOverwrite` would hand over an empty field). A re-render that a
  TEXT FIELD triggered is the sharper case — the field is a different node
  afterwards, so the keyboard drops and the caret is gone mid-word: wrap
  such a render in `preserveFocus(root, render)` (ui.js) and the field comes
  back focused with its selection intact, found again by its id. Both
  `renderProps()` (gym.js) and `renderSettings()` are wrapped whole, so
  every field inside them is covered once instead of per call site.
  The keyboard is handled ONCE (`initFocusCentering()`, ui.js): a new form
  whose parts belong together gets `data-focus-context`, never a scroll
  handler of its own; a screen change in the Train tab resets the scroll
  via `screenKey()`, an in-place update never does. Mechanics and the
  reasons: docs/architecture.md § app/js/ui.js.
- Numeric inputs arm for overwrite on focus — old value greyed out in the
  placeholder as "(40)", empty field types fresh, blur without input
  restores it (`initNumericOverwrite()` in ui.js, delegated globally).
- View toggles live ON the object they affect (e.g. Colors/Usage on the
  map), persisted in settings — not buried in the Settings tab.
- Chart/map colors must pass the dataviz palette validator against
  surface `#171c22` (see comments in chart.js / ITEM_COLORS).

## Published — dual remote

`origin` = Forgejo (private, source of truth), `github` = GitHub (public
mirror), plus a pre-push leak gate that only scans pushes to `github`.
Push both or the mirror drifts: `git push origin main && git push github main`.
Dependabot/CodeQL PRs on GitHub are signals only — fix locally and push to
both remotes, never merge in the GitHub UI.

CI runs the logic tests, parses every shipped script (`static-checks` —
nothing else loads app/js/app.js), cross-checks the `app/sw.js` SHELL list,
lints (Biome) and runs the `smoke` suite — all five gate the deploy of
`app/` to Pages from main; every asset reference stays RELATIVE (project
subpath). DONE = deployed, and a deploy says which build it is: a push to
main touching `app/js/`, `app/css/`, `app/index.html` or `app/sw.js` must
bump `APP_VERSION` in `app/js/version.js` to the deploy date in the SAME
push, or `static-checks` goes red — a second deploy that day takes a letter
(`2026-09-02b`): the gate wants the FILE changed, and two builds must not
share a name. Settings shows the string; a PWA updates itself in the
background, so it is the only way to tell what is installed. The deploy's
entry goes on top of [CHANGELOG.md](CHANGELOG.md); TODO.md holds open work
only.
Community template PRs are adopted locally like Dependabot ones, never merged
in the UI. The mechanics — workflow names, the Pages "Multiple artifacts"
trap, the template manifest and its gate — live in
[docs/publishing.md](docs/publishing.md); read it when the work IS about CI,
a release or a template PR.
