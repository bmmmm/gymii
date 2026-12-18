import {
  getSettings, saveSettings, getLayout, getWorkouts, getPlans,
  getGyms, createGym, renameGym, deleteGym, setActiveGym, setUnit,
  exportGymTemplate, exportBackup, importData, clearAll, storedBytes,
} from './store.js';
import {
  download, esc, twoTapConfirm, keepInView, preserveFocus, fmtDate, fmtTime, fmtAgo,
  TIMER_SOUNDS, playTimerSound, parseDistance, fieldValue, THEMES, themeOf, applyTheme, cssStr,
} from './ui.js';
import { loadDemoData } from './demo.js';
import {
  getSyncState, getSyncCode, enableSync, pairWithCode, describeSyncCode, syncNow, disableSync,
  updateSyncServer, e2eAvailable,
  mintPairingCode, listDevices, revokeDevice, renameDevice, DEVICE_NAME_MAX,
  listRemoteGyms, adoptRemoteGym,
} from './sync.js';
import { ensurePersisted, isPersisted, estimateOrigin } from './persist.js';
import { qrSvg } from './qr.js';
import { decodeQr } from './qrscan.js';
import { APP_VERSION } from './version.js';

// --- the Storage card ---
// What the browser is keeping, and whether it promised to keep it. Sits
// directly above "Templates & data" because exporting a backup is the
// answer a bad status calls for.
//
// renderSettings is synchronous and the Storage API is not, so the card
// paints from the last known answer and refreshStorageStatus() fills it in
// — the same shape as the devices list.
let storageStatus = { persisted: null, origin: null, refused: false };

async function refreshStorageStatus() {
  storageStatus = {
    ...storageStatus,
    persisted: await isPersisted(),
    origin: await estimateOrigin(),
  };
}

const fmtBytes = (n) => {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${Math.round(n / 1024)} kB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(1)} GB`;
};

// Two numbers, because either alone would mislead. storedBytes() is what
// gymii occupies in localStorage — the figure the ~5 MB limit applies to —
// while estimate() covers the whole origin but leaves Web Storage out of
// its count, so "12 MB of 2 GB" on its own would read as roomier than it is.
function storageCardBody() {
  const { persisted, origin, refused } = storageStatus;
  const mine = `<p>gymii is using <strong>${fmtBytes(storedBytes())}</strong> of this `
    + "browser's storage for your gyms, workouts and plans.</p>";
  const whole = origin
    ? `<p class="muted">This browser reports ${fmtBytes(origin.usage)} used of `
      + `${fmtBytes(origin.quota)} available for the whole site — a separate figure, `
      + 'covering offline files but not the storage above.</p>'
    : '';
  // Reporting, not nagging: each branch states the situation once and
  // offers the one action that changes it.
  let durability;
  if (persisted === true) {
    durability = '<p class="muted">This browser has marked the data as persistent: it will not '
      + 'be cleared to make room. A backup is still the copy that survives a lost phone.</p>';
  } else if (persisted === false) {
    durability = '<button id="storage-persist" class="btn">Ask to keep this data</button>'
      + `<p class="muted">${refused ? 'The browser did not grant it. ' : ''}`
      + 'Browsers clear sites you have not opened in a while — on iPhone after seven days, '
      + 'unless gymii has been added to the Home Screen.</p>';
  } else {
    durability = '<p class="muted">This browser cannot say whether it will keep the data. '
      + 'Adding gymii to the Home Screen is what keeps it from being cleared.</p>';
  }
  return mine + whole + durability;
}

// --- the Sync card (M1, docs/sync-plan.md) ---
// The sync code is the ONLY key to an account (sync-plan decision 7), so it
// is never read from storage by a plain render: minting one, or tapping
// "Show sync code", parks it here and the NEXT renderSettings prints it and
// clears it again. Every later re-render therefore takes it back off the
// screen by itself — "shown once" is a mechanism, not a promise in the copy.
let codeOnce = null;
let codeOnceQr = false; // freshly minted pairing codes also show as a QR

// A scanned #pair= URL lands its code here (app.js hands it over — the
// focusMachine pattern): the next renderSettings prefills the pairing
// field and clears it. Never rendered anywhere else, never persisted.
let pendingPairCode = null;

export function setPendingPairCode(code) {
  pendingPairCode = String(code ?? '').trim() || null;
}

// A Safari tab on an Apple device — the one place a scanned link can land
// in the WRONG gymii. The camera opens links in the browser, never in a
// Home Screen web app, and WebKit keeps that app's storage apart from the
// browser's by design: pairing the tab leaves the Home Screen gymii exactly
// as unpaired as before. `navigator.standalone` is Apple's own flag (false
// in a tab, true in the Home Screen app) and absent everywhere else —
// Android's installed PWAs share the browser's storage, so nothing there
// needs the detour. Node ≥21 has a navigator too, without the flag.
const inAppleBrowserTab = () => globalThis.navigator?.standalone === false;

// --- the pairing scanner ---
// Reads a pairing QR with THIS device's camera, so the gymii that scans is
// the gymii that pairs — the way in for a Home Screen app on an iPhone,
// which the camera app can never open (above), and the short way from the
// QR `gymii-cli invite` prints in a terminal. Decoding is js/qrscan.js,
// hand-written: Safari has no BarcodeDetector. getUserMedia only exists in
// a secure context, so the button only renders where it can work. A scan
// IS the pairing: it fills the field and presses Pair itself — the user
// pointed this device's camera at the code from inside the Sync card, so
// asking again for the same intent was one tap of friction too many (an
// iPhone user who lost a gym does not need a second step to get it back).
// Pair's own path still decides what pairing means: an empty gym merges at
// once, a gym holding records unfolds the merge/separate/replace choice,
// and a bad code is a message. A #pair= link from the camera app pairs the
// same way (the bottom of renderSettingsView), except in an Apple browser
// tab — see inAppleBrowserTab — and so does "Paste sync code".
const SCAN_EVERY_MS = 120;
const SCAN_SIDE = 720; // px square handed to the decoder: more costs time, less costs reach

const canScan = () => typeof globalThis.navigator?.mediaDevices?.getUserMedia === 'function';
// "Paste sync code": the one-tap end of the iPhone hand-over (copy in the
// Safari tab, paste in the Home Screen app). readText needs a secure
// context and a tap; Safari answers it with its own Paste bubble.
const canPaste = () => typeof globalThis.navigator?.clipboard?.readText === 'function';

/**
 * The sync code inside a scanned text: the bare code, or a pairing link
 * (…#pair=<code> — what the Sync card's QR and gymii-cli carry). Anything
 * else, some other QR in view, answers null. Exported for the logic tests.
 */
export function pairCodeFrom(text) {
  let code = String(text ?? '').trim();
  const at = code.indexOf('#pair=');
  if (at >= 0) {
    try { code = decodeURIComponent(code.slice(at + 6)).trim(); } catch { return null; }
  }
  return code.startsWith('gymii-sync:') ? code : null;
}

// One camera, module-wide. Every render stops it first, the loop stops it
// once its video has left the DOM (a tab switch), and the page going to the
// background stops it too — the camera light never stays on behind a view
// that no longer shows it.
let scan = null; // { stream, timer, video, onHide } while the camera runs

function stopScan() {
  const s = scan;
  if (!s) return;
  scan = null;
  clearTimeout(s.timer);
  if (s.onHide) document.removeEventListener('visibilitychange', s.onHide);
  for (const t of s.stream?.getTracks() ?? []) t.stop();
  if (s.stream) s.video.srcObject = null;
}

// …and puts the card back: the panel folds, the Scan button returns.
function endScan(root, text) {
  stopScan();
  root.querySelector('#sync-scanner').hidden = true;
  root.querySelector('#sync-scan').hidden = false;
  if (text !== undefined) root.querySelector('#sync-msg').textContent = text;
}

const CAMERA_ERRORS = {
  NotAllowedError: 'Camera access was refused — allow it in the browser\'s settings, or paste the code.',
  NotReadableError: 'The camera is busy in another app — close that and try again, or paste the code.',
};

async function startScan(root) {
  stopScan();
  const video = root.querySelector('#sync-scan-video');
  const hint = root.querySelector('#sync-scan-hint');
  const session = { stream: null, timer: 0, video, onHide: null };
  scan = session;
  root.querySelector('#sync-scan').hidden = true;
  root.querySelector('#sync-scanner').hidden = false;
  root.querySelector('#sync-msg').textContent = '';
  // the panel opens where the button was — make sure the picture is on screen
  keepInView(root, '#sync-scanner');
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
    });
  } catch (err) {
    if (scan === session) {
      endScan(root, CAMERA_ERRORS[err?.name] ?? 'No camera available here — paste the code instead.');
    }
    return;
  }
  // cancelled, re-rendered or navigated away while the permission prompt was up
  if (scan !== session || !video.isConnected) {
    for (const t of stream.getTracks()) t.stop();
    return;
  }
  session.stream = stream;
  session.onHide = () => {
    if (document.hidden) endScan(root, 'Camera stopped while gymii was in the background — scan again.');
  };
  document.addEventListener('visibilitychange', session.onHide);
  video.muted = true; // with playsinline, what lets iOS play it without a tap
  video.srcObject = stream;
  video.play().catch(() => { /* autoplay covers it; frames just arrive later */ });

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const tick = () => {
    if (scan !== session) return;
    if (!video.isConnected) { stopScan(); return; }
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (vw && vh) {
      let text;
      try {
        // the centred square — exactly what the square preview shows
        const side = Math.min(vw, vh);
        const out = Math.min(side, SCAN_SIDE);
        if (canvas.width !== out) { canvas.width = out; canvas.height = out; }
        ctx.drawImage(video, (vw - side) / 2, (vh - side) / 2, side, side, 0, 0, out, out);
        text = decodeQr(ctx.getImageData(0, 0, out, out));
      } catch {
        endScan(root, 'This browser will not hand the camera picture over — paste the code instead.');
        return;
      }
      const code = text === null ? null : pairCodeFrom(text);
      if (code) {
        endScan(root, 'Sync code scanned — pairing…');
        root.querySelector('#sync-code').value = code;
        keepInView(root, '#sync-pair');
        root.querySelector('#sync-pair').click();
        return;
      }
      if (text !== null) {
        hint.textContent = 'That QR code is not a gymii sync code — point at the one your terminal or other device shows.';
      }
    }
    session.timer = setTimeout(tick, SCAN_EVERY_MS);
  };
  tick();
}

// The QR carries this page's own URL with the code in the fragment, so the
// phone's camera opens gymii directly and Settings prefills itself. In
// Node (tests) there is no location — the raw code is fine there.
const pairUrl = (code) => (typeof location === 'undefined'
  ? code
  : `${location.origin}${location.pathname}#pair=${encodeURIComponent(code)}`);

