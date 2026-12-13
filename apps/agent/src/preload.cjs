const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, cb) {
  const fn = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, fn);
  return () => ipcRenderer.removeListener(channel, fn);
}

contextBridge.exposeInMainWorld('gsmAgent', {
  getState: () => ipcRenderer.invoke('agent:getState'),
  copyKey: () => ipcRenderer.invoke('agent:copyKey'),
  regenerateKey: () => ipcRenderer.invoke('agent:regenerateKey'),
  setOpenAtLogin: (enabled) => ipcRenderer.invoke('agent:setOpenAtLogin', enabled),
  startServer: (id) => ipcRenderer.invoke('agent:startServer', id),
  stopServer: (id) => ipcRenderer.invoke('agent:stopServer', id),
  restartServer: (id) => ipcRenderer.invoke('agent:restartServer', id),
  saveWorld: (id) => ipcRenderer.invoke('agent:saveWorld', id),
  pickFolder: () => ipcRenderer.invoke('agent:pickFolder'),
  pickFile: () => ipcRenderer.invoke('agent:pickFile'),
  upsertProfile: (profile) => ipcRenderer.invoke('agent:upsertProfile', profile),
  deleteProfile: (id) => ipcRenderer.invoke('agent:deleteProfile', id),
  checkUpdate: () => ipcRenderer.invoke('agent:checkUpdate'),
  installUpdate: () => ipcRenderer.invoke('agent:installUpdate'),
  onStateUpdated: (cb) => subscribe('agent:stateUpdated', cb),
  onUpdateProgress: (cb) => subscribe('agent:updateProgress', cb),
});
