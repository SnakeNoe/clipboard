# Clipboard Pro

A clipboard history for Windows (like Win+V) that lives on your desktop as a small floating bubble.
Built with Electron and Node.js.

## Features
- Keeps the **30 most recent** items you copy (text and images). Duplicates are never added twice.
- The history lives **in memory only**: it disappears when you quit the app or turn off the PC.
- Hard memory ceilings, for PCs with little RAM: see *Memory limits* below.
- Ignores copies that password managers mark as private (`ExcludeClipboardContentFromMonitorProcessing`,
  `Clipboard Viewer Ignore`): always, text or image.
- Windows' own `CanIncludeInClipboardHistory = 0` ("do not record") is treated as weaker, because
  Snipping Tool stamps it on **every** screenshot. An image carrying only that mark is kept; text
  carrying it never is. To obey the mark for images too, set `"keepMarkedImages": false` in
  `%APPDATA%\Clipboard Pro\settings.json` and restart the app.
- Pin items to keep them on top; pinned items are never removed automatically and don't count toward the 30.
- Search, one-click copy, drag the bubble anywhere; the position is remembered.
- Global hotkey **Ctrl+Shift+V**, tray icon menu, optional start with Windows.

## Usage
- **Hover the bubble** to open the panel; move the mouse away and it collapses back.
- **Click an item** to copy it. It keeps its place in the list.
- **Hover an item** to reveal ☆ (pin) and ✕ (remove).
- **Drag** the bubble, or the panel header, to move it.
- Panel header: the **pin button** keeps the panel open, the **power button** quits the app.
- **Left-click the tray icon** to open or close the panel. Its menu (right-click) holds only
  reset position, start with Windows, clear history and quit.
- The bubble reclaims the top of the z-order every 10 s, and after waking, unlocking or a display
  change. Windows silently demotes always-on-top windows (a full-screen app is enough), which used
  to leave the bubble stuck behind other windows looking like it had closed.

