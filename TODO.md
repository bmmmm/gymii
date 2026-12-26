# TODO

Open work only — what shipped, and when, is in [CHANGELOG.md](CHANGELOG.md).

## Open

### On a real iPhone

Checks no emulator settles. All against
<https://bmmmm.github.io/gymii/>, never `serve.py`: a service worker and
"Add to Home Screen" need https. An expectation that fails becomes an issue
labelled `bug`.

- [ ] **A finish refused by full storage.** Hard to stage on purpose; if it
  ever happens: *Expect:* the banner names the problem and the rest
  countdown keeps running (proven in Chromium by `smoke/workout.spec.mjs`).
- [ ] **Gym list editor, "+ Muscle".** Open Edit all machines, pick a muscle
  from a row's "+ Muscle", then tap a muscle chip's ✕. *Expect:* the picker
  closes once and does not reopen; the ✕ removes the muscle without popping
  any picker or keyboard.
- [ ] **A grip switch mid-set.** With the weight field focused, tap another
  grip chip. *Expect:* the keyboard stays up.
- [ ] **"+ Grip" on a machine with no grips.** On the log screen tap
  "+ Grip", pick a common grip (or type one), log a set, switch to another
  machine and back. *Expect:* the grip is selected, taught to the machine,
  and still there.
- [ ] **Twin rows.** Start a plan with `#14 Leg press 3x10 80` and
  `#14 Leg press 3x6 100`; on the overview tap the second Leg press block.
  *Expect:* "Target: 3 × 6 @ 100 kg" and "Log set 1/3 — 100 kg × 6",
  still so after a reload; after 3 sets the screen moves to the 3x10 80
  block.
- [ ] **Keyboard focus after "+N more" / "All muscles".** In History, Tab
  to either (hardware keyboard) and press Enter. *Expect:* the focus ring
  sits on the first revealed chip / the list's first row, not the page top.
- [ ] **Gym editor: label field, then a chip, no blur.** Type a label with
  a trailing space, tap a muscle chip straight away. *Expect:* the trimmed
  label is saved, never an empty one.
- [ ] **The issue forms, signed in.** The chooser
  (`/issues/new/choose`) should show four forms + two contact links with
  "Blank issue" as maintainers-only, and the template form must block
  submit while required fields are empty. No API can check this
  (GraphQL `issueTemplates` returns `[]` even for working YAML forms;
  the chooser is login-gated) — it needs real clicks, then close the
  test issue.

### Review leftovers of 2026-10-13m (reviewer P2s, built on request)

- **Routing, one-sided pairs (decision).** Two tolerance bugs fixed on
  2026-10-13 (a rounding rest at a wall's end, a raster sample on it); what
  is left is structural: a walk leaves through the start's own body but
  arrives by a straight step, so a seam point with a flush neighbour or a
  corner three machines share is left and not reached — 0.2–0.4 % of pairs
  with a diagonal partition and flush machines, 0.04–0.2 % axis-aligned
  (docs/architecture.md § stats.js). A symmetric arrival changes about
  10 % of all walks (flush neighbours walk around their seam instead of
  through it) and loses a few walks. Ship that, or keep the asymmetry?
- **Gym editor, two fingers on the card** (reviewer P2, 2026-10-13n). The
  deferred card refresh ends with the first pointerup of a gesture, not
  per pointer: lifting one of two fingers lets the re-render land while
  the other finger's tap is still to come — that tap is lost once. Rare.

### 2026-10-22 — left open (review, deliberately)

- The four long render closures (`renderGym` ~1450 lines, `renderLog`,
  `renderSettingsView`, `renderPlanBuilder`) — splitting them is a refactor
  of its own, best done when a module is touched anyway.

### History — open (review findings, built on request)

- Plan "Offen", deliberately left out (user decision 2026-10-13):
  `layout.meta.scale` → metres in the path card; `settings.bodyKg` → kcal.
