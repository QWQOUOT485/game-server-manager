// Bind the shared renderer to the Agent's single scrollable workspace.
(() => {
  const viewport = document.getElementById('agent-viewport');
  const panels = {
    editor: '#editor-card',
    discord: '#discord-config-panel',
    update: '#modal-update .modal-card',
  };
  const G = window.GSM_APP = {
    t: window.GSM_AGENT_I18N.t,
    windowBridge: window.gsmAgent,
    skipIntroKey: 'gsm_agent_skip_intro',
    vfxViewport: viewport,
    vfxTargets(name, launch) {
      if (!launch) {
        if (name === 'editor') return [document.getElementById('server-form')].filter(Boolean);
        return [document.querySelector(panels[name])].filter(Boolean);
      }
      return document.querySelectorAll('.shell > .card, #update-banner, #modal-update .modal-card');
    },
    vfxAnchor(el, launch) {
      // Stagger the landing points so stacked cards fan out from the jewel.
      if (!launch || el.matches('.modal-card')) return .5;
      return Number(el.dataset.landing ?? .5);
    },
    showPanel(name) {
      const target = document.querySelector(panels[name]);
      if (viewport.contains(target)) {
        const body = viewport.getBoundingClientRect();
        const rect = target.getBoundingClientRect();
        if (rect.bottom > body.bottom || rect.top < body.top) {
          viewport.scrollTop += rect.top - body.top - 14;
        }
      }
      G.playTabVfx?.(name);
    },
  };

  // Install before the shared controller's DOMContentLoaded startup.
  document.addEventListener('DOMContentLoaded', () => {
    G.vfx.AURA_ORDER.unshift('mint');
    G.vfx.AURA_PALETTES.mint = {
      labelKey: 'intro.aura.mint',
      core: [0.96, 1, 0.99], mid: [0.43, 0.91, 0.72],
      deep: [0.07, 0.54, 0.59], prism: [0.52, 1, 0.88],
    };
    G.wireWindowChrome();
    G.wireDisplayControls();
    const toggle = document.getElementById('gl-tab-vfx');
    toggle.checked = localStorage.getItem('gsm_tab_vfx') !== '0';
    toggle.addEventListener('change', () => {
      localStorage.setItem('gsm_tab_vfx', toggle.checked ? '1' : '0');
      if (!toggle.checked) G.stopTabVfx();
    });
  });
})();
