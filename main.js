const {
  app, BrowserWindow, Tray, Menu, ipcMain, clipboard, globalShortcut,
  nativeImage, screen, powerMonitor, dialog, shell, crashReporter,
} = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');

// ---------- Single instance ----------
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

// Native crash dumps (.dmp) are written locally and never uploaded anywhere.
// They are the only trace left when Electron/Chromium dies at the C++ level.
try {
  crashReporter.start({ submitURL: '', uploadToServer: false, compress: true });
} catch (e) {
  console.error('crashReporter could not start', e);
}

// ---------- Layout constants (must match renderer/styles.css) ----------
const BUBBLE = 44;   // bubble diameter
const MARGIN = 10;   // transparent margin around content (room for shadows)
const PANEL_W = 440;
const PANEL_H = 290;
const POLL_MS = 500;
const ON_TOP_MS = 10 * 1000; // how often the bubble claims the top of the z-order again

// ---------- History limits ----------
// This PC has little RAM, so the history has hard ceilings: per item, in total,
// and tighter ones while Windows is short on memory.
const MAX_ITEMS = 30;        // max unpinned items kept in memory
const THUMB_MAX_W = 520;     // preview size sent to the panel (full image stays in memory)
const THUMB_MAX_H = 440;
const PREVIEW_CHARS = 4000;  // how much text travels to the panel (the full text stays here)

const MAX_TEXT_BYTES = 2 * 1024 * 1024;        // a single copied text we agree to keep
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;      // a single copied image we agree to keep
const HISTORY_BUDGET_BYTES = 48 * 1024 * 1024; // everything together

const LOW_RAM_MB = 300;                        // below this much free RAM we go defensive
const LOW_RAM_RECOVER_MB = 500;                // and back to normal above this
const LOW_RAM_ITEM_BYTES = 256 * 1024;         // while defensive: skip anything bigger
const LOW_RAM_BUDGET_BYTES = 12 * 1024 * 1024; // while defensive: shrink the history

// A huge clipboard text used to be read AND hashed in full twice per second.
const BIG_TEXT_CHARS = 512 * 1024;             // above this: cheap key + slower polling
const SLOW_POLL_MS = 2000;

// ---------- Diagnostics ----------
const WATCHDOG_MS = 30 * 1000;       // how often the app inspects itself
const STATUS_EVERY = 10;             // write a status line every 10 inspections (5 min)
const PANEL_BEAT_MS = 30 * 1000;     // the panel reports in at this rate
const PANEL_BEAT_DEAD_MS = 100 * 1000; // no panel beat for this long = the panel's JS is stuck
const LOG_MAX_BYTES = 4 * 1024 * 1024; // rotate the log at 4 MB (keeps one .old copy)
const REPORT_LOG_LINES = 400;        // log lines included in a diagnostic report

// ---------- Paths & persistent state ----------
// Only the settings are stored on disk. The clipboard history lives in RAM
// and is gone when the app closes or the PC is turned off.
const DATA_DIR = app.getPath('userData');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const SESSION_FILE = path.join(DATA_DIR, 'session.json');
const LOG_DIR = path.join(DATA_DIR, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'clipboard-pro.log');
fs.mkdirSync(LOG_DIR, { recursive: true });

// Remove history files left behind by older versions (they stored it on disk).
try { fs.rmSync(path.join(DATA_DIR, 'history.json'), { force: true }); } catch {}
try { fs.rmSync(path.join(DATA_DIR, 'images'), { recursive: true, force: true }); } catch {}

const DEFAULT_SETTINGS = {
  hotkey: 'CommandOrControl+Shift+V',
  startWithWindows: true,
  anchor: null, // bottom-right corner of the bubble, in screen coordinates
  // Snipping Tool stamps its screenshots "do not record" (see HISTORY_FLAG).
  // Honouring that makes the app useless for the thing it is most wanted for,
  // so images carrying only that mark are kept. Text never is, and the
  // password-manager marks are always obeyed, for images too.
  keepMarkedImages: true,
};

let settings = { ...DEFAULT_SETTINGS };
// In memory only:
// text:  { id, type:'text',  text, hash, pinned, ts }
// image: { id, type:'image', png:Buffer, thumb:dataURL, size, hash, pinned, ts }
let history = [];
let win = null;
let tray = null;
let quitting = false;
let expanded = false;

const readJSON = (file, fallback) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
};

// Atomic write: write a temp file, flush it to disk, then rename it over the
// real one. A crash or power cut can never leave a half-written settings file.
function writeJSONAtomic(file, data, { fsync = true } = {}) {
  const tmp = file + '.tmp';
  try {
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, JSON.stringify(data));
      if (fsync) fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (e) {
    console.error('could not save', file, e);
    try { fs.unlinkSync(tmp); } catch {}
  }
}
const saveSettings = () => writeJSONAtomic(SETTINGS_FILE, settings);
const sha = (buf) => crypto.createHash('sha1').update(buf).digest('hex');

// =====================================================================
//  LOG  —  %APPDATA%\Clipboard Pro\logs\clipboard-pro.log
//  Everything that could explain a failure goes here. Clipboard contents
//  never do: only kind, size and a short hash.
// =====================================================================
function rotateLogIfBig() {
  try {
    if (fs.statSync(LOG_FILE).size > LOG_MAX_BYTES) fs.renameSync(LOG_FILE, LOG_FILE + '.old');
  } catch {}
}

const jsonReplacer = (_k, v) => {
  if (v instanceof Error) return { name: v.name, message: v.message, stack: v.stack };
  if (typeof v === 'string' && v.length > 600) return v.slice(0, 600) + `…(+${v.length - 600})`;
  return v;
};

function log(level, msg, extra) {
  let line;
  try {
    const tail = extra === undefined ? '' : ' ' + JSON.stringify(extra, jsonReplacer);
    line = `${new Date().toISOString()} [${level}] ${msg}${tail}`;
  } catch {
    line = `${new Date().toISOString()} [${level}] ${msg} <extra could not be serialized>`;
  }
  try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch {}
}

function logTail(lines) {
  try {
    const all = fs.readFileSync(LOG_FILE, 'utf8').split('\n').filter(Boolean);
    return all.slice(-lines);
  } catch { return []; }
}

const mb = (bytes) => Math.round(bytes / 1048576);
const iso = (ms) => new Date(ms).toISOString();

// ---------- Machine state snapshots ----------
let rssPeakMB = 0;
let rssStartMB = 0;

function memorySnapshot() {
  const m = process.memoryUsage();
  const rssMB = mb(m.rss);
  if (rssMB > rssPeakMB) rssPeakMB = rssMB;
  const out = {
    rssMB, rssGrowthMB: rssMB - rssStartMB, rssPeakMB,
    heapMB: mb(m.heapUsed), externalMB: mb(m.external),
    freeRamMB: mb(os.freemem()),
  };
  try {
    const byType = {};
    for (const p of app.getAppMetrics()) {
      const key = p.type + (byType[p.type] ? '2' : '');
      byType[key] = mb(p.memory.workingSetSize * 1024);
    }
    out.processMB = byType;
  } catch {}
  return out;
}

const itemBytes = (i) => (i.type === 'image' ? i.png.length + i.thumb.length
  : i.type === 'text' ? i.text.length * 2 : 0);

function historyBytes() {
  let bytes = 0;
  for (const i of history) bytes += itemBytes(i);
  return bytes;
}

