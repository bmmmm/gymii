# gymii 🏋️

Type in your plan. Log your sets. Watch the numbers climb. Your gym draws
itself along the way.

Everything lives in your browser — no account, no tracking, not even a
cookie banner. No backend unless you turn on sync, and even then it only
ever sees ciphertext.

**→ [bmmmm.github.io/gymii](https://bmmmm.github.io/gymii/)** — installable, works offline.

![The first start: a six-step tour, the welcome screen, an empty gym floor that says what to do, and the tour again from Settings](docs/media/first-start.gif)

New here? A one-minute tour opens on the first start — and waits in
Settings → Help whenever you want it again.

## What's inside

- 🗺️ **Gym** — a real floor-plan editor: walls, zones, doors, mirrors,
  lockers, and machines you can tap. Everything starts locked so nothing gets
  nudged by accident — double-tap an item to unlock it for moving and
  resizing, double-tap again to lock it. Zones and walls sit on three
  layers, so a small area inside a big one stays visible. The gym carries
  its brand once (a machine only says so when it differs), its full address
  with a link straight to OpenStreetMap, and a list editor that fixes every
  machine's type, brand, model and muscles in one pass without a tap on the plan
  per machine. A muscle can be secondary too (the triceps on a chest press):
  it counts as half a set in History. Undo/redo included, and typing a machine
  number lights it up on the plan. One tap away from the Train hub. Optional:
  draw it once your gym is in there and gymii can point you at the next
  machine.
- 🦵 **Icons** — every machine carries a glyph for its first muscle's region
  (🫁 chest, 🧗 back, 🦵 legs …) or its cardio type (🚣 rower, 🚴 bike,
  🏃 treadmill …), in every list, on the log screen and in its box on the
  floor plan — nothing to set up, it follows the muscle tags.
- 💪 **Train** — repeat a past workout in order, or roam by number, map tap or
  muscle. Last workout's numbers prefill every set. Cardio machines log
  distance + time (+ the level, where the machine has one — `Rower 20min
  L5` in a typed plan line), bodyweight machines reps + extra weight, assisted ones
  (pull-up or dip with a counterweight) reps + the assist — less is
  stronger, and you say whether you're after less assist or more reps
  (until you do, gymii reads it from your history), free-weight
  areas keep separate histories per named exercise, and a cable tower one
  per grip (rope, V-bar — `[Rope]` in a typed plan line; "+ Grip" on the
  machine's screen adds one mid-workout and switches to it). Stuck for what's
  next? 🎲 in the picker suggests a machine for a muscle you haven't hit
  today — it only fills in the number, you still decide. 📍 shows where the next
  machine stands, a busy one gets the closest open alternative, an open
  stop that saves a real part of the walk (walls and machines in the way
  counted) gets named under "Next", and "Muscles today" shows the session
  as bars — sets per muscle, a secondary muscle counts half, "4 of 9
  muscles trained" above them and the same count on the way back from a
  machine. Your locker number has a
  home too — noted at the start, out of the way once you're logging. 🏁 in
  the machine header finishes the workout right where you logged the last
  set, and removing a set takes two taps — it has no undo.
- ⚡ **Minimal mode** — one chip on the Train screen turns it into a single
  screen without the tab bar: tap an exercise (the ones you trained last come
  first), confirm ONE value — the weight, the reps for bodyweight, time +
  distance for cardio — and ✓ Log. Want the reps too? "+ Reps" adds the
  field for that exercise. "+ New" adds a machine by name, Done finishes, and
  a workout left open for hours closes itself at its last set. A dumbbell
  flies on every set, a new best rains trophies, Done gets a parade — with a
  silly one-liner each time (🎉 Fun turns it off; reduced motion keeps only
  the line). Same data as the full app, which is one tap away.
- 📋 **Plans** — start with the plan you already have: type it in the way
  it's written (`Leg press 3x10 80`, `#7 Chest press 3x8-12 40kg`,
  `Treadmill 20min`) and gymii reads it — no gym needed yet. At the machine
  it asks once which one this is, creates it under that name, and remembers.
  Edit as a list of steppers or as plain text, whichever is faster. Then just
  tick it off: today's plan is one tap on the start screen, every set is one tap
  ("✓ Log set 2/3 — 50 kg × 10"), and the workout keeps pulling you back to
  unfinished targets. Two blocks at one machine (`3x10 80`, then `3x6 100`)
  are ticked off one after the other. Your LLM can draft one too; paste it in for review.
- 📅 **Weekdays, without the nagging** — tag a plan with the days you train
  and the start screen says what today is about: what's on, what you already
  did, or that it's a rest day and when the next one comes. A day that went
  by is stated once, never tallied, and "skip this week" settles it. gymii
  also notices when you keep training something on Tuesdays and offers to
  write that down.
- ⏱️ **Rest timer** — starts itself and remembers per machine. Tap outside
  the rest screen and it keeps running above the log button, so putting the
  screen away never costs you the rest; the screen itself says what's coming
  ("Next: set 2/3 — 50 kg × 10"). A rest you change mid-workout belongs to
  that workout — one link makes it the machine's for good. The screen
  stays awake (just the break, or the whole workout — your call) and dims
  itself so a dark gym stays dark: the countdown ticks one brighter beat per
  second, any touch brings it back, and the last seconds are bright again.
  Four tones to pick from, each one audible before you commit — and they play
  like music, so an iPhone's silent switch doesn't swallow them.
- 🎯 **Set goals** — every machine counts as done after a number of sets:
  3 by default (Settings), or its own — a machine's "Sets per visit" in the
  Gym, or per exercise. The log button counts you in ("✓ Log set 2/3"),
  "Next" takes over once the goal is met, and the overview shows what still
  lacks its sets ("1/3 sets", "2 of 5 done"). Changed your mind at the
  machine? The "Sets planned" stepper sets it for today, and one link keeps
  it for the machine or the exercise.
- 🧭 **A real "Next", plan or no plan** — a machine you only opened is not
  a commitment: with nothing left in the plan, gymii suggests what to try
  next ("Try next: #4 Leg curl →") — where your own past workouts usually
  went from here. No such habit yet, no guess: the overview is one tap
  away. And while sets are still open at your machine, the screen offers
  nothing but the plan's Next.
- 📈 **History** — opens on a weekly dashboard: this week's workouts, sets,
  volume and time against last week, twelve weeks of bars to tap, a
  progress chart per machine you can drag along,
  the route you walked through the gym drawn on your floor map, and a muscle
  card that shows how many sets each group got — tap a row and the view
  narrows to that muscle. A second screen holds every workout (one tap
  repeats it), the training heatmap and the editor: add or remove sets and
  machines, fix the date, or type in a workout you did without your phone.
  After each strength set, one tap rates it by reps left in the tank (0, 1,
  2, 3+) — gymii also remembers the order you visited the machines in. Name
  a workout (gymii suggests one from the muscles you trained) and one tap
  filters everything down to it. Hints — "try 60 kg", "train it this
  week", each with a ↗ to the study behind it — sit where you act on them:
  under "Last:" at the machine, under a muscle, under the chart, in the
  plan; they always read all of your training.
- 🏨 **Gyms & units** — home gym, hotel gym, whatever. kg or lbs, switched
  in one go. A True black display on this device, for OLED screens and dark
  gyms.
- 📦 **Templates** — export your gym as JSON, import someone else's. Want to
  poke around first? "Look around in a demo gym" on the welcome screen (or
  Settings → "Load test data") fills a separate Demo gym
  with eight weeks of history and three plans — your own gyms stay untouched.
- 🤖 **AI, on your terms** — copy a prompt plus your data into any LLM you
  trust, paste the answer back. gymii never talks to an AI service itself.

## Run it locally

```sh
python3 serve.py   # → http://localhost:8437
```

Any static file server does the job; `serve.py` just turns caching off so edits
show up on plain reload. No build step, and nothing from `node_modules` ever
reaches the browser — the app that ships has no dependencies at all. Its
browser tests do: `pnpm install && pnpm exec playwright install chromium`,
then `pnpm run smoke`.

## Your data

localStorage, under `gymii.*` keys. Nothing leaves the browser unless you
turn on sync, and sync is end-to-end encrypted wherever the browser allows
it. The one exception is explicit: served over plain http (your own server
in your own network), the browser refuses crypto entirely — gymii then
offers sync only as a clearly-labeled unencrypted mode, never silently.
Until you turn anything on, export a backup before you switch devices or
browsers.

With sync on, the device list shows when each paired device was last seen.
A backup device is expected to check in on its own — when one has gone
quiet for more than three days, the Sync card tells you which one.

Settings shows how much of the browser's storage gymii occupies and whether
the browser has promised to keep it. Browsers do clear sites nobody has
opened in a while — on iPhone after seven days, unless the app was added to
the Home Screen — so gymii asks for persistent storage the first time you
finish a workout, when there is finally something that cannot be
reconstructed. And if a write is ever refused, it says so at the top of the
screen rather than pretending the set was saved.

## Contributing

Vanilla HTML/CSS/JS (ES modules), zero dependencies — everything that ships
lives in `app/`, served as it is. Tests are plain `node`, run by Node's own
runner — `node --test 'test/*.test.mjs'`. Notes for contributors and agents
live in [AGENTS.md](AGENTS.md).

Got a floor plan of your gym? Templates are meant to be shared — export it
(Settings → Export gym template) and either open a
[Submit a gym template](https://github.com/bmmmm/gymii/issues/new?template=01-gym-template.yml)
issue (no git needed, paste the JSON) or send a two-file PR against
`app/templates/`. Details in [CONTRIBUTING.md](CONTRIBUTING.md); CI validates
every template against the app's real import path.

---

[Homepage](https://bmmmm.github.io/gymii/) · [GPL-3.0](LICENSE) · [ko-fi](https://ko-fi.com/bmabma)
