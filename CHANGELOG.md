# Changelog

What shipped, newest first — one section per deploy day; each entry names
the `APP_VERSION` it went out as where it had one (Settings shows the
installed build). Moved verbatim out of TODO.md on 2026-10-23, which now
holds open work only.

## 2026-12-26

Shipped 2026-12-26 (`2026-12-26`): **four small fixes and a cleanup.** A tap
on a label in Settings' Workout card no longer presses that stepper's "−",
and its buttons name what they change. Two cardio blocks of a plan that
differ only in level stay two blocks. The plan and recent rows on Train have
their own look again (History's Workouts card had restyled them). Train
writes "8 Sep" like History, never "8 Sept".

## 2026-12-18

Shipped 2026-12-18 (`2026-12-18`): **corrupt stored data is kept and
announced, and sync says what it drops.** A localStorage value that no longer
parses used to read as "nothing there", and the next save (finishing a
workout, the active workout, plans) wrote over what was left of it. `read()`
now MOVES the raw string to `<key>.corrupt` (a timestamped key when one
exists; the original key is gone, so nothing can overwrite it and the move
needs no spare quota), raises the storage banner and carries on with the
fallback; a save moves an unparsable value aside first, and the banner comes
back after a reload while a copy exists; an
unparsable gym registry is rebuilt from the `gymii.<gid>.workouts` /
`layout` keys instead of minting a new gym next to the orphaned old one.
Sync counts the remote records that fail validation and the Sync card says
how many were left out. A failing service-worker registration is logged.

## 2026-12-17t

Shipped 2026-12-17 (`2026-12-17t`): **the volume hint under a muscle
follows the period on top of History.** "Add a set or two — 2.3
sets/week, your median muscle gets 6.8." was always counted over the last
four weeks, while the row above it counts the chosen period, so the two
could name different numbers. The hint now puts the same rule to the
row's own rates and changes with the switch. Everywhere else the rule
still reads four full weeks.

## 2026-12-17s

Shipped 2026-12-17 (`2026-12-17s`): **History's overview has one period
switch and five cards in reading order** — step 3 of the rebuild, which
completes it. "4 wk · 12 wk · 1 yr · All" stands once on top and stays in
reach while scrolling; the week bars, the Progress rows and Muscles all
count that period (the two chip rows inside the cards are gone). **Muscles
says sets per week**, which reads the same on every period: a shaded band
shows where most of your muscles sit, a muscle under half the typical one
says "low", and the selected row tells what its number is made of.
**Walking paths is a fold** — its heading says how many routes there are,
a tap opens the map in place, and the device remembers it. **A Workouts
card** lists the last three (a tap opens that one) above the way to the
calendar, the full list and back-logging. On a desktop: This week beside
Progress, Muscles beside Walking paths and Workouts.

## 2026-12-17r

Shipped 2026-12-17 (`2026-12-17r`): **History's Progress card is a list of
machines instead of a chip row with one chart** — step 2 of the overview
rebuild. Every machine is a row: name, last day trained, a small trend
line, the latest value and what it gained inside the chosen range ("+5
kg"), or "plateau" where the plateau hint applies — so the whole gym reads
at a glance without tapping through chips. A tap opens the full chart
right under its row, with the picked day, its sets and "Open workout ›" as
before; a second tap closes it. Five rows show, "Show all N machines"
brings the rest. On a 320px phone a long name wraps onto a second line
instead of being cut after eight letters.

## 2026-12-17q

Shipped 2026-12-17 (`2026-12-17q`): **History's week card is one number
instead of four boxes** — step 1 of the overview rebuild. The picked
week's value stands large ("15 sets", "2:29 h"), the week before under it,
with a percent trend between two whole weeks (the running week says "week
in progress" instead of losing to a full one). Seven marks show which days
were trained. The bars lost their grid and axis and only compare the
weeks; a switch under them picks what is counted (Workouts · Sets · Volume
· Time). Dragging across the bars still walks through the weeks.

## 2026-12-17p

Shipped 2026-12-17 (`2026-12-17p`): **the rest of the app uses a desktop
window too.** The log screen shows the workout's exercises beside the form
(done/open, the current block marked, a click opens another); the workout
overview, the plan builder (plan left, "Add from your gym" with its map
right) and Workouts (calendar left, list right) are two columns. The rail
gets a Gym entry — the phone's tabbar stays at four tabs. A keyboard works:
Escape closes an overlay or goes back, ↑/↓ step a number field, Enter logs
the set; buttons and links show a focus ring when tabbed to. Narrow screens
start at the wide column's left edge instead of centred, so the page no
longer jumps sideways between screens, and the floor plan editor scrolls
its own column when a short window cannot hold it. All of it from 960px;
below, the geometry of every touched screen is unchanged (diffed against
main at 393px and 900px).

## 2026-12-17o

Shipped 2026-12-17 (`2026-12-17o`): **a shorter log form.** Three things
that are set once and then left alone no longer take a row each on every
set:

- **Machine settings fold to one line** naming their values ("Seat 4 ·
  Back 2") once every field is filled — the usual case, prefilled from
  last time. A field still empty keeps the card open.
- **Rest and Sets planned share one line** — "Rest 90 s · 3 sets planned";
  a tap opens the two steppers and their Keep links. A fold you opened or
  closed stays that way for the machine while you log.
- **No rest screen after a cardio bout**, and no rest field on its form.

## 2026-12-17n

Shipped 2026-12-17 (`2026-12-17n`): **History's editor shows the machine
settings, and the Muscles card counts a period.** A seat or pad noted
wrong on the day — or never noted — can now be put right in the workout
editor: each machine there lists its settings (Seat, Thigh pad …) as
fields. The Muscles card got the range chips of the Progress chart (4 wk ·
12 wk · 1 yr · All) and shares their setting, so both cards always show
the same period; a lifetime total let a muscle dropped months ago still
lead the list. Fixed on the way: Date beside Time stuck out of the card at
320px, in the editor and in "Log a past workout".

## 2026-12-17m

Shipped 2026-12-17 (`2026-12-17m`): **the next-machine offers follow where
you are.** The log screen used to offer ways around the plan from the
first second at a machine — "Busy? #5 is nearby", "Closer: #7 — half the
walk" — and, in a free workout, a "Try next" guessed from open muscles and
nearness when there was no history to go by. Now:

- **Sets still open here: the plan's Next and nothing else.** "Busy?",
  "Closer:" and "Try next" appear once the work at the machine on screen
  is done — that is when the question "where to?" comes up.
- **"Try next" only from your own history.** It names the machine you
  walked to from here in at least two earlier workouts; without such a
  habit there is no suggestion and "Workout overview →" stands in its
  place. The muscle/nearness guess is gone.

## 2026-12-17l

Shipped 2026-12-17 (`2026-12-17l`): **the Train hub fills a desktop
window.** Four tiles sat on top of an empty screen. From 960px the hub now
carries, under the tiles, the "Planned workouts" card of the start screen
(same card, same Start buttons — a plan starts from the hub in one click)
beside the latest five workouts with their machine chain and totals, and a
way into History. The markup is always rendered and `display: none` below
960px: a phone's hub is its tiles, unchanged. `smoke/desktop.spec.mjs`
pins both halves.

## 2026-12-17k

Shipped 2026-12-17 (`2026-12-17k`): **the AI tab asks a question instead
of showing a wall of prompt.** Pick a request by chip — Review my
progress, Plan my next workout, Check my balance, Review my timing, Revise
a plan — or write your own; it is sent AFTER the data. How to read the
data is now a fixed guide behind "What gets copied" (still editable; a
prompt you edited before stays there as your guide). **Workouts to
include** cuts the log to 4 or 12 weeks or a year, and a line says what
Copy will carry ("11 of 21 workouts · 16,568 characters"). The export
names today's date, so "tomorrow" means something to the model. The guide
no longer asks for a gym-template JSON — the export holds no floor plan,
and such an answer would have replaced the layout with a guess. Tested
against fresh model instances on the demo gym: plan, revision and
next-workout answers imported unedited.
## 2026-12-17j

Shipped 2026-12-17 (`2026-12-17j`): **the Gym page lists its machines.**
The Machines card shows every machine as one row — number, name, primary
muscles — and a tap opens that machine's card. Until now the card (grips,
exercises, settings) was reachable only by knowing the number for Find or
by hitting the machine on the floor plan. Past eight machines the list
folds behind "Show all N machines", so the Floor plan card stays within
reach. **A new wall lands beside the machines**, not across the one just
added: it looks for the nearest clear strip, as a new machine does.

## 2026-12-17i

Shipped 2026-12-17 (`2026-12-17i`): **gymii in a desktop window.** Until
now a browser window showed the phone app: one 560px column, 60% of the
screen black, the phone's tab bar glued to the bottom edge. From 960px
wide the navigation is a **rail on the left**, and the screens that have
more than one thing to show use the width: History, Settings, AI, the Gym
page and the start screen set their cards in **two columns** (History's
2,600px scroll is 1,560px in a 1440px window), the Train hub puts its four doors in
one row. The **floor plan editor** shows the plan large on the left and
the selected item's card on the right, each staying in sight while the
other scrolls — the plan was 470px wide in a 1440px window. A workout, the
plan builder and a machine's card stay one calm column. Buttons, chips and
tiles answer a mouse before the click. Below 960px nothing moved: every
element sits where it sat, measured at 320, 393 and 900px against the
previous build.

## 2026-12-17h

Shipped 2026-12-17 (`2026-12-17h`): **the machine card has a way out at
its foot, and a delete shows what it did.** The card is three screens
long and its only way back sat at its top: it now ends with **Done — all
of the gym** (on the floor plan: **Done with this machine**). After the
two-tap **Delete** the view returns to its top — it used to stay on the
lower end of a card that was gone, with the plan the machine had just
left and the Undo button both out of sight.

## 2026-12-17g

Shipped 2026-12-17 (`2026-12-17g`): **the log screen on a small phone.**
Played through at 320–430px: the machine's three actions (✏️ 📍 🏁) shared
a row with its name, which left the name ~75px — "Abdominal crunch" pushed
🏁 off the screen, and the armed "Save?" scrolled the page sideways. They
now sit in the top line next to "‹ Workout"; name, "Last:", target and
muscles get the full width (two lines where there were five). After the
set that meets the goal the view follows the **Next** button, which leads
from then on — on a short phone it sat under the tabbar. The rest screen
fits a 568px-high display without scrolling.

## 2026-12-17f

Shipped 2026-12-17 (`2026-12-17f`): **the Gym screen, first pass — five
things that got in the way.** Played through on a 320px and a 390px phone
and on a desktop window. **Edit all machines** fits a small phone: every
field of a row stuck 77px out of it at 320px and was cut off by the card
(7px at 390px). The machine **Number**'s − and + now walk on to the next
free number — in a gym numbered without gaps every single step landed on
a neighbour and was refused; a number you TYPE is still taken exactly,
and refused when another machine has it. A label nobody chose
("Machine 7") selects itself when you tap it, so the first key replaces
it. On the floor plan, **Move** ends the "find #N" pulse that kept every
other machine dimmed while you steered around them. And a gym with
nothing on it loads a ready-made one on the FIRST tap — "Tap again to
replace current layout" guarded a layout that did not exist; after a
load the page shows the new gym from the top, and the library says what
its buttons are.

## 2026-12-17e

Shipped 2026-12-17 (`2026-12-17e`): **paste the answer, not just the
JSON.** The AI tab's import now takes an LLM's whole reply — a sentence,
a ```json fence, a closing remark — and picks the gymii file out of it;
until now anything but bare JSON died with a raw parser error. An empty
field says so, **Paste from clipboard** fills it in one tap where the
browser can, and **Reset prompt to default** moved under the prompt and
shows only for an edited one, so "Copied …" lands right under Copy.
History: a tapped day in **Training days** offers **Open workout ›**
instead of ending in a line of text, and a workout row's time no longer
breaks in two at 320px.

## 2026-12-17d

Shipped 2026-12-17 (`2026-12-17d`): **which device am I holding?**
Connected devices now lists this device FIRST, with a "This device" badge
and a tinted row — until now it was a " · this device" suffix somewhere in
the list. With that row settled, the others explain themselves.

## 2026-12-17c

Shipped 2026-12-17 (`2026-12-17c`): **a way out of the sync code, devices
you can name, and the scrollbar where it belongs.** A shown pairing or
sync code now sits in its own panel with **Done — hide the code**; until
now only a reload brought "Pair another device" back, and "copied" showed
up above the QR instead of under the button. Every row of **Connected
devices** has one **Edit**: rename the device (chips or free text, Enter
saves) — the name lives on the sync server, so every device shows it with
its next list — and, behind the same fold, the two-tap Revoke. Renaming
needs gymii-sync with `PATCH /v1/tokens/{hash}` (docs/sync-protocol.md);
an older server gets a plain "too old to rename" and nothing changes.
Desktop: the page scrolls on the window's edge and anywhere over the side
gutters — the scroller was the 560px column itself, bar mid-window. The
"Server moved?" fold is a full 44px target with a chevron.

## 2026-12-17b

Shipped 2026-12-17 (`2026-12-17b`): **pairing without friction, and every
device in sight.** A pairing QR opened by the phone's camera app now pairs
at once as well (Android, desktop) — until now it only routed to gymii
and waited for a tap. On an iPhone the camera opens Safari, whose storage
the Home Screen app does not share, so Safari never pairs by itself there
(it would burn the invite); its card says "Copy", and the Home Screen
app's new **Paste sync code** button pairs in one tap. Every result line
names the server joined. **Connected devices** stands open on the Sync
card — every device on the account with last seen, a count, Revoke and
"Refresh device list" — instead of behind a fold. Pinned end to end in
`smoke/pair-qr.spec.mjs` with QR codes device A really drew.

## 2026-12-17

Shipped 2026-12-17 (`2026-12-17`): **a scan pairs.** Settings → Sync →
"Scan QR code" no longer stops at a filled field with "tap Pair" — the
scan presses Pair itself. An empty gym is paired and synced at once; a
gym that already holds records still unfolds Merge both / Keep separate /
Replace first. The trigger was an iPhone whose Safari storage was wiped:
the camera app opened the link in Safari, whose storage the Home Screen
app does not share, and the way back took copy, switch and paste. The QR's
caption and the hand-over card now point at the in-app scanner. A pairing
LINK opened by the camera app still never pairs by itself (its sender
chose the server). Pinned in `smoke/scan.spec.mjs` against a fake server.

## 2026-12-09

Shipped 2026-12-09 (`2026-12-09`): a bug hunt across every module, each
fix pinned in `test/regressions.test.mjs` unless noted.
**Sync:** a gym deleted while its sync was waiting for the server had its
blob merged into the gym that was active instead, and the union pushed
back — the run now ends as `unknown-gym`. A peer's blob with junk
tombstones or collections (`[null]`, `plans: 5`, `workouts: {}`) no longer
ends every sync in an error, and a tombstone without a moment deletes
nothing. A device paired into an unstamped layout finally receives it
instead of pushing `gym: null` over it. A blob delete queued while
another was on its way is no longer dropped from the queue.
**Data:** deleting a gym sweeps its keys before the queue write that can
be refused (workouts and the sync passphrase used to stay behind, past a
factory reset); a stale profile-era tab can no longer replace the gym
registry. Import refuses or repairs what crashed a tab later: non-text
`muscles`/`settingsFields`, a shape without a kind, a floor beyond
1000 units, a `visits` that is no list, plan items without a name, a
plan without one, settings outside their bounds.
**Plans and back-logging:** names ending in "x" keep it ("Smith Max",
"Box"); `#1000` is machine 1000, not #100; a cardio time that is not
whole minutes survives the Text view (printed `750sec`); a plan file
whose items all fall away is refused; the Assign prompt follows its item
across ↑/↓ instead of rebinding the neighbour; a machine retyped since
the plan was saved gets a target of its shape. A back-logged cardio line
stores a cardio set, two lines for one machine become one entry (the
second was invisible to the charts), and a typo cannot build millions of
sets. Due days start at their own midnight where a DST change skips
00:00 (Santiago, Cairo, Beirut).
**Train:** the machine-number fields read their value while focused
(a tap on "Start"/"That's it" did nothing — not test-pinned, needs a real
focus); a cardio machine never gets a set goal from a stale strength
target; "Treadmill 20min" no longer offers "0 m · 20:00" to log; no
"@ undefined kg".
**Gym:** a "−" on the floor size never makes the floor larger (a door on
the bottom wall "reached to 41" on a 40-deep floor; pinned in
gym.test.mjs); a collapsed wall grows back into the floor; a template's
city is escaped in the library button.
**History:** a back-logged workout shows no invented "1 min"; a reps
chart skips workouts logged without reps instead of plotting 0; the
assisted goal no longer reads "unknown → 6 reps" as a trend.
**Settings:** a sync answer that arrives after leaving the tab no longer
paints Settings over the other tab; a file import refreshes the fields
(the steppers stepped from the old values); a code too long for a QR
says so.

Follow-up, same build — what the hunt had verified but left open, pinned
in `test/regressions.test.mjs` unless noted.
**Sync:** two devices that each added a machine offline both got the
same number, for good — and a number finds only the first machine. The
merge now keeps the number on one (the smaller id) and moves the other
past the highest number in use; nothing is fused, workouts and plans
follow by id, and every device arrives at the same numbers. An edit in
one gym no longer cancels another gym's pending push (one debounce per
gym; pinned in sync.test.mjs).
**Data:** the migration of a pre-profile install survives a refused
write: the next start carries on under the same gym instead of leaving
the layout or the history under a gym nothing lists.
**Train:** "no grip" picked next to grip slots no longer counts their
sets ("✓ done" above "No sets logged yet", every set twice in the
tally), and such a slot without a set of its own is no "Next" stop
(pinned in train.test.mjs).
**Gym:** address, postcode, city, country and the layout name keep what
was typed when a brand chip is tapped mid-word (pinned in gym.test.mjs).
**Plans:** a weekday added mid-week does not report that week's earlier
day as missed (`daysAt`); a pasted cardio target without a distance is
half a mile in imperial, not 1000.
**Cosmetics:** a machine or a workout entry without a label is named
"Machine 9" instead of "undefined"; a start time no date can hold is
refused on import instead of printing "Invalid Date".

## 2026-11-09

Shipped 2026-11-09 (`2026-11-09h`): security audit follow-ups. The
service worker no longer caches sync answers: in same-origin mode
(`gymii-sync -app-dir`) it had kept the gym blob and the device list in
Cache Storage, past a factory reset, and could hand back a stale revision
on a slow server (`CACHE` → `gymii-v20` drops what an earlier worker
stored). gymii refuses to run inside another site's frame and shows a
link out instead — a meta CSP cannot forbid framing. A machine's doc link
opens only a web page: a crafted template, backup or sync blob could make
it a `javascript:`/`data:` link, and a bare "example.org/manual" now
means https instead of a link into the app. Plan weekdays from a file are
repaired (a crafted string crashed the Train hub). The unencrypted sync
card says the data and the token also cross the network readably. New in
docs/sync-protocol.md: a threat model — what E2E protects, what it
deliberately does not, and how to start over after a leaked sync code.

Shipped 2026-11-09 (`2026-11-09g`): a tap on the Gym page's floor plan
opens the plan. Tapping a machine there swapped the whole page for that
machine's card, so the plan vanished and the view jumped; now the editor
opens with the machine selected, its card under the plan.

Shipped 2026-11-09 (`2026-11-09f`): moving a machine on the floor plan
moves it again. An unlocked item's resize handle took a 44px circle on its
corner, which on a phone covered all of a small machine, so grabbing it
squashed or stretched it instead. Items too small for that handle have
none now (−/+ in the item bar size them), and a wall gets "↻ Turn" there
to change its direction. The Gym page shows its floor plan on the first
screen again: the gym's brand chips moved to their own card below it.

Shipped 2026-11-09 (`2026-11-09e`): the Gym screen and its floor plan,
reorganised for small phones. The Gym now opens on its details — the
Machines card with "+ Machine" first, the floor plan as a small preview
card, then Location and Templates; "Edit floor plan" opens the plan as a
full-screen editor without the tabbar ("‹ Done" leads back). There a
selected item gets a bar right under the plan: "Move" unlocks it (the
double tap still works), arrows shift it one grid unit per tap — hopping
over a neighbour instead of refusing — and −/+ change its size, all 44px
targets instead of a 13 px box to hit. With an item unlocked, a drag that
starts ANYWHERE on the plan moves it by the finger's distance. Settings
lost its "Gym" card: the link sits in "Your gyms" now. And a stepper
beside a long label wraps under it instead of overflowing a 320px screen.

Shipped 2026-11-09 (`2026-11-09d`): the last loose ends of Minimal mode. A
plan waiting in the plan builder — an AI import lands there — is named on
the Minimal screen with "Open the plan builder", which switches to the full
view on it; before, the import seemed to vanish. A "Which machine is this?"
prompt left open in the full view is answered by the next set logged in
Minimal, as Skip would: the plan step stays unbound and comes up again. And
an exercise logged by weight alone now gets the plateau hint too, on its top
weight: "No new top weight in 6 workouts (85 kg) — vary reps or load."

Shipped 2026-11-09 (`2026-11-09c`): sets logged without reps no longer
read as "0 kg". Their volume is unknown, not zero, and gymii does not
guess it: next to sets with reps the total reads "≥ 640 kg" (a lower
bound), a workout logged by weight alone shows its sets and no volume,
and History's Volume tile and bar say "≥ 3,873 kg", or "—" for a week
whose load was all weight-only. The calendar's day line follows the same
rule.

Shipped 2026-11-09 (`2026-11-09b`): "Keep screen awake: Whole workout"
works in Minimal mode. A workout started there took no wake lock at all,
and one finished there kept the screen awake until the full Train view
rendered again; both views now take and release it on the same rule.

Shipped 2026-11-09 (`2026-11-09`): Minimal mode. One "Minimal" chip on the
Train screen (and on a running workout's overview) turns Train into a single
screen without the tab bar: tap an exercise — the ones trained last come
first — confirm ONE value (the weight; reps on a bodyweight machine; time +
distance on cardio) and ✓ Log. "+ Reps", "+ Weight" or "+ Level" adds the
second field for that exercise, today's sets sit above the button (two taps
remove one), "+ New" adds a machine by name — or picks the one that already
has it — and Done finishes in two taps; a workout left open for three hours
closes itself at its last set. A dumbbell flies on every set, a new best
rains trophies, Done gets a parade, each with a silly one-liner (🎉 Fun
turns it off; reduced motion keeps the line, still). Same workout, same
data as the full app, which is one tap away; the setting stays on the
device. Sets logged with just the weight read as "80" everywhere — History,
its editor, the AI export (null = not recorded) — and no longer trip the
assisted-machine hints.

## 2026-11-05

Shipped 2026-11-05 (`2026-11-05c`): pairing, the second time round. A gym
that already holds workouts, plans or machines now asks on Pair what
becomes of them — "Merge both" (as before), "Keep separate" (the synced
gym arrives as a new gym, this one stays as it is, unsynced) or "Replace
this gym's data" (two taps; a full backup downloads first, then the gym
holds what the server has — without a single tombstone, so the server
loses nothing). A gym with nothing in it pairs right away, as it did. An
invite code ("Pair another device", `gymii-cli invite`) is now traded for
the phone's own token and retired once that works, so a code left on a
screen or in a terminal is dead after it paired; a code someone had used
before keeps working for them, and this device says so and gets a token of
its own — a retry after a failed first try is no "someone else", and an
invite the phone could not retire at once (offline) goes with its next
sync. On a server that records no sightings the code's token is adopted as
before. The pairing buttons lock while one runs, a refusal shows right
under them, a Replace that went offline after its check says the data is
still on its way, and the backup download keeps its file alive long
enough for iOS to save it. "Turn off sync" now says the token stays valid
on the server.

Shipped 2026-11-05 (`2026-11-05b`): a pairing QR can be scanned inside
gymii itself — Settings → Sync → "Scan QR code" — so the Home Screen app
on an iPhone pairs directly, from another device's QR or from the one
`gymii-cli invite` prints in a terminal. The decoder (`js/qrscan.js`) is
hand-written, as the encoder is: Safari has no BarcodeDetector. It reads
symbols held at an angle, mirrored, inverted, under glare and through a
terminal's half blocks; a scan fills the pairing field and never pairs by
itself, and the camera stops on success, Cancel, a tab switch or the app
going to the background.

Shipped 2026-11-05 (`2026-11-05`): re-pairing an iPhone whose gymii lives
on the Home Screen. A pairing QR's camera link opens Safari, and Safari's
storage is not the Home Screen app's — pairing the tab left the app
unpaired. A scanned code in an Apple browser tab now gets a "Sync code
received" card on top of Settings with "Copy sync code", to paste into the
Home Screen app's Sync card; the tab can still pair itself as before. The
QR's own caption says so on the showing device.

## 2026-10-23

Shipped 2026-10-23 (`2026-10-23b`): the repo restructured, no behaviour
change. Everything that ships moved to `app/`, the only directory the
deploy uploads — until now Pages served AGENTS.md, TODO.md, every test and
`serve.py` next to the app; URLs, the service worker and stored data stay
as they were, since `app/` is the site root. Tooling: pnpm 12.14, Playwright
1.64.1, `pnpm test` on Node's built-in runner, `.node-version` (24),
Biome as a lint-only fifth deploy gate (`biome.jsonc` says why each rule it
turns off is off), `.editorconfig`. Docs: this CHANGELOG.md out of TODO.md,
docs/architecture.md in one section per module, docs/decisions/ and
docs/media/.

Shipped 2026-10-23 (`2026-10-23`): the first start, reworked — a guided
tour (`js/tour.js`, route `#tour`, six steps with the tab each one talks
about pulsing in the real tabbar) opens once on a device's first start
and asks kg or lbs there (an untouched step follows: 5 lbs, not 5.5);
Settings → Help and the first-run screen repeat it. The first-run screen
leads with one sentence and trades its prose links for an "Other ways
in" card (demo gym, tour, Gym, backup/sync); an empty gym floor says
what to do on the floor itself. New: `test/tour.test.mjs`,
`smoke/tour.spec.mjs`.

## 2026-10-22

Shipped 2026-10-22 (`2026-10-22c`): the open items — "Busy?" and "Closer:"
skip a free slot with no set (one `idleFree` predicate with nextOpenSlot);
"Muscles today" lists trained muscles first and folds the open ones behind
"Show N untrained" (device-local `settings.muscleFold`, the "tap an open
muscle" hint only while an open row shows); a new cardio builder line takes
the last set's `level`; another tab's edit during a push keeps the sync
dirty flag (window `storage` event, no extra write); gym.js's undo engine
moved to the pure `js/layoutdiff.js` with its own tests, plus the
closure-free helpers out of `renderGym`. New smoke spec
`smoke/review.spec.mjs` (8 browser pins, each failing on `8bc05d9`).

Shipped 2026-10-22 (`2026-10-22b`): store.js split — the placement
geometry (`js/geometry.js`) and the weekday date maths (`js/weekday.js`),
both pure and import-free, and the plan-text parser/printer
(`js/plantext.js`) left the data layer (1995 → 1513 lines); the writers
(`addMachine`, `skipPlanDay`) stay in store.js. No behaviour change.

Shipped 2026-10-22 (`2026-10-22`): a code review across all modules, fixed
in three parallel worktrees (data, editor, train/history). Sync: an edit
landing during a push is no longer marked clean (per-gym edit generation),
syncNow never throws on a full quota; imports: a backup keeps the device's
unit and converts into it (`convertRecords`, shared with `setUnit`),
untrusted workouts lose non-finite stamps and non-string names, backup
tombstones MERGE with local ones, a template import is an edit (tombstones,
stamps, pushed); editor: a label tap no longer presses the stepper's "−",
the template browser wires once (two taps again), the floor can't shrink
under its items, "Use the default (N)" clears a machine's set goal, the plan
builder keeps typed text across chip taps and its draft across tab
switches, unknown/malformed hashes route safely; train/history: one routine
row per machine set, NaN-safe machine centres, one history read per log
render, a content memo for `insights()`, the Muscles card and its filter
count resistance machines only, like the hints.

## 2026-10-21

Shipped 2026-10-21 (`2026-10-21`), orchestrated (a foundation commit, then
four agents in parallel worktrees — icons, set goals + Next, muscle bars,
cardio levels — merged B, D, C, A with the test-file tails resolved by
hand; brief in docs/decisions/plan-2026-10-21.md): every machine carries a glyph for
its first muscle's region or its cardio type (ui.js `machineIcon`, in every
list, on the log head and in its box on the floor map); every slot counts
against a SET GOAL — `settings.defaultSets` (3, synced) → the machine's
"Sets per visit" (Gym card) → per exercise, resolved by store's
`setGoalFor`, so "✓ Log set 2/3", the Next takeover and the overview's
"1/3 sets" / "2 of 5 done" work in free workouts too, with a "Sets planned"
stepper and a "Keep N sets for #7 · Curl" link on the log screen; a machine
merely opened is a `free` slot that "Next" skips while it has no set, and
with nothing left in the plan the log screen suggests what to try next
(`suggestNext`: the usual successor from history, else the most open
muscles, nearer on a tie — "Try next: #4 Leg curl →"); "Muscles today" is
bar rows (sets per muscle, a secondary ½, "4 of 9 muscles trained", the
same count on the overview button); a cardio set takes a `level` (log
stepper, History editor, `Rower 20min L5` in a plan line, the fourth tuple
element of a cardio set in the AI export). Also: the picker's 🎲 chip is a
44px box on a narrow emoji font (Linux Chromium measured it 38px).

## 2026-10-01

Shipped 2026-10-01 (`2026-10-01b` + `2026-10-01c`): the History redesign —
an overview (This week tiles + twelve weekly bars, a draggable Progress
chart with machine and range chips, the Walking paths card on the floor
map, Muscles) and a Workouts
drill-down screen; `js/stats.js` holds the hint rules (docs/insights.md) —
since `2026-10-01e` each hint is an instruction with a ↗ to its study,
shown where you act (log screen, rest overlay, under the chart, under a
muscle row, plan builder), no card; a
workout now records machine visits (`visits`, with `busy` marks from the
"Busy?" button) and per-set reps-in-reserve chips (`rir`) after a set; the
date editor shifts set and visit timestamps; the demo gym carries stamps,
visits and ratings for its last four weeks.

## 2026-09-02

Shipped 2026-09-02, in four waves: a mobile sweep (no field under 16px, so
iOS stops zooming on focus; 44px targets everywhere with two commented
exceptions; safe-area padding, scrollable overlays, one tap-highlight rule
instead of eleven, a plan builder that fits 320px), the rest/log flow (the
rest deadline belongs to the WORKOUT — dismiss the screen and it keeps
running inline; 🏁 finishes from the log screen; a rest changed mid-workout
no longer rewrites the machine; a plan with an unbound first stop opens on
that question; the set ✕ arms first), a service worker that stops waiting
for a stalled gym wifi after 2.5 s (and its first test at all, running the
real sw.js in node:vm), and dev-side work: History leads with the workouts,
one localStorage stub for every test, CI parses every shipped script
(`node --check` alone does NOT — it silently passes broken ESM) and blocks
a deploy that ships changes without bumping `js/version.js`.

Shipped 2026-09-02, wave C — the first dependency, and the line it may not
cross: `@playwright/test` drives six browser smoke scenarios in `smoke/`
against Chromium in CI, while the app that ships stays dependency-free (two
tripwires enforce it — no shipped file may name `node_modules`, and the
deploy job refuses to run with an install present). The first run found
what a hand sweep had missed: `.btn` was 43px everywhere, and `.doc-link`
51x34.

Also 2026-09-02, waves T/B/D — test/gym.test.mjs was a map.js test under
the wrong name; split out, and the gaps it hid (snapDoorToWall had zero
coverage) closed. js/ui.js got its first test file, ids in map.js are
escaped into attributes, fmtDuration names the hour past 3600 s, and
CONTRIBUTING/SECURITY/the issue forms stopped calling sync a non-goal.

Shipped 2026-09-02, wave A — storage that survives: finishWorkout() wrote
history BEFORE clearing the active workout (the other order loses a
finished workout when a write is refused), write() gained an error channel
that announces and rethrows instead of letting callers believe they saved,
a banner says so, and Settings gained a Storage card with the honest
occupancy count plus the ask for persistent storage — which gymii raises
in finish(), the first user gesture after something irreplaceable exists.

## 2026-08-31

Shipped 2026-08-31 — sync M3, pairing polish: per-device tokens (pairing
mints a fresh named token over the new `/v1/tokens` API; a device's own
token never leaves it; revocation per device with a last-token lockout
guard), the Devices list, QR pairing (hand-written zero-dep encoder in
`js/qr.js`, mutation-tested 28/28 and bit-for-bit against two independent
oracles; the QR wraps `<app-url>#pair=<code>` — the camera opens gymii
with the field prefilled, the fragment is scrubbed from history, pairing
still needs the tap), gym discovery with full adoption (plain one-tap,
encrypted by that gym's own passphrase, wrong keys leave no trace), and
the Settings-tab sync badge. Proven live against nutc end-to-end;
QR/#pair/badge verified in a real browser. All three sync milestones
(M1-M3) are now done — M4 (live workout handoff) stays deliberately
on-demand only.

## 2026-08-28

Shipped 2026-08-28 — sync M2, ambient: edits debounce into a push, coming
into view throttles into a pull, finishing a workout pushes immediately;
offline edits set `syncPending` and replay on `online`; Web-Locks multi-tab
guard; a load-bearing `dirty` flag (raised by any interactive write via the
new store notifier, lowered by a completed sync) so idle pulls never
re-push — the first test run proved they otherwise bump the revision
forever; deleting a gym queues the server blob's DELETE (drained by the
ambient layer; deletion deliberately does not propagate to other devices).
Proven against the live nutc server both ways, including the live DELETE →
404. Also fixed: a backup of a layout-less gym (`gym: null`) now imports.

## 2026-08-27

Shipped 2026-08-27 — sync M1, orchestrated (2 waves + a parallel server
agent, all merged green): `js/sync.js` (E2E crypto, 409 re-merge loop,
stamp-driven wire unit conversion, sync-code pairing), the Settings Sync
card (opt-in per gym, show-once code, two-tap off), the honest privacy
rewrite (README/SECURITY/meta: "never unencrypted / not unless you turn it
on"), and the `gymii-sync` Go server in its own Forgejo repo (fs store with
single-file atomic records, token-mint CLI, CORS/PNA, same-origin
`-app-dir` mode, scratch Docker image). docs/sync-protocol.md now carries
the decisions both implementations pinned. The first end-to-end run (real
client, real binary) then caught what both test suites could not: gym ids
never travel, so pairing wrote a second blob and never converged — the
sync code now carries the blob's gymId and a paired device maps its local
gym via `remoteId` (decision 14). E2E proven both ways with a fresh
second device.

## 2026-08-18

Browser-verified 2026-08-18 (Chrome, 400×800), and one more bug out of it:
the scroll fix measured A/B — the log button drifted 492→762 px over six
sets with the correction neutralised, and pins at 552 px with it; a screen
change resets the scroll (210→0) while logging does not; the locker card
collapses exactly once a set exists; Gym find-by-number selects and
pulses (15 of 16 machines dimmed); the rest screen darkens on schedule and
its jerk ticks at 999–1010 ms. The "+15 s, is that correct?" question then
exposed a real defect: a finished timer's pending close was never
cancelled, so extending inside that ~900 ms window was swallowed and the
new zero would never have sounded — ±15 s now revives the timer, and the
dim setting's labels name their reference point ("10 s into the break").
Timer sounds were confirmed on a real iPhone 2026-08-17, audible with the
ring/silent switch ON.

## 2026-08-17

Shipped 2026-08-17: the AI export carries saved plans (same wire shape the
prompt teaches for answers, ~5% of a demo-sized export, measured), and a
pasted answer that keeps an exported plan id replaces that plan in place
behind a two-tap confirm — "tighten up my push plan" is a real roundtrip
now instead of a duplicate. Plus a review sweep: the demo gym is
identified by a `demo` flag instead of its user-editable name (a real gym
called "Demo" can no longer be overwritten), demo day maths is DST-safe,
and the unit converters live in store.js once.

Also 2026-08-17 — community templates: `test/templates.test.mjs` gates
manifest ↔ files ↔ real import validation on every PR; template files left
the sw.js precache (on-demand content, only the manifest stays — a template
PR is two files and never touches sw.js); intake via the "Submit a gym
template" issue form (paste the export, no git needed) plus PR template,
CONTRIBUTING.md and SECURITY.md (private vulnerability reporting enabled);
the Gym template browser links to the form ("Share your gym").

Also 2026-08-17 — orchestrated sweep (4 waves, 6 agents, all merged
green): the locker card steps aside once the first set is logged
(collapsed details row above Finish — focus stays on the next machine);
the rest beep reuses an AudioContext created inside the log-set gesture
(iOS suspends gesture-less contexts — the timer was silent there); the
Gym finds a machine by number (select + locate pulse); the AI export
dates workouts in local time (was UTC — off-by-one past midnight); and a
real setUnit bug is fixed: a RUNNING workout's plan-slot targets kept
their number across a unit switch (80 kg goal became an 80 lbs one
mid-workout). Plus consolidation: store helpers `bindOrCreateMachine` /
`newEntry` / `nameChipsFor`, shared ui.js date/chain helpers, the map
renderer extracted to `js/map.js` (sw.js cache v6), a "prefill matrix"
test block pinning the prefill contract, and the typed-0 weight-step
edge.

## 2026-08-16

Shipped 2026-08-16: "Load test data" (Settings) fills a deterministic Demo
gym — 16 machines, 8 weeks of history, three weekday plans covering
due/missed/done — so manual testing never starts from an empty gym; the
History tab gained a Muscles card (sets per group as tappable bar rows that
filter the whole view); and setUnit now converts plan targets too (they
were silently left in the old unit).

## 2026-08-14

Shipped 2026-08-14, in five waves: plans that exist before the gym does
(typed note → unbound items → bind on the floor), the builder's text view,
proposed workout names, the history name filter, and a complete workout
editor incl. logging a workout after the fact. See docs/architecture.md for how the
pieces fit; README for what they do.