const SYNC_RESULT = {
  synced: 'Synced.',
  offline: 'Offline — the server did not answer. Nothing was lost; try again later.',
  auth: 'The server refused the token. Check it, or pair again with a fresh sync code.',
  decrypt: 'Could not read the copy on the server — this gym is paired with a different sync code.',
};

// 'synced' with detail.dropped: the other device's blob held records that
// failed validation; they are not in what was pushed back
const syncResultText = (r) => {
  if (r.status === 'synced' && r.detail?.dropped) {
    const n = r.detail.dropped;
    return `Synced — ${n} invalid ${n === 1 ? 'record' : 'records'} from the server could not be read and ${n === 1 ? 'was' : 'were'} left out.`;
  }
  return SYNC_RESULT[r.status] ?? `Sync failed${r.detail ? ` (${r.detail})` : ''}.`;
};

// sync.js throws these as plain Error messages; anything else is surfaced
// verbatim rather than swallowed.
const SYNC_ERRORS = {
  'bad-server': 'Enter both the server URL and the token your sync server printed.',
  'empty-server': 'Enter the new server address first.',
  'bad-code': 'That is not a gymii sync code — copy the whole line, it starts with "gymii-sync:v1:".',
  'code-used': 'This code no longer works — another device already used it, or it was revoked. '
    + 'On a paired device, tap "Pair another device" for a fresh one.',
  'demo-gym': 'The demo gym never syncs.',
  'unknown-gym': 'This gym is gone — switch gyms and try again.',
  'no-crypto': 'This code is for an encrypted gym, and this page runs without HTTPS, '
    + 'so the browser refuses to decrypt here. Open gymii over HTTPS (or localhost) to pair it.',
  'crypto-available': 'This page can encrypt — unencrypted sync is only offered where it cannot.',
  'not-configured': 'Sync is not set up for this gym.',
  offline: 'The server did not answer — try again when you are back online.',
  'last-token': 'That is the only token left — revoking it would lock every device out. '
    + 'Pair another device first, or mint a token on the server.',
  'unknown-device': 'That device is already gone — the list is refreshed.',
  'rename-unsupported': 'This sync server is too old to rename devices — update gymii-sync on it, then try again.',
  'bad-name': `The server refused that name — keep it under ${DEVICE_NAME_MAX} characters.`,
  'need-pass': 'This gym is encrypted — its own sync passphrase is needed to add it.',
  decrypt: 'That passphrase does not open this gym.',
  gone: 'That gym is no longer on the server.',
  'mode-mismatch': 'The server keeps this gym in another mode (encrypted or not) than the code says — '
    + 'ask the other device for a fresh code.',
  'qr-overflow': 'This code is too long for a QR — copy the text instead.',
};

// `root` is the shared #view, and a sync answer can take as long as the
// server likes (no fetch timeout). One that lands after the user moved on
// must not re-render: it painted Settings over the Train tab, under a
// tabbar still marking Train — a same-hash tap could not even repair it.
// Settings is only ever shown at #settings (app.js); no `location` = tests.
const settingsShown = () => typeof location === 'undefined' || location.hash === '#settings';
function refreshSettings(root) {
  if (!settingsShown()) return false;
  renderSettings(root);
  return true;
}
const syncErrorText = (err, prefix) => SYNC_ERRORS[err?.message] ?? `${prefix}: ${err?.message}`;

// "seen 2 h ago" from the server's lastSeenAt — absent for a token that
// has not authenticated since the server began tracking, and on servers
// older than lastSeenAt itself. Then the mint date stays: for an
// "(unnamed)" token it is the only fact that tells two rows apart —
// except where the name already says it ("Paired Thu 1 Oct 2026", the
// name "Pair another device" mints).
const seenText = (d) => {
  const seen = Date.parse(d.lastSeenAt);
  if (Number.isFinite(seen)) return `seen ${fmtAgo(seen)}`;
  if (!d.mintedAt || String(d.name ?? '').startsWith('Paired ')) return 'not seen yet';
  return `paired ${esc(String(d.mintedAt).slice(0, 10))} · not seen yet`;
};

// --- the backup hint (sync-protocol.md § Kind) ---
// A `kind:"backup"` device (gymii-cli) is expected to check in on a
// schedule; one that has gone quiet for more than three days earns ONE
// instruction on the Sync card — the place you act from. An ordinary
// device never does: a phone may rest for weeks. Never seen counts from
// the day it was paired. The stalest backup is the one named.
const BACKUP_QUIET_MS = 3 * 86400000;
export function backupHint(list, now = Date.now()) {
  let worst = null;
  (Array.isArray(list) ? list : []).forEach((d) => {
    if (d?.kind !== 'backup') return;
    const seen = Date.parse(d.lastSeenAt);
    const since = Number.isFinite(seen) ? seen : Date.parse(d.mintedAt);
    if (!Number.isFinite(since) || now - since <= BACKUP_QUIET_MS) return;
    if (!worst || since < worst.since) worst = { d, since, seen: Number.isFinite(seen) };
  });
  if (!worst) return '';
  const where = worst.d.name ? `the backup on ${worst.d.name}` : 'your backup device';
  return worst.seen
    ? `Check ${where} — last seen ${fmtAgo(worst.since, now)}.`
    : `Check ${where} — paired ${fmtAgo(worst.since, now)}, never seen since.`;
}

// renderSettings re-renders on nearly every tap, so the token list is
// fetched at most once per BACKUP_CHECK_MS per gym and kept here — the
// line survives every re-render in between. The slot is claimed BEFORE
// the request, so two renders inside one round trip fetch once. A failed
// fetch shows nothing: the card already reports sync errors.
const BACKUP_CHECK_MS = 10 * 60000;
const backupCheck = new Map(); // gid → { at, list | null }

// Every token on the account, always on the card — the overview of what
// is connected (the user asked for it in plain sight, not behind a fold).
// Painted from the same cached answer as the backup hint, so a re-render
// costs no request; "Refresh device list" asks the server again.
//
// One row per device, one action per row: Edit. It unfolds the row into
// its form — the name (the server keeps it, so a rename reaches every
// device's list: sync-protocol.md, PATCH /v1/tokens/{hash}) and, for every
// device but this one, Revoke. Revoke used to sit on the row itself, a
// thumb's width from nothing in particular; behind Edit it is hidden AND
// two-tap, which is the rule for a final action here (AGENTS.md).
// `editingDevice` is the unfolded row's hash — module state, because the
// whole tab re-renders on almost every tap and the form must survive that.
let editingDevice = null;

