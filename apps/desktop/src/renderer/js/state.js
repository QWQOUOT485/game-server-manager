window.GSM_APP = {
  STATE_LABEL: {
    online: 'Online',
    starting: 'Starting',
    closing: 'Closing',
    offline: 'Offline',
  },

  TRIGGER_LABEL: {
    manual: 'Manual Backup',
    scheduled: 'Scheduled Backup',
    'pre-shutdown': 'Pre-Shutdown',
  },

  state: {
    profiles: [],
    remoteServers: [],
    nodes: [],
    snapshots: new Map(),
    logs: new Map(),
    services: {
      agentServer: { running: false, port: 3456, connectedClients: 0 },
      discordBot: { running: false },
    },
    activeProfileId: null,
    isNewDraft: false,
    cmdHistory: [],
    cmdHistoryIndex: -1,
    modalAction: 'stop',
  },

  showToast(message, type = 'info') {
    const container = document.getElementById('toast-container');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 4000);
  },

  isRemoteServerId(id) {
    return typeof id === 'string' && id.startsWith('node::');
  },

  escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  },

  syncUpsertedProfile(saved) {
    if (!saved || !saved.id) return;
    const { state, isRemoteServerId } = window.GSM_APP;
    if (isRemoteServerId(saved.id)) {
      const idx = (state.remoteServers || []).findIndex((r) => r.remoteId === saved.id);
      if (idx >= 0) {
        state.remoteServers[idx] = { ...state.remoteServers[idx], profile: saved };
      }
      return;
    }
    const idx = state.profiles.findIndex((p) => p.id === saved.id);
    if (idx >= 0) state.profiles[idx] = saved;
    else state.profiles.push(saved);
  },

  getAllProfiles() {
    const { profiles, remoteServers } = window.GSM_APP.state;
    return [
      ...profiles,
      ...(remoteServers || []).map((r) => ({ ...r.profile, _remoteNode: r })),
    ];
  },

  getActiveProfile() {
    const { activeProfileId } = window.GSM_APP.state;
    if (!activeProfileId) return null;
    return window.GSM_APP.getAllProfiles().find((p) => p.id === activeProfileId) || null;
  },

  getActiveSnapshot() {
    const { snapshots, activeProfileId } = window.GSM_APP.state;
    if (!activeProfileId) return null;
    return snapshots.get(activeProfileId) || null;
  },

  formatDuration(sec) {
    if (sec == null) return '—';
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h > 0) return `${h}h ${m}m ${s}s`;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
  },
};
