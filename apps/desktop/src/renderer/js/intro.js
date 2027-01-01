(() => {
  const G = window.GSM_APP;
  const SKIP_KEY = G.skipIntroKey || 'gsm_skip_intro';
  const V = G.vfx;
  const { AURA_KEY, AURA_ORDER, AURA_PALETTES } = V;
  const overlay = document.getElementById('launch-intro');
  const canvas = document.getElementById('intro-canvas');
  const frame = document.getElementById('window-frame');
  const gem = document.getElementById('top-prism-gem');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const params = new URLSearchParams(location.search);
  const tabPreview = params.get('tabSwitch');
  let renderer, activeRun;

  function freezeTime(key) {
    const value = params.get(key);
    return value && Number.isFinite(+value) && +value >= 0 ? +value : null;
  }

  function getCurrentAura() {
    const qAura = params.get('introAura');
    if (qAura && AURA_ORDER.includes(qAura)) return qAura;
    const stored = localStorage.getItem(AURA_KEY);
    return stored && AURA_ORDER.includes(stored) ? stored : AURA_ORDER[0];
  }

  function applyAura(auraKey, persist = true) {
    const key = AURA_ORDER.includes(auraKey) ? auraKey : 'prismatic';
    if (persist) localStorage.setItem(AURA_KEY, key);
    document.body.setAttribute('data-crystal-aura', key);
    const meta = AURA_PALETTES[key];
    const label = G.t?.(meta.labelKey) || key;

    for (const id of ['intro-aura-label', 'titlebar-aura-label']) {
      const el = document.getElementById(id);
      if (el) {
        el.setAttribute('data-i18n', meta.labelKey);
        el.textContent = label;
      }
    }
    const sel = document.getElementById('gl-intro-aura');
    if (sel && sel.value !== key) sel.value = key;
    if (activeRun) activeRun.palette = meta;
    return key;
  }

  function cycleAura() {
    const curr = getCurrentAura();
    const idx = AURA_ORDER.indexOf(curr);
    const next = AURA_ORDER[(idx + 1) % AURA_ORDER.length];
    return applyAura(next, true);
  }

  function isSkipAlways() {
    return localStorage.getItem(SKIP_KEY) === '1';
  }

  function setSkipAlways(val) {
    localStorage.setItem(SKIP_KEY, val ? '1' : '0');
    syncSkipCheckboxes();
  }

  function syncSkipCheckboxes() {
    const skip = isSkipAlways();
    const introChk = document.getElementById('chk-intro-skip-always');
    if (introChk) introChk.checked = skip;
    const glShow = document.getElementById('gl-show-intro');
    if (glShow) glShow.checked = !skip;
  }

  let windowReadySent = false;

  function notifyWindowReady() {
    if (windowReadySent) return;
    windowReadySent = true;
    try {
      (G.windowBridge || window.gsm)?.windowReady?.();
    } catch {
      // Ignore outside Tauri runtime
    }
  }

  function clearSeed({ el }) {
    el.classList.remove('gem-seed');
    for (const name of ['--reveal', '--lift', '--pulse']) el.style.removeProperty(name);
  }

  function finishIntroImmediately() {
    if (activeRun) {
      cancelAnimationFrame(activeRun.raf);
      activeRun.observer.disconnect();
      activeRun.items.forEach(clearSeed);
      activeRun = null;
    }
    frame.classList.remove('intro-stage-hidden');
    frame.style.removeProperty('clip-path');
    gem.classList.remove('gem-pouring');
    document.body.classList.remove('intro-active');
    if (overlay.contains(document.activeElement)) document.activeElement.blur();
    overlay.classList.add('hidden');
    overlay.classList.remove('intro-fading', 'tab-cascade');
    overlay.setAttribute('aria-hidden', 'true');
    notifyWindowReady();
  }

  function measure(run) {
    const { launch, tab } = run;
    const rect = frame.getBoundingClientRect();
    const origin = gem.getBoundingClientRect();
    const panel = G.vfxViewport || document.getElementById('tab-' + tab);
    const viewport = panel.getBoundingClientRect();
    const items = [];
    run.items.forEach(clearSeed);
    for (const el of G.vfxTargets(tab, launch)) {
      run.observer.observe(el);
      const r = el.getBoundingClientRect();
      const bounds = panel.contains(el) ? viewport : rect;
      const top = Math.max(bounds.top, r.top), left = Math.max(bounds.left, r.left);
      const bottom = Math.min(bounds.bottom, r.bottom), right = Math.min(bounds.right, r.right);
      if (right - left < 4 || bottom - top < 4) continue;
      items.push({ el, width: right - left, x: left + (right - left) * (G.vfxAnchor?.(el, launch) ?? .5), y: top + Math.min(7, (bottom - top) / 2) });
    }
    items.sort((a, b) => a.y - b.y || a.x - b.x);
    run.items = items.slice(0, 24);
    const targets = [];
    const single = !launch && items.length === 1;
    run.items.forEach((item, index) => {
      const delay = index * (launch ? .018 : .04);
      const travel = (single ? .215 : .174) + Math.min(.065, item.y * .0001);
      item.impact = delay + travel;
      targets.push(item.x, item.y, delay, travel);
      // A lone full-width form gets two more landing points on the same rim.
      if (single && item.width > 440) {
        const dx = item.width * .36;
        targets.push(item.x - dx, item.y, .04, travel, item.x + dx, item.y, .08, travel);
      }
      item.el.classList.add('gem-seed');
    });
    run.layout = {
      frame: [rect.left, rect.top, rect.width, rect.height],
      radius: parseFloat(getComputedStyle(frame).borderTopLeftRadius),
      sidebar: (document.querySelector('.sidebar')?.getBoundingClientRect().right ?? -100) - rect.left,
      titlebar: document.getElementById('window-titlebar').getBoundingClientRect().bottom - rect.top,
      gem: [origin.x + origin.width / 2, origin.y + origin.height / 2],
      targets: new Float32Array(targets),
    };
    run.dirty = false;
  }

  const clamp = n => Math.min(1, Math.max(0, n));
  function render(run, elapsed) {
    const { launch } = run;
    const time = launch ? elapsed / 1000 : -1;
    const flow = launch ? time - 2.1 : elapsed / 1000;
    const sweep = clamp((time - 1.2) / 1.12);
    if (run.dirty) {
      renderer.resize();
      measure(run);
    }
    if (launch) {
      frame.classList.toggle('intro-stage-hidden', time < 1.2);
      frame.style.clipPath = sweep > 0 && sweep < 1 ? V.sweepClip(sweep) : '';
      overlay.classList.toggle('intro-fading', time > 3.43);
    }
    gem.classList.toggle('gem-pouring', flow >= 0);
    for (const item of run.items) {
      const { el, impact } = item;
      const p = clamp((flow - impact) / (launch ? .47 : .31));
      if (p === item.progress) continue;
      item.progress = p;
      const grow = 1 - (1 - p) ** 3;
      el.style.setProperty('--reveal', (grow * 125 - 22) + '%');
      el.style.setProperty('--lift', (1 - grow) * 8 + 'px');
      el.style.setProperty('--pulse', Math.sin(p * Math.PI).toFixed(3));
    }
    const fade = clamp((run.duration - elapsed) / (launch ? 675 : 235));
    renderer.draw({ time, flow, sweep, layout: run.layout, palette: run.palette, fade });
  }

  function disabled() {
    return motion.matches || document.body.classList.contains('perf-eco');
  }

  function play(tab, launch, freeze) {
    if (activeRun) finishIntroImmediately();
    const duration = launch ? 3850 : 980;
    if (disabled() || freeze >= duration) return finishIntroImmediately();
    const run = {
      tab, launch, duration, dirty: true, items: [], palette: AURA_PALETTES[getCurrentAura()],
      observer: new ResizeObserver(() => { run.dirty = true; }),
    };
    activeRun = run;
    function fail(error) {
      finishIntroImmediately();
      console.warn('Skipping crystal effect', error);
    }
    function tick(now) {
      if (run !== activeRun) return;
      const elapsed = freeze ?? Math.max(0, now - run.start);
      if (elapsed >= duration || disabled()) return finishIntroImmediately();
      // On high-refresh displays limit expensive passes to 120 Hz.
      const slice = Math.floor(elapsed * .12);
      if (slice === run.lastSlice && !run.dirty) {
        run.raf = requestAnimationFrame(tick);
        return;
      }
      run.lastSlice = slice;
      try {
        render(run, elapsed);
        notifyWindowReady();
        if (freeze === null) run.raf = requestAnimationFrame(tick);
      } catch (error) { fail(error); }
    }
    try {
      renderer ??= V.createRenderer(canvas);
      document.body.classList.toggle('intro-active', launch);
      frame.classList.toggle('intro-stage-hidden', launch);
      overlay.classList.toggle('tab-cascade', !launch);
      overlay.classList.remove('hidden');
      overlay.setAttribute('aria-hidden', String(!launch));
      run.start = performance.now();
      run.raf = requestAnimationFrame(tick);
    } catch (error) { fail(error); }
  }

  function playLaunchIntro(forceReplay = false) {
    const freeze = freezeTime('introFreezeMs');
    if (!forceReplay && tabPreview) return notifyWindowReady();
    if (!forceReplay && freeze === null && isSkipAlways()) return finishIntroImmediately();
    play(document.querySelector('.tab-panel.active')?.id.slice(4) ?? 'home', true, freeze);
  }

  function playTabVfx(tab) {
    if (localStorage.getItem('gsm_tab_vfx') === '0') return finishIntroImmediately();
    play(tab, false, !tabPreview || tab === tabPreview ? freezeTime('tabFreezeMs') : null);
  }

  function previewTabVfx() {
    const panel = document.getElementById('tab-' + tabPreview);
    if (!tabPreview || !panel?.classList.contains('tab-panel')) return;
    if (panel.classList.contains('active')) playTabVfx(tabPreview);
    else G.switchTab(tabPreview);
  }

  function stopTabVfx() {
    if (activeRun && !activeRun.launch) finishIntroImmediately();
  }

  canvas.addEventListener('webglcontextlost', e => {
    e.preventDefault();
    renderer = null;
    finishIntroImmediately();
  });
  window.addEventListener('resize', () => {
    if (activeRun) activeRun.dirty = true;
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && activeRun) finishIntroImmediately();
  });
  document.addEventListener('scroll', e => {
    if (activeRun && (e.target === G.vfxViewport || e.target.classList?.contains('tab-panel'))) activeRun.dirty = true;
  }, true);
  document.addEventListener('focusin', e => {
    if (e.target.closest('.gem-seed')) stopTabVfx();
  });
  window.addEventListener('keydown', e => {
    if (!activeRun?.launch || !['Escape', 'Enter', ' '].includes(e.key)) return;
    e.preventDefault();
    finishIntroImmediately();
  }, true);

  function wireInteractiveSpotlight() {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    let pendingTarget = null;
    let pendingX = 0;
    let pendingY = 0;
    let raf = 0;

    document.addEventListener(
      'pointermove',
      (e) => {
        if (document.body.classList.contains('perf-eco') || document.body.classList.contains('perf-paused')) return;
        const card = e.target?.closest?.('.metric-card, .service-pill, .lan-peer-card');
        if (!card) return;
        pendingTarget = card;
        pendingX = e.clientX;
        pendingY = e.clientY;
        if (!raf) {
          raf = window.requestAnimationFrame(() => {
            raf = 0;
            if (!pendingTarget) return;
            const r = pendingTarget.getBoundingClientRect();
            pendingTarget.style.setProperty('--mx', `${(pendingX - r.left).toFixed(1)}px`);
            pendingTarget.style.setProperty('--my', `${(pendingY - r.top).toFixed(1)}px`);
          });
        }
      },
      { passive: true }
    );
  }

  function wireIntroControls() {
    document.getElementById('btn-intro-skip')?.addEventListener('click', () => finishIntroImmediately());
    document.getElementById('chk-intro-skip-always')?.addEventListener('change', (e) => setSkipAlways(Boolean(e.target.checked)));
    document.getElementById('gl-show-intro')?.addEventListener('change', (e) => setSkipAlways(!e.target.checked));
    document.getElementById('btn-intro-aura')?.addEventListener('click', () => cycleAura());
    document.getElementById('btn-titlebar-aura')?.addEventListener('click', () => cycleAura());
    document.getElementById('gl-intro-aura')?.addEventListener('change', (e) => applyAura(e.target.value, true));
    document.getElementById('btn-gl-preview-intro')?.addEventListener('click', () => playLaunchIntro(true));
    document.querySelector('#brand-logo-btn, #brand-mark-btn')?.addEventListener('click', () => playLaunchIntro(true));
    document.getElementById('top-prism-gem')?.addEventListener('click', () => playLaunchIntro(true));
    syncSkipCheckboxes();
    applyAura(getCurrentAura(), false);
    wireInteractiveSpotlight();
  }

  Object.assign(G, {
    playLaunchIntro, playTabVfx, previewTabVfx, stopTabVfx,
    finishIntroImmediately,
    wireIntroControls,
    syncSkipCheckboxes,
    applyCrystalAura: applyAura,
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      wireIntroControls();
      playLaunchIntro(false);
    });
  } else {
    wireIntroControls();
    playLaunchIntro(false);
  }
})();