// Free text, but the common answers are one tap (chips fill the field).
const DEVICE_NAME_CHIPS = ['Phone', 'Tablet', 'Laptop', 'Desktop'];

// "Which of these am I holding?" is the question the list has to answer
// first — with that settled, the other rows explain themselves. So this
// device is a BADGE (not a suffix lost in the name), its row is tinted, and
// it always comes first, whatever order the server lists tokens in.
const deviceLabel = (d) => `${esc(d.name || '(unnamed)')}${d.kind === 'backup' ? ' · backup' : ''}${d.self ? ' <span class="device-badge">This device</span>' : ''}`;
const selfFirst = (list) => [...list].sort((a, b) => Number(!!b.self) - Number(!!a.self));

function deviceEditHtml(d) {
  return `
        <div class="device-edit" data-focus-context>
          <label class="field-block" for="sync-device-name"><span>${d.self ? 'Name of this device' : 'Name'} — shown on every paired device</span>
            <input id="sync-device-name" type="text" maxlength="${DEVICE_NAME_MAX}" autocomplete="off"
              autocapitalize="words" enterkeyhint="done" spellcheck="false"
              placeholder="e.g. Phone" value="${esc(d.name || '')}">
          </label>
          <div class="chip-select">${DEVICE_NAME_CHIPS.map((c) => `<button type="button" class="chip" data-device-chip="${c}">${c}</button>`).join('')}</div>
          <div class="row device-edit-actions">
            <button id="sync-device-save" class="btn btn-primary" data-device-save="${esc(d.hash)}">Save name</button>
            <button id="sync-device-cancel" class="btn" data-device-cancel>Cancel</button>
          </div>
          ${d.self ? '' : `<button class="btn btn-danger" data-revoke="${esc(d.hash)}">Revoke this device</button>
          <p class="muted">Revoking invalidates this device's token — its next sync is refused.
            Its data stays on it.</p>`}
        </div>`;
}

function devicesHtml(list) {
  if (!Array.isArray(list)) return '<p class="muted">Loading the list from the server…</p>';
  return `<ul class="device-list">${selfFirst(list).map((d) => `
        <li class="device${d.self ? ' self' : ''}${d.hash === editingDevice ? ' editing' : ''}">
          <div class="device-row">
            <div class="device-info">
              <span class="device-name">${deviceLabel(d)}</span>
              <span class="muted">${seenText(d)}</span>
            </div>
            ${d.hash === editingDevice ? ''
    : `<button class="btn btn-inline" data-device-edit="${esc(d.hash)}"
              aria-label="Edit ${esc(d.name || 'unnamed device')}">Edit</button>`}
          </div>${d.hash === editingDevice ? deviceEditHtml(d) : ''}
        </li>`).join('')}</ul>`
    + `<p class="muted">${list.length} device${list.length === 1 ? '' : 's'} on this account. Edit renames a device`
    + ' for all of them, or revokes it. This device disconnects via "Turn off sync" instead.</p>';
}

const backupHintHtml = (gid) => {
  const text = backupHint(backupCheck.get(gid)?.list);
  return text ? `<p class="hint">${esc(text)}</p>` : '';
};

async function refreshBackupCheck(gid) {
  const now = Date.now();
  const cached = backupCheck.get(gid);
  if (cached && now - cached.at < BACKUP_CHECK_MS) return;
  const slot = { at: now, list: cached?.list ?? null };
  backupCheck.set(gid, slot);
  let list = null;
  try {
    list = await listDevices(gid);
  } catch { /* nothing to say — see above */ }
  // Sync turned off (or set up again, maybe on another account) while the
  // request was out: the slot is gone, and so is the right to fill it.
  if (backupCheck.get(gid) === slot) backupCheck.set(gid, { at: now, list });
}

// The code plus the one warning that has to sit next to it, never a screen
// away: this string is the account. The unencrypted variant warns about the
// right thing — there is no key, but the code still opens the account.
// A code too long for the QR (a long server URL) says so: an empty box
// under the scan instructions was a dead end.
const qrBlock = (code) => {
  try {
    return `<div class="sync-qr">${qrSvg(pairUrl(code))}</div>
  <p class="muted">On the other device, open gymii → Settings → Sync → "Scan QR code"
    and point it here — it pairs at once. Its camera app works too, but opens gymii
    in the browser: gymii on an iPhone's Home Screen keeps its own data apart from
    Safari, so scan from inside the app there, or copy the text below and paste it.</p>`;
  } catch {
    return `<p class="muted">${SYNC_ERRORS['qr-overflow']}</p>`;
  }
};
// The block is a panel with its own way out: "Done" takes the code off the
// screen and brings "Pair another device" / "Show sync code" back. Without
// it the code stayed until some unrelated re-render — the user had to
// reload the page to get the card back (2026-12-17). The copy answer sits
// directly under the button: the card's status line is above the QR,
// scrolled away on a phone.
const codeBlock = (code, plain, withQr) => `
  <div id="sync-codebox" class="sync-codebox">
  <span class="sync-codebox-title">${withQr ? 'Pairing code for the other device' : "This device's sync code"}</span>
  ${withQr ? qrBlock(code) : ''}
  <code id="sync-code-out" class="synccode">${esc(code)}</code>
  <button id="sync-copy" class="btn btn-primary">Copy sync code</button>
  <p id="sync-code-msg" class="muted" role="status"></p>
  <div class="notice">${plain
    ? `Keep this somewhere safe now — a password manager, or on paper. Anyone who
    has it can read and change this gym's sync data on your server. And remember:
    this sync is unencrypted — the server itself stores your data readably.`
    : `Keep this somewhere safe now — a password manager, or on paper.
    It is the only key to this gym's encrypted data: anyone who has it can read the
    sync, nobody without it can (not whoever runs the server, not us). Lose every
    paired device and the code, and the data is gone. There is no recovery.`}</div>
  <button id="sync-code-done" class="btn">Done — hide the code</button>
  </div>`;

// The host a code joins, for the result line ("sync.example.org"); the raw
// server string where it is no URL — the line must never throw.
function serverName(code) {
  const { server } = describeSyncCode(code);
  try { return new URL(server).host || server; } catch { return server; }
}

// What the active gym already holds, as a phrase ("3 workouts and 1 plan")
// — '' for a gym with nothing in it, which pairing merges without asking.
function heldRecords() {
  const parts = [
    [getWorkouts().length, 'workout'], [getPlans().length, 'plan'],
    [getLayout()?.machines?.length ?? 0, 'machine'],
  ].filter(([n]) => n > 0).map(([n, word]) => `${n} ${word}${n === 1 ? '' : 's'}`);
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : (parts[0] ?? '');
}

// The pairing choice, for a gym that already holds records: merge is the
// common case and leads; replace is the one that loses something here, so
// it sits last behind the two-tap, and downloads a backup before it runs.
const pairChoice = (gym, held) => `
        <div id="sync-pair-choice" class="field-block" hidden>
          <p id="sync-pair-about" class="muted">"${esc(gym.name)}" already holds ${esc(held)}.
            What should happen to them?</p>
          <p id="sync-pair-server" class="muted"></p>
          <button id="sync-pair-merge" class="btn btn-primary">Merge both</button>
          <button id="sync-pair-separate" class="btn">Keep separate</button>
          <button id="sync-pair-replace" class="btn btn-danger">Replace this gym's data</button>
          <p id="sync-pair-msg" class="muted" role="status"></p>
          <p class="muted">Merge: this gym and the synced one become one history —
            nothing is lost on either side. Keep separate: the synced gym arrives as a
            new gym, and "${esc(gym.name)}" stays exactly as it is, unsynced. Replace:
            a backup of everything downloads first, then this gym holds only what the
            server has.</p>
        </div>`;

