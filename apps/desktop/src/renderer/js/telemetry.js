(() => {
  const G = window.GSM_APP;

  let currentRangeHours = 1;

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
      container.innerHTML = '<div class="chart-empty">尚無取樣資料（伺服器運行中每分鐘自動記錄）</div>';
      return;
    }

    const latest = valid[valid.length - 1].val;
    valEl.textContent = `${Number.isInteger(latest) ? latest : latest.toFixed(1)} ${unit}`.trim();

    if (valid.length === 1) {
      const t = new Date(valid[0].ts).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' });
      container.innerHTML = `<div class="chart-empty">已收集 1 筆資料（${t}：${valEl.textContent}），累積 2 筆以上將顯示曲線</div>`;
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
    const startTime = new Date(valid[0].ts).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' });
    const endTime = new Date(valid[valid.length - 1].ts).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' });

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
        <span>峰值：${Number.isInteger(maxV) ? maxV : maxV.toFixed(1)} ${unit}</span>
        <span>${endTime}</span>
      </div>
    `;
  }

  async function refreshTelemetryTab() {
    const id = G.state.activeProfileId;
    if (!id) {
      ['chart-cpu', 'chart-ram', 'chart-latency', 'chart-players'].forEach((cid) => {
        const el = document.getElementById(cid);
        if (el) el.innerHTML = '<div class="chart-empty">請先選擇伺服器</div>';
      });
      ['chart-val-cpu', 'chart-val-ram', 'chart-val-latency', 'chart-val-players'].forEach((lid) => {
        const el = document.getElementById(lid);
        if (el) el.textContent = '—';
      });
      const tbody = document.getElementById('stats-table-body');
      if (tbody) tbody.innerHTML = '<tr><td colspan="6" class="muted" style="text-align:center;">請先選擇伺服器</td></tr>';
      return;
    }

    let points = [];
    let stats = [];
    try {
      [points, stats] = await Promise.all([
        window.gsm.getMetricsHistory(id, currentRangeHours),
        window.gsm.getPlayerStats(id),
      ]);
    } catch (err) {
      G.showToast(`讀取監控統計失敗：${err.message}`, 'error');
      return;
    }

    renderSvgLineChart('chart-cpu', 'chart-val-cpu', points || [], (p) => p.cpuPercent, '#60a5fa', '%');
    renderSvgLineChart('chart-ram', 'chart-val-ram', points || [], (p) => p.memoryMB, '#34d399', 'MB');
    renderSvgLineChart('chart-latency', 'chart-val-latency', points || [], (p) => p.latencyMs, '#facc15', 'ms');
    renderSvgLineChart('chart-players', 'chart-val-players', points || [], (p) => p.playerCount, '#c084fc', '人');

    const tbody = document.getElementById('stats-table-body');
    if (!tbody) return;
    tbody.innerHTML = '';

    if (!stats || stats.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" class="muted" style="text-align:center;">尚無玩家上線時長統計，待玩家連線後會自動累計。</td></tr>';
      return;
    }

    for (const rowData of stats) {
      const tr = document.createElement('tr');
      const lastDate = rowData.lastSeen ? new Date(rowData.lastSeen).toLocaleString('zh-TW') : '—';
      tr.innerHTML = `
        <td><strong>${escapeHtml(rowData.name)}</strong></td>
        <td>${rowData.isOnline ? '<span class="prop-restart-badge" style="color:#34d399;border-color:rgba(52,211,153,0.4);background:rgba(52,211,153,0.12);">🟢 在線</span>' : '<span class="muted">離線</span>'}</td>
        <td>${formatPlaytimeLocal(rowData.totalPlaySeconds)}</td>
        <td>${Number(rowData.sessions) || 0} 次</td>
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
  }

  Object.assign(G, { refreshTelemetryTab, wireTelemetryEvents });
})();