function historyStats() {
  let images = 0;
  let skipped = 0;
  for (const i of history) {
    if (i.type === 'image') images++;
    else if (i.type === 'skipped') skipped++;
  }
  return {
    items: history.length, images, skipped,
    historyMB: Number((historyBytes() / 1048576).toFixed(1)),
    lowRam: lowRamMode,
  };
}

function windowState() {
  if (!win) return { exists: false };
  try {
    if (win.isDestroyed()) return { exists: true, destroyed: true };
    const wc = win.webContents;
    return {
      exists: true,
      visible: win.isVisible(),
      bounds: win.getBounds(),
      expanded,
      crashed: typeof wc.isCrashed === 'function' ? wc.isCrashed() : undefined,
      panelPid: wc.getOSProcessId(),
      onTop: win.isAlwaysOnTop(),
    };
  } catch (e) {
    return { exists: true, error: String(e && e.message) };
  }
}

function displayState() {
  try {
    const primaryId = screen.getPrimaryDisplay().id;
    return screen.getAllDisplays().map((d) => ({
      id: d.id, primary: d.id === primaryId, scale: d.scaleFactor,
      bounds: d.bounds, workArea: d.workArea, rotation: d.rotation, internal: d.internal,
    }));
  } catch (e) { return { error: String(e && e.message) }; }
}

// Which screen is the window actually sitting on, and at what scale?
function windowDisplay() {
  try {
    if (!win || win.isDestroyed()) return null;
    const d = screen.getDisplayMatching(win.getBounds());
    return {
      id: d.id, primary: d.id === screen.getPrimaryDisplay().id,
      scale: d.scaleFactor, workArea: d.workArea,
    };
  } catch (e) { return { error: String(e && e.message) }; }
}

// Does the window actually have anything painted in it? A window that Windows
// reports as visible can still be completely transparent, which looks exactly
// like the app having disappeared.
async function paintCheck() {
  try {
    if (!win || win.isDestroyed()) return { error: 'no window' };
    const img = await win.webContents.capturePage();
    if (img.isEmpty()) return { captured: false, note: 'capturePage returned nothing' };
    const { width, height } = img.getSize();
    const bmp = img.toBitmap(); // BGRA
    let painted = 0;
    let maxAlpha = 0;
    for (let i = 3; i < bmp.length; i += 4) {
      const a = bmp[i];
      if (a > 8) painted++;
      if (a > maxAlpha) maxAlpha = a;
    }
    const pixels = bmp.length / 4;
    return {
      captured: true, width, height, pixels, paintedPixels: painted,
      paintedPercent: pixels ? Number(((painted / pixels) * 100).toFixed(1)) : 0,
      maxAlpha, blank: painted === 0,
    };
  } catch (e) { return { error: String(e && e.message) }; }
}

// What does the panel think its own state is?
const PANEL_PROBE = `(() => {
  const b = document.getElementById('bubble'), p = document.getElementById('panel');
  const cs = b && getComputedStyle(b), r = b && b.getBoundingClientRect();
  return {
    bodyClass: document.body.className,
    docSize: [document.documentElement.clientWidth, document.documentElement.clientHeight],
    bubble: cs ? { opacity: cs.opacity, display: cs.display, visibility: cs.visibility,
                   rect: { x: r.x, y: r.y, w: r.width, h: r.height } } : null,
    panelOpacity: p ? getComputedStyle(p).opacity : null,
    diag: window.__diag || null,
    visibility: document.visibilityState,
  };
})()`;

async function panelProbe() {
  try {
    if (!win || win.isDestroyed()) return { error: 'no window' };
    return await Promise.race([
      win.webContents.executeJavaScript(PANEL_PROBE),
      new Promise((r) => setTimeout(() => r({ error: 'the panel did not answer in 5 s' }), 5000)),
    ]);
  } catch (e) { return { error: String(e && e.message) }; }
}

// The full picture of "why can't I see the bubble", written to the log.
async function diagnoseWindow(reason, level = 'ERROR') {
  const [paint, probe] = await Promise.all([paintCheck(), panelProbe()]);
  log(level, `WINDOW DIAGNOSIS (${reason})`, {
    window: windowState(), onDisplay: windowDisplay(), displays: displayState(),
    anchor: settings.anchor, paint, panel: probe, memory: memorySnapshot(),
  });
  // Nothing painted at all: the window is there and Windows calls it visible,
  // but there is literally nothing to see. This is the smoking gun we were missing.
  if (paint && paint.blank) {
    anomaly('window-blank', 'la ventana está visible pero no dibuja nada', { reason, paint, panel: probe });
  }
  return { paint, panel: probe };
}

// Rebuild the window without moving the bubble. Only ever done when the user asks.

function crashDumpList() {
  try {
    const dir = app.getPath('crashDumps');
    const found = [];
    const walk = (p, depth) => {
      if (depth > 3) return;
      for (const name of fs.readdirSync(p)) {
        const full = path.join(p, name);
        const st = fs.statSync(full);
        if (st.isDirectory()) walk(full, depth + 1);
        else if (/\.dmp$/i.test(name)) found.push({ file: full, kb: Math.round(st.size / 1024), at: iso(st.mtimeMs) });
      }
    };
    walk(dir, 0);
    found.sort((a, b) => (a.at < b.at ? 1 : -1));
    return { dir, dumps: found.slice(0, 10), total: found.length };
  } catch (e) { return { error: String(e && e.message) }; }
}

process.on('uncaughtException', (err, origin) => log('FATAL', 'uncaught exception in the main process', { origin, err }));
process.on('unhandledRejection', (reason) => log('ERROR', 'unhandled promise rejection', { reason }));
process.on('exit', (code) => log('INFO', 'main process exiting', { code, clean: session.clean }));
process.on('warning', (w) => log('WARN', 'node warning', { name: w.name, message: w.message }));

// ---------- Session file: proves the app was alive a moment ago ----------
const session = {
  pid: process.pid,
  version: app.getVersion(),
  startedAt: Date.now(),
  lastBeat: Date.now(),
  clean: false,        // true only after a normal quit
  sessionEnd: false,   // true when Windows itself is shutting down / logging off
  anomalies: [],       // problems noticed while running
  lastInfo: {},
};
const writeSession = () => writeJSONAtomic(SESSION_FILE, session, { fsync: false });

// ---------- Anomalies: noticed, recorded, never silently fixed ----------
const seenAnomalies = new Map(); // kind -> first time seen

function anomaly(kind, message, detail) {
  const first = !seenAnomalies.has(kind);
  if (first) seenAnomalies.set(kind, Date.now());
  log('ERROR', `ANOMALY ${kind}: ${message}`, {
    firstTime: first,
    window: windowState(),
    memory: memorySnapshot(),
    history: historyStats(),
    lastPanelBeatAgoSec: lastPanelBeat ? Math.round((Date.now() - lastPanelBeat) / 1000) : null,
    detail,
  });
  if (first) {
    session.anomalies.push({ kind, at: iso(Date.now()), message });
    writeSession();
    notify(`Fallo detectado: ${message}. Usa el icono de la bandeja → "Save diagnostic report".`);
  }
}

// Short Windows notification balloon from the tray icon.
function notify(text) {
  try {
    if (tray && !tray.isDestroyed() && typeof tray.displayBalloon === 'function') {
      tray.displayBalloon({ iconType: 'warning', title: 'Clipboard Pro', content: text });
    }
  } catch {}
}

// ---------- History ----------
let lowRamMode = false;
let budgetWarned = false;