function syncCard(gym, shownCode, shownQr) {
  const state = getSyncState(gym.id);
  if (!state.configured) {
    const held = heldRecords();
    // No secure context (a plain-http page, e.g. the one-container setup on
    // a LAN address) means the browser refuses crypto.subtle: E2E cannot
    // run here, so the card offers the one thing that can — unencrypted
    // sync, named as exactly that. Where crypto works, this variant never
    // renders: a downgrade must not sit next to working encryption.
    const plain = !e2eAvailable();
    const intro = plain
      ? `<p class="muted">This page runs without HTTPS, so the browser refuses to
        encrypt here. Sync can still run <strong>unencrypted</strong>: this gym —
        floor plan, workouts and plans — is stored readably on the sync server you
        run yourself, and without HTTPS it also travels readably: anyone on the same
        network can see it and the token on the way. On your own box in your own
        network that can be a fine trade; it is your server and your call. Opt-in
        per gym: this switches on "${esc(gym.name)}" alone. Serve gymii over HTTPS (or localhost) and this
        same card offers end-to-end encryption instead.</p>`
      : `<p class="muted">Sync is off. Turn it on and this gym — floor plan, workouts and
        plans — is encrypted on this device before it leaves it, and stored on a sync
        server you run yourself; the server only ever holds the encrypted blob. Opt-in
        per gym: this switches on "${esc(gym.name)}" alone. You get one sync code, and
        it is the only key — there is no recovery, and nobody can bring the data back
        without it, us included. Export and import keep working without any of this.</p>`;
    const serverHelp = plain
      ? `<p class="muted">Just the domain — https is assumed. On a plain-http setup
        like this one, type the scheme out: http://your-server:8639.</p>`
      : `<p class="muted">Just the domain — https is assumed. An explicit http://
        works only when gymii itself is served without https (see the note this
        card shows there) or for localhost.</p>`;
    return `
    <section class="card">
      <h2>Sync</h2>
      ${intro}
      <label class="field-block"><span>Server</span>
        <div class="row"><input id="sync-server" type="text" autocomplete="off"
          inputmode="url" enterkeyhint="done" autocapitalize="none" autocorrect="off" spellcheck="false"
          placeholder="${plain ? 'http://your-server:8639' : 'sync.example.org'}"></div>
        ${serverHelp}
      </label>
      <label class="field-block"><span>Token</span>
        <div class="row"><input id="sync-token" type="text" autocomplete="off"
          autocapitalize="none" autocorrect="off" spellcheck="false"
          placeholder="printed by your sync server"></div>
      </label>
      <button id="sync-enable" class="btn btn-primary">${plain
    ? 'Turn on unencrypted sync' : 'Turn on sync'}</button>
      <p id="sync-msg" class="muted" role="status"></p>
      <div class="field-block"><span>Have a sync code?</span>
        <div class="row">
          <input id="sync-code" type="text" autocomplete="off" aria-label="Sync code"
            autocapitalize="none" autocorrect="off" spellcheck="false"
            placeholder="gymii-sync:v1:…">
          <button id="sync-pair" class="btn btn-inline">Pair</button>
        </div>
        ${held ? pairChoice(gym, held) : ''}
        ${canPaste() ? '<button id="sync-paste" class="btn">Paste sync code</button>' : ''}
        ${canScan() ? `<button id="sync-scan" class="btn">Scan QR code</button>
        <div id="sync-scanner" class="sync-scanner" hidden>
          <video id="sync-scan-video" autoplay playsinline muted aria-label="Camera"></video>
          <p id="sync-scan-hint" class="muted" role="status">Hold the QR code inside the
            square — the one your terminal or the other device shows.</p>
          <button id="sync-scan-cancel" class="btn">Cancel</button>
        </div>` : ''}
      </div>
      <p class="muted">Pairing joins this gym to a device that already syncs — paste the
        code that device showed you, or scan its QR — a scan pairs at once. ${held
    ? 'This gym already holds records, so Pair asks first whether to merge them.'
    : 'Both sides then merge into one history.'}</p>
    </section>`;
  }
  return `
    <section class="card">
      <h2>Sync</h2>
      <div class="spread"><span class="muted">Server</span>
        <span class="sync-val">${esc(state.server)}</span></div>
      ${state.plain ? `<div class="spread"><span class="muted">Mode</span>
        <span class="sync-val">Unencrypted — the server stores this gym readably</span></div>` : ''}
      <details id="sync-server-edit-block" class="sync-fold"><summary>Server moved?</summary>
        <div class="row"><input id="sync-server-edit" type="text" autocomplete="off"
          inputmode="url" enterkeyhint="done" autocapitalize="none" autocorrect="off" spellcheck="false"
          value="${esc(state.server)}">
        <button id="sync-server-update" class="btn btn-inline">Update</button></div>
        <p class="muted">Update the address here when your own server's domain changes —
          the token${state.plain ? '' : ' and key'} stay exactly what already worked, only
          where sync connects changes.</p>
      </details>
      <div class="spread"><span class="muted">Last sync</span>
        <span class="sync-val">${state.lastSyncAt
    ? `${fmtDate(state.lastSyncAt)} · ${fmtTime(state.lastSyncAt)}` : 'never'}</span></div>
      ${state.lastError ? `<div class="spread"><span class="muted">Last error</span>
        <span class="sync-val">${esc(state.lastError)}</span></div>` : ''}
      <div id="sync-backup-hint">${backupHintHtml(gym.id)}</div>
      <button id="sync-now" class="btn btn-primary">Sync now</button>
      <p id="sync-msg" class="muted" role="status"></p>
      ${shownCode ? codeBlock(shownCode, state.plain, shownQr)
    : `<button id="sync-pair-new" class="btn">Pair another device</button>
      <button id="sync-show-code" class="btn">Show sync code</button>`}
      <p class="muted">"Pair another device" mints that device its own token —
        revoking one later never cuts off the others. "Show sync code" re-shows
        THIS device's code.</p>
      <div id="sync-devices" class="field-block"><span>Connected devices</span>
        <div id="sync-devices-body">${devicesHtml(backupCheck.get(gym.id)?.list)}</div>
        <p id="sync-devices-msg" class="muted" role="status"></p>
        <button id="sync-devices-refresh" class="btn">Refresh device list</button>
      </div>
      <details id="sync-discover" class="sync-fold"><summary>Other gyms on this server</summary>
        <div id="sync-discover-body"><p class="muted">Open to check the server
          for gyms this device does not have yet.</p></div>
      </details>
      <button id="sync-off" class="btn btn-danger">Turn off sync</button>
      <p class="muted">Turning sync off removes the ${state.plain
    ? 'server and the token' : 'server, the token and the key'} from
        this device only. Your floor plan, workouts and plans stay exactly where they
        are. The token stays valid on the server — whoever holds a copy of this
        device's code can still use it — so retire it from another device, under
        Connected devices → Edit.</p>
    </section>`;
}

// Almost every control here re-renders the whole tab, including the gym's
// own name field: `change` fires on Enter with the field still focused, and
// the re-render then dropped the keyboard mid-rename. The wrapper puts the
// caret back; the recursive calls below go through it too.
export function renderSettings(root) {
  preserveFocus(root, () => renderSettingsView(root));
}

