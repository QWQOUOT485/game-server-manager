(() => {
  const G = window.GSM_APP;

  const LAUNCH_SELECTORS = [
    '.brand',
    '.sidebar-section-head',
    '#profile-list',
    '#server-topbar .topbar-left',
    '#server-topbar .topbar-actions',
    '#main-tabs',
    '.sidebar-footer',
  ];

  // Stable container selectors per tab matching section 5.2 of the redesign plan.
  // Outer wrappers that would overlap nested header/card targets are excluded.
  const TAB_SELECTORS = {
    overview: [
      '#tab-overview .metric-card-state',
      '#tab-overview .metric-card-players',
      '#tab-overview .metric-card-resources',
      '#tab-overview .metric-card-version',
      '#tab-overview .console-card',
    ],
    players: [
      '#tab-players > .panel-card',
      '#mc-player-lists > .panel-card',
    ],
    backups: [
      '#tab-backups > .panel-card',
    ],
    schedules: [
      '#schedule-form',
    ],
    files: [
      '#tab-files .files-shell > .panel-head',
      '#tab-files .subtab-panel.active > .files-toolbar',
      '#tab-files .subtab-panel.active > .props-grid',
      '#tab-files .subtab-panel.active > .mods-dropzone',
      '#tab-files .subtab-panel.active > .mods-list',
      '#tab-files .subtab-panel.active > .logs-toolbar',
      '#tab-files .subtab-panel.active > .logs-viewer',
    ],
    telemetry: [
      '#tab-telemetry .telemetry-card > .panel-head',
      '#tab-telemetry .charts-grid > .chart-card',
      '#tab-telemetry .telemetry-card > .table-wrap',
    ],
    lan: [
      '#tab-lan .lan-panel > .panel-head',
      '#tab-lan .lan-toolbar',
      '#paired-nodes-grid',
      '#lan-peers-grid',
      '#tab-lan .lan-panel > .table-wrap',
    ],
    settings: [
      '#profile-form',
    ],
    integrations: [
      '#tab-integrations > #global-form',
      '#tab-integrations > .dc-appearance-card',
      '#tab-integrations > .panel-card:last-of-type',
    ],
  };

  function vfxTargets(tabName, launch = false) {
    const selectors = TAB_SELECTORS[tabName] || [];
    const all = launch ? [...LAUNCH_SELECTORS, ...selectors] : selectors;
    return all.length ? [...document.querySelectorAll(all.join(','))] : [];
  }

  G.vfxTargets = vfxTargets;
})();