// Hysteresis so we don't flap in and out on every reading.
function checkRam() {
  const freeMB = mb(os.freemem());
  if (!lowRamMode && freeMB < LOW_RAM_MB) {
    lowRamMode = true;
    log('WARN', 'LOW MEMORY: keeping less history', { freeMB, budgetMB: mb(LOW_RAM_BUDGET_BYTES), maxItemKB: Math.round(LOW_RAM_ITEM_BYTES / 1024) });
    trimHistory();
    pushHistory();
  } else if (lowRamMode && freeMB > LOW_RAM_RECOVER_MB) {
    lowRamMode = false;
    log('INFO', 'memory is fine again: normal history limits', { freeMB });
  }
  return lowRamMode;
}

const limits = () => (lowRamMode
  ? { budget: LOW_RAM_BUDGET_BYTES, text: LOW_RAM_ITEM_BYTES, image: LOW_RAM_ITEM_BYTES }
  : { budget: HISTORY_BUDGET_BYTES, text: MAX_TEXT_BYTES, image: MAX_IMAGE_BYTES });

// Two ceilings: how many items, and how much memory they may use together.
// Pinned items are never dropped; if they alone blow the budget we say so.
function trimHistory() {
  const unpinned = history.filter((i) => !i.pinned);
  if (unpinned.length > MAX_ITEMS) {
    const drop = new Set(unpinned.slice(MAX_ITEMS).map((i) => i.id));
    history = history.filter((i) => !drop.has(i.id));
  }

  const budget = limits().budget;
  let total = historyBytes();
  if (total <= budget) return;

  const before = total;
  const dropped = [];
  for (let i = history.length - 1; i >= 0 && total > budget; i--) {
    const it = history[i];
    if (it.pinned) continue;
    total -= itemBytes(it);
    dropped.push({ type: it.type, MB: Number((itemBytes(it) / 1048576).toFixed(1)) });
    history.splice(i, 1);
  }
  if (dropped.length) {
    log('INFO', 'history over its memory budget: dropped the oldest items', {
      budgetMB: mb(budget), wasMB: mb(before), nowMB: mb(total), dropped, lowRam: lowRamMode,
    });
  }
  if (total > budget && !budgetWarned) {
    budgetWarned = true;
    log('WARN', 'pinned items alone exceed the memory budget', { budgetMB: mb(budget), usedMB: mb(total) });
  }
}

// A copy too big to keep becomes a visible placeholder instead of vanishing silently.
function skippedItem(hash, kind, what, bytes, cap) {
  log('WARN', 'copy too big to keep: not stored', {
    kind, what, MB: Number((bytes / 1048576).toFixed(1)), capMB: Number((cap / 1048576).toFixed(2)), lowRam: lowRamMode,
  });
  return {
    id: crypto.randomUUID(), type: 'skipped', reason: 'too-big', kind, hash, pinned: false, ts: Date.now(),
    what, MB: Number((bytes / 1048576).toFixed(1)), capMB: Number((cap / 1048576).toFixed(2)),
    lowRam: lowRamMode,
  };
}

// New content copied outside the app. If it already exists, move it to the top
// instead of creating a duplicate.
function addOrBump(hash, create) {
  const idx = history.findIndex((i) => i.hash === hash);
  if (idx !== -1) {
    const [item] = history.splice(idx, 1);
    item.ts = Date.now();
    history.unshift(item);
  } else {
    history.unshift(create());
  }
  trimHistory();
  pushHistory();
}

// Only a preview travels to the panel: the full text stays in this process, so
// a 14-million-character copy is not duplicated into the panel's memory too.
function serializeItem(i) {
  const out = { id: i.id, type: i.type, pinned: !!i.pinned, ts: i.ts };
  if (i.type === 'text') {
    out.chars = i.text.length;
    out.truncated = i.text.length > PREVIEW_CHARS;
    out.text = out.truncated ? i.text.slice(0, PREVIEW_CHARS) : i.text;
  } else if (i.type === 'skipped') {
    out.reason = i.reason || 'too-big';
    out.announced = !!i.announced;
    out.kind = i.kind; out.what = i.what; out.MB = i.MB; out.capMB = i.capMB; out.lowRam = i.lowRam;
  } else {
    out.url = i.thumb; out.size = i.size; out.name = 'Image';
  }
  return out;
}

function pushHistory() {
  if (!win || win.isDestroyed()) return;
  const ordered = [...history.filter((i) => i.pinned), ...history.filter((i) => !i.pinned)];
  try {
    win.webContents.send('history', ordered.map(serializeItem));
  } catch (e) {
    anomaly('ipc-send-failed', 'no se pudo enviar el historial al panel', { err: e });
  }
}

// Small JPEG preview for the panel; the full-resolution PNG stays in memory for copying.
function makeThumb(img) {
  const { width, height } = img.getSize();
  const scale = Math.min(1, THUMB_MAX_W / width, THUMB_MAX_H / height);
  const small = scale < 1
    ? img.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), quality: 'good' })
    : img;
  return 'data:image/jpeg;base64,' + small.toJPEG(85).toString('base64');
}

// ---------- Clipboard watcher ----------
let lastKey = null;       // cheap fingerprint of the current clipboard content
let suppressUntil = 0;    // ignore changes we caused ourselves
let lastFormats = [];     // for the log when a poll goes wrong
let maxPollMs = 0;        // slowest poll since the last status line
let pollCount = 0;
let pollErrors = 0;
let lastPollAt = Date.now();
let lastPollDone = 0;
let pollEveryMs = POLL_MS; // raised while a huge text sits on the clipboard
let captures = 0;

// Hashing 28 MB twice a second is what a 14-million-character copy used to cost.
// For big texts the key is the length plus a hash of the ends.
function textKey(text) {
  if (text.length <= BIG_TEXT_CHARS) return 'txt:' + sha(text);
  return `txtbig:${text.length}:` + sha(text.slice(0, 65536) + '\u0000' + text.slice(-65536));
}

function imageKey(img) {
  const { width, height } = img.getSize();
  const probe = img.resize({ width: 32, height: 32, quality: 'good' }).toBitmap();
  return `img:${width}x${height}:${sha(probe)}`;
}

// Password managers (and Windows itself) mark sensitive copies with special
// clipboard formats so that clipboard managers skip them. We honour those marks.
const EXCLUDE_FORMATS = [
  'ExcludeClipboardContentFromMonitorProcessing', // KeePass, 1Password, Bitwarden, ...
  'Clipboard Viewer Ignore',                      // older convention, some password managers
];
// Windows' own flag for "do not record this copy". Only the clipboard-history
// one says that.
//
// 'CanUploadToCloudClipboard' was honoured here too, and that was the bug:
// it only means "do not sync this to the user's other devices". The cloud
// clipboard caps at a few MB, so apps set it to 0 on anything large — a
// screenshot above all. Snipping Tool captures were being dropped by that flag,
// silently: no entry in the list, and nothing in the log either.
const HISTORY_FLAG = 'CanIncludeInClipboardHistory'; // DWORD 0 = do not record

