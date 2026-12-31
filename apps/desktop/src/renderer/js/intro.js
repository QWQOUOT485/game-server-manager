(() => {
  const G = window.GSM_APP;
  const SKIP_KEY = 'gsm_skip_intro';

  // Studio-grade restrained luxury pigments (NO cheap neon rainbows!)
  const THEME_PALETTES = {
    aurora: {
      core: [244, 247, 255],
      silk: [165, 198, 255],
      deep: [99, 128, 212],
      veil: [216, 228, 255],
      bg: '#08090d',
    },
    sakura: {
      core: [255, 245, 250],
      silk: [244, 182, 212],
      deep: [192, 132, 196],
      veil: [252, 224, 238],
      bg: '#0b080b',
    },
    sunset: {
      core: [255, 248, 238],
      silk: [245, 190, 136],
      deep: [214, 122, 92],
      veil: [254, 232, 206],
      bg: '#0c0907',
    },
    cyber: {
      core: [240, 253, 252],
      silk: [134, 228, 214],
      deep: [74, 172, 184],
      veil: [204, 248, 244],
      bg: '#070b0d',
    },
  };

  function getPalette() {
    const theme = document.body.getAttribute('data-theme') || localStorage.getItem('gsm_glass_theme') || 'aurora';
    return THEME_PALETTES[theme] || THEME_PALETTES.aurora;
  }

  function rgba(rgb, a) {
    return `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${Math.max(0, Math.min(1, a)).toFixed(3)})`;
  }

  function clamp01(v) {
    return Math.max(0, Math.min(1, v));
  }

  function easeOutCubic(t) {
    const x = 1 - clamp01(t);
    return 1 - x * x * x;
  }

  function easeInOutQuart(t) {
    const x = clamp01(t);
    return x < 0.5 ? 8 * x * x * x * x : 1 - Math.pow(-2 * x + 2, 4) / 2;
  }

  let activeRun = null;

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

  function getInnerRevealTargets() {
    const orderedSelectors = [
      '.brand',
      '#profile-list',
      '#server-topbar .topbar-left',
      '#server-topbar .topbar-actions',
      '#main-tabs',
      '.metric-card-state',
      '.metric-card-players',
      '.metric-card-resources',
      '.metric-card-version',
      '.sidebar-footer',
      '.console-card',
    ];
    const items = [];
    for (const sel of orderedSelectors) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 8 && r.height > 8) {
        items.push({
          el,
          cx: r.left + r.width * 0.5,
          cy: r.top + Math.min(r.height * 0.35, 36),
          rect: r,
          revealed: false,
        });
      }
    }
    return items;
  }

  function resetAllRevealClasses() {
    const shell = document.querySelector('.app-shell');
    if (shell) {
      shell.style.clipPath = '';
      shell.style.webkitClipPath = '';
    }
    document.querySelectorAll('.gem-seed-hidden, .gem-seed-bloom').forEach((el) => {
      el.classList.remove('gem-seed-hidden', 'gem-seed-bloom');
    });
    document.getElementById('top-prism-gem')?.classList.remove('gem-pouring');
    document.body.classList.remove('intro-active', 'intro-shell-growing', 'intro-gem-seeding');
  }

  function finishIntroImmediately() {
    if (activeRun) {
      activeRun.cancel();
      activeRun = null;
    }
    const overlay = document.getElementById('launch-intro');
    if (overlay) {
      overlay.classList.add('hidden');
      overlay.classList.remove('intro-fading');
    }
    resetAllRevealClasses();
  }

  // Diagonal clip polygon from top-left (0,0) -> bottom-right (100%,100%)
  function applyDiagonalClip(shell, progress) {
    if (!shell) return;
    if (progress <= 0.001) {
      shell.style.clipPath = 'polygon(0% 0%, 0% 0%, 0% 0%)';
      shell.style.webkitClipPath = 'polygon(0% 0%, 0% 0%, 0% 0%)';
      return;
    }
    if (progress >= 0.999) {
      shell.style.clipPath = '';
      shell.style.webkitClipPath = '';
      return;
    }
    const s = progress * 212;
    let poly;
    if (s <= 100) {
      poly = `polygon(0% 0%, ${s.toFixed(2)}% 0%, 0% ${s.toFixed(2)}%)`;
    } else {
      const rem = (s - 100).toFixed(2);
      poly = `polygon(0% 0%, 100% 0%, 100% ${rem}%, ${rem}% 100%, 0% 100%)`;
    }
    shell.style.clipPath = poly;
    shell.style.webkitClipPath = poly;
  }

  function playLaunchIntro(forceReplay = false) {
    const overlay = document.getElementById('launch-intro');
    const canvas = document.getElementById('intro-canvas');
    const shell = document.querySelector('.app-shell');
    if (!overlay || !canvas || !shell) return;

    const prefersReduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (!forceReplay && (isSkipAlways() || prefersReduced || document.body.classList.contains('perf-eco'))) {
      finishIntroImmediately();
      return;
    }

    if (activeRun) {
      activeRun.cancel();
      activeRun = null;
    }

    syncSkipCheckboxes();
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      finishIntroImmediately();
      return;
    }

    let W = window.innerWidth;
    let H = window.innerHeight;
    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      W = window.innerWidth;
      H = window.innerHeight;
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      canvas.style.width = `${W}px`;
      canvas.style.height = `${H}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();

    resetAllRevealClasses();
    const targets = getInnerRevealTargets();
    const gemEl = document.getElementById('top-prism-gem');
    const gemRect = gemEl ? gemEl.getBoundingClientRect() : { left: W * 0.56, top: 8, width: 24, height: 24 };
    const gemX = gemRect.left + gemRect.width * 0.5;
    const gemY = gemRect.top + gemRect.height * 0.5;

    targets.forEach((t) => t.el.classList.add('gem-seed-hidden'));
    applyDiagonalClip(shell, 0);
    document.body.classList.add('intro-active', 'intro-shell-growing');
    overlay.classList.remove('hidden', 'intro-fading');

    const pal = getPalette();
    let cancelled = false;
    let rafId = 0;
    const startTs = performance.now();
    let prevTs = startTs;

    // Act 1 (0 -> 940ms): Silk-luminous core bursts into sweeping curved filaments & fine platinum dust
    // Act 2 (940 -> 2060ms): Diagonal luminous frontier sweeps TOP-LEFT -> BOTTOM-RIGHT gathering dust as real UI shell grows
    // Act 3 (1940 -> 3350ms): Top core gem ignites & pours curved liquid-light tendrils to bloom every inner block
    const T_BURST = 320;
    const T_SWEEP_START = 940;
    const T_SWEEP_END = 2060;
    const T_GEM_START = 1940;
    const T_DONE = 3350;

    let burstTriggered = false;
    let gemTriggered = false;

    const ribbons = Array.from({ length: 14 }, (_, i) => {
      const baseAngle = (i / 14) * Math.PI * 2 + (Math.random() - 0.5) * 0.24;
      return {
        angle: baseAngle,
        curve: (Math.random() - 0.5) * 1.1,
        len: Math.max(W, H) * (0.28 + Math.random() * 0.34),
        width: 1.0 + Math.random() * 1.6,
        delay: Math.random() * 90,
        color: i % 3 === 0 ? pal.core : pal.silk,
      };
    });

    const cx0 = W * 0.5;
    const cy0 = H * 0.48;
    const motes = Array.from({ length: 140 }, () => {
      const ang = Math.random() * Math.PI * 2;
      const spd = 120 + Math.random() * 640;
      return {
        x: cx0,
        y: cy0,
        px: cx0,
        py: cy0,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd,
        size: 1.1 + Math.random() * 2.1,
        alpha: 0.45 + Math.random() * 0.55,
        color: Math.random() < 0.35 ? pal.core : pal.silk,
        absorbed: false,
      };
    });

    const tendrils = targets.map((t, idx) => {
      const dx = t.cx - gemX;
      const dy = t.cy - gemY;
      return {
        target: t,
        startDelay: idx * 78,
        duration: 460 + Math.min(260, Math.hypot(dx, dy) * 0.22),
        c1x: gemX + dx * 0.16,
        c1y: gemY + Math.max(65, dy * 0.42),
        c2x: t.cx - dx * 0.18,
        c2y: t.cy - Math.min(80, Math.abs(dy) * 0.28),
        color: idx % 2 === 0 ? pal.core : pal.silk,
        sparksDone: false,
      };
    });

    const impactSparks = [];
    function emitSoftSparks(x, y, col, count = 7) {
      for (let i = 0; i < count; i++) {
        const a = Math.random() * Math.PI * 2;
        const sp = 28 + Math.random() * 110;
        impactSparks.push({
          x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
          life: 1, decay: 2.1 + Math.random() * 1.4, size: 1.0 + Math.random() * 1.5, color: col,
        });
      }
    }

    function cubicPt(x0, y0, x1, y1, x2, y2, x3, y3, u) {
      const m = 1 - u;
      const m2 = m * m;
      const u2 = u * u;
      return {
        x: m2 * m * x0 + 3 * m2 * u * x1 + 3 * m * u2 * x2 + u2 * u * x3,
        y: m2 * m * y0 + 3 * m2 * u * y1 + 3 * m * u2 * y2 + u2 * u * y3,
      };
    }

    const onKeyDown = (e) => {
      if (e.key === 'Escape' || e.key === ' ' || e.key === 'Enter') {
        e.preventDefault();
        finishIntroImmediately();
      }
    };

    window.addEventListener('resize', resize);
    window.addEventListener('keydown', onKeyDown);

    function cleanup() {
      cancelled = true;
      if (rafId) window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', resize);
      window.removeEventListener('keydown', onKeyDown);
      activeRun = null;
    }

    function frame(now) {
      if (cancelled) return;
      const dt = Math.min(0.05, Math.max(0.001, (now - prevTs) / 1000));
      prevTs = now;
      const elapsed = now - startTs;

      ctx.clearRect(0, 0, W, H);

      if (elapsed < T_SWEEP_END + 140) {
        const sweepP = elapsed < T_SWEEP_START ? 0 : easeInOutQuart((elapsed - T_SWEEP_START) / (T_SWEEP_END - T_SWEEP_START));
        applyDiagonalClip(shell, sweepP);
      } else {
        applyDiagonalClip(shell, 1);
      }

      // ACT 1: Luminous Luxury Core -> Graceful Silk Ribbon Burst
      if (elapsed < T_SWEEP_START + 260) {
        if (elapsed < T_BURST) {
          const p = easeOutCubic(elapsed / T_BURST);
          const r = 10 + p * 12;
          const halo = ctx.createRadialGradient(cx0, cy0, 1, cx0, cy0, r * 6.5);
          halo.addColorStop(0, rgba(pal.core, 0.92 * p));
          halo.addColorStop(0.28, rgba(pal.silk, 0.42 * p));
          halo.addColorStop(0.65, rgba(pal.deep, 0.12 * p));
          halo.addColorStop(1, 'rgba(0,0,0,0)');
          ctx.fillStyle = halo;
          ctx.beginPath();
          ctx.arc(cx0, cy0, r * 6.5, 0, Math.PI * 2);
          ctx.fill();

          ctx.save();
          ctx.translate(cx0, cy0);
          ctx.rotate(elapsed * 0.002);
          ctx.beginPath();
          ctx.moveTo(0, -r * 1.45);
          ctx.lineTo(r * 0.95, 0);
          ctx.lineTo(0, r * 1.45);
          ctx.lineTo(-r * 0.95, 0);
          ctx.closePath();
          ctx.fillStyle = rgba(pal.core, 0.95);
          ctx.fill();
          ctx.restore();
        } else {
          if (!burstTriggered) {
            burstTriggered = true;
            emitSoftSparks(cx0, cy0, pal.core, 18);
          }
          const bt = elapsed - T_BURST;
          const burstAlpha = clamp01(1 - bt / 760);

          if (burstAlpha > 0.01) {
            const flashR = 80 + easeOutCubic(bt / 500) * Math.max(W, H) * 0.42;
            const fg = ctx.createRadialGradient(cx0, cy0, 2, cx0, cy0, flashR);
            fg.addColorStop(0, rgba(pal.core, 0.42 * burstAlpha));
            fg.addColorStop(0.4, rgba(pal.silk, 0.16 * burstAlpha));
            fg.addColorStop(1, 'rgba(0,0,0,0)');
            ctx.fillStyle = fg;
            ctx.beginPath();
            ctx.arc(cx0, cy0, flashR, 0, Math.PI * 2);
            ctx.fill();
          }

          ctx.lineCap = 'round';
          for (const rb of ribbons) {
            const rp = clamp01((bt - rb.delay) / 620);
            if (rp <= 0 || rp >= 1) continue;
            const head = easeOutCubic(rp);
            const tail = easeOutCubic(Math.max(0, (rp - 0.28) / 0.72));
            const alpha = Math.sin(rp * Math.PI) * 0.72;
            if (alpha < 0.01) continue;

            const steps = 14;
            ctx.beginPath();
            for (let s = 0; s <= steps; s++) {
              const u = tail + (head - tail) * (s / steps);
              const dist = u * rb.len;
              const ang = rb.angle + rb.curve * u * u * 0.65;
              const px = cx0 + Math.cos(ang) * dist;
              const py = cy0 + Math.sin(ang) * dist;
              if (s === 0) ctx.moveTo(px, py);
              else ctx.lineTo(px, py);
            }
            ctx.strokeStyle = rgba(rb.color, alpha);
            ctx.lineWidth = rb.width * (1 - rp * 0.4);
            ctx.stroke();
          }
        }
      }

      // ACT 2: Diagonal Top-Left -> Bottom-Right Sweep Gathering Dust
      const sweepProgress = elapsed < T_SWEEP_START
        ? 0
        : easeInOutQuart((elapsed - T_SWEEP_START) / (T_SWEEP_END - T_SWEEP_START));

      if (burstTriggered && elapsed < T_SWEEP_END + 320) {
        const sDiag = sweepProgress * 2.12;
        ctx.lineCap = 'round';

        for (const m of motes) {
          if (m.absorbed) continue;
          m.px = m.x;
          m.py = m.y;

          if (elapsed < T_SWEEP_START) {
            m.x += m.vx * dt;
            m.y += m.vy * dt;
            m.vx *= Math.pow(0.14, dt);
            m.vy *= Math.pow(0.14, dt);
          } else {
            const normSum = m.x / Math.max(1, W) + m.y / Math.max(1, H);
            const delta = sDiag - normSum;
            if (delta > 0.08 && sweepProgress > 0.05) {
              m.alpha -= dt * 4.2;
              if (m.alpha <= 0.02) {
                m.absorbed = true;
                continue;
              }
            } else if (delta > -0.45 && delta <= 0.08) {
              const targetX = m.x + delta * W * 0.42;
              const targetY = m.y + delta * H * 0.42;
              m.vx += (targetX - m.x) * 14 * dt;
              m.vy += (targetY - m.y) * 14 * dt;
              m.vx *= Math.pow(0.08, dt);
              m.vy *= Math.pow(0.08, dt);
              m.x += m.vx * dt;
              m.y += m.vy * dt;
            } else {
              m.x += m.vx * dt * 0.35;
              m.y += m.vy * dt * 0.35;
            }
          }

          if (m.alpha > 0.02) {
            ctx.strokeStyle = rgba(m.color, m.alpha * 0.65);
            ctx.lineWidth = m.size;
            ctx.beginPath();
            ctx.moveTo(m.px, m.py);
            ctx.lineTo(m.x, m.y);
            ctx.stroke();

            ctx.fillStyle = rgba(pal.core, m.alpha * 0.9);
            ctx.beginPath();
            ctx.arc(m.x, m.y, m.size * 0.6, 0, Math.PI * 2);
            ctx.fill();
          }
        }

        if (sweepProgress > 0.01 && sweepProgress < 0.995) {
          const sPct = sweepProgress * 2.12;
          let x1, y1, x2, y2;
          if (sPct <= 1) {
            x1 = sPct * W; y1 = 0;
            x2 = 0; y2 = sPct * H;
          } else {
            x1 = W; y1 = (sPct - 1) * H;
            x2 = (sPct - 1) * W; y2 = H;
          }
          const edgeFade = Math.sin(sweepProgress * Math.PI);
          ctx.save();
          ctx.strokeStyle = rgba(pal.silk, 0.22 * edgeFade);
          ctx.lineWidth = 42;
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.stroke();

          ctx.strokeStyle = rgba(pal.core, 0.85 * edgeFade);
          ctx.lineWidth = 1.6;
          ctx.shadowColor = rgba(pal.silk, 0.9);
          ctx.shadowBlur = 16;
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.stroke();
          ctx.restore();
        }
      }

      // ACT 3: Top Core Gem Pours Silky Light Streams to Bloom Every Inner Element
      if (elapsed >= T_GEM_START) {
        if (!gemTriggered) {
          gemTriggered = true;
          document.body.classList.remove('intro-shell-growing');
          document.body.classList.add('intro-gem-seeding');
          gemEl?.classList.add('gem-pouring');
        }
        const gt = elapsed - T_GEM_START;

        const pourEnv = clamp01(gt / 200) * clamp01(1 - Math.max(0, gt - 820) / 520);
        if (pourEnv > 0.01) {
          const gGrad = ctx.createRadialGradient(gemX, gemY, 2, gemX, gemY, 76);
          gGrad.addColorStop(0, rgba(pal.core, 0.85 * pourEnv));
          gGrad.addColorStop(0.35, rgba(pal.silk, 0.32 * pourEnv));
          gGrad.addColorStop(1, 'rgba(0,0,0,0)');
          ctx.fillStyle = gGrad;
          ctx.beginPath();
          ctx.arc(gemX, gemY, 76, 0, Math.PI * 2);
          ctx.fill();
        }

        ctx.lineCap = 'round';
        for (const td of tendrils) {
          const p = (gt - td.startDelay) / td.duration;
          if (p <= 0) continue;

          if (p >= 0.72 && !td.target.revealed) {
            td.target.revealed = true;
            td.target.el.classList.remove('gem-seed-hidden');
            td.target.el.classList.add('gem-seed-bloom');
          }
          if (p >= 0.92 && !td.sparksDone) {
            td.sparksDone = true;
            emitSoftSparks(td.target.cx, td.target.cy, td.color, 5);
          }

          if (p < 1.25) {
            const head = easeOutCubic(Math.min(1, p));
            const tail = easeOutCubic(clamp01((p - 0.36) / 0.85));
            const alpha = clamp01(1 - Math.max(0, p - 0.78) / 0.45) * 0.86;
            if (alpha > 0.01 && head > tail + 0.005) {
              const steps = 16;
              ctx.beginPath();
              for (let s = 0; s <= steps; s++) {
                const u = tail + (head - tail) * (s / steps);
                const pt = cubicPt(gemX, gemY, td.c1x, td.c1y, td.c2x, td.c2y, td.target.cx, td.target.cy, u);
                if (s === 0) ctx.moveTo(pt.x, pt.y);
                else ctx.lineTo(pt.x, pt.y);
              }
              // Soft luminous outer silk sheath + razor-fine bright liquid core
              ctx.strokeStyle = rgba(pal.silk, alpha * 0.28);
              ctx.lineWidth = 6.5;
              ctx.stroke();

              ctx.strokeStyle = rgba(td.color, alpha * 0.88);
              ctx.lineWidth = 1.6;
              ctx.stroke();

              if (p < 1.0) {
                const tip = cubicPt(gemX, gemY, td.c1x, td.c1y, td.c2x, td.c2y, td.target.cx, td.target.cy, head);
                const tg = ctx.createRadialGradient(tip.x, tip.y, 0.5, tip.x, tip.y, 11);
                tg.addColorStop(0, rgba(pal.core, alpha));
                tg.addColorStop(0.45, rgba(pal.silk, alpha * 0.45));
                tg.addColorStop(1, 'rgba(0,0,0,0)');
                ctx.fillStyle = tg;
                ctx.beginPath();
                ctx.arc(tip.x, tip.y, 11, 0, Math.PI * 2);
                ctx.fill();
              }
            }
          }
        }
      }

      for (let i = impactSparks.length - 1; i >= 0; i--) {
        const sp = impactSparks[i];
        sp.x += sp.vx * dt;
        sp.y += sp.vy * dt;
        sp.vx *= Math.pow(0.14, dt);
        sp.vy *= Math.pow(0.14, dt);
        sp.life -= sp.decay * dt;
        if (sp.life <= 0) {
          impactSparks.splice(i, 1);
          continue;
        }
        ctx.fillStyle = rgba(sp.color, sp.life * 0.85);
        ctx.beginPath();
        ctx.arc(sp.x, sp.y, sp.size * sp.life, 0, Math.PI * 2);
        ctx.fill();
      }

      if (elapsed > T_DONE - 480) {
        overlay.classList.add('intro-fading');
      }

      if (elapsed >= T_DONE) {
        cleanup();
        overlay.classList.add('hidden');
        overlay.classList.remove('intro-fading');
        targets.forEach((t) => t.el.classList.remove('gem-seed-hidden'));
        setTimeout(() => resetAllRevealClasses(), 420);
        return;
      }

      rafId = window.requestAnimationFrame(frame);
    }

    activeRun = { cancel: cleanup };
    rafId = window.requestAnimationFrame(frame);
  }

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
    document.getElementById('brand-logo-btn')?.addEventListener('click', () => playLaunchIntro(true));
    document.getElementById('top-prism-gem')?.addEventListener('click', () => playLaunchIntro(true));
    syncSkipCheckboxes();
    wireInteractiveSpotlight();
  }

  Object.assign(G, {
    playLaunchIntro,
    finishIntroImmediately,
    wireIntroControls,
    syncSkipCheckboxes,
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
