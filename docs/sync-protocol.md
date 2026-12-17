# gymii sync protocol (M1)

The contract between the gymii client (`app/js/sync.js`) and a sync server
(reference implementation: `gymii-sync`, a small self-hosted Go binary in
its own repo). The server is a **dumb store for opaque encrypted blobs** —
it never sees plaintext, never understands gymii's data model, and never
decides a conflict beyond "your revision is stale."

Status: implemented by three clients of one contract — the browser
(`app/js/sync.js`), the reference server (`gymii-sync`), and `gymii-cli`, a
headless standing device that mirrors the opaque blobs as a backup and
never decrypts on its automatic path. This document stays the source of
truth — change it first, then the implementations. The "pinned by the
reference server" block below records answers the first draft left open;
they were decided during implementation and are now part of the contract.

## Model

- One blob per `(account, gymId)` plus a server-assigned, monotonically
  increasing `revision` (int). The token identifies the account.
- Conflict ordering is ONLY the revision counter — client clocks never
  order anything at the protocol level. (`updatedAt` stamps are the
  merge layer's internal LWW tie-break, where a skewed clock can misorder
  one edit but never hijack the sync.)
- The active (in-progress) workout is device-local and never part of a
  blob; a workout enters sync when `finishWorkout` lands it in `workouts`.

## Endpoints

