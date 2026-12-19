const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, cb) {
  const fn = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, fn);
  return () => ipcRenderer.removeListener(channel, fn);
}

contextBridge.exposeInMainWorld('gsmSync', {
  getState: () => ipcRenderer.invoke('sync:getState'),
  setLocale: (locale) => ipcRenderer.invoke('sync:setLocale', locale),
  pickDir: () => ipcRenderer.invoke('sync:pickDir'),
  openDir: (dir) => ipcRenderer.invoke('sync:openDir', dir),
  saveProfile: (payload) => ipcRenderer.invoke('sync:saveProfile', payload),
  deleteProfile: (id) => ipcRenderer.invoke('sync:deleteProfile', id),
  checkDiff: (payload) => ipcRenderer.invoke('sync:checkDiff', payload),
  runSync: (payload) => ipcRenderer.invoke('sync:runSync', payload),
  onProgress: (cb) => subscribe('sync:progress', cb),
});
