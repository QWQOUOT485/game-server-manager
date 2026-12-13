window.GSM_APP = {
  STATE_LABEL: {
    online: '運行中',
    starting: '啟動載入中',
    closing: '關閉倒數中',
    offline: '離線',
  },

  TRIGGER_LABEL: {
    manual: '手動備份',
    scheduled: '排程備份',
    'pre-shutdown': '關服前自動',
  },

  state: {
    profiles: [],
    snapshots: new Map(),
    logs: new Map(),
    services: { statusWeb: { running: false, port: 3000 }, discordBot: { running: false } },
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

  getActiveProfile() {
    const { profiles, activeProfileId } = window.GSM_APP.state;
    return profiles.find((p) => p.id === activeProfileId) || null;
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