| Method | Path | Notes |
|---|---|---|
| `GET` | `/v1/gyms` | list `{gymId, revision, updatedAt}` for the account (device discovery) |
| `GET` | `/v1/gyms/{id}` | returns the outer envelope; `ETag: "<revision>"`; 404 if never pushed; honors `If-None-Match` → 304 |
| `PUT` | `/v1/gyms/{id}` | requires `If-Match: "<revision>"` (`"0"` for first push); atomically bumps revision; **409** on stale revision |
| `DELETE` | `/v1/gyms/{id}` | mirrors a local gym deletion |
| `GET` | `/v1/tokens` | the account's tokens as `[{hash, mintedAt, name, self, lastSeenAt?, kind?}]` — `self` marks the requesting token (M3 device list) |
| `POST` | `/v1/tokens` | mint a fresh token; body `{name?, kind?}` (name ≤64 chars); `201` with the token value, which appears exactly once |
| `PATCH` | `/v1/tokens/{hash}` | rename by full hash; body `{"name": string}` (key required, ≤64 chars after cleaning, `""` clears); `200` with the one token entry as `GET /v1/tokens` shows it; `404` unknown hash (another account's too), `400` bad hash/body/name, `413` oversize |
| `DELETE` | `/v1/tokens/{hash}` | revoke by full hash; `409` on the account's LAST token — the lockout guard, the server CLI can always mint |

- Auth: `Authorization: Bearer <device-token>` — one token per device, all
  resolving to one account; revocable individually. Never in the URL.
  **Since M3** the tokens are per device: pairing mints a FRESH named
  token via `POST /v1/tokens` and puts that into the sync code — a
  device's own token never leaves it, and revoking one device never cuts
  off the others. (M1 shared the single CLI-minted token; existing setups
  keep working and simply hold one shared token until re-paired.)
- **Renaming a device** (`PATCH /v1/tokens/{hash}`) changes the NAME
  only: `mintedAt`, `kind` and `lastSeenAt` stay as they were, and the
  token itself keeps working — any device of the account may rename any
  other. The name is account metadata on the server, never part of a
  blob, so "synced" means: every device reads it with its next
  `GET /v1/tokens`. A server older than the endpoint answers `405`; the
  client reports that as "server too old" (`rename-unsupported`) and
  changes nothing. The CORS preflight lists `PATCH`.
- **Last seen** (`lastSeenAt`, RFC 3339 UTC): the last time a request
  authenticated with that token, recorded at most once an hour — a device
  list answer ("which of these is the phone?", "is the backup still
  running?"), not an audit log. It is OMITTED for a token never seen since
  the server began tracking. The sighting is recorded AFTER the request is
  answered, so a token's own entry (`self`) reports its PREVIOUS use —
  which is what lets a redeemer tell an unused invite token from one a
  device already adopted. The server learns nothing new by it: every
  request already reaches it with that token.
- **Kind** (`kind`): an optional closed vocabulary set at mint time, today
  only `"backup"` — a standing device that is expected to check in on a
  schedule (`gymii-cli`). Any other value answers `400`; absent means an
  ordinary device. A client may warn when a backup device has not been
  seen for longer than its own alarm threshold (3 days); it never warns
  about an ordinary device, which may rest for weeks.
- CORS: allowed origin from server config (`SYNC_ALLOWED_ORIGIN`), plus
  `Access-Control-Expose-Headers: ETag`, `Allow-Headers: Authorization,
  If-Match, If-None-Match, Content-Type` (`If-None-Match` is required —
  without it the browser cannot do the 304 roundtrip cross-origin), and an
  OPTIONS preflight. Preflights are necessarily unauthenticated (browsers
  never send `Authorization` on them) — OPTIONS is exempt from auth.
  `Access-Control-Allow-Credentials` is deliberately NOT set (a Bearer
  header needs no credentials mode); responses carry `Vary: Origin`.
  A wildcard origin does
  not work with Authorization headers — the origin must be exact. For a
  LAN-hosted server reached from a publicly-hosted app, the preflight must
  also answer Chrome's Private Network Access:
  `Access-Control-Allow-Private-Network: true`.
- **Same-origin mode**: with `-app-dir <path>` the server additionally
  serves gymii's static files, so app and API share one origin — no CORS,
  no PNA, no mixed content. This is the recommended local-network setup
  (one container is the whole app). Note `crypto.subtle` needs a secure
  context: https via reverse proxy, or plain `http://localhost`; a bare
  `http://<lan-ip>` cannot do E2E.
- Server storage is the filesystem (one directory per account; blob and
  revision written via atomic rename) — no database, `CGO_ENABLED=0`,
  which keeps the reference Docker image `FROM scratch` and single-digit
  MB. Deployment reference: docs/sync-plan.md § Deployment.

### Pinned by the reference server

Answers the first draft left open, decided in gymii-sync and contractual
since:

- `PUT` success answers `200` with `{gymId, revision, updatedAt}` and the
  new `ETag`. `PUT` without `If-Match` answers `428 Precondition Required`;
  a malformed one `400`. A `409` carries the revision the server actually
  holds in its `ETag` (`"0"` when the gym does not exist).
- `DELETE` answers `204`, idempotent, and forgets the revision — a gym
  pushed again after a delete starts over at revision 1. Monotonicity holds
  per lifetime, not across a delete.
- `GET /v1/gyms` returns a bare JSON array sorted by id. Its `updatedAt`
  (and the one in `PUT` responses) is the SERVER's write time, RFC 3339
  UTC — not the client's per-record epoch-millis stamps, which the server
  cannot read.
- Bodies are capped at 4 MB (`413` above) and must be valid JSON; nothing
  beyond that is parsed. Gym ids and account names must match
  `^[A-Za-z0-9_-]{1,64}$` — they become path components; anything else
  (incl. `.`/`..` segments) answers `400`.

## Envelope

Outer (what the server stores, plaintext):

```json
{ "v": 1, "gymId": "…", "salt": "<base64>", "iv": "<base64, 12 bytes>", "ciphertext": "<base64>" }
```

Inner (exists only client-side, after decrypt) — the backup shape minus
settings, plus the sync-relevant sidecars:

```json
{ "app": "gymii", "kind": "sync-gym", "v": 1,
  "gym": …, "workouts": […], "plans": […],
  "tombstones": { "workouts": […], "plans": […], "machines": […], "shapes": […] },
  "gymEntry": { "id": "…", "name": "…", "updatedAt": … },
  "userSettings": { "unit": "kg", "weightStep": 2.5, "restSeconds": 90, "aiPrompt": "…", "updatedAt": … } }
```

- Machine numbers are unique per layout, and the merge keeps them so: two
  devices that each added a machine offline both took "one past the
  highest". `mergeLayout` leaves the number with the smaller id and moves
  every other twin past the highest number in use, `updatedAt + 1` — a
  function of the merged set alone (plain string order, no clock), so
  every device writes the same record. Nothing is fused: workouts and
  plans bind by id.
- `gym` is the LAYOUT (the frozen backup wire field — see AGENTS.md's
  naming note); `gymEntry` is the registry entry riding next to it. The
  first draft used the key `gym` for both, which JSON cannot hold.
- **Plain-mode outer envelope** (sync-plan decision 15 — the explicit
  unencrypted mode for pages the browser serves without a secure context,
  where `crypto.subtle` does not exist):

  ```json
  { "v": 1, "gymId": "…", "plain": { …the inner envelope, readable… } }
  ```

  There is no key material at all in this mode. The sync code names it —
  `{ server, token, gymId, plain: true }`, no passphrase — and pairing
  follows the code: a plain code pairs plain even on a secure page (the
  blob IS readable; pretending otherwise would be theater), while an E2E
  code refuses to pair where crypto is unavailable (`no-crypto`). A client
  whose configured mode disagrees with the envelope it pulls fails with
  `mode-mismatch` instead of guessing, and a downgrade is refused where
  crypto works (`crypto-available`). The server treats both shapes as the
  same opaque JSON.
- `userSettings` carries ONLY the user-scoped fields (`USER_SETTINGS` in
  `app/js/merge.js`); device-scoped settings never leave the device — and never
  move its `updatedAt` either: `saveSettings` stamps only when a user field
  changed, so a History range chip tapped on a stale device cannot outrank
  a weight step another device set since. The wire format is unchanged.
- **Unit normalization**: weights/distances are stored in the display unit,
  so before merging, a client whose `unit` differs from the blob's converts
  the losing side via the existing `convertWeight`/`convertDistance`
  (store.js) into the winning unit. This is the transport's job, not the
  merge layer's.

## Crypto

- AES-256-GCM via WebCrypto; key = PBKDF2-SHA256, ≥600,000 iterations, from
  a **generated** passphrase (~128 bits, rendered readable) + the
  per-gym `salt` from the outer envelope. Fresh random 12-byte IV per
  encryption; GCM's auth tag rides inside `ciphertext` (WebCrypto default).
- Key material lives in `gymii.<gid>.synckey` — **excluded from
  `exportBackup()` by design** (backups travel casually; keys must not).
- Pairing: one "sync code" string = server URL + device token + passphrase
  + the blob's gymId, shown once (copy/QR). The gymId is load-bearing: a
  blob is keyed by (account, gymId), and without it a paired device would
  sync its own gym into a second blob and silently never converge. The
  paired device keeps its LOCAL gym id and maps onto the blob via
  `remoteId` in its sync config — ids never travel between devices, only
  the blob address does. No recovery: losing every device and the code
  means the account is gone — stated plainly in the pairing UI. (A paired
  `gymii-cli` is a device too: with the gym's passphrase typed on its
  terminal, `gymii-cli invite` pairs a new phone from its mirror.)
- **Invite codes**: a code minted for ANOTHER device ("Pair another
  device") carries `invite: true` — its token was created for whoever
  redeems the code. A device's own code ("Show sync code") never does: its
  token is that device's live credential. A redeemer that mints a token of
  its own (`gymii-cli pair`) revokes an invite token once its own works,
  so no orphaned credential stays behind; it never revokes the token of a
  code without the flag. An invite code is meant to be redeemed once, but
  nothing enforces that — so the redeemer's FIRST request with the invite
  token is `GET /v1/tokens`, and if that token's `self` entry already
  carries a `lastSeenAt`, another device adopted it: the redeemer leaves it
  alone and says so instead of cutting that device off. The browser
  redeems the same way since `2026-11-05c`: `GET /v1/tokens` first, then
  `POST /v1/tokens` under the invite's name (`"<name> (another device)"`
  when the invite was seen), its first sync with that token, then
  `DELETE` of the unseen invite — after that first sync, and retried after
  later ones until the server answers `204`, `404` or `409`. A server
  without the token API, one that records no sightings at all (no token in
  the list carries `lastSeenAt` — the inviting device's never lacks it on
  a server that tracks), or an answer the redeemer cannot read leaves it
  adopting the code's token as M1 did; a refusal (`401`) is a dead code.
  Parsers ignore fields they do not know.

## Threat model (security audit 2026-11-09)

What the design protects, and what it deliberately does not — so a later
reader does not mistake an accepted trade for an oversight.

- **Protected: the server's view.** In E2E mode the server (and anyone who
  reads its disk or its traffic) sees only the outer envelope: gym id,
  salt, IV, ciphertext and their sizes. The passphrase is generated, never
  chosen (140 bits), so PBKDF2's iteration count is not what holds it.
- **Not protected: the device.** The passphrase, salt and token sit in
  `localStorage` in plain text (`gymii.<gid>.synckey`, `.sync`), and
  "Show sync code" re-shows them. Whoever holds the unlocked phone, or code
  running in the app's origin, holds the gym. The browser's origin
  isolation and the device lock are the boundary; a non-extractable
  CryptoKey would not change that while the code must stay re-showable for
  pairing.
- **A leaked sync code.** Revoking its token ends the holder's access to
  the server — under Devices on ANOTHER device (a device's own entry has
  no Revoke), or with the server's CLI. The passphrase cannot be changed
  in place — a new one would need every device re-paired and a blob the
  server holds under the old key — so anything the holder already fetched
  stays readable to them. Starting over means a new gym: export a backup,
  import it into a new gym and turn sync on there (new id, new passphrase,
  new blob); delete the old gym WHILE its token still works, so its blob
  goes too; then revoke that token.
- **Rollback.** Nothing binds a blob to its revision: a hostile server can
  hand back an OLDER blob it once held (AES-GCM authenticates the bytes,
  not their age, and the envelope carries no associated data). The merge
  limits the damage — per-record `updatedAt` and tombstones keep newer
  local records and deletes — and fixing it would be an envelope v2.
- **Plain mode** has no confidentiality at all: on a page without a secure
  context the blob is readable on the server AND, without TLS, on the
  network, token included. The card says so; it is the user's own server
  and their call.
- **A crafted pairing link.** `#pair=<code>` from someone else would join
  THEIR server with THEIR passphrase. Since 2026-12-17 a link pairs at once
  (the owner's call: a scanned code must just work), so what limits it is:
  the code is scrubbed from the URL at once; a gym that already holds
  records still asks first and names the server; an empty gym pairs and
  the result line names the server it joined ("Turn off sync" undoes it,
  and nothing was in it to leak yet). An Apple browser tab never pairs by
  itself (it would burn an invite meant for the Home Screen app).
- **The app's own page.** No inline script may run (`script-src 'self'`),
  so markup that slips into `innerHTML` stays inert. A meta CSP cannot set
  `frame-ancestors` and Pages sends no headers, so app.js refuses to run
  inside another page's frame instead. `style-src 'unsafe-inline'` and an
  open `connect-src` (the sync server is the user's choice, plain http
  included) are accepted.
- **Cache Storage.** The service worker leaves every request with an
  `Authorization` header alone, so no sync answer is ever cached there
  (same-origin mode shares the app's origin with the API).

## Sync flow (client)

1. `GET` blob (or 304) → decrypt → `remote`.
2. If remote revision == last pushed revision: encrypt local, `PUT If-Match`.
   (A 304 with the dirty flag down — no interactive write since the last
   completed sync, M2 — ends the run without a push; with it up, local
   state is pushed under the known revision. A merge whose result equals
   the remote blob pushes nothing either way, so idle syncs never bump
   the revision.)
3. Else: `merge*` (app/js/merge.js) per kind → apply locally via the bulk
   writers (`restoreLayout`, `saveWorkouts`, `savePlans`, `saveTombstones`) →
   encrypt merged → `PUT If-Match: <remote revision>`.
4. On 409: re-GET, re-merge, re-PUT (the loop IS the conflict protocol).
5. Triggers (implemented in M2's ambient layer): pull on app open /
   visibilitychange / before workout start (throttled, one per minute);
   push on finishWorkout and debounced (8 s of quiet) after gym/plan
   edits. Offline: a `syncPending` flag retries on the next trigger or
   `online` event. One sync in flight per gym ever; across tabs the Web
   Locks API picks one winner. A local gym deletion queues the blob's
   `DELETE` (drained on the next sync) — deletion does NOT propagate to
   other devices: a paired device that still wants the gym re-pushes it
   and keeps it (an account-level registry is M3 territory).

## Open questions

Tracked in the sync plan (tombstone pruning TTL, per-gym opt-in,
generic WebDAV/S3 target in the UI, active-workout handoff). None block
M1 against this document.