// Windows does not have one single name for "there is an image here". Chromium
// reports a plain bitmap (CF_DIB / CF_DIBV5, what Snipping Tool, Paint, Office
// and many capture tools leave behind) under names that do not always start
// with "image/". Trusting that prefix alone made whole screenshots disappear
// without a trace, so the names below are accepted too — and when nothing on
// the clipboard reads as text, the image is attempted anyway, whatever Windows
// decided to call the format.
const IMAGE_FORMAT_NAMES = new Set([
  'png', 'bitmap', 'bmp', 'dib', 'dibv5', 'jpeg', 'jpg', 'gif', 'tiff', 'tif',
  'cf_bitmap', 'cf_dib', 'cf_dibv5', 'image',
]);
const looksLikeImageFormat = (f) => {
  const s = String(f).toLowerCase().trim();
  return s.startsWith('image/') || IMAGE_FORMAT_NAMES.has(s);
};

// Something was copied, the app could not turn it into an entry, and silence is
// the very bug this guards against: it goes to the log, and a visible row says
// so in the panel, so a screenshot that did not make it is never a mystery.
let unreadableKey = null;   // the clipboard we already gave up on

// Copying files in Explorer is not a failed capture: it is the one case where
// nothing to keep is the right answer, so it stays out of the list.
const FILE_DROP_FORMATS = new Set([
  'text/uri-list', 'filename', 'filenamew', 'cf_hdrop', 'files',
  'filegroupdescriptor', 'filegroupdescriptorw', 'filecontents',
]);
const isFileDrop = (formats) => formats.some((f) => FILE_DROP_FORMATS.has(String(f).toLowerCase()));

function noteUnreadable(formats, hinted) {
  if (!formats.length) return;
  const sig = formats.join('|');
  if (sig === unreadableKey) return;       // already said so for this clipboard
  unreadableKey = sig;
  log(hinted ? 'WARN' : 'INFO',
    hinted ? 'an image was on the clipboard but could not be read'
           : 'copy ignored: neither text nor a readable image',
    { formats });
  if (!hinted && isFileDrop(formats)) return;
  const hash = 'unread:' + sha(sig);
  addOrBump(hash, () => ({
    id: crypto.randomUUID(), type: 'skipped', reason: 'unreadable', kind: 'image', hash,
    announced: hinted, pinned: false, ts: Date.now(),
    what: formats.join(', ').slice(0, 160) || 'unknown format',
  }));
}

// Never throws: a clipboard that cannot be read as an image is simply "no image".
function readClipboardImage() {
  try {
    const img = clipboard.readImage();
    return img && !img.isEmpty() ? img : null;
  } catch (e) {
    log('ERROR', 'reading the image from the clipboard failed', { err: e, formats: lastFormats });
    return null;
  }
}

// Returns the format that asked to be left alone, or null.
function clipboardPrivacyMark() {
  for (const f of EXCLUDE_FORMATS) {
    try {
      if (clipboard.has(f)) return f;
      if (clipboard.readBuffer(f).length > 0) return f;
    } catch {}
  }
  try {
    const buf = clipboard.readBuffer(HISTORY_FLAG);
    if (buf.length >= 4 && buf.readUInt32LE(0) === 0) return HISTORY_FLAG;
  } catch {}
  return null;
}

function pollClipboardInner() {
  const formats = clipboard.availableFormats();
  lastFormats = formats;
  let key = null;
  let img = null;
  let text = null;

  const hinted = formats.some(looksLikeImageFormat);
  if (hinted) img = readClipboardImage();

  if (!img) {
    text = clipboard.readText();
    // While something enormous sits on the clipboard, read it less often.
    const slow = !!text && text.length > BIG_TEXT_CHARS;
    const want = slow ? SLOW_POLL_MS : POLL_MS;
    if (want !== pollEveryMs) {
      pollEveryMs = want;
      log('INFO', slow ? 'huge text on the clipboard: slowing the watcher down'
                       : 'clipboard back to a normal size: watcher back to normal speed',
        { chars: text ? text.length : 0, everyMs: pollEveryMs });
    }
    if (!text || !text.trim()) {
      text = null;
      // Nothing readable as text, and no format name promised an image. Ask for
      // the image anyway: that is how a screenshot whose format Windows spells
      // in its own way still gets in, instead of vanishing.
      if (!hinted && formats.length) img = readClipboardImage();
      if (!img) { noteUnreadable(formats, hinted); return; }
    }
  }

  if (img) {
    try {
      key = imageKey(img);
    } catch (e) {
      log('ERROR', 'fingerprinting the clipboard image failed', { err: e, formats });
      img = null;
    }
    if (img && pollEveryMs !== POLL_MS) pollEveryMs = POLL_MS;
  }
  if (!img) {
    if (!text) { noteUnreadable(formats, true); return; }
    key = textKey(text);
  }

  unreadableKey = null; // this clipboard did read; a later failure is news again
  if (key === lastKey) return;
  lastKey = key;
  if (Date.now() < suppressUntil) return; // we wrote this ourselves
  // Someone asked for this copy to be left alone. Who asked, and with which
  // mark, decides what that is worth here.
  //
  // The two password-manager marks mean a secret: always obeyed, text or image.
  // Windows' own "do not record" flag is weaker — Snipping Tool sets it on
  // every screenshot — so for an image, and only an image, it gives way to the
  // setting. Passwords and one-time codes are copied as text, and text keeps
  // obeying every mark.
  //
  // Either way it goes to the log; the content never does, only the flag and
  // the kind of copy.
  const privacyMark = clipboardPrivacyMark();
  if (privacyMark) {
    const fromPasswordManager = privacyMark !== HISTORY_FLAG;
    const keepAnyway = !!img && !fromPasswordManager && settings.keepMarkedImages;
    if (!keepAnyway) {
      log('INFO', 'copy skipped: marked as private', { flag: privacyMark, kind: img ? 'image' : 'text', formats });
      // An image the user can choose to keep: say so, with the switch to flip.
      if (img && !fromPasswordManager) {
        const d = img.getSize();
        const hash = 'blocked:' + key;
        addOrBump(hash, () => ({
          id: crypto.randomUUID(), type: 'skipped', reason: 'blocked', kind: 'image', hash,
          pinned: false, ts: Date.now(), what: `${d.width}×${d.height}`,
        }));
      }
      return;
    }
    log('INFO', 'image kept even though it asks not to be recorded', { flag: privacyMark, formats });
  }

  captures++;
  checkRam();
  const lim = limits();

  if (img) {
    let png, thumb;
    const { width, height } = img.getSize();
    try {
      png = img.toPNG();
      if (!png || !png.length) throw new Error('toPNG returned nothing');
    } catch (e) {
      log('ERROR', 'the clipboard image could not be encoded', { err: e, size: `${width}×${height}`, formats });
      noteUnreadable(formats, true);
      return;
    }
    const hash = 'img:' + sha(png);
    const bytes = png.length;
    if (bytes > lim.image) {
      addOrBump(hash, () => skippedItem(hash, 'image', `${width}×${height}`, bytes, lim.image));
      return;
    }
    // A failed thumbnail is not worth losing the image over: keep it, show no preview.
    try {
      thumb = makeThumb(img);
    } catch (e) {
      thumb = '';
      log('WARN', 'the image preview could not be built; the image itself was kept', { err: e, size: `${width}×${height}` });
    }
    // Breadcrumb: a big image is the most likely thing to strain memory.
    log('INFO', 'captured image', { size: `${width}×${height}`, pngKB: Math.round(bytes / 1024), formats });
    addOrBump(hash, () => ({
      id: crypto.randomUUID(), type: 'image', png, thumb, hash,
      size: `${width}×${height}`, pinned: false, ts: Date.now(),
    }));
  } else {
    const bytes = text.length * 2;
    if (bytes > lim.text) {
      const what = `${text.length.toLocaleString('es')} caracteres`;
      addOrBump(key, () => skippedItem(key, 'text', what, bytes, lim.text));
      return;
    }
    if (text.length > 200000) log('INFO', 'captured very long text', { chars: text.length, MB: Number((bytes / 1048576).toFixed(1)) });
    addOrBump(key, () => ({ id: crypto.randomUUID(), type: 'text', text, hash: key, pinned: false, ts: Date.now() }));
  }
}

