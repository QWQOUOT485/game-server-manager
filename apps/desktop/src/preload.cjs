const { contextBridge, ipcRenderer, webUtils } = require('electron');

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
  getLocale: () => ipcRenderer.invoke('gsm:getLocale'),
  setLocale: (locale) => ipcRenderer.invoke('gsm:setLocale', locale),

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
  openFolder: (target) => ipcRenderer.invoke('gsm:openFolder', target),
  openExternalUrl: (url) => ipcRenderer.invoke('gsm:openExternalUrl', url),

  // Config & Discord actions
  upsertProfile: (profile) => ipcRenderer.invoke('gsm:upsertProfile', profile),
  deleteProfile: (profileId, options) => ipcRenderer.invoke('gsm:deleteProfile', profileId, options),
  testDiscordChannelSync: (profileId) => ipcRenderer.invoke('gsm:testDiscordChannelSync', profileId),
  updateGlobalSettings: (settings) => ipcRenderer.invoke('gsm:updateGlobalSettings', settings),
  setLoginItemSetting: (enabled) => ipcRenderer.invoke('gsm:setLoginItemSetting', enabled),
  getDiscordBotProfile: (tokenOverride) => ipcRenderer.invoke('gsm:getDiscordBotProfile', tokenOverride),
  updateDiscordBotProfile: (update, tokenOverride) =>
    ipcRenderer.invoke('gsm:updateDiscordBotProfile', update, tokenOverride),
  pickImageDataUri: () => ipcRenderer.invoke('gsm:pickImageDataUri'),
  getPathForFile: (file) =>
    webUtils && typeof webUtils.getPathForFile === 'function'
      ? webUtils.getPathForFile(file)
      : file?.path || '',

  // Server files, mods & logs
  readServerProperties: (profileId) => ipcRenderer.invoke('gsm:readServerProperties', profileId),
  writeServerProperties: (profileId, updates) =>
    ipcRenderer.invoke('gsm:writeServerProperties', profileId, updates),
  listMods: (profileId) => ipcRenderer.invoke('gsm:listMods', profileId),
  toggleMod: (profileId, fileName, enable) =>
    ipcRenderer.invoke('gsm:toggleMod', profileId, fileName, enable),
  importMods: (profileId, sourcePaths) => ipcRenderer.invoke('gsm:importMods', profileId, sourcePaths),
  pickModFiles: (profileId) => ipcRenderer.invoke('gsm:pickModFiles', profileId),
  deleteMod: (profileId, fileName) => ipcRenderer.invoke('gsm:deleteMod', profileId, fileName),
  setModDistributionTag: (profileId, fileName, tag) =>
    ipcRenderer.invoke('gsm:setModDistributionTag', profileId, fileName, tag),
  getModSyncInfo: (profileId) => ipcRenderer.invoke('gsm:getModSyncInfo', profileId),
  updateModSyncConfig: (profileId, patch) =>
    ipcRenderer.invoke('gsm:updateModSyncConfig', profileId, patch),
  announceModUpdate: (profileId, note) =>
    ipcRenderer.invoke('gsm:announceModUpdate', profileId, note),
  listLogFiles: (profileId) => ipcRenderer.invoke('gsm:listLogFiles', profileId),
  readLogFile: (profileId, filePath, opts) =>
    ipcRenderer.invoke('gsm:readLogFile', profileId, filePath, opts),
  downloadLogFile: (profileId, filePath, mode) =>
    ipcRenderer.invoke('gsm:downloadLogFile', profileId, filePath, mode),
  pullLatestLog: (profileId, count) => ipcRenderer.invoke('gsm:pullLatestLog', profileId, count),
  deleteLogFile: (profileId, filePath) => ipcRenderer.invoke('gsm:deleteLogFile', profileId, filePath),
  clearPulledLogs: (profileId) => ipcRenderer.invoke('gsm:clearPulledLogs', profileId),
  getAppLogsInfo: () => ipcRenderer.invoke('gsm:getAppLogsInfo'),
  clearAppLogs: () => ipcRenderer.invoke('gsm:clearAppLogs'),
  pullAgentAppLogs: (nodeId, count) => ipcRenderer.invoke('gsm:pullAgentAppLogs', nodeId, count),
  clearAgentAppLogs: (nodeId) => ipcRenderer.invoke('gsm:clearAgentAppLogs', nodeId),

  // Telemetry & SteamCMD
  getMetricsHistory: (profileId, rangeHours) =>
    ipcRenderer.invoke('gsm:getMetricsHistory', profileId, rangeHours),
  getPlayerStats: (profileId) => ipcRenderer.invoke('gsm:getPlayerStats', profileId),
  detectSteamCmd: (customPath, profileId) =>
    ipcRenderer.invoke('gsm:detectSteamCmd', customPath, profileId),
  runSteamUpdate: (profileId) => ipcRenderer.invoke('gsm:runSteamUpdate', profileId),

  // App Auto-Updater
  getAppUpdateState: () => ipcRenderer.invoke('gsm:getAppUpdateState'),
  checkForUpdates: () => ipcRenderer.invoke('gsm:checkForUpdates'),
  downloadAndInstallUpdate: () => ipcRenderer.invoke('gsm:downloadAndInstallUpdate'),
  skipUpdateVersion: (version) => ipcRenderer.invoke('gsm:skipUpdateVersion', version),

  // LAN Cross-PC Discovery & Cybercafe Node Management
  getLanDiscovery: () => ipcRenderer.invoke('gsm:getLanDiscovery'),
  scanLanSubnet: (ports) => ipcRenderer.invoke('gsm:scanLanSubnet', ports),
  probeLanHost: (host, port) => ipcRenderer.invoke('gsm:probeLanHost', host, port),
  importLanServer: (target) => ipcRenderer.invoke('gsm:importLanServer', target),
  getNodes: () => ipcRenderer.invoke('gsm:getNodes'),
  addNode: (payload) => ipcRenderer.invoke('gsm:addNode', payload),
  disconnectNode: (nodeId) => ipcRenderer.invoke('gsm:disconnectNode', nodeId),
  removeNode: (nodeId) => ipcRenderer.invoke('gsm:removeNode', nodeId),
  reconnectNode: (nodeId) => ipcRenderer.invoke('gsm:reconnectNode', nodeId),
  shutdownAllOnNode: (nodeId, countdownSec) =>
    ipcRenderer.invoke('gsm:shutdownAllOnNode', nodeId, countdownSec),
  shutdownAllNodes: (countdownSec) => ipcRenderer.invoke('gsm:shutdownAllNodes', countdownSec),
  regenerateAgentKey: () => ipcRenderer.invoke('gsm:regenerateAgentKey'),

  // Live event subscriptions
  onSnapshotUpdated: (cb) => subscribe('gsm:snapshotUpdated', cb),
  onConsoleLog: (cb) => subscribe('gsm:consoleLog', cb),
  onStateChanged: (cb) => subscribe('gsm:stateChanged', cb),
  onBackupCompleted: (cb) => subscribe('gsm:backupCompleted', cb),
  onServerCrashed: (cb) => subscribe('gsm:serverCrashed', cb),
  onServerAlert: (cb) => subscribe('gsm:serverAlert', cb),
  onServiceStatus: (cb) => subscribe('gsm:serviceStatus', cb),
  onUpdateAvailable: (cb) => subscribe('gsm:updateAvailable', cb),
  onUpdateProgress: (cb) => subscribe('gsm:updateProgress', cb),
  onLanUpdated: (cb) => subscribe('gsm:lanUpdated', cb),
  onNodesUpdated: (cb) => subscribe('gsm:nodesUpdated', cb),
  onProfilesUpdated: (cb) => subscribe('gsm:profilesUpdated', cb),
});
