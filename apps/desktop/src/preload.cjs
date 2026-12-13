const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('gsm', {
  // Queries
  getInitialState: () => ipcRenderer.invoke('gsm:getInitialState'),
  getConsoleHistory: (profileId) => ipcRenderer.invoke('gsm:getConsoleHistory', profileId),
  listBackups: (profileId) => ipcRenderer.invoke('gsm:listBackups', profileId),
  getPlayerLists: (profileId) => ipcRenderer.invoke('gsm:getPlayerLists', profileId),
  getDefaultQuickCommands: (adapter) => ipcRenderer.invoke('gsm:getDefaultQuickCommands', adapter),
  getGlobalSettings: () => ipcRenderer.invoke('gsm:getGlobalSettings'),
  getLoginItemSetting: () => ipcRenderer.invoke('gsm:getLoginItemSetting'),

  // Server actions
  startServer: (profileId) => ipcRenderer.invoke('gsm:startServer', profileId),
  stopServer: (profileId, options) => ipcRenderer.invoke('gsm:stopServer', profileId, options),
  restartServer: (profileId, options) => ipcRenderer.invoke('gsm:restartServer', profileId, options),
  saveWorld: (profileId) => ipcRenderer.invoke('gsm:saveWorld', profileId),
  sendCommand: (profileId, command) => ipcRenderer.invoke('gsm:sendCommand', profileId, command),
  runQuickCommand: (profileId, lines) => ipcRenderer.invoke('gsm:runQuickCommand', profileId, lines),
  broadcast: (profileId, message) => ipcRenderer.invoke('gsm:broadcast', profileId, message),
  runPlayerAction: (profileId, action, playerName, reason) =>
    ipcRenderer.invoke('gsm:runPlayerAction', profileId, action, playerName, reason),
  createBackup: (profileId) => ipcRenderer.invoke('gsm:createBackup', profileId),
  deleteBackup: (profileId, fileName) => ipcRenderer.invoke('gsm:deleteBackup', profileId, fileName),
  openFolder: (targetPath) => ipcRenderer.invoke('gsm:openFolder', targetPath),
  openExternalUrl: (url) => ipcRenderer.invoke('gsm:openExternalUrl', url),

  // Config & Discord actions
  upsertProfile: (profile) => ipcRenderer.invoke('gsm:upsertProfile', profile),
  deleteProfile: (profileId) => ipcRenderer.invoke('gsm:deleteProfile', profileId),
  testDiscordChannelSync: (profileId) => ipcRenderer.invoke('gsm:testDiscordChannelSync', profileId),
  updateGlobalSettings: (settings) => ipcRenderer.invoke('gsm:updateGlobalSettings', settings),
  setLoginItemSetting: (enabled) => ipcRenderer.invoke('gsm:setLoginItemSetting', enabled),

  // Live event subscriptions
  onSnapshotUpdated: (cb) => subscribe('gsm:snapshotUpdated', cb),
  onConsoleLog: (cb) => subscribe('gsm:consoleLog', cb),
  onStateChanged: (cb) => subscribe('gsm:stateChanged', cb),
  onBackupCompleted: (cb) => subscribe('gsm:backupCompleted', cb),
  onServerCrashed: (cb) => subscribe('gsm:serverCrashed', cb),
  onServiceStatus: (cb) => subscribe('gsm:serviceStatus', cb),
});