function pollClipboard() {
  const t0 = Date.now();
  // If the main process was stalled, the gap between polls shows it.
  const gap = t0 - lastPollAt;
  lastPollAt = t0;
  if (gap > 5000 && !sleeping) {
    log('WARN', 'the main process was stalled', { seconds: Math.round(gap / 1000), lastFormats });
  }
  if (t0 - lastPollDone < pollEveryMs - 50) return; // slowed down on purpose
  lastPollDone = t0;
  pollCount++;
  try {
    pollClipboardInner();
  } catch (e) {
    pollErrors++;
    log('ERROR', 'clipboard read failed', { err: e, formats: lastFormats });
    if (pollErrors === 5) anomaly('clipboard-errors', 'fallos repetidos al leer el portapapeles', { pollErrors });
  } finally {
    const ms = Date.now() - t0;
    if (ms > maxPollMs) maxPollMs = ms;
    if (ms > 1500) log('WARN', 'slow clipboard read', { ms, formats: lastFormats });
  }
}

// Copy a history item WITHOUT moving it in the list.
function copyItem(item) {
  if (item.type === 'skipped') return; // nothing was kept, so there is nothing to put back
  suppressUntil = Date.now() + 1500;
  try {
    if (item.type === 'text') clipboard.writeText(item.text);
    else clipboard.writeImage(nativeImage.createFromBuffer(item.png));
  } catch (e) {
    log('ERROR', 'could not write to the clipboard', { err: e, type: item.type });
  }
}

// ---------- Window geometry ----------
function workAreaFor(point) {
  return screen.getDisplayNearestPoint({ x: Math.round(point.x), y: Math.round(point.y) }).workArea;
}

// Default spot: right above the Windows clock (bottom-right of the work area).
function defaultAnchor() {
  const wa = screen.getPrimaryDisplay().workArea;
  return { x: wa.x + wa.width - 30, y: wa.y + wa.height - 12 };
}

function clampAnchor(a) {
  const wa = workAreaFor(a);
  return {
    x: Math.min(Math.max(a.x, wa.x + BUBBLE + 4), wa.x + wa.width - 4),
    y: Math.min(Math.max(a.y, wa.y + BUBBLE + 4), wa.y + wa.height - 4),
  };
}

function anchor() {
  if (!settings.anchor) settings.anchor = defaultAnchor();
  return settings.anchor;
}

function collapsedBounds() {
  const a = anchor();
  const size = BUBBLE + MARGIN * 2;
  return { x: Math.round(a.x - BUBBLE - MARGIN), y: Math.round(a.y - BUBBLE - MARGIN), width: size, height: size };
}

// The panel grows up-left from the bubble and is kept inside the screen.
function expandedLayout() {
  const a = anchor();
  const wa = workAreaFor(a);
  const w = PANEL_W + MARGIN * 2;
  const h = PANEL_H + MARGIN * 2;
  const x = Math.min(Math.max(a.x - PANEL_W - MARGIN, wa.x - MARGIN), wa.x + wa.width - PANEL_W - MARGIN);
  const y = Math.min(Math.max(a.y - PANEL_H - MARGIN, wa.y - MARGIN), wa.y + wa.height - PANEL_H - MARGIN);
  const bounds = { x: Math.round(x), y: Math.round(y), width: w, height: h };
  // Bubble center relative to the panel's top-left corner → animation origin
  const origin = { x: Math.round(a.x - BUBBLE / 2 - (x + MARGIN)), y: Math.round(a.y - BUBBLE / 2 - (y + MARGIN)) };
  return { bounds, origin };
}

function applyBounds() {
  if (!win || win.isDestroyed()) return null;
  let origin = null;
  if (expanded) {
    const layout = expandedLayout();
    win.setBounds(layout.bounds);
    origin = layout.origin;
  } else {
    win.setBounds(collapsedBounds());
  }
  keepOnTop('bounds changed');
  return origin;
}

// Windows takes a window out of the "always on top" group on its own in several
// situations and tells nobody: a full-screen app (a game, a video, a slideshow)
// demotes every topmost window, and so can locking the session, waking from
// sleep, a display change or Explorer restarting. Nothing in the app notices —
// the bubble just ends up behind other windows and looks closed or gone.
//
// Asking for it again is one SetWindowPos with SWP_NOACTIVATE: it re-enters the
// topmost group at the top, and it never takes focus away from what you are
// doing. Cheap enough to simply repeat on a timer and after every event known
// to lose it.
let onTopReasserts = 0;
let onTopLastReason = null;
function keepOnTop(reason, hard = false) {
  if (!win || win.isDestroyed() || quitting) return;
  try {
    if (hard) win.setAlwaysOnTop(false);     // forces a real reinsertion
    win.setAlwaysOnTop(true, 'screen-saver');
    if (hard) win.moveTop();
    onTopReasserts++;
    onTopLastReason = reason;
    if (hard) log('INFO', 'bubble pushed back to the front', { reason });
  } catch (e) {
    log('WARN', 'the bubble could not be put back on top', { reason, err: e });
  }
}

// ---------- Window ----------
function createWindow() {
  const w = new BrowserWindow({
    ...collapsedBounds(),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    show: false,
    focusable: false, // never steals focus from the app you're working in
    alwaysOnTop: true,
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win = w;
  const wc = w.webContents;

  w.setAlwaysOnTop(true, 'screen-saver');
  w.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  w.once('ready-to-show', () => { log('INFO', 'window ready'); w.showInactive(); keepOnTop('window ready', true); });
  wc.on('did-finish-load', () => { log('INFO', 'panel loaded'); pushHistory(); });

  w.on('close', (e) => { if (!quitting) e.preventDefault(); });

  // --- every way the window can die, written down ---
  wc.on('render-process-gone', (_e, d) => {
    anomaly('panel-process-gone', `el proceso del panel murió (${d.reason})`, d);
  });
  wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    anomaly('panel-load-failed', `el panel no pudo cargarse (${desc})`, { code, desc, url, isMainFrame });
  });
  wc.on('preload-error', (_e, file, err) => {
    anomaly('preload-error', 'error en preload.js', { file, err });
  });
  wc.on('console-message', (...args) => {
    // Electron <35 passes (event, level, message, line, source); newer versions pass an event object.
    const [first, ...rest] = args;
    const level = first && first.level !== undefined ? first.level : rest[0];
    const message = first && first.message !== undefined ? first.message : rest[1];
    if (level === 3 || level === 'error') log('ERROR', 'panel console error', { message });
  });
  w.on('unresponsive', () => anomaly('panel-unresponsive', 'el panel dejó de responder'));
  w.on('responsive', () => log('INFO', 'the panel responds again'));
  w.on('closed', () => log('INFO', 'window closed', { quitting }));
  w.on('show', () => log('INFO', 'window shown'));
  w.on('hide', () => log('INFO', 'window hidden'));
  w.on('session-end', () => {
    // Windows is shutting down or logging off: this is not a crash.
    session.sessionEnd = true;
    writeSession();
    log('INFO', 'Windows session ending (shutdown / log off)');
  });
}