function renderSettingsView(root) {
  stopScan(); // its video is about to be replaced — see `scan`
  const s = getSettings();
  const gyms = getGyms();
  const activeGym = gyms.list.find((p) => p.id === gyms.activeId);
  const gid = gyms.activeId;
  // consumed by THIS render — see codeOnce
  const shownCode = codeOnce;
  const shownQr = codeOnceQr;
  codeOnce = null;
  codeOnceQr = false;
  // a scanned #pair= code, consumed by THIS render too (the end of this
  // function prefills it); in an Apple browser tab it also gets the card
  // below, the bridge to a Home Screen gymii that the camera cannot reach
  const scanned = pendingPairCode;
  pendingPairCode = null;
  const handOver = scanned && inAppleBrowserTab();
  root.innerHTML = `
    <h1>Settings</h1>
    ${handOver ? `
    <section class="card" id="sync-handover">
      <h2>Sync code received</h2>
      <p class="muted">The camera opened gymii in Safari, but gymii on your Home Screen
        keeps its own data, apart from Safari's — iOS lets no link reach it. Copy the
        code, open gymii from the Home Screen and tap Settings → Sync → "Paste sync
        code": it pairs at once. Next time, scan from inside that app ("Scan QR code")
        and skip this step.</p>
      <code class="synccode">${esc(scanned)}</code>
      <button id="sync-handover-copy" class="btn btn-primary">Copy sync code</button>
      <p id="sync-handover-msg" class="muted" role="status"></p>
      <p class="muted">Using gymii right here in the browser instead? Pair it in the
        Sync card below.</p>
    </section>` : ''}

    <!-- Two columns in a desktop window (.cols, style.css); on a phone the
         wrappers are plain blocks and the cards follow in source order. -->
    <div class="cols"><div class="col">
    <section class="card">
      <h2>Workout</h2>
      <label class="field"><span>Rest timer (seconds)</span>
        <div class="stepper" data-step="15" data-min="0">
          <button type="button" class="step-down" aria-label="decrease">−</button>
          <input id="rest-seconds" type="number" inputmode="numeric" value="${esc(s.restSeconds)}">
          <button type="button" class="step-up" aria-label="increase">+</button>
        </div>
      </label>
      <label class="field"><span>Sets per exercise</span>
        <div class="stepper" data-step="1" data-min="1">
          <button type="button" class="step-down" aria-label="decrease">−</button>
          <input id="default-sets" type="number" inputmode="numeric" value="${esc(s.defaultSets)}">
          <button type="button" class="step-up" aria-label="increase">+</button>
        </div>
      </label>
      <p class="muted">How many sets count a machine as done and move "Next" on. A
        machine (or one of its exercises) can keep its own number — on its card in
        the Gym, or with "Keep … sets" under the Sets planned stepper while you train.</p>
      <div class="field-block"><span>Timer sound — tap to hear it</span>
        <div class="chip-select" id="sound-chips">
          ${Object.entries(TIMER_SOUNDS).map(([key, snd]) => `<button type="button"
            class="chip${s.timerSound === key ? ' sel' : ''}" data-sound="${key}">${snd.label}</button>`).join('')}
        </div>
      </div>
      <div class="field-block"><span>Keep screen awake</span>
        <div class="chip-select" id="awake-chips">
          ${[['break', 'During the break'], ['workout', 'Whole workout'], ['off', 'Off']]
    .map(([v, label]) => `<button type="button" class="chip${s.keepAwake === v ? ' sel' : ''}"
            data-awake="${v}">${label}</button>`).join('')}
        </div>
        <p class="muted">"During the break" holds the screen on until the rest timer
          ends, then lets it sleep. "Whole workout" keeps it on until you finish —
          handy between sets, harder on the battery. Needs a browser that offers a
          screen wake lock.</p>
      </div>
      <div class="field-block"><span>While resting, darken the screen</span>
        <div class="chip-select" id="dim-chips">
          ${[['off', 'Never'], ['10s', '10 s into the break'], ['now', 'Straight away']]
    .map(([v, label]) => `<button type="button" class="chip${s.timerDim === v ? ' sel' : ''}"
            data-dim="${v}">${label}</button>`).join('')}
        </div>
        <p class="muted">A rest screen at full brightness is a lamp in a dark gym. This
          turns gymii's own pixels down while you wait — the screen stays on, and the
          countdown stays readable: it ticks one beat brighter every second. A touch
          brings it back to full, the last seconds are bright again, and the same
          choice sits on the timer itself so you can change it mid-break.</p>
      </div>
      <div class="field-block"><span>Units</span>
        <div class="chip-select" id="unit-chips">
          <button type="button" class="chip${s.unit === 'kg' ? ' sel' : ''}" data-unit="kg">kg · m</button>
          <button type="button" class="chip${s.unit === 'lbs' ? ' sel' : ''}" data-unit="lbs">lbs · mi</button>
        </div>
      </div>
      <label class="field"><span>Weight step (${esc(s.unit)})</span>
        <div class="stepper" data-step="0.5" data-min="0.5">
          <button type="button" class="step-down" aria-label="decrease">−</button>
          <input id="weight-step" type="text" inputmode="decimal" autocomplete="off" data-kind="decimal"
            value="${esc(s.weightStep)}">
          <button type="button" class="step-up" aria-label="increase">+</button>
        </div>
      </label>
    </section>

    <section class="card">
      <h2>Display</h2>
      <div class="chip-select" id="theme-chips">
        ${THEMES.map(([v, label]) => `<button type="button" class="chip${themeOf(s) === v ? ' sel' : ''}"
          data-theme="${v}" aria-pressed="${themeOf(s) === v}">${label}</button>`).join('')}
      </div>
      <p class="muted">True black turns an OLED screen's pixels off — darker at
        night, easier on the battery. This device only.</p>
    </section>

    <section class="card">
      <h2>Help</h2>
      <a class="btn" href="#tour" id="tour-again">Take the tour again</a>
      <p class="muted">A one-minute walk through training, plans, the gym map,
        History and sync.</p>
    </section>
    </div><div class="col">

    <!-- Every gym you train at, and the way into the active one's machines
         and floor plan — one card, not a card of its own up top: the plan
         is optional, and Train → Gym is the everyday way in. -->
    <section class="card">
      <h2>Your gyms</h2>
      <div class="chip-select" id="gym-chips">
        ${gyms.list.map((p) => `<button type="button" class="chip${p.id === gyms.activeId
          ? ' sel' : ''}" data-id="${p.id}">${esc(p.name)}</button>`).join('')}
      </div>
      <label class="field"><span>Gym name</span>
        <input id="gym-rename" type="text" value="${esc(activeGym.name)}"></label>
      <a class="btn" href="#gym">Edit this gym's machines and floor plan</a>
      <div class="row">
        <input id="gym-new-name" type="text" placeholder="New gym name">
        <button id="gym-add" class="btn btn-inline">Add gym</button>
      </div>
      ${gyms.list.length > 1 || activeGym.demo
        ? '<button id="gym-delete" class="btn btn-danger">Delete this gym</button>' : ''}
      <p class="muted">Each gym has its own floor plan and workout history; units and timers are
        shared. A workout in progress waits in its gym until you switch back.</p>
    </section>

    <section class="card">
      <h2>Storage</h2>
      <div id="storage-body">${storageCardBody()}</div>
    </section>

    <section class="card">
      <h2>Templates &amp; data</h2>
      <button id="export-gym" class="btn">Export gym template</button>
      <button id="export-backup" class="btn">Export full backup</button>
      <button id="import-btn" class="btn">Import file…</button>
      <input id="import-file" type="file" accept=".json,application/json" hidden>
      <p id="data-msg" class="muted" role="status"></p>
    </section>

    <!-- The demo gym never syncs (sync-plan decision 10), so the card is not
         rendered at all rather than shown disabled. -->
    ${activeGym.demo ? '' : syncCard(activeGym, shownCode, shownQr)}

    <section class="card">
      <h2>Test data</h2>
      <button id="demo-load" class="btn">${gyms.list.some((p) => p.demo)
        ? 'Reload test data' : 'Load test data'}</button>
      <p id="demo-msg" class="muted" role="status"></p>
      <p class="muted">Fills a separate Demo gym with a floor plan, eight weeks of
        history and three plans, then switches to it. Your own gyms stay untouched —
        remove it again with "Delete this gym" above.</p>
    </section>

    <section class="card">
      <h2>Danger zone</h2>
      <button id="clear-all" class="btn btn-danger">Clear all data</button>
    </section>
    </div></div>

    <p class="muted footnote">gymii keeps everything in this browser (localStorage). Nothing
      leaves this device unless you turn on sync — and then only end-to-end encrypted, to a
      server you run. Export a backup before switching devices.</p>
    <!-- A PWA updates itself in the background, so "which one am I running?"
         is otherwise unanswerable — for a bug report as much as for a user
         wondering whether a fix has landed yet. -->
    <p class="muted">Version ${APP_VERSION}</p>
  `;

  const msg = root.querySelector('#data-msg');

  root.querySelector('#rest-seconds').addEventListener('change', (e) => {
    const v = Math.max(0, Math.round(parseFloat(e.target.value) || 0));
    e.target.value = v;
    saveSettings({ ...getSettings(), restSeconds: v });
  });

  // a whole number from 1 up; unreadable text keeps the value it had (an
  // armed field left empty reads through fieldValue like the weight step)
  root.querySelector('#default-sets').addEventListener('change', (e) => {
    const n = Math.round(parseFloat(fieldValue(e.target)));
    const v = Number.isFinite(n) ? Math.max(1, n) : getSettings().defaultSets;
    e.target.value = v;
    saveSettings({ ...getSettings(), defaultSets: v });
  });

  root.querySelector('#weight-step').addEventListener('change', (e) => {
    // A decimal text field: "2,5" is 2.5, never 25. Unreadable text keeps
    // the step it had (the rule of every decimal field); 0.5 min matches
    // the stepper's data-min and setUnit's clamp, so a typed 0 lands there.
    const typed = parseDistance(fieldValue(e.target), false);
    const v = typed == null ? getSettings().weightStep : Math.max(0.5, typed || 0.5);
    e.target.value = v;
    saveSettings({ ...getSettings(), weightStep: v });
  });

  // every chip previews its sound — this click IS the gesture the audio
  // context needs; tapping the selected one just plays it again
  root.querySelector('#sound-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    playTimerSound(chip.dataset.sound);
    if (chip.dataset.sound !== getSettings().timerSound) {
      saveSettings({ ...getSettings(), timerSound: chip.dataset.sound });
      renderSettings(root);
    }
  });

  root.querySelector('#awake-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    saveSettings({ ...getSettings(), keepAwake: chip.dataset.awake });
    renderSettings(root);
  });

  root.querySelector('#theme-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    // device-local: saveSettings leaves the shared stamp alone (no USER_SETTINGS field)
    saveSettings({ ...getSettings(), theme: chip.dataset.theme });
    applyTheme(getSettings());
    renderSettings(root);
  });

  root.querySelector('#dim-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    saveSettings({ ...getSettings(), timerDim: chip.dataset.dim });
    renderSettings(root);
  });

  root.querySelector('#unit-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    setUnit(chip.dataset.unit); // converts all stored weights across gyms
    renderSettings(root);
  });

  root.querySelector('#gym-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    setActiveGym(chip.dataset.id);
    renderSettings(root);
  });

  root.querySelector('#gym-rename').addEventListener('change', (e) => {
    renameGym(getGyms().activeId, e.target.value);
    renderSettings(root);
  });

  root.querySelector('#gym-add').addEventListener('click', () => {
    createGym(root.querySelector('#gym-new-name').value);
    renderSettings(root);
  });

  const delGymBtn = root.querySelector('#gym-delete');
  delGymBtn?.addEventListener('click', () => {
    if (!twoTapConfirm(delGymBtn,
      'Tap again to delete this gym and its history', 'Delete this gym')) return;
    deleteGym(getGyms().activeId);
    renderSettings(root);
  });

  root.querySelector('#export-gym').addEventListener('click', () => {
    if (!getLayout()) { msg.textContent = 'No gym to export yet — build one in Gym.'; return; }
    download('gymii-gym-template.json', exportGymTemplate());
    msg.textContent = 'Gym template exported.';
  });

  // Repaints the card body and re-attaches its one button — the button
  // exists only in the "not persistent" branch, so it comes and goes.
  const paintStorage = () => {
    const body = root.querySelector('#storage-body');
    if (!body) return;
    body.innerHTML = storageCardBody();
    body.querySelector('#storage-persist')?.addEventListener('click', async () => {
      const ok = await ensurePersisted();
      storageStatus = { ...storageStatus, persisted: ok === true, refused: ok !== true };
      paintStorage();
    });
  };
  paintStorage();
  refreshStorageStatus().then(paintStorage); // fills in what only async can answer

  root.querySelector('#export-backup').addEventListener('click', () => {
    download('gymii-backup.json', exportBackup());
    msg.textContent = 'Full backup exported.';
  });

  root.querySelector('#import-btn').addEventListener('click', () => {
    root.querySelector('#import-file').click();
  });

  root.querySelector('#import-file').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const kind = importData(JSON.parse(await file.text()));
      applyTheme(getSettings()); // a backup carries its device settings, theme included
      // the fields still showed the OLD rest/step/sets, and a stepper steps
      // from what it shows: one tap wrote the old value ± 1 over the import
      if (!refreshSettings(root)) return;
      root.querySelector('#data-msg').textContent = kind === 'backup' ? 'Backup imported.'
        : kind === 'workout-plan' ? 'Workout plan imported — find it on the Train tab.'
          : 'Gym template imported.';
    } catch (err) {
      msg.textContent = `Import failed: ${err.message}`;
    }
    e.target.value = '';
  });

  const demoBtn = root.querySelector('#demo-load');
  demoBtn.addEventListener('click', () => {
    // replacing an existing Demo gym discards its edits — guard that, but
    // not the harmless first load
    const exists = getGyms().list.some((p) => p.demo);
    if (exists && !twoTapConfirm(demoBtn,
      'Tap again to replace the Demo gym', 'Reload test data')) return;
    const r = loadDemoData();
    renderSettings(root); // re-render swaps the DOM, so write the message after
    root.querySelector('#demo-msg').textContent =
      `Demo gym loaded — ${r.machines} machines, ${r.workouts} workouts, ${r.plans} plans.`;
  });

  // --- sync ---
  // Every button below exists in exactly one of the card's two states (and
  // in neither for the demo gym), so each is wired optionally.

  const syncMsg = root.querySelector('#sync-msg');

  const enableBtn = root.querySelector('#sync-enable');
  enableBtn?.addEventListener('click', async () => {
    enableBtn.disabled = true;
    try {
      const { code, sync } = await enableSync(gid, {
        server: root.querySelector('#sync-server').value,
        token: root.querySelector('#sync-token').value,
        // the card only renders its unencrypted variant when crypto.subtle
        // is missing — this flag simply says which card the user pressed
        plain: !e2eAvailable(),
      });
      codeOnce = code; // the code block only exists after the re-render
      if (!refreshSettings(root)) return;
      root.querySelector('#sync-msg').textContent = `Sync is on. ${syncResultText(sync)}`;
      // the card just grew a code the user has to read before leaving
      keepInView(root, '#sync-code-out');
    } catch (err) {
      enableBtn.disabled = false;
      syncMsg.textContent = syncErrorText(err, 'Could not turn sync on');
    }
  });

  // One pairing, three ways for the records this gym already holds (see
  // pairWithCode). No code block afterwards: the other device showed it.
  // While one runs, every way into it is locked — a second tap would pair
  // the same code twice, two modes at once.
  const pairButtons = () => ['#sync-pair', '#sync-pair-merge', '#sync-pair-separate', '#sync-pair-replace']
    .map((sel) => root.querySelector(sel)).filter(Boolean);
  const pair = async (mode) => {
    const raw = root.querySelector('#sync-code').value;
    // with the choice open, its own line answers: the status line sits
    // above the field, scrolled away
    const choice = root.querySelector('#sync-pair-choice');
    const out = choice && !choice.hidden ? root.querySelector('#sync-pair-msg') : syncMsg;
    pairButtons().forEach((b) => { b.disabled = true; });
    out.textContent = 'Pairing…';
    try {
      // before anything else: the one copy of what "replace" gives up
      if (mode === 'replace') download('gymii-backup.json', exportBackup());
      const { sync, shared } = await pairWithCode(gid, raw, { mode });
      if (!refreshSettings(root)) return; // "separate": the synced gym is the active one now
      // paired but not synced (offline right after the check): the synced
      // records are still on their way, and the message must not say otherwise
      const done = sync.status === 'synced';
      const lead = {
        // the server by name: a scan pairs without a Pair tap, so this line
        // is where the user first reads where the gym now syncs to
        merge: `Paired with ${serverName(raw)}.`,
        separate: `Paired as a new gym — "${activeGym.name}" stays as it was, unsynced.${done ? ''
          : ' The synced records arrive with the next sync that works.'}`,
        replace: done ? 'Paired — this gym now holds the synced data; the backup downloaded first.'
          : 'Paired — this gym\'s own records are cleared (the backup downloaded first); the synced'
            + ' data arrives with the next sync that works.',
      }[mode];
      root.querySelector('#sync-msg').textContent = `${lead} ${syncResultText(sync)}${shared
        ? ' This code had been used before: whoever used it keeps that access, and this'
          + ' device got a token of its own. If none of your devices used it, revoke it'
          + ' under Devices.' : ''}`;
    } catch (err) {
      pairButtons().forEach((b) => { b.disabled = false; });
      out.textContent = syncErrorText(err, 'Pairing failed');
    }
  };

  // Pair's whole path, also run by a scanned link and by Paste (below)
  const pairFromField = async () => {
    const raw = root.querySelector('#sync-code').value;
    if (!raw.trim()) {
      syncMsg.textContent = 'Paste the sync code from your other device first.';
      return;
    }
    let about;
    try {
      about = describeSyncCode(raw);
    } catch (err) {
      syncMsg.textContent = syncErrorText(err, 'Pairing failed');
      return;
    }
    // an empty gym has nothing to decide about
    if (!heldRecords()) {
      await pair('merge');
      return;
    }
    // records arrived after this card rendered (another tab, a sync): the
    // choice is not in it yet — render it, and give the code back
    if (!root.querySelector('#sync-pair-choice')) {
      renderSettings(root);
      root.querySelector('#sync-code').value = raw;
    }
    // the server line sits IN the choice: the status line is above the
    // field, scrolled away once the choice is in view
    root.querySelector('#sync-pair-choice').hidden = false;
    root.querySelector('#sync-pair-server').textContent = `This code joins a gym on ${about.server}${about.plain
      ? ' — unencrypted' : ''}.`;
    root.querySelector('#sync-pair-msg').textContent = '';
    root.querySelector('#sync-msg').textContent = '';
    keepInView(root, '#sync-pair-merge');
  };
  root.querySelector('#sync-pair')?.addEventListener('click', pairFromField);
  root.querySelector('#sync-pair-merge')?.addEventListener('click', () => pair('merge'));
  root.querySelector('#sync-pair-separate')?.addEventListener('click', () => pair('separate'));
  const replaceBtn = root.querySelector('#sync-pair-replace');
  replaceBtn?.addEventListener('click', () => {
    // the first tap only arms — no re-render, or the armed node is gone
    if (!twoTapConfirm(replaceBtn, 'Tap again — backup first, then replace',
      "Replace this gym's data")) return null;
    return pair('replace');
  });

  // "Paste sync code": read, then exactly what a scan does
  root.querySelector('#sync-paste')?.addEventListener('click', async () => {
    let text;
    try {
      text = await navigator.clipboard.readText();
    } catch {
      syncMsg.textContent = 'The browser would not hand the clipboard over — paste into the field and tap Pair.';
      return;
    }
    const code = pairCodeFrom(text);
    if (!code) {
      syncMsg.textContent = 'The clipboard holds no gymii sync code — copy it on the other device first.';
      return;
    }
    root.querySelector('#sync-code').value = code;
    syncMsg.textContent = 'Sync code pasted — pairing…';
    await pairFromField();
  });

  // the scanner — both buttons exist only where canScan() rendered them
  root.querySelector('#sync-scan')?.addEventListener('click', () => startScan(root));
  root.querySelector('#sync-scan-cancel')?.addEventListener('click', () => endScan(root, ''));

  const nowBtn = root.querySelector('#sync-now');
  nowBtn?.addEventListener('click', async () => {
    nowBtn.disabled = true; // one round trip at a time
    nowBtn.textContent = 'Syncing…';
    const r = await syncNow(gid);
    if (!refreshSettings(root)) return; // last-sync time and lastError have moved
    root.querySelector('#sync-msg').textContent = syncResultText(r);
  });

  const serverUpdateBtn = root.querySelector('#sync-server-update');
  serverUpdateBtn?.addEventListener('click', async () => {
    serverUpdateBtn.disabled = true;
    try {
      const { sync } = await updateSyncServer(gid, root.querySelector('#sync-server-edit').value);
      if (!refreshSettings(root)) return;
      root.querySelector('#sync-msg').textContent = `Server updated. ${syncResultText(sync)}`;
    } catch (err) {
      serverUpdateBtn.disabled = false;
      syncMsg.textContent = syncErrorText(err, 'Could not update the server');
    }
  });

  // one extra tap, deliberately: the key is not on screen by default
  root.querySelector('#sync-show-code')?.addEventListener('click', () => {
    const code = getSyncCode(gid);
    if (!code) {
      syncMsg.textContent = 'No sync code on this device.';
      return;
    }
    codeOnce = code;
    renderSettings(root);
    keepInView(root, '#sync-code-out');
  });

  const copyBtn = root.querySelector('#sync-copy');
  const codeMsg = root.querySelector('#sync-code-msg');
  copyBtn?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(shownCode);
      codeMsg.textContent = shownQr
        ? 'Sync code copied — paste it on the other device, then tap Done.'
        : 'Sync code copied — store it somewhere safe, then tap Done.';
    } catch {
      codeMsg.textContent = 'Clipboard blocked by the browser — select the code above and copy it by hand.';
    }
  });
  // the way out of the code panel: the code leaves the screen (codeOnce was
  // consumed by this render), the two buttons return under the thumb, and
  // after an invite the list is asked again — the new device may be on it
  root.querySelector('#sync-code-done')?.addEventListener('click', () => {
    renderSettings(root);
    keepInView(root, '#sync-pair-new');
    if (shownQr) refreshDevices();
  });

  const syncOffBtn = root.querySelector('#sync-off');
  syncOffBtn?.addEventListener('click', () => {
    if (!twoTapConfirm(syncOffBtn,
      'Tap again to turn sync off — your data stays here', 'Turn off sync')) return;
    disableSync(gid); // credentials only; the gym's data is untouched
    backupCheck.delete(gid); // a later setup may name another account
    editingDevice = null;
    renderSettings(root);
  });

  // --- M3: pair-another-device, the device list, discovery ---

  const pairNewBtn = root.querySelector('#sync-pair-new');
  pairNewBtn?.addEventListener('click', async () => {
    pairNewBtn.disabled = true;
    try {
      // a FRESH named token per device — revoking one never cuts the others
      const { code } = await mintPairingCode(gid, `Paired ${fmtDate(Date.now())}`);
      codeOnce = code;
      codeOnceQr = true;
      if (!refreshSettings(root)) return;
      root.querySelector('#sync-msg').textContent = 'Scan the QR with the other device, or copy the code.';
      keepInView(root, '#sync-code-out');
    } catch (err) {
      pairNewBtn.disabled = false;
      syncMsg.textContent = syncErrorText(err, 'Could not mint a pairing code');
    }
  });

  const paintBackupHint = () => {
    const el = root.querySelector('#sync-backup-hint');
    if (el) el.innerHTML = backupHintHtml(gid);
    paintDevices();
  };
  // (the demo gym never has a sync config.) An answer that lands after a
  // gym switch must not paint this gym's line into the other gym's card.
  if (getSyncState(gid).configured) {
    refreshBackupCheck(gid).then(() => {
      if (getGyms().activeId === gid) paintBackupHint();
    });
  }

  // the list from the cached answer; a failed fetch (null) keeps what is on
  // screen. Its buttons are wired ONCE per render, by delegation on the
  // body below — a repaint replaces every node inside it.
  function paintDevices() {
    const body = root.querySelector('#sync-devices-body');
    const list = backupCheck.get(gid)?.list;
    if (!body || !Array.isArray(list)) return;
    // the unfolded device left the account (revoked elsewhere): fold
    if (editingDevice && !list.some((d) => d.hash === editingDevice)) editingDevice = null;
    // A repaint can come from the background (the list refresh, the backup
    // hint) while a name is being typed: the same form keeps its text, its
    // focus and its caret — the field is a new node afterwards.
    const old = body.querySelector?.('#sync-device-name');
    const same = !!old && !!editingDevice
      && body.querySelector('[data-device-save]')?.dataset?.deviceSave === editingDevice;
    const keep = same ? {
      value: old.value, focused: typeof document !== 'undefined' && document.activeElement === old,
      start: old.selectionStart, end: old.selectionEnd,
    } : null;
    body.innerHTML = devicesHtml(list);
    if (!keep) return;
    const field = body.querySelector('#sync-device-name');
    field.value = keep.value;
    if (keep.focused) {
      field.focus?.();
      field.setSelectionRange?.(keep.start, keep.end);
    }
  }
  const devicesMsg = (text) => {
    const el = root.querySelector('#sync-devices-msg');
    if (el) el.textContent = text;
  };
  const renderDevices = async () => {
    const body = root.querySelector('#sync-devices-body');
    try {
      const slot = backupCheck.get(gid);
      const list = await listDevices(gid);
      // the freshest answer there is — the hint follows it (a revoke too),
      // under the same two rules as the background refresh: never into a
      // slot sync-off emptied meanwhile, never onto another gym's card
      if (backupCheck.get(gid) === slot) backupCheck.set(gid, { at: Date.now(), list });
      if (getGyms().activeId === gid && backupCheck.get(gid)?.list === list) paintBackupHint();
    } catch (err) {
      body.innerHTML = `<p class="muted">${esc(syncErrorText(err, 'Could not load devices'))}</p>`;
    }
  };
  // hoisted name for the handlers above this point (the code panel's Done)
  function refreshDevices() { return renderDevices(); }
  // returns the promise so the logic tests can await the load
  root.querySelector('#sync-devices-refresh')?.addEventListener('click', () => {
    devicesMsg('');
    return renderDevices();
  });

  const saveDeviceName = async (hash) => {
    const field = root.querySelector('#sync-device-name');
    const saveBtn = root.querySelector('#sync-device-save');
    const name = String(field?.value ?? '').trim();
    const slot = backupCheck.get(gid);
    const before = slot?.list?.find((d) => d.hash === hash);
    if (!before) return;
    if (name === (before.name || '')) { // nothing to send
      editingDevice = null;
      paintDevices();
      keepInView(root, `[data-device-edit="${cssStr(hash)}"]`);
      return;
    }
    if (saveBtn) saveBtn.disabled = true;
    devicesMsg('Saving…');
    try {
      const entry = await renameDevice(gid, hash, name);
      // the server's answer, not the typed text: it trims and caps. `self`
      // stays what the list said — the fact does not change with a name.
      // Only into the slot the edit started from: sync-off (or another
      // account) meanwhile owns whatever sits there now.
      if (backupCheck.get(gid) === slot) {
        slot.list = slot.list.map((d) => (d.hash === hash ? { ...d, name: String(entry.name ?? '') } : d));
      }
      editingDevice = null;
      if (getGyms().activeId !== gid || !settingsShown()) return;
      paintBackupHint(); // names the backup device — and repaints the list
      devicesMsg(name ? `Renamed to "${name}" — the other devices show it when they next load the list.`
        : 'Name removed.');
      keepInView(root, `[data-device-edit="${cssStr(hash)}"]`);
    } catch (err) {
      if (saveBtn) saveBtn.disabled = false;
      devicesMsg(syncErrorText(err, 'Could not rename'));
      if (err?.message === 'unknown-device') {
        editingDevice = null;
        await renderDevices();
      }
    }
  };

  // One listener for every button in the list (see paintDevices).
  const devicesBody = root.querySelector('#sync-devices-body');
  devicesBody?.addEventListener('click', async (e) => {
    const hit = (attr) => e.target?.closest?.(`[${attr}]`) ?? null;
    const edit = hit('data-device-edit');
    if (edit) {
      editingDevice = edit.dataset.deviceEdit;
      devicesMsg('');
      paintDevices();
      // a text field the user is about to fill: focus it, name selected so
      // typing replaces it and a chip tap needs no clearing first
      keepInView(root, '#sync-device-name', { focus: true });
      root.querySelector('#sync-device-name')?.select?.();
      return;
    }
    const chip = hit('data-device-chip');
    if (chip) {
      const field = root.querySelector('#sync-device-name');
      field.value = chip.dataset.deviceChip;
      field.focus?.();
      return;
    }
    if (hit('data-device-cancel')) {
      const was = editingDevice;
      editingDevice = null;
      devicesMsg('');
      paintDevices();
      keepInView(root, `[data-device-edit="${cssStr(was)}"]`);
      return;
    }
    const save = hit('data-device-save');
    if (save) {
      await saveDeviceName(save.dataset.deviceSave);
      return;
    }
    const revoke = hit('data-revoke');
    if (revoke) {
      // the first tap only arms — no repaint, or the armed node is gone
      if (!twoTapConfirm(revoke, 'Tap again to revoke', 'Revoke this device')) return;
      revoke.disabled = true;
      try {
        await revokeDevice(gid, revoke.dataset.revoke);
        editingDevice = null;
        devicesMsg('Device revoked.');
        await renderDevices();
      } catch (err) {
        revoke.disabled = false;
        devicesMsg(syncErrorText(err, 'Could not revoke'));
      }
    }
  });
  // Enter in the name field saves — the keyboard's "done" key
  devicesBody?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.target?.id !== 'sync-device-name') return;
    e.preventDefault?.();
    saveDeviceName(editingDevice);
  });

  const discoverEl = root.querySelector('#sync-discover');
  const renderDiscover = async () => {
    const body = root.querySelector('#sync-discover-body');
    body.innerHTML = '<p class="muted">Loading…</p>';
    try {
      const blobs = await listRemoteGyms(gid);
      if (!blobs.length) {
        body.innerHTML = '<p class="muted">Every gym on this server is already on this device.</p>';
        return;
      }
      body.innerHTML = blobs.map((b) => `
        <div class="field-block" data-blob="${esc(b.gymId)}">
          <div class="spread">
            <span>Gym <code>${esc(b.gymId.slice(0, 8))}…</code>
              <span class="muted">· updated ${esc(String(b.updatedAt).slice(0, 10))}</span></span>
            <button class="btn btn-inline" data-adopt="${esc(b.gymId)}">Add</button>
          </div>
          <div class="row" data-pass-row hidden>
            <input type="text" autocomplete="off" data-pass
              placeholder="this gym's sync passphrase (xxxx-xxxx-…)">
            <button class="btn btn-inline" data-adopt-pass="${esc(b.gymId)}">Add with key</button>
          </div>
        </div>`).join('')
        + '<p class="muted">Names are encrypted — a gym shows its real name after the '
        + 'first sync. Encrypted gyms need their own passphrase (shown next to the '
        + 'sync code on the device that created them).</p>';
      const adopt = async (blobId, pass, btn) => {
        btn.disabled = true;
        try {
          const { sync } = await adoptRemoteGym(gid, blobId, pass);
          if (!refreshSettings(root)) return; // the adopted gym is active now
          root.querySelector('#sync-msg').textContent = `Gym added. ${syncResultText(sync)}`;
        } catch (err) {
          btn.disabled = false;
          if (err?.message === 'need-pass') {
            // unfold the key field for exactly this blob — its id is the
            // SERVER's, so it is escaped into the selector (cssStr): a quote
            // in it would make querySelector throw
            body.querySelector(`[data-blob="${cssStr(blobId)}"] [data-pass-row]`).hidden = false;
            syncMsg.textContent = SYNC_ERRORS['need-pass'];
          } else {
            syncMsg.textContent = syncErrorText(err, 'Could not add the gym');
          }
        }
      };
      body.querySelectorAll('[data-adopt]').forEach((btn) => {
        btn.addEventListener('click', () => adopt(btn.dataset.adopt, null, btn));
      });
      body.querySelectorAll('[data-adopt-pass]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const pass = body.querySelector(`[data-blob="${cssStr(btn.dataset.adoptPass)}"] [data-pass]`)?.value ?? '';
          adopt(btn.dataset.adoptPass, pass.trim() || null, btn);
        });
      });
    } catch (err) {
      body.innerHTML = `<p class="muted">${esc(syncErrorText(err, 'Could not reach the server'))}</p>`;
    }
  };
  discoverEl?.addEventListener('toggle', () => (discoverEl.open ? renderDiscover() : null));

  // Two-step confirm instead of a blocking confirm() dialog.
  const clearBtn = root.querySelector('#clear-all');
  clearBtn.addEventListener('click', () => {
    if (!twoTapConfirm(clearBtn, 'Tap again to erase everything', 'Clear all data')) return;
    clearAll();
    applyTheme(getSettings()); // back to the default, on screen too
    renderSettings(root);
  });

  // The hand-over card's one action. No re-render: the card lives exactly
  // one render, and the code must still be on screen if the clipboard is
  // refused — the fallback is selecting it by hand.
  const handoverBtn = root.querySelector('#sync-handover-copy');
  if (handOver) {
    handoverBtn.addEventListener('click', async () => {
      const msg = root.querySelector('#sync-handover-msg');
      try {
        await navigator.clipboard.writeText(scanned);
        msg.textContent = 'Copied — now open gymii from your Home Screen: Settings → Sync → "Paste sync code".';
      } catch {
        msg.textContent = 'Clipboard blocked by the browser — select the code above and copy it by hand.';
      }
    });
  }

  // A scanned #pair= link parked its code (app.js), taken over at the top —
  // pair with it at once, or say plainly why it cannot pair right now.
  // Pair's own path decides what that means (an empty gym merges, records
  // unfold the choice, which names the server; the result line names it
  // too). Not in an Apple browser tab: the user almost always means the
  // Home Screen app there, and pairing the tab would REDEEM an invite —
  // its token retired, the code dead before it reaches the app. There it
  // only fills the field; the hand-over card leads. (2026-12-17: the user
  // decided a camera scan pairs — docs/sync-protocol.md § threat model.)
  if (scanned) {
    if (activeGym.demo) {
      root.querySelector('#data-msg').textContent = 'The demo gym never syncs — switch to a real gym and scan again.';
    } else if (getSyncState(gid).configured) {
      root.querySelector('#sync-msg').textContent = 'This gym already syncs. Switch to another gym (or add one) and scan the code again.';
    } else {
      root.querySelector('#sync-code').value = scanned;
      if (handOver) {
        // the route's scroll reset already shows the card; jumping down to
        // Pair would hide it
        root.querySelector('#sync-msg').textContent = 'Sync code received — tap Pair to use gymii here in Safari instead.';
      } else {
        root.querySelector('#sync-msg').textContent = 'Sync code received — pairing…';
        keepInView(root, '#sync-pair');
        pairFromField();
      }
    }
  }
}
