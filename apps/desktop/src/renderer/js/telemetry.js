(() => {
  const G = window.GSM_APP;

  let currentRangeHours = 1;
  let telemetryLoadSeq = 0;

  function formatPlaytimeLocal(totalSeconds) {
    const sec = Math.max(0, Math.floor(totalSeconds || 0));
    if (sec < 60) return `${sec}s`;
    const hours = Math.floor(sec / 3600);
    const mins = Math.floor((sec % 3600) / 60);
    if (hours > 0) return `${hours}h ${mins}m`;
    return `${mins}m`;
  }

  function renderSvgLineChart(containerId, labelId, points, extractor, colorHex, unit, minFloorZero = true) {
    const container = document.getElementById(containerId);
    const valEl = document.getElementById(labelId);
    if (!container || !valEl) return;

    const valid = points
      .map((p) => ({ ts: p.ts, val: extractor(p) }))
      .filter((d) => typeof d.val === 'number' && Number.isFinite(d.val));

    if (valid.length === 0) {
      valEl.textContent = '—';
      container.innerHTML = `<div class="chart-empty">${escapeHtml(G.t('tel.empty'))}</div>`;
      return;
    }

    const latest = valid[valid.length - 1].val;
    valEl.textContent = `${Number.isInteger(latest) ? latest : latest.toFixed(1)} ${unit}`.trim();
    const timeLocale = G.getLocale?.() === 'en' ? 'en-US' : 'zh-TW';

    if (valid.length === 1) {
      const t = new Date(valid[0].ts).toLocaleTimeString(timeLocale, { hour: '2-digit', minute: '2-digit' });
      container.innerHTML = `<div class="chart-empty">${escapeHtml(G.t('tel.singlePoint', { time: t, val: valEl.textContent }))}</div>`;
      return;
    }

    const w = 420;
    const h = 130;
    const padX = 10;
    const padY = 14;
    const values = valid.map((d) => d.val);
    let minV = minFloorZero ? 0 : Math.min(...values);
    let maxV = Math.max(...values);
    if (maxV <= minV) maxV = minV + 1;

    const coords = valid.map((d, idx) => {
      const x = padX + (idx / (valid.length - 1)) * (w - padX * 2);
      const y = h - padY - ((d.val - minV) / (maxV - minV)) * (h - padY * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });

    const firstX = padX;
    const lastX = w - padX;
    const baseY = h - padY;
    const areaPoints = `${firstX},${baseY} ${coords.join(' ')} ${lastX},${baseY}`;
    const gradId = `grad_${containerId}`;
    const startTime = new Date(valid[0].ts).toLocaleTimeString(timeLocale, { hour: '2-digit', minute: '2-digit' });
    const endTime = new Date(valid[valid.length - 1].ts).toLocaleTimeString(timeLocale, { hour: '2-digit', minute: '2-digit' });

    container.innerHTML = `
      <svg viewBox="0 0 ${w} ${h}" class="chart-svg" preserveAspectRatio="none">
        <defs>
          <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${colorHex}" stop-opacity="0.42" />
            <stop offset="100%" stop-color="${colorHex}" stop-opacity="0.02" />
          </linearGradient>
        </defs>
        <line x1="${padX}" y1="${baseY}" x2="${w - padX}" y2="${baseY}" stroke="rgba(255,255,255,0.1)" stroke-width="1" />
        <polygon points="${areaPoints}" fill="url(#${gradId})" />
        <polyline points="${coords.join(' ')}" fill="none" stroke="${colorHex}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
      <div class="chart-axis">
        <span>${startTime}</span>
        <span>${escapeHtml(G.t('tel.peak', { val: Number.isInteger(maxV) ? maxV : maxV.toFixed(1), unit }))}</span>
        <span>${endTime}</span>
      </div>
    `;
  }

  async function refreshTelemetryTab() {
    const seq = ++telemetryLoadSeq;
    const id = G.state.activeProfileId;
    if (!id) {
      ['chart-cpu', 'chart-ram', 'chart-latency', 'chart-players'].forEach((cid) => {
        const el = document.getElementById(cid);
        if (el) el.innerHTML = `<div class="chart-empty">${escapeHtml(G.t('common.selectServer'))}</div>`;
      });
      ['chart-val-cpu', 'chart-val-ram', 'chart-val-latency', 'chart-val-players'].forEach((lid) => {
        const el = document.getElementById(lid);
        if (el) el.textContent = '—';
      });
      const tbody = document.getElementById('stats-table-body');
      if (tbody) tbody.innerHTML = `<tr><td colspan="6" class="muted" style="text-align:center;">${escapeHtml(G.t('common.selectServer'))}</td></tr>`;
      return;
    }

    let points = [];
    let stats = [];
    try {
      [points, stats] = await Promise.all([
        window.gsm.getMetricsHistory(id, currentRangeHours),
        window.gsm.getPlayerStats(id),
      ]);
      if (seq !== telemetryLoadSeq || id !== G.state.activeProfileId) return;
    } catch (err) {
      if (seq !== telemetryLoadSeq || id !== G.state.activeProfileId) return;
      G.showToast(G.t('tel.loadFail', { err: G.translateError(err) }), 'error');
      return;
    }

    renderSvgLineChart('chart-cpu', 'chart-val-cpu', points || [], (p) => p.cpuPercent, '#60a5fa', '%');
    renderSvgLineChart('chart-ram', 'chart-val-ram', points || [], (p) => p.memoryMB, '#34d399', 'MB');
    renderSvgLineChart('chart-latency', 'chart-val-latency', points || [], (p) => p.latencyMs, '#facc15', 'ms');
    renderSvgLineChart('chart-players', 'chart-val-players', points || [], (p) => p.playerCount, '#c084fc', G.t('common.unitPeople'));

    const tbody = document.getElementById('stats-table-body');
    if (!tbody) return;
    tbody.innerHTML = '';

    if (!stats || stats.length === 0) {
      tbody.innerHTML = `<tr><td colspan="6" class="muted" style="text-align:center;">${escapeHtml(G.t('tel.statsEmpty'))}</td></tr>`;
      return;
    }

    const dateLocale = G.getLocale?.() === 'en' ? 'en-US' : 'zh-TW';
    for (const rowData of stats) {
      const tr = document.createElement('tr');
      const lastDate = rowData.lastSeen ? new Date(rowData.lastSeen).toLocaleString(dateLocale) : '—';
      tr.innerHTML = `
        <td><strong>${escapeHtml(rowData.name)}</strong></td>
        <td>${rowData.isOnline ? `<span class="prop-restart-badge" style="color:#34d399;border-color:rgba(52,211,153,0.4);background:rgba(52,211,153,0.12);">${escapeHtml(G.t('tel.onlineBadge'))}</span>` : `<span class="muted">${escapeHtml(G.t('tel.offlineBadge'))}</span>`}</td>
        <td>${formatPlaytimeLocal(rowData.totalPlaySeconds)}</td>
        <td>${escapeHtml(G.t('common.unitTimes', { count: Number(rowData.sessions) || 0 }))}</td>
        <td>${String(Math.max(0, Math.min(23, Number(rowData.peakHour) || 0))).padStart(2, '0')}:00</td>
        <td class="muted">${escapeHtml(lastDate)}</td>
      `;
      tbody.appendChild(tr);
    }
  }

  const escapeHtml = G.escapeHtml || ((str) =>
    String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;'));

  function wireTelemetryEvents() {
    document.querySelectorAll('#telemetry-range-tabs .subtab').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#telemetry-range-tabs .subtab').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        currentRangeHours = Number(btn.dataset.range) === 24 ? 24 : 1;
        void refreshTelemetryTab();
      });
    });

    document.getElementById('btn-telemetry-refresh')?.addEventListener('click', () => {
      void refreshTelemetryTab();
    });

    const pullLogBtn = document.getElementById('btn-telemetry-pull-log');
    pullLogBtn?.addEventListener('click', async () => {
      const id = G.state.activeProfileId;
      if (!id) {
        G.showToast(G.t('common.selectServer'), 'info');
        return;
      }
      pullLogBtn.disabled = true;
      try {
        G.showToast(G.t('files.logPulling'));
        const res = await window.gsm.pullLatestLog(id, 3);
        G.showToast(G.t('files.logsPulledMulti', { count: res.count || 1, dir: res.dirPath }), 'success');
      } catch (err) {
        G.showToast(G.t('files.logPullFail', { err: G.translateError(err) }), 'error');
      } finally {
        pullLogBtn.disabled = false;
      }
    });

    document.getElementById('btn-telemetry-open-logs')?.addEventListener('click', async () => {
      try {
        await window.gsm.openFolder({ kind: 'remoteLogs', profileId: G.state.activeProfileId || undefined });
      } catch (err) {
        G.showToast(G.translateError(err), 'error');
      }
    });

    const clearTelLogsBtn = document.getElementById('btn-telemetry-clear-logs');
    clearTelLogsBtn?.addEventListener('click', async () => {
      const id = G.state.activeProfileId;
      if (!confirm(G.t('files.confirmClearPulled'))) return;
      clearTelLogsBtn.disabled = true;
      try {
        const res = await window.gsm.clearPulledLogs(id || undefined);
        G.showToast(G.t('files.pulledCleared', { count: res?.deletedCount || 0 }), 'success');
      } catch (err) {
        G.showToast(G.t('common.failed', { err: G.translateError(err) }), 'error');
      } finally {
        clearTelLogsBtn.disabled = false;
      }
    });
  }

  Object.assign(G, { refreshTelemetryTab, wireTelemetryEvents });
})();
