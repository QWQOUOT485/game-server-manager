(() => {
  const SKIP_KEY = 'gsm_agent_skip_intro';
  const PAL = {
    core: [240, 253, 250],
    silk: [110, 231, 183],
    deep: [15, 118, 110],
    bg: '#08090d',
  };

  function rgba(rgb, a) {
    return `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${Math.max(0, Math.min(1, a)).toFixed(3)})`;
  }
  function clamp01(v) { return Math.max(0, Math.min(1, v)); }
  function easeOutCubic(t) { const x = 1 - clamp01(t); return 1 - x * x * x; }
  function easeInOutQuart(t) {
    const x = clamp01(t);
    return x < 0.5 ? 8 * x * x * x * x : 1 - Math.pow(-2 * x + 2, 4) / 2;
  }

  let activeCancel = null;

  function isSkipAlways() { return localStorage.getItem(SKIP_KEY) === '1'; }

  function applyDiagonalClip(el, progress) {
    if (!el) return;
    if (progress <= 0.001) {
      el.style.clipPath = 'polygon(0% 0%, 0% 0%, 0% 0%)';
      el.style.webkitClipPath = 'polygon(0% 0%, 0% 0%, 0% 0%)';
      return;
    }
    if (progress >= 0.999) {
      el.style.clipPath = '';
      el.style.webkitClipPath = '';
      return;
    }
    const s = progress * 212;
    const poly = s <= 100
      ? `polygon(0% 0%, ${s.toFixed(2)}% 0%, 0% ${s.toFixed(2)}%)`
      : `polygon(0% 0%, 100% 0%, 100% ${(s - 100).toFixed(2)}%, ${(s - 100).toFixed(2)}% 100%, 0% 100%)`;
    el.style.clipPath = poly;
    el.style.webkitClipPath = poly;
  }

  function resetClasses() {
    const shell = document.querySelector('.shell');
    if (shell) { shell.style.clipPath = ''; shell.style.webkitClipPath = ''; }
    document.querySelectorAll('.gem-seed-hidden, .gem-seed-bloom').forEach((el) => {
      el.classList.remove('gem-seed-hidden', 'gem-seed-bloom');
    });
    document.getElementById('top-prism-gem')?.classList.remove('gem-pouring');
  }

  function finishNow() {
    if (activeCancel) { activeCancel(); activeCancel = null; }
    const overlay = document.getElementById('launch-intro');
    if (overlay) { overlay.classList.add('hidden'); overlay.classList.remove('intro-fading'); }
    resetClasses();
  }

  function playIntro(forceReplay = false) {
    const overlay = document.getElementById('launch-intro');
    const canvas = document.getElementById('intro-canvas');
    const shell = document.querySelector('.shell');
    if (!overlay || !canvas || !shell) return;

    const prefersReduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (!forceReplay && (isSkipAlways() || prefersReduced)) { finishNow(); return; }
    if (activeCancel) { activeCancel(); activeCancel = null; }

    const chk = document.getElementById('chk-intro-skip-always');
    if (chk) chk.checked = isSkipAlways();

    const ctx = canvas.getContext('2d');
    if (!ctx) { finishNow(); return; }

    let W = window.innerWidth;
    let H = window.innerHeight;
    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      W = window.innerWidth; H = window.innerHeight;
      canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
      canvas.style.width = `${W}px`; canvas.style.height = `${H}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();

    resetClasses();
    const cards = [];
    document.querySelectorAll('.shell > .card:not(.hidden)').forEach((el) => {
      const r = el.getBoundingClientRect();
      if (r.width > 8 && r.height > 8) {
        cards.push({ el, cx: r.left + r.width * 0.5, cy: r.top + Math.min(r.height * 0.35, 32), revealed: false });
      }
    });
    const gemEl = document.getElementById('top-prism-gem');
    const gemRect = gemEl ? gemEl.getBoundingClientRect() : { left: W * 0.5 - 12, top: 6, width: 24, height: 24 };
    const gemX = gemRect.left + gemRect.width * 0.5;
    const gemY = gemRect.top + gemRect.height * 0.5;

    cards.forEach((c) => c.el.classList.add('gem-seed-hidden'));
    applyDiagonalClip(shell, 0);
    overlay.classList.remove('hidden', 'intro-fading');

    const T_BURST = 240;
    const T_SWEEP_START = 680;
    const T_SWEEP_END = 1520;
    const T_GEM_START = 1420;
    const T_DONE = 2420;

    const ribbons = Array.from({ length: 12 }, (_, i) => ({
      angle: (i / 12) * Math.PI * 2 + (Math.random() - 0.5) * 0.25,
      curve: (Math.random() - 0.5) * 1.0,
      len: Math.max(W, H) * (0.28 + Math.random() * 0.3),
      width: 1.0 + Math.random() * 1.4,
      delay: Math.random() * 70,
      color: i % 3 === 0 ? PAL.core : PAL.silk,
    }));

    const cx0 = W * 0.5;
    const cy0 = H * 0.46;
    const motes = Array.from({ length: 96 }, () => {
      const ang = Math.random() * Math.PI * 2;
      const spd = 110 + Math.random() * 520;
      return {
        x: cx0, y: cy0, px: cx0, py: cy0,
        vx: Math.cos(ang) * spd, vy: Math.sin(ang) * spd,
        size: 1.1 + Math.random() * 1.9, alpha: 0.45 + Math.random() * 0.55,
        color: Math.random() < 0.35 ? PAL.core : PAL.silk, absorbed: false,
      };
    });

    const tendrils = cards.map((t, idx) => {
      const dx = t.cx - gemX;
      const dy = t.cy - gemY;
      return {
        target: t,
        startDelay: idx * 72,
        duration: 380 + Math.min(220, Math.hypot(dx, dy) * 0.2),
        c1x: gemX + dx * 0.16, c1y: gemY + Math.max(48, dy * 0.42),
        c2x: t.cx - dx * 0.18, c2y: t.cy - Math.min(60, Math.abs(dy) * 0.28),
        color: idx % 2 === 0 ? PAL.core : PAL.silk,
      };
    });

    function cubicPt(x0, y0, x1, y1, x2, y2, x3, y3, u) {
      const m = 1 - u; const m2 = m * m; const u2 = u * u;
      return {
        x: m2 * m * x0 + 3 * m2 * u * x1 + 3 * m * u2 * x2 + u2 * u * x3,
        y: m2 * m * y0 + 3 * m2 * u * y1 + 3 * m * u2 * y2 + u2 * u * y3,
      };
    }

    let cancelled = false;
    let rafId = 0;
    const startTs = performance.now();
    let prevTs = startTs;
    let gemTriggered = false;

    const onKey = (e) => {
      if (e.key === 'Escape' || e.key === ' ' || e.key === 'Enter') { e.preventDefault(); finishNow(); }
    };
    window.addEventListener('resize', resize);
    window.addEventListener('keydown', onKey);

    function cleanup() {
      cancelled = true;
      if (rafId) window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', resize);
      window.removeEventListener('keydown', onKey);
      activeCancel = null;
    }

    function frame(now) {
      if (cancelled) return;
      const dt = Math.min(0.05, Math.max(0.001, (now - prevTs) / 1000));
      prevTs = now;
      const elapsed = now - startTs;
      ctx.clearRect(0, 0, W, H);

      const sweepP = elapsed < T_SWEEP_START
        ? 0
        : elapsed < T_SWEEP_END + 100
          ? easeInOutQuart((elapsed - T_SWEEP_START) / (T_SWEEP_END - T_SWEEP_START))
          : 1;
      applyDiagonalClip(shell, sweepP);

      // Act 1: Core bloom & curved silk filaments
      if (elapsed < T_SWEEP_START + 200) {
        if (elapsed < T_BURST) {
          const p = easeOutCubic(elapsed / T_BURST);
          const r = 8 + p * 10;
          const halo = ctx.createRadialGradient(cx0, cy0, 1, cx0, cy0, r * 6);
          halo.addColorStop(0, rgba(PAL.core, 0.9 * p));
          halo.addColorStop(0.32, rgba(PAL.silk, 0.4 * p));
          halo.addColorStop(1, 'rgba(0,0,0,0)');
          ctx.fillStyle = halo; ctx.beginPath(); ctx.arc(cx0, cy0, r * 6, 0, Math.PI * 2); ctx.fill();
        } else {
          const bt = elapsed - T_BURST;
          ctx.lineCap = 'round';
          for (const rb of ribbons) {
            const rp = clamp01((bt - rb.delay) / 520);
            if (rp <= 0 || rp >= 1) continue;
            const head = easeOutCubic(rp);
            const tail = easeOutCubic(Math.max(0, (rp - 0.3) / 0.7));
            const alpha = Math.sin(rp * Math.PI) * 0.68;
            ctx.beginPath();
            for (let s = 0; s <= 12; s++) {
              const u = tail + (head - tail) * (s / 12);
              const dist = u * rb.len;
              const ang = rb.angle + rb.curve * u * u * 0.6;
              const px = cx0 + Math.cos(ang) * dist; const py = cy0 + Math.sin(ang) * dist;
              if (s === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
            }
            ctx.strokeStyle = rgba(rb.color, alpha); ctx.lineWidth = rb.width; ctx.stroke();
          }
        }
      }

      // Act 2: Diagonal sweep gathering dust
      if (elapsed >= T_BURST && elapsed < T_SWEEP_END + 240) {
        const sDiag = sweepP * 2.12;
        ctx.lineCap = 'round';
        for (const m of motes) {
          if (m.absorbed) continue;
          m.px = m.x; m.py = m.y;
          if (elapsed < T_SWEEP_START) {
            m.x += m.vx * dt; m.y += m.vy * dt;
            m.vx *= Math.pow(0.14, dt); m.vy *= Math.pow(0.14, dt);
          } else {
            const normSum = m.x / Math.max(1, W) + m.y / Math.max(1, H);
            const delta = sDiag - normSum;
            if (delta > 0.08 && sweepP > 0.05) {
              m.alpha -= dt * 4.5;
              if (m.alpha <= 0.02) { m.absorbed = true; continue; }
            } else if (delta > -0.45 && delta <= 0.08) {
              m.vx += (delta * W * 0.42) * 14 * dt; m.vy += (delta * H * 0.42) * 14 * dt;
              m.vx *= Math.pow(0.08, dt); m.vy *= Math.pow(0.08, dt);
              m.x += m.vx * dt; m.y += m.vy * dt;
            } else {
              m.x += m.vx * dt * 0.35; m.y += m.vy * dt * 0.35;
            }
          }
          if (m.alpha > 0.02) {
            ctx.strokeStyle = rgba(m.color, m.alpha * 0.6); ctx.lineWidth = m.size;
            ctx.beginPath(); ctx.moveTo(m.px, m.py); ctx.lineTo(m.x, m.y); ctx.stroke();
          }
        }
        if (sweepP > 0.01 && sweepP < 0.995) {
          const sPct = sweepP * 2.12;
          const x1 = sPct <= 1 ? sPct * W : W; const y1 = sPct <= 1 ? 0 : (sPct - 1) * H;
          const x2 = sPct <= 1 ? 0 : (sPct - 1) * W; const y2 = sPct <= 1 ? sPct * H : H;
          const fade = Math.sin(sweepP * Math.PI);
          ctx.save();
          ctx.strokeStyle = rgba(PAL.silk, 0.2 * fade); ctx.lineWidth = 34;
          ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
          ctx.strokeStyle = rgba(PAL.core, 0.82 * fade); ctx.lineWidth = 1.5;
          ctx.shadowColor = rgba(PAL.silk, 0.85); ctx.shadowBlur = 14;
          ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
          ctx.restore();
        }
      }

      // Act 3: Top jewel pours curved light streams to bloom each card
      if (elapsed >= T_GEM_START) {
        if (!gemTriggered) { gemTriggered = true; gemEl?.classList.add('gem-pouring'); }
        const gt = elapsed - T_GEM_START;
        const env = clamp01(gt / 180) * clamp01(1 - Math.max(0, gt - 580) / 400);
        if (env > 0.01) {
          const gg = ctx.createRadialGradient(gemX, gemY, 2, gemX, gemY, 64);
          gg.addColorStop(0, rgba(PAL.core, 0.8 * env));
          gg.addColorStop(0.38, rgba(PAL.silk, 0.3 * env));
          gg.addColorStop(1, 'rgba(0,0,0,0)');
          ctx.fillStyle = gg; ctx.beginPath(); ctx.arc(gemX, gemY, 64, 0, Math.PI * 2); ctx.fill();
        }
        ctx.lineCap = 'round';
        for (const td of tendrils) {
          const p = (gt - td.startDelay) / td.duration;
          if (p <= 0) continue;
          if (p >= 0.7 && !td.target.revealed) {
            td.target.revealed = true;
            td.target.el.classList.remove('gem-seed-hidden');
            td.target.el.classList.add('gem-seed-bloom');
          }
          if (p < 1.2) {
            const head = easeOutCubic(Math.min(1, p));
            const tail = easeOutCubic(clamp01((p - 0.35) / 0.82));
            const alpha = clamp01(1 - Math.max(0, p - 0.75) / 0.44) * 0.82;
            if (alpha > 0.01 && head > tail + 0.005) {
              ctx.beginPath();
              for (let s = 0; s <= 14; s++) {
                const pt = cubicPt(gemX, gemY, td.c1x, td.c1y, td.c2x, td.c2y, td.target.cx, td.target.cy, tail + (head - tail) * (s / 14));
                if (s === 0) ctx.moveTo(pt.x, pt.y); else ctx.lineTo(pt.x, pt.y);
              }
              ctx.strokeStyle = rgba(PAL.silk, alpha * 0.28); ctx.lineWidth = 5.5; ctx.stroke();
              ctx.strokeStyle = rgba(td.color, alpha * 0.88); ctx.lineWidth = 1.5; ctx.stroke();
              if (p < 1.0) {
                const tip = cubicPt(gemX, gemY, td.c1x, td.c1y, td.c2x, td.c2y, td.target.cx, td.target.cy, head);
                const tg = ctx.createRadialGradient(tip.x, tip.y, 0.5, tip.x, tip.y, 10);
                tg.addColorStop(0, rgba(PAL.core, alpha));
                tg.addColorStop(0.5, rgba(PAL.silk, alpha * 0.4));
                tg.addColorStop(1, 'rgba(0,0,0,0)');
                ctx.fillStyle = tg; ctx.beginPath(); ctx.arc(tip.x, tip.y, 10, 0, Math.PI * 2); ctx.fill();
              }
            }
          }
        }
      }

      if (elapsed > T_DONE - 360) overlay.classList.add('intro-fading');
      if (elapsed >= T_DONE) {
        cleanup();
        overlay.classList.add('hidden'); overlay.classList.remove('intro-fading');
        cards.forEach((c) => c.el.classList.remove('gem-seed-hidden'));
        setTimeout(resetClasses, 380);
        return;
      }
      rafId = window.requestAnimationFrame(frame);
    }

    activeCancel = cleanup;
    rafId = window.requestAnimationFrame(frame);
  }

  function wire() {
    document.getElementById('btn-intro-skip')?.addEventListener('click', finishNow);
    document.getElementById('chk-intro-skip-always')?.addEventListener('change', (e) => {
      localStorage.setItem(SKIP_KEY, e.target.checked ? '1' : '0');
    });
    document.getElementById('brand-mark-btn')?.addEventListener('click', () => playIntro(true));
    document.getElementById('top-prism-gem')?.addEventListener('click', () => playIntro(true));
    playIntro(false);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
  else wire();
})();
