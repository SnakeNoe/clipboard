const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  onHistory: (cb) => ipcRenderer.on('history', (_e, data) => cb(data)),
  onToggle: (cb) => ipcRenderer.on('toggle', () => cb()),
  onOrigin: (cb) => ipcRenderer.on('origin', (_e, o) => cb(o)),
  copyItem: (id) => ipcRenderer.invoke('copy-item', id),
  togglePin: (id) => ipcRenderer.invoke('toggle-pin', id),
  removeItem: (id) => ipcRenderer.invoke('remove-item', id),
  quitApp: () => ipcRenderer.invoke('quit-app'),
  expand: () => ipcRenderer.invoke('expand'),
  collapse: () => ipcRenderer.invoke('collapse'),
  dragStart: () => ipcRenderer.send('drag-start'),
  dragEnd: () => ipcRenderer.invoke('drag-end'),
  requestFocus: (want) => ipcRenderer.invoke('request-focus', want),
  // Diagnostics: the panel tells the main process it is alive and reports its own errors.
  beat: (info) => ipcRenderer.send('panel-beat', info),
  reportError: (info) => ipcRenderer.send('panel-error', info),
});