// ---------- Panel heartbeat ----------
let lastPanelBeat = null;

// ---------- Watchdog: observe and record only ----------
let inspecting = false;

async function inspect(reason) {
  if (inspecting || quitting) return;
  inspecting = true;
  try {
    if (!win) { anomaly('window-missing', 'la ventana ya no existe', { reason }); return; }
    if (win.isDestroyed()) { anomaly('window-destroyed', 'la ventana fue destruida', { reason }); return; }

    const wc = win.webContents;
    if (typeof wc.isCrashed === 'function' && wc.isCrashed()) {
      anomaly('panel-crashed', 'el panel está caído', { reason });
      return;
    }

    // Does the page's JavaScript still answer?
    const alive = await Promise.race([
      wc.executeJavaScript('document.readyState').then((s) => s, () => false),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 5000)),
    ]);
    if (alive === false || alive === 'timeout') {
      anomaly('panel-not-answering', 'el panel no contesta', { reason, result: String(alive) });
      return;
    }

    // The page answers, but is our own code still running?
    if (lastPanelBeat && Date.now() - lastPanelBeat > PANEL_BEAT_DEAD_MS && !sleeping) {
      anomaly('panel-js-stuck', 'el código del panel dejó de dar señales', {
        reason, lastBeat: iso(lastPanelBeat), readyState: alive,
      });
      return;
    }

    if (!win.isVisible()) {
      anomaly('window-invisible', 'la ventana existe pero no se ve', { reason });
      diagnoseWindow(`window-invisible (${reason})`);
    }

    const b = win.getBounds();
    if (b.width < 10 || b.height < 10) anomaly('window-collapsed', 'la ventana quedó sin tamaño', { reason, bounds: b });

    // Is anything of the window actually on a screen the user can see?
    const areas = screen.getAllDisplays().map((d) => d.workArea);
    const overlaps = areas.some((wa) => b.x < wa.x + wa.width && b.x + b.width > wa.x
      && b.y < wa.y + wa.height && b.y + b.height > wa.y);
    if (!overlaps) {
      anomaly('window-off-screen', 'la ventana quedó fuera de la pantalla', { reason, bounds: b, displays: displayState() });
    }

    const a = anchor();
    const anchorOnScreen = areas.some((wa) => a.x >= wa.x && a.x <= wa.x + wa.width && a.y >= wa.y && a.y <= wa.y + wa.height);
    if (!anchorOnScreen) {
      anomaly('bubble-off-screen', 'la burbuja quedó fuera de la pantalla', {
        reason, anchor: a, displays: displayState(),
      });
    }

    if (tray && tray.isDestroyed && tray.isDestroyed()) {
      anomaly('tray-gone', 'el icono de la bandeja desapareció', { reason });
    }
  } catch (e) {
    log('ERROR', 'the self-check itself failed', { reason, err: e });
  } finally {
    inspecting = false;
  }
}

// ---------- Dragging (main process follows the cursor = smooth and reliable) ----------
let drag = null;

function dragStart() {
  if (!win || win.isDestroyed() || drag) return;
  const start = screen.getCursorScreenPoint();
  const b = win.getBounds();
  const a = { ...anchor() };
  drag = { start, b, a, moved: false };
  drag.timer = setInterval(() => {
    if (!win || win.isDestroyed()) { clearInterval(drag.timer); drag = null; return; }
    const p = screen.getCursorScreenPoint();
    const dx = p.x - start.x;
    const dy = p.y - start.y;
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
    drag.moved = true;
    win.setPosition(b.x + dx, b.y + dy);
    settings.anchor = { x: a.x + dx, y: a.y + dy };
  }, 8);
}

function dragEnd() {
  if (!drag) return { moved: false, origin: null };
  clearInterval(drag.timer);
  const moved = drag.moved;
  drag = null;
  if (moved) {
    settings.anchor = clampAnchor(anchor());
    saveSettings();
    log('INFO', 'bubble moved', { anchor: settings.anchor, onDisplay: windowDisplay() });
  }
  return { moved, origin: moved ? applyBounds() : null };
}

// ---------- Startup / hotkey / tray ----------
// The name is given explicitly so the registry value under ...\CurrentVersion\Run
// is called "Clipboard Pro" and not whatever Electron would derive. The
// uninstaller deletes it by that exact name.
function applyStartup() {
  if (!app.isPackaged) return;
  app.setLoginItemSettings({ openAtLogin: !!settings.startWithWindows, name: 'Clipboard Pro' });
}

function toggleFromOutside() {
  try {
    if (win && !win.isDestroyed()) win.webContents.send('toggle');
    else anomaly('toggle-without-window', 'se pidió abrir el panel pero no hay ventana');
  } catch (e) {
    anomaly('toggle-failed', 'no se pudo abrir el panel', { err: e });
  }
}

function registerHotkey() {
  globalShortcut.unregisterAll();
  try {
    const okHotkey = globalShortcut.register(settings.hotkey, toggleFromOutside);
    log('INFO', 'hotkey registered', { hotkey: settings.hotkey, ok: okHotkey });
    if (!okHotkey) log('WARN', 'the hotkey is taken by another program', { hotkey: settings.hotkey });
  } catch (e) {
    log('ERROR', 'hotkey error', { err: e, hotkey: settings.hotkey });
  }
}

function clearUnpinned() {
  history = history.filter((i) => i.pinned);
  pushHistory();
  log('INFO', 'history cleared by the user', historyStats());
}

function quitApp(source) {
  log('INFO', 'quit requested', { source });
  quitting = true;
  app.quit();
}

function resetPosition() {
  settings.anchor = defaultAnchor();
  saveSettings();
  log('INFO', 'position reset by the user', { anchor: settings.anchor });
  const origin = applyBounds();
  if (origin && win && !win.isDestroyed()) win.webContents.send('origin', origin);
}