## Run from source
Requires [Node.js LTS](https://nodejs.org).

```
npm install
npm start
```

## Build the installer
Double-click `build.bat`, or run:

```
npm install
npm run dist
```

The installer is created in `dist/` as `Clipboard Pro Setup <version>.exe`.
The installer is **not** committed to git (see `.gitignore`); rebuild it whenever you need it.

**If the build fails with `Cannot create symbolic link ... winCodeSign ... libssl.dylib`:**
electron-builder unpacks its signing tools, and that archive contains macOS symlinks, which Windows
only lets privileged accounts create. Those same tools are what write `assets/icon.ico` into the
`.exe`, so the build stops instead of producing an app with Electron's default icon. Either turn on
**Settings → System → For developers → Developer Mode**, or run `build.bat` **as administrator**.
It only has to succeed once — the tools stay in `%LOCALAPPDATA%\electron-builder\Cache`. If it keeps
failing after that, delete that `winCodeSign` cache folder (a half-extracted copy is never retried
cleanly) and build again.

## Releasing a new version
1. Change `version` in `package.json`.
2. Commit, then tag it: `git tag v1.0.1` and `git push --tags`.
3. Run `build.bat` and run the new installer. It replaces the installed version, as long as
   `appId` in `package.json` stays the same (changing it makes Windows treat it as a different app).

## Data on disk
Only the settings (bubble position, start with Windows, hotkey) are saved, in
`%APPDATA%\Clipboard Pro\settings.json`. They are written atomically, so a crash can't corrupt them.
The clipboard history is never written to disk.

## Memory limits (since 1.0.3)
The history is in RAM, so it is capped on purpose. Nothing here is written to disk.

| Limit | Normal | While Windows has < 300 MB free |
|---|---|---|
| One text | 2 MB (~1M characters) | 256 KB |
| One image | 12 MB (PNG) | 256 KB |
| Whole history | 48 MB | 12 MB |
| Items | 30 unpinned | 30 unpinned |

- A copy over the per-item limit is **not stored**. A placeholder row appears instead, saying how big it was
  and what the limit is, so nothing disappears silently. It cannot be copied back from the panel; the copy is
  still in the Windows clipboard until you copy something else.
- When the history goes over its total budget, the oldest unpinned items are dropped. Pinned items are never
  dropped; if they alone exceed the budget, the log says so.
- Low-memory mode switches on below 300 MB free and off above 500 MB, and is logged both ways.
- A huge text on the clipboard used to be read **and hashed in full twice per second** (a 14-million-character
  copy meant ~56 MB/s of work). Now: above 512K characters the change check uses the length plus a hash of the
  ends, and the watcher polls every 2 s instead of every 0.5 s. The trade-off is that right after a huge copy,
  the next copy can take up to 2 s to appear.
- Only a 4000-character preview of each text is sent to the panel. The full text stays in the main process, so
  it is not duplicated in the panel's memory; clicking an item still copies the whole thing.

## Diagnostics (since 1.0.2)
The app does not try to repair itself: when something breaks it leaves a trail and stays broken,
so the cause can be found instead of hidden.

Everything lives in `%APPDATA%\Clipboard Pro\logs\`. Reports are written on their own, when something
goes wrong; since 1.3.0 the tray menu no longer has entries for them.

- **`clipboard-pro.log`** — rotated at 4 MB, one `.old` copy kept. It records startup (versions, RAM, GPU
  status), normal quit, every way the window or a helper process can die, errors thrown inside the panel,
  sleep/wake, screen lock, monitor and resolution changes, slow or failing clipboard reads, captures
  (kind and size only), and a status line every 5 minutes with memory per process, memory growth since
  startup, peak memory and history size. Clipboard contents are never written.
- **`report-<date>.txt`** — system info, current state, displays, crash dumps, the previous session and the
  last 400 log lines. Written when the previous run ended badly, and when the app
  is relaunched while broken. A `report-<date>-node.json` next to it adds native stacks and handle counts.
- **Native crash dumps** (`.dmp`) are collected locally by Electron's crash reporter and never uploaded.
- **Unexpected exit report:** a "still alive" signal is written to `session.json` every 30 s. If the previous
  run did not end with a normal quit (and Windows wasn't shutting down), the next start queries the Windows
  event log around that time, saves a report and shows what happened: when it started, the last sign of life,
  memory at that moment, and whatever failures the app managed to record.
- **Watchdog:** every 30 s, and after wake, unlock, a screen change or a second launch, the app checks that the
  window exists, the panel answers, its code is still beating, and the window is visible and on screen.
  Each problem is logged once as `ANOMALY <kind>` with full context and announced with a tray notification.
- **Relaunching while broken:** launching the app again when an anomaly was detected saves a report and offers
  to quit the app, instead of silently doing nothing (which is what happened before 1.0.2).
- **"I can't see the bubble" (since 1.0.3):** a window can exist, be reported as visible, sit on a real screen
  and still paint nothing at all. So the app can now capture its own window pixels (`capturePage`) and count how
  many are actually painted, ask the panel what it thinks its own state is (body classes, bubble opacity and
  rectangle), and record which display the window is on and at what scale. A window that paints nothing is
  reported as `ANOMALY window-blank`. This runs whenever the app is launched again, and whenever the
  window reports itself invisible.
- **Display layout** is logged at startup, together with the saved bubble position, and whenever the bubble moves.
- **The panel watches its own invisible state:** the `busy` class that hides the bubble while the panel opens
  used to be able to stay behind if that sequence was interrupted, leaving the window present and visible but
  with nothing drawn and no mouse response. The panel now notices that within 3 s, reports it to the log, and
  clears it.

### What to look for in the log
`ANOMALY` marks a detected failure. `FATAL` and `ERROR` mark everything else worth reading.
`rssGrowthMB` rising over days points at a memory leak; `helper-gone-GPU` points at the graphics process;
`panel-js-stuck` means the panel's own code stopped while the window stayed alive; no anomaly at all before an
unexpected end means the process was killed from outside or died instantly.
`window-blank` with `"paintedPixels":0` means the window is there but draws nothing — look at the `panel` section
of the same line for the bubble's opacity and the body classes. `LOW MEMORY` and `too big to keep` lines show the
memory ceilings doing their job rather than a fault.

## Project structure
```
main.js             Electron main process: clipboard watcher, history, window, tray, settings
preload.js          Bridge between the main process and the panel
renderer/           Panel UI (index.html, renderer.js, styles.css)
assets/             Icons (icon.ico is embedded in the .exe, so Windows shows it)
build/installer.nsh Extra installer steps: clears the old desktop shortcut and the autostart entry
build.bat           Installs dependencies and builds the installer
```

## Privacy note
Password-manager detection relies on the clipboard flags those apps set
(`ExcludeClipboardContentFromMonitorProcessing`, `CanIncludeInClipboardHistory`, ...).
An app that doesn't set them can't be detected, so anything it copies will appear in the history (in memory only).
