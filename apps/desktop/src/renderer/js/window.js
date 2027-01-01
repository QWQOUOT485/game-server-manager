(() => {
  const G = window.GSM_APP;
  const bridge = G.windowBridge || window.gsm;
  function wireWindowChrome() {
    const applyMaximized = (maximized) => {
      const isMax = Boolean(maximized);
      document.body.classList.toggle('window-maximized', isMax);
      const maxBtn = document.getElementById('btn-win-max');
      if (maxBtn) {
        const key = isMax ? 'win.restore' : 'win.maximize';
        const label = G.t?.(key) || (isMax ? 'Restore' : 'Maximize');
        maxBtn.setAttribute('data-i18n-title', key);
        maxBtn.title = label;
        maxBtn.setAttribute('aria-label', label);
      }
    };

    document.getElementById('btn-win-min')?.addEventListener('click', () => {
      void bridge?.windowMinimize?.();
    });
    document.getElementById('btn-win-max')?.addEventListener('click', () => {
      void bridge?.windowToggleMaximize?.().then((val) => {
        if (typeof val === 'boolean') applyMaximized(val);
      }).catch(() => {});
    });
    document.getElementById('btn-win-close')?.addEventListener('click', () => {
      void bridge?.windowClose?.();
    });

    const titlebar = document.getElementById('window-titlebar');
    if (titlebar) {
      titlebar.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        if (e.target.closest('button, input, select, textarea, a')) return;
        if (!e.target.closest('[data-tauri-drag-region]')) return;
        if (e.detail === 2) {
          void bridge?.windowToggleMaximize?.().then((val) => {
            if (typeof val === 'boolean') applyMaximized(val);
          }).catch(() => {});
          return;
        }
        void bridge?.windowStartDrag?.();
      });
    }

    document.querySelectorAll('.win-resize-edge[data-resize]').forEach((handle) => {
      handle.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        const dir = handle.dataset.resize;
        if (dir) {
          e.preventDefault();
          void bridge?.windowStartResize?.(dir);
        }
      });
    });

    bridge?.onWindowState?.((payload) => {
      applyMaximized(payload?.maximized);
    });
    bridge?.windowIsMaximized?.().then((val) => applyMaximized(val)).catch(() => {});
  }

  function wireDisplayControls() {
    const UI_KEY = 'gsm_ui_scale';
    const FONT_KEY = 'gsm_font_scale';
    const clampNum = (v, lo, hi, fallback) => {
      if (v == null || v === '') return fallback;
      const n = Number(v);
      return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.round(n / 5) * 5)) : fallback;
    };

    let currentUi = clampNum(localStorage.getItem(UI_KEY), 80, 135, 100);
    let currentFont = clampNum(localStorage.getItem(FONT_KEY), 85, 135, 100);

    const syncPresetActive = (attr, value) => {
      document.querySelectorAll(`.display-chip[data-${attr}]`).forEach((btn) => {
        const key = attr === 'ui-scale' ? 'uiScale' : 'fontScale';
        btn.classList.toggle('active', Number(btn.dataset[key]) === value);
      });
    };

    const applyUiScale = (pct, persist = true) => {
      currentUi = clampNum(pct, 80, 135, 100);
      if (persist) localStorage.setItem(UI_KEY, String(currentUi));
      const scale = currentUi / 100;
      if (typeof bridge?.windowSetZoom === 'function') {
        void bridge.windowSetZoom(scale).catch(() => {});
      } else {
        document.documentElement.style.zoom = String(scale);
      }
      const badge = document.getElementById('titlebar-display-pct');
      if (badge) badge.textContent = `${currentUi}%`;
      for (const id of ['pop-ui-scale', 'gl-ui-scale']) {
        const el = document.getElementById(id);
        if (el && Number(el.value) !== currentUi) el.value = String(currentUi);
      }
      for (const id of ['pop-ui-scale-val', 'gl-ui-scale-val']) {
        const el = document.getElementById(id);
        if (el) el.textContent = `${currentUi}%`;
      }
      syncPresetActive('ui-scale', currentUi);
    };

    const applyFontScale = (pct, persist = true) => {
      currentFont = clampNum(pct, 85, 135, 100);
      if (persist) localStorage.setItem(FONT_KEY, String(currentFont));
      const ratio = currentFont / 100;
      document.documentElement.style.setProperty('--font-scale', ratio.toFixed(3));
      const px = (13.5 * ratio).toFixed(1);
      const label = `${currentFont}% · ${px}px`;
      for (const id of ['pop-font-scale', 'gl-font-scale']) {
        const el = document.getElementById(id);
        if (el && Number(el.value) !== currentFont) el.value = String(currentFont);
      }
      for (const id of ['pop-font-scale-val', 'gl-font-scale-val']) {
        const el = document.getElementById(id);
        if (el) el.textContent = label;
      }
      syncPresetActive('font-scale', currentFont);
    };

    const resetDisplay = () => {
      applyUiScale(100, true);
      applyFontScale(100, true);
    };

    const toggleBtn = document.getElementById('btn-titlebar-display');
    const popover = document.getElementById('display-scale-popover');
    const closePopover = () => {
      if (!popover) return;
      popover.classList.add('hidden');
      toggleBtn?.setAttribute('aria-expanded', 'false');
    };
    const togglePopover = () => {
      if (!popover) return;
      const willOpen = popover.classList.contains('hidden');
      popover.classList.toggle('hidden', !willOpen);
      toggleBtn?.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    };

    toggleBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      togglePopover();
    });
    document.addEventListener('click', (e) => {
      if (!popover || popover.classList.contains('hidden')) return;
      if (popover.contains(e.target) || toggleBtn?.contains(e.target)) return;
      closePopover();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && popover && !popover.classList.contains('hidden')) {
        closePopover();
        return;
      }
      if (e.ctrlKey && !e.altKey && !e.shiftKey) {
        if (e.key === '=' || e.key === '+') {
          e.preventDefault();
          applyUiScale(currentUi + 5, true);
        } else if (e.key === '-' || e.key === '_') {
          e.preventDefault();
          applyUiScale(currentUi - 5, true);
        } else if (e.key === '0') {
          e.preventDefault();
          applyUiScale(100, true);
        }
      } else if (e.ctrlKey && e.shiftKey && (e.key === '+' || e.key === '=')) {
        e.preventDefault();
        applyUiScale(currentUi + 5, true);
      }
    });

    for (const id of ['pop-ui-scale', 'gl-ui-scale']) {
      document.getElementById(id)?.addEventListener('input', (e) => applyUiScale(e.target.value, true));
    }
    for (const id of ['pop-font-scale', 'gl-font-scale']) {
      document.getElementById(id)?.addEventListener('input', (e) => applyFontScale(e.target.value, true));
    }
    document.querySelectorAll('.display-chip[data-ui-scale]').forEach((btn) => {
      btn.addEventListener('click', () => applyUiScale(btn.dataset.uiScale, true));
    });
    document.querySelectorAll('.display-chip[data-font-scale]').forEach((btn) => {
      btn.addEventListener('click', () => applyFontScale(btn.dataset.fontScale, true));
    });
    document.getElementById('btn-pop-display-reset')?.addEventListener('click', resetDisplay);
    document.getElementById('btn-gl-display-reset')?.addEventListener('click', resetDisplay);

    applyUiScale(currentUi, false);
    applyFontScale(currentFont, false);
    Object.assign(G, { applyUiScale, applyFontScale, resetDisplay });
  }

  Object.assign(G, { wireWindowChrome, wireDisplayControls });
})();
