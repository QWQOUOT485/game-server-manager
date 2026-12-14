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
  setSecurityLock: (enabled) => ipcRenderer.invoke('agent:setSecurityLock', enabled),
  setTlsEnabled: (enabled) => ipcRenderer.invoke('agent:setTlsEnabled', enabled),
  copyTlsFingerprint: () => ipcRenderer.invoke('agent:copyTlsFingerprint'),
  setLocale: (locale) => ipcRenderer.invoke('agent:setLocale', locale),
  startServer: (id) => ipcRenderer.invoke('agent:startServer', id),
  stopServer: (id) => ipcRenderer.invoke('agent:stopServer', id),
  restartServer: (id) => ipcRenderer.invoke('agent:restartServer', id),
  saveWorld: (id) => ipcRenderer.invoke('agent:saveWorld', id),
  pickFolder: () => ipcRenderer.invoke('agent:pickFolder'),
  pickFile: () => ipcRenderer.invoke('agent:pickFile'),
  upsertProfile: (profile) => ipcRenderer.invoke('agent:upsertProfile', profile),
  deleteProfile: (id) => ipcRenderer.invoke('agent:deleteProfile', id),
  updateDiscordSettings: (payload) => ipcRenderer.invoke('agent:updateDiscordSettings', payload),
  getUpdateState: () => ipcRenderer.invoke('agent:getUpdateState'),
  checkUpdate: () => ipcRenderer.invoke('agent:checkUpdate'),
  skipUpdate: (version) => ipcRenderer.invoke('agent:skipUpdate', version),
  installUpdate: () => ipcRenderer.invoke('agent:installUpdate'),
  openExternalUrl: (url) => ipcRenderer.invoke('agent:openExternalUrl', url),
  openUpdateLog: () => ipcRenderer.invoke('agent:openUpdateLog'),
  openAppLogsFolder: () => ipcRenderer.invoke('agent:openAppLogsFolder'),
  clearAppLogs: () => ipcRenderer.invoke('agent:clearAppLogs'),
  onStateUpdated: (cb) => subscribe('agent:stateUpdated', cb),
  onUpdateAvailable: (cb) => subscribe('agent:updateAvailable', cb),
  onUpdateProgress: (cb) => subscribe('agent:updateProgress', cb),
});