function buildTray() {
  tray = new Tray(nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray.png')));
  tray.setToolTip('Clipboard Pro');
  // Left-clicking the tray icon still opens and closes the panel, so the menu
  // itself stays down to the four things worth a menu.
  const menu = () => Menu.buildFromTemplate([
    { label: 'Reset position (above the clock)', click: resetPosition },
    { type: 'separator' },
    {
      label: 'Start with Windows', type: 'checkbox', checked: settings.startWithWindows,
      click: (m) => { settings.startWithWindows = m.checked; saveSettings(); applyStartup(); },
    },
    { label: 'Clear history (keeps pinned)', click: clearUnpinned },
    { type: 'separator' },
    { label: 'Quit', click: () => quitApp('tray menu') },
  ]);
  tray.setContextMenu(menu());
  tray.on('right-click', () => tray.setContextMenu(menu()));
  tray.on('click', toggleFromOutside);
}

// =====================================================================
//  Diagnostic report: one text file to send over
// =====================================================================
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

function systemInfo() {
  let gpu = null;
  try { gpu = app.getGPUFeatureStatus(); } catch {}
  return {
    app: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    packaged: app.isPackaged,
    pid: process.pid,
    windows: `${os.release()} (${os.platform()} ${os.arch()})`,
    cpus: os.cpus().length,
    totalRamMB: mb(os.totalmem()),
    freeRamMB: mb(os.freemem()),
    pcUptimeHours: Number((os.uptime() / 3600).toFixed(1)),
    appUptimeHours: Number(((Date.now() - session.startedAt) / 3600000).toFixed(1)),
    gpuFeatures: gpu,
  };
}

async function saveReport(reason, previous) {
  try {
    const diag = (win && !win.isDestroyed()) ? await Promise.all([paintCheck(), panelProbe()]) : [null, null];
    const file = path.join(LOG_DIR, `report-${stamp()}.txt`);
    const block = (title, data) => `\n===== ${title} =====\n${typeof data === 'string' ? data : JSON.stringify(data, jsonReplacer, 2)}\n`;

    let body = `Clipboard Pro diagnostic report\nCreated: ${new Date().toISOString()}\nReason: ${reason}\n`;
    body += block('SYSTEM', systemInfo());
    body += block('CURRENT STATE', {
      window: windowState(),
      onDisplay: windowDisplay(),
      paint: diag[0],
      panel: diag[1],
      memory: memorySnapshot(),
      history: historyStats(),
      limits: { ...limits(), lowRamMode, pollEveryMs },
      clipboard: { pollCount, pollErrors, maxPollMs, captures, lastFormats },
      lastPanelBeat: lastPanelBeat ? iso(lastPanelBeat) : null,
      anomalies: session.anomalies,
      settings,
    });
    body += block('DISPLAYS', displayState());
    body += block('CRASH DUMPS', crashDumpList());
    if (previous) body += block('PREVIOUS SESSION (ended unexpectedly)', previous);
    body += block(`LOG (last ${REPORT_LOG_LINES} lines)`, logTail(REPORT_LOG_LINES).join('\n'));

    fs.writeFileSync(file, body);

    // Node's own report adds native stacks, handles and heap details.
    let nodeFile = null;
    try {
      if (process.report && typeof process.report.writeReport === 'function') {
        nodeFile = path.join(LOG_DIR, `report-${stamp()}-node.json`);
        process.report.writeReport(nodeFile);
      }
    } catch (e) { log('WARN', 'node report could not be written', { err: e }); }

    log('INFO', 'diagnostic report saved', { reason, file, nodeFile });
    return file;
  } catch (e) {
    log('ERROR', 'could not save the diagnostic report', { reason, err: e });
    return null;
  }
}

// ---------- After an unexpected end: ask Windows what it saw ----------
// Only runs when the previous session did not quit normally.
function queryWindowsEventLog(fromMs, toMs, done) {
  const script = `
$ErrorActionPreference='SilentlyContinue'
$t0=[datetime]::Parse('${iso(fromMs)}').ToLocalTime()
$t1=[datetime]::Parse('${iso(toMs)}').ToLocalTime()
Get-WinEvent -FilterHashtable @{LogName='Application','System'; StartTime=$t0; EndTime=$t1} |
  Where-Object { $_.LevelDisplayName -eq 'Error' -or $_.LevelDisplayName -eq 'Critical' } |
  Select-Object -First 40 |
  ForEach-Object { "{0} [{1}] {2} ({3}): {4}" -f $_.TimeCreated.ToString('s'), $_.LevelDisplayName, $_.ProviderName, $_.Id, (($_.Message -split "\`r?\`n")[0]) }
Get-Process explorer | Select-Object -First 1 | ForEach-Object { "explorer.exe started at " + $_.StartTime.ToString('s') }
`;
  try {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 20000, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) log('WARN', 'could not read the Windows event log', { err: String(err.message || err), stderr: String(stderr || '').slice(0, 300) });
        const lines = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 45);
        if (lines.length) log('INFO', 'Windows event log around the failure', { window: [iso(fromMs), iso(toMs)], lines });
        else log('INFO', 'the Windows event log had no errors around the failure', { window: [iso(fromMs), iso(toMs)] });
        done(lines);
      });
  } catch (e) {
    log('WARN', 'could not run the event log query', { err: e });
    done([]);
  }
}

