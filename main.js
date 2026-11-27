const {
  app, BrowserWindow, Tray, Menu, ipcMain, clipboard, globalShortcut,
  nativeImage, screen,
} = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

// ---------- Single instance ----------
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

// ---------- Layout constants (must match renderer/styles.css) ----------
const BUBBLE = 44;   // bubble diameter
const MARGIN = 10;   // transparent margin around content (room for shadows)
const PANEL_W = 440;
const PANEL_H = 290;
const POLL_MS = 500;

// ---------- History limits ----------
const MAX_ITEMS = 30;        // max unpinned items kept in memory
const THUMB_MAX_W = 520;     // preview size sent to the panel (full image stays in memory)
const THUMB_MAX_H = 440;

// ---------- Paths & persistent state ----------
// Only the settings are stored on disk. The clipboard history lives in RAM
// and is gone when the app closes or the PC is turned off.
const DATA_DIR = app.getPath('userData');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

// Remove history files left behind by older versions (they stored it on disk).
try { fs.rmSync(path.join(DATA_DIR, 'history.json'), { force: true }); } catch {}
try { fs.rmSync(path.join(DATA_DIR, 'images'), { recursive: true, force: true }); } catch {}

const DEFAULT_SETTINGS = {
  hotkey: 'CommandOrControl+Shift+V',
  startWithWindows: true,
  anchor: null, // bottom-right corner of the bubble, in screen coordinates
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
function writeJSONAtomic(file, data) {
  const tmp = file + '.tmp';
  try {
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, JSON.stringify(data));
      fs.fsyncSync(fd);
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

// ---------- History ----------
function trimHistory() {
  const unpinned = history.filter((i) => !i.pinned);
  if (unpinned.length <= MAX_ITEMS) return;
  const drop = new Set(unpinned.slice(MAX_ITEMS).map((i) => i.id));
  history = history.filter((i) => !drop.has(i.id));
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

function serializeItem(i) {
  const out = { id: i.id, type: i.type, pinned: !!i.pinned, ts: i.ts };
  if (i.type === 'text') out.text = i.text.length > 20000 ? i.text.slice(0, 20000) + '…' : i.text;
  else { out.url = i.thumb; out.size = i.size; out.name = 'Image'; }
  return out;
}

function pushHistory() {
  if (!win || win.isDestroyed()) return;
  const ordered = [...history.filter((i) => i.pinned), ...history.filter((i) => !i.pinned)];
  win.webContents.send('history', ordered.map(serializeItem));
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
const ZERO_MEANS_EXCLUDE = [
  'CanIncludeInClipboardHistory',  // Windows clipboard history flag (DWORD 0 = do not record)
  'CanUploadToCloudClipboard',     // Windows cloud clipboard flag (DWORD 0 = private)
];

function clipboardIsSensitive() {
  for (const f of EXCLUDE_FORMATS) {
    try {
      if (clipboard.has(f)) return true;
      if (clipboard.readBuffer(f).length > 0) return true;
    } catch {}
  }
  for (const f of ZERO_MEANS_EXCLUDE) {
    try {
      const buf = clipboard.readBuffer(f);
      if (buf.length >= 4 && buf.readUInt32LE(0) === 0) return true;
    } catch {}
  }
  return false;
}

function pollClipboard() {
  try {
    const formats = clipboard.availableFormats();
    let key = null;
    let img = null;
    let text = null;

    if (formats.some((f) => f.startsWith('image/'))) {
      img = clipboard.readImage();
      if (img.isEmpty()) img = null; else key = imageKey(img);
    }
    if (!img) {
      text = clipboard.readText();
      if (!text || !text.trim()) return;
      key = 'txt:' + sha(text);
    }
    if (key === lastKey) return;
    lastKey = key;
    if (Date.now() < suppressUntil) return; // we wrote this ourselves
    if (clipboardIsSensitive()) return;     // marked as private by a password manager

    if (img) {
      const png = img.toPNG();
      const hash = 'img:' + sha(png);
      addOrBump(hash, () => {
        const { width, height } = img.getSize();
        return {
          id: crypto.randomUUID(), type: 'image', png, thumb: makeThumb(img), hash,
          size: `${width}×${height}`, pinned: false, ts: Date.now(),
        };
      });
    } else {
      addOrBump(key, () => ({ id: crypto.randomUUID(), type: 'text', text, hash: key, pinned: false, ts: Date.now() }));
    }
  } catch (e) {
    console.error('clipboard poll error', e);
  }
}

// Copy a history item WITHOUT moving it in the list.
function copyItem(item) {
  suppressUntil = Date.now() + 1500;
  if (item.type === 'text') clipboard.writeText(item.text);
  else clipboard.writeImage(nativeImage.createFromBuffer(item.png));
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
  if (!win) return null;
  if (expanded) {
    const { bounds, origin } = expandedLayout();
    win.setBounds(bounds);
    return origin;
  }
  win.setBounds(collapsedBounds());
  return null;
}

// ---------- Window ----------
function createWindow() {
  win = new BrowserWindow({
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
  win.setAlwaysOnTop(true, 'screen-saver');
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => win.showInactive());
  win.webContents.on('did-finish-load', pushHistory);
  win.on('close', (e) => { if (!quitting) e.preventDefault(); });
}

// ---------- Dragging (main process follows the cursor = smooth and reliable) ----------
let drag = null;

function dragStart() {
  if (!win || drag) return;
  const start = screen.getCursorScreenPoint();
  const b = win.getBounds();
  const a = { ...anchor() };
  drag = { start, b, a, moved: false };
  drag.timer = setInterval(() => {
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
  }
  return { moved, origin: moved ? applyBounds() : null };
}

// ---------- Startup / hotkey / tray ----------
function applyStartup() {
  if (!app.isPackaged) return;
  app.setLoginItemSettings({ openAtLogin: !!settings.startWithWindows });
}

const toggleFromOutside = () => win && win.webContents.send('toggle');

function registerHotkey() {
  globalShortcut.unregisterAll();
  try { globalShortcut.register(settings.hotkey, toggleFromOutside); } catch (e) { console.error('hotkey error', e); }
}

function clearUnpinned() {
  history = history.filter((i) => i.pinned);
  pushHistory();
}

function quitApp() {
  quitting = true;
  app.quit();
}

function resetPosition() {
  settings.anchor = defaultAnchor();
  saveSettings();
  const origin = applyBounds();
  if (origin) win.webContents.send('origin', origin);
}

function buildTray() {
  tray = new Tray(nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray.png')));
  tray.setToolTip('Clipboard Pro');
  const menu = () => Menu.buildFromTemplate([
    { label: 'Open / close Clipboard', click: toggleFromOutside },
    { label: 'Reset position (above the clock)', click: resetPosition },
    { type: 'separator' },
    {
      label: 'Start with Windows', type: 'checkbox', checked: settings.startWithWindows,
      click: (m) => { settings.startWithWindows = m.checked; saveSettings(); applyStartup(); },
    },
    { label: 'Clear history (keeps pinned)', click: clearUnpinned },
    { type: 'separator' },
    { label: 'Quit', click: quitApp },
  ]);
  tray.setContextMenu(menu());
  tray.on('right-click', () => tray.setContextMenu(menu()));
  tray.on('click', toggleFromOutside);
}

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
ipcMain.handle('quit-app', () => quitApp());
ipcMain.handle('expand', () => { expanded = true; return applyBounds(); });
ipcMain.handle('collapse', () => {
  expanded = false;
  if (win) win.setFocusable(false);
  applyBounds();
});
ipcMain.on('drag-start', dragStart);
ipcMain.handle('drag-end', dragEnd);
// The window is only focusable while you type in the search box
ipcMain.handle('request-focus', (_e, want) => {
  if (!win) return;
  win.setFocusable(!!want);
  if (want) win.focus();
});

// ---------- Lifecycle ----------
app.on('second-instance', toggleFromOutside);

app.whenReady().then(() => {
  const saved = readJSON(SETTINGS_FILE, {}) || {};
  delete saved.maxItems; // older versions saved a limit here; the limit is now fixed in code
  settings = { ...DEFAULT_SETTINGS, ...saved };
  if (settings.anchor) settings.anchor = clampAnchor(settings.anchor);

  // Don't re-capture whatever is already on the clipboard at launch
  try {
    const img = clipboard.readImage();
    if (!img.isEmpty()) lastKey = imageKey(img);
    else { const t = clipboard.readText(); if (t) lastKey = 'txt:' + sha(t); }
  } catch {}

  createWindow();
  buildTray();
  registerHotkey();
  applyStartup();
  setInterval(pollClipboard, POLL_MS);

  // Keep the bubble on screen if monitors/resolution change
  const reclamp = () => { settings.anchor = clampAnchor(anchor()); applyBounds(); };
  screen.on('display-metrics-changed', reclamp);
  screen.on('display-removed', reclamp);
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  saveSettings();
});
app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', (e) => e.preventDefault());
