# Clipboard Pro

A clipboard history for Windows (like Win+V) that lives on your desktop as a small floating bubble.
Built with Electron and Node.js.

## Features
- Keeps the **30 most recent** items you copy (text and images). Duplicates are never added twice.
- The history lives **in memory only**: it disappears when you quit the app or turn off the PC.
- Ignores copies that password managers (and Windows) mark as private.
- Pin items to keep them on top; pinned items are never removed automatically and don't count toward the 30.
- Search, one-click copy, drag the bubble anywhere; the position is remembered.
- Global hotkey **Ctrl+Shift+V**, tray icon menu, optional start with Windows.

## Usage
- **Hover the bubble** to open the panel; move the mouse away and it collapses back.
- **Click an item** to copy it. It keeps its place in the list.
- **Hover an item** to reveal ☆ (pin) and ✕ (remove).
- **Drag** the bubble, or the panel header, to move it.
- Panel header: the **pin button** keeps the panel open, the **power button** quits the app.
- Tray icon menu: open/close, reset position, start with Windows, clear history, quit.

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

## Releasing a new version
1. Change `version` in `package.json`.
2. Commit, then tag it: `git tag v1.0.1` and `git push --tags`.
3. Run `build.bat` and run the new installer. It replaces the installed version, as long as
   `appId` in `package.json` stays the same.

## Data on disk
Only the settings (bubble position, start with Windows, hotkey) are saved, in
`%APPDATA%\Clipboard Pro\settings.json`. They are written atomically, so a crash can't corrupt them.
The clipboard history is never written to disk.

## Project structure
```
main.js             Electron main process: clipboard watcher, history, window, tray, settings
preload.js          Bridge between the main process and the panel
renderer/           Panel UI (index.html, renderer.js, styles.css)
assets/             Icons
build.bat           Installs dependencies and builds the installer
```

## Privacy note
Password-manager detection relies on the clipboard flags those apps set
(`ExcludeClipboardContentFromMonitorProcessing`, `CanIncludeInClipboardHistory`, ...).
An app that doesn't set them can't be detected, so anything it copies will appear in the history (in memory only).