// ---------- Report about the previous run ----------
const fmtDate = (ms) => new Date(ms).toLocaleString('es');
function fmtDuration(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} h ${m % 60} min` : `${Math.round(h / 24)} días`;
}

function showPreviousRunReport(prev, reportFile) {
  const info = prev.lastInfo || {};
  const silent = Date.now() - prev.lastBeat;
  const detail = [
    `Sesión anterior (versión ${prev.version}, PID ${prev.pid}).`,
    `Empezó: ${fmtDate(prev.startedAt)}`,
    `Última señal de vida: ${fmtDate(prev.lastBeat)} — estuvo funcionando ${fmtDuration(prev.lastBeat - prev.startedAt)}.`,
    `Desde esa señal hasta ahora pasaron ${fmtDuration(silent)}.`,
    info.rssMB !== undefined
      ? `En ese momento usaba ${info.rssMB} MB (máximo ${info.rssPeakMB ?? '?'} MB), con ${info.items} elementos en el historial.`
      : '',
    (prev.anomalies && prev.anomalies.length)
      ? `\nFallos que la app alcanzó a anotar:\n` + prev.anomalies.map((a) => `  • ${a.at} — ${a.kind}: ${a.message}`).join('\n')
      : '\nLa app no alcanzó a anotar ningún fallo, así que murió de golpe o la cerraron desde fuera.',
    '',
    'Se guardó un informe con todos los datos. Envíalo para analizarlo:',
    `  ${reportFile || LOG_DIR}`,
  ].filter((l) => l !== '').join('\n');

  dialog.showMessageBox({
    type: 'warning',
    title: 'Clipboard Pro',
    message: 'La vez anterior se cerró de forma inesperada',
    detail,
    buttons: ['Abrir la carpeta del informe', 'Cerrar'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  }).then((r) => { if (r.response === 0) shell.openPath(LOG_DIR); }).catch(() => {});
}

// ---------- Lifecycle ----------
app.on('second-instance', () => {
  log('INFO', 'the user tried to launch the app again', windowState());
  inspect('second launch').finally(() => {
    if (seenAnomalies.size === 0) {
      // The user cannot see the bubble right now: record exactly what the window
      // looks like at this moment, then do what they asked.
      diagnoseWindow('user launched the app again', 'WARN').finally(toggleFromOutside);
      return;
    }
    // The app is running but broken: this is the moment the user notices, so hand them the evidence.
    saveReport('user launched the app again while it was broken').then((file) => dialog.showMessageBox({
      type: 'warning',
      title: 'Clipboard Pro',
      message: 'La app sigue en ejecución, pero algo falló',
      detail: [
        'Fallos detectados en esta sesión:',
        ...[...seenAnomalies.keys()].map((k) => `  • ${k}`),
        '',
        'Se guardó un informe con los detalles. Envíalo para analizarlo:',
        `  ${file || LOG_DIR}`,
        '',
        'Puedes cerrar la app desde aquí y volver a abrirla.',
      ].join('\n'),
      buttons: ['Abrir la carpeta del informe', 'Cerrar la app', 'Cancelar'],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    })).then((r) => {
      if (r && r.response === 0) shell.openPath(LOG_DIR);
      else if (r && r.response === 1) quitApp('user, from the failure dialog');
    }).catch(() => {});
  });
});

app.on('child-process-gone', (_e, d) => {
  if (d.reason === 'clean-exit') { log('INFO', 'helper process ended normally', d); return; }
  anomaly(`helper-gone-${d.type}`, `murió un proceso auxiliar (${d.type}: ${d.reason})`, d);
});

app.on('gpu-process-crashed', (_e, killed) => anomaly('gpu-crashed', 'el proceso de gráficos se cayó', { killed }));
app.on('render-process-gone', (_e, _wc, d) => log('ERROR', 'a renderer went away', d));

let sleeping = false;

app.whenReady().then(() => {
  rotateLogIfBig();
  rssStartMB = mb(process.memoryUsage().rss);

  // --- what happened last time? ---
  const prev = readJSON(SESSION_FILE, null);
  const previousEndedBadly = !!prev && prev.clean === false && !prev.sessionEnd;

  log('INFO', '=== startup ===', systemInfo());
  log('INFO', 'displays at startup', { displays: displayState(), savedAnchor: (readJSON(SETTINGS_FILE, {}) || {}).anchor });
  const dumps = crashDumpList();
  if (dumps.total) log('INFO', 'native crash dumps found', dumps);

  if (previousEndedBadly) {
    log('ERROR', 'THE PREVIOUS RUN ENDED UNEXPECTEDLY', {
      startedAt: iso(prev.startedAt), lastBeat: iso(prev.lastBeat),
      silentForMin: Math.round((Date.now() - prev.lastBeat) / 60000),
      lastInfo: prev.lastInfo, anomalies: prev.anomalies, version: prev.version, pid: prev.pid,
    });
  } else if (prev && prev.sessionEnd && !prev.clean) {
    log('INFO', 'the previous run ended because Windows shut down or logged off');
  }

  const saved = readJSON(SETTINGS_FILE, {}) || {};
  delete saved.maxItems; // older versions saved a limit here; the limit is now fixed in code
  settings = { ...DEFAULT_SETTINGS, ...saved };
  if (settings.anchor) settings.anchor = clampAnchor(settings.anchor);
  session.clean = false;
  writeSession();

  // Don't re-capture whatever is already on the clipboard at launch
  try {
    const img = clipboard.readImage();
    if (!img.isEmpty()) lastKey = imageKey(img);
    else { const t = clipboard.readText(); if (t) lastKey = 'txt:' + sha(t); }
  } catch (e) {
    log('WARN', 'could not read the clipboard at startup', { err: e });
  }

  createWindow();
  buildTray();
  registerHotkey();
  applyStartup();
  setInterval(pollClipboard, POLL_MS);
  setInterval(() => keepOnTop('timer'), ON_TOP_MS);

  // Ask Windows what it saw, then save the report and tell the user.
  if (previousEndedBadly) {
    const from = prev.lastBeat - 10 * 60 * 1000;
    const to = Date.now();
    queryWindowsEventLog(from, to, (eventLines) => {
      saveReport('the previous run ended unexpectedly', {
        session: prev,
        silentForMinutes: Math.round((Date.now() - prev.lastBeat) / 60000),
        windowsEventLog: eventLines,
      }).then((file) => showPreviousRunReport(prev, file));
    });
  }

  // --- watchdog: looks, writes down, does not repair ---
  let lastTick = Date.now();
  let ticks = 0;
  setInterval(() => {
    const now = Date.now();
    const lateBy = now - lastTick - WATCHDOG_MS;
    lastTick = now;
    ticks++;
    if (lateBy > 15000 && !sleeping) {
      log('WARN', 'the app was frozen (the watchdog ran late)', { seconds: Math.round(lateBy / 1000) });
    }
    checkRam();
    const memory = memorySnapshot();
    session.lastBeat = now;
    session.lastInfo = {
      rssMB: memory.rssMB, rssPeakMB: memory.rssPeakMB, items: history.length,
      maxPollMs, pollErrors, lastPanelBeat: lastPanelBeat ? iso(lastPanelBeat) : null,
    };
    writeSession();
    if (ticks % STATUS_EVERY === 0) {
      rotateLogIfBig();
      log('INFO', 'status', {
        upHours: Number(((now - session.startedAt) / 3600000).toFixed(1)),
        ...historyStats(), ...memory,
        clipboard: { polls: pollCount, errors: pollErrors, maxPollMs, captures, everyMs: pollEveryMs },
        window: windowState(),
        onDisplay: windowDisplay(),
        panelBeatAgoSec: lastPanelBeat ? Math.round((now - lastPanelBeat) / 1000) : null,
      });
      maxPollMs = 0;
    }
    inspect('watchdog');
  }, WATCHDOG_MS);

  // --- things that commonly upset a transparent always-on-top window ---
  const later = (reason, ms = 3000) => setTimeout(() => inspect(reason), ms);
  powerMonitor.on('suspend', () => { sleeping = true; log('INFO', 'PC going to sleep'); });
  powerMonitor.on('resume', () => {
    sleeping = false;
    log('INFO', 'PC woke up', { memory: memorySnapshot(), window: windowState() });
    keepOnTop('wake from sleep', true);
    later('wake from sleep', 5000);
  });
  powerMonitor.on('lock-screen', () => log('INFO', 'screen locked'));
  powerMonitor.on('unlock-screen', () => {
    log('INFO', 'screen unlocked');
    keepOnTop('unlock', true);
    later('unlock');
  });
  powerMonitor.on('shutdown', () => { session.sessionEnd = true; writeSession(); log('INFO', 'Windows is shutting down'); });

  const onScreenChange = (what) => {
    log('INFO', `screen change: ${what}`, { displays: displayState(), window: windowState() });
    settings.anchor = clampAnchor(anchor());
    applyBounds();
    keepOnTop(what, true);
    later(what);
  };
  screen.on('display-metrics-changed', () => onScreenChange('metrics changed'));
  screen.on('display-removed', () => onScreenChange('display removed'));
  screen.on('display-added', () => onScreenChange('display added'));
});

// ---------- IPC ----------
const findItem = (id) => history.find((i) => i.id === id);

ipcMain.handle('copy-item', (_e, id) => { const it = findItem(id); if (it) copyItem(it); });
ipcMain.handle('toggle-pin', (_e, id) => {
  const it = findItem(id);
  if (it) { it.pinned = !it.pinned; trimHistory(); pushHistory(); }
});
ipcMain.handle('remove-item', (_e, id) => {
  history = history.filter((i) => i.id !== id);
  pushHistory();
});
ipcMain.handle('quit-app', () => quitApp('panel button'));
ipcMain.handle('expand', () => { expanded = true; return applyBounds(); });
ipcMain.handle('collapse', () => {
  expanded = false;
  if (win && !win.isDestroyed()) win.setFocusable(false);
  applyBounds();
});
ipcMain.on('drag-start', dragStart);
ipcMain.handle('drag-end', dragEnd);
// The window is only focusable while you type in the search box
ipcMain.handle('request-focus', (_e, want) => {
  if (!win || win.isDestroyed()) return;
  win.setFocusable(!!want);
  if (want) win.focus();
});
// --- diagnostics coming from the panel ---
ipcMain.on('panel-beat', (_e, info) => {
  lastPanelBeat = Date.now();
  if (info && info.renderErrors) log('WARN', 'the panel reports render errors', info);
});
ipcMain.on('panel-error', (_e, info) => {
  log('ERROR', 'error inside the panel', info);
  if (info && info.fatal) anomaly('panel-render-error', 'el panel falló al dibujar la lista', info);
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  saveSettings();
  session.clean = true;
  session.lastBeat = Date.now();
  writeSession();
  log('INFO', '=== shutting down normally ===', { upHours: Number(((Date.now() - session.startedAt) / 3600000).toFixed(1)), ...historyStats() });
});
app.on('before-quit', () => { quitting = true; });
app.on('quit', (_e, code) => log('INFO', 'app quit', { code }));
app.on('window-all-closed', (e) => e.preventDefault());
