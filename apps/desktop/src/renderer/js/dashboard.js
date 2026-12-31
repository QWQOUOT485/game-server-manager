(() => {
  const G = window.GSM_APP;

  let openMenuTargetId = null;
  let pendingServerAction = null;

  function closeProfileMenu() {
    const menu = document.getElementById('profile-context-menu');
    if (menu) {
      menu.classList.add('hidden');
      menu.innerHTML = '';
    }
    if (openMenuTargetId) {
      openMenuTargetId = null;
      document.querySelectorAll('.profile-menu-btn.menu-open').forEach((el) => {
        el.classList.remove('menu-open');
      });
    }
  }

  function closeServerActionModal() {
    pendingServerAction = null;
    document.getElementById('modal-server-action')?.classList.add('hidden');
  }

  function openServerActionModal(cfg) {
    const modal = document.getElementById('modal-server-action');
    if (!modal) return;
    pendingServerAction = cfg.onConfirm;
    document.getElementById('sa-title').textContent = cfg.title;
    document.getElementById('sa-desc').textContent = cfg.desc;

    const pathBox = document.getElementById('sa-path-box');
    if (cfg.pathText) {
      pathBox.textContent = cfg.pathText;
      pathBox.classList.remove('hidden');
    } else {
      pathBox.textContent = '';
      pathBox.classList.add('hidden');
    }

    const checkWrap = document.getElementById('sa-danger-check-wrap');
    const checkInput = document.getElementById('sa-danger-check');
    const confirmBtn = document.getElementById('sa-confirm');

    checkInput.checked = false;
    if (cfg.requireCheck) {
      checkWrap.classList.remove('hidden');
      confirmBtn.disabled = true;
    } else {
      checkWrap.classList.add('hidden');
      confirmBtn.disabled = false;
    }

    confirmBtn.textContent = cfg.confirmLabel || G.t('btn.confirm');
    confirmBtn.className = `btn ${cfg.confirmClass || 'btn-danger'}`;
    modal.classList.remove('hidden');
  }

  async function afterProfileRemoved(removedId) {
    G.state.profiles = G.state.profiles.filter((x) => x.id !== removedId);
    G.state.remoteServers = (G.state.remoteServers || []).filter((r) => r.remoteId !== removedId);
    G.state.snapshots.delete(removedId);
    G.state.logs.delete(removedId);

    if (G.state.activeProfileId === removedId) {
      G.state.activeProfileId =
        G.state.profiles[0]?.id || G.state.remoteServers[0]?.remoteId || null;
    }

    G.renderSidebar();
    G.renderHeaderAndMetrics();
    if (G.state.activeProfileId) {
      await G.selectProfile(G.state.activeProfileId);
    } else {
      G.populateProfileForm(null);
      G.populateScheduleForm(null);
      G.renderConsole();
      G.renderQuickCommands();
      await Promise.all([
        G.refreshBackups?.(),
        G.refreshPlayersTab?.(),
        G.refreshFilesTab?.(),
        G.refreshTelemetryTab?.(),
      ]);
    }
  }

  function buildMenuItems(item, isRemote) {
    const p = isRemote ? item.profile : item;
    const snap = G.state.snapshots.get(p.id) || (isRemote ? item.snapshot : undefined);
    const st = snap?.state || 'offline';
    const workingDir = (p.launch?.workingDir || '').trim();
    const items = [];

    if (isRemote) {
      items.push({
        label: G.t('menu.disconnectNode'),
        sub: G.t('menu.disconnectNodeSub', { name: item.nodeName }),
        onClick: async () => {
          try {
            await window.gsm.disconnectNode(item.nodeId);
            G.showToast(G.t('toast.nodeDisconnected', { name: item.nodeName }), 'info');
          } catch (err) {
            G.showToast(G.t('toast.disconnectFailed', { err: G.translateError(err) }), 'error');
          }
        },
      });
      items.push({
        label: G.t('menu.unpairNode'),
        sub: G.t('menu.unpairNodeSub', { name: item.nodeName }),
        onClick: () => {
          openServerActionModal({
            title: G.t('menu.unpairNodeTitle', { name: item.nodeName }),
            desc: G.t('menu.unpairNodeDesc'),
            confirmLabel: G.t('menu.unpairNodeConfirm'),
            confirmClass: 'btn-warning',
            onConfirm: async () => {
              await window.gsm.removeNode(item.nodeId);
              G.showToast(G.t('toast.nodeUnpaired', { name: item.nodeName }), 'info');
            },
          });
        },
      });
      items.push({ divider: true });
      items.push({
        label: G.t('menu.deleteRemoteHosting'),
        sub: G.t('menu.deleteRemoteHostingSub'),
        onClick: () => {
          openServerActionModal({
            title: G.t('menu.deleteRemoteHostingTitle', { name: p.name }),
            desc: G.t('menu.deleteRemoteHostingDesc', { node: item.nodeName }),
            confirmLabel: G.t('menu.deleteHostingConfirm'),
            confirmClass: 'btn-warning',
            onConfirm: async () => {
              await window.gsm.deleteProfile(item.remoteId, { deleteFiles: false });
              G.showToast(G.t('toast.remoteHostingDeleted', { name: p.name }), 'success');
              await afterProfileRemoved(item.remoteId);
            },
          });
        },
      });
      items.push({
        label: G.t('menu.deleteFiles'),
        sub: workingDir ? G.t('menu.deleteRemoteFilesSub') : G.t('menu.deleteRemoteFilesNoDir'),
        danger: true,
        disabled: !workingDir,
        onClick: () => {
          openServerActionModal({
            title: G.t('menu.deleteRemoteFilesTitle', { name: p.name }),
            desc: G.t('menu.deleteRemoteFilesDesc', { node: item.nodeName }),
            pathText: G.t('menu.deleteRemoteFilesPath', {
              node: item.nodeName,
              host: item.nodeHost,
              port: item.nodePort,
              path: workingDir,
            }),
            requireCheck: true,
            confirmLabel: G.t('menu.deleteFilesConfirm'),
            confirmClass: 'btn-danger',
            onConfirm: async () => {
              await window.gsm.deleteProfile(item.remoteId, { deleteFiles: true });
              G.showToast(G.t('toast.remoteFilesDeleted', { name: p.name }), 'success');
              await afterProfileRemoved(item.remoteId);
            },
          });
        },
      });
      return items;
    }

    if (workingDir) {
      const isEnabled = p.enabled !== false;
      items.push(
        isEnabled
          ? {
              label: G.t('menu.disconnect'),
              sub: G.t('menu.disconnectSub'),
              onClick: async () => {
                if (snap?.managedByApp && st !== 'offline') {
                  G.showToast(G.t('menu.disconnectRunningErr'), 'error');
                  return;
                }
                try {
                  const saved = await window.gsm.upsertProfile({ ...p, enabled: false });
                  G.syncUpsertedProfile(saved);
                  if (G.state.activeProfileId === saved.id) {
                    const cb = document.getElementById('pf-enabled');
                    if (cb) cb.checked = false;
                  }
                  G.renderSidebar();
                  G.renderHeaderAndMetrics();
                  G.showToast(G.t('toast.localDisconnected', { name: p.name }), 'info');
                } catch (err) {
                  G.showToast(G.t('toast.disconnectFailed', { err: G.translateError(err) }), 'error');
                }
              },
            }
          : {
              label: G.t('menu.reconnect'),
              sub: G.t('menu.reconnectSub'),
              onClick: async () => {
                try {
                  const saved = await window.gsm.upsertProfile({ ...p, enabled: true });
                  G.syncUpsertedProfile(saved);
                  if (G.state.activeProfileId === saved.id) {
                    const cb = document.getElementById('pf-enabled');
                    if (cb) cb.checked = true;
                  }
                  G.renderSidebar();
                  G.renderHeaderAndMetrics();
                  G.showToast(G.t('toast.localReconnected', { name: p.name }), 'success');
                } catch (err) {
                  G.showToast(G.t('toast.reconnectFailed', { err: G.translateError(err) }), 'error');
                }
              },
            }
      );
      items.push({
        label: G.t('menu.deleteHosting'),
        sub: G.t('menu.deleteHostingSub'),
        onClick: () => {
          openServerActionModal({
            title: G.t('menu.deleteHostingTitle', { name: p.name }),
            desc: G.t('menu.deleteHostingDesc'),
            confirmLabel: G.t('menu.deleteHostingConfirm'),
            confirmClass: 'btn-warning',
            onConfirm: async () => {
              await window.gsm.deleteProfile(p.id, { deleteFiles: false });
              G.showToast(G.t('toast.hostingDeleted', { name: p.name }), 'success');
              await afterProfileRemoved(p.id);
            },
          });
        },
      });
      items.push({ divider: true });
      items.push({
        label: G.t('menu.deleteFiles'),
        sub: G.t('menu.deleteLocalFilesSub'),
        danger: true,
        onClick: () => {
          openServerActionModal({
            title: G.t('menu.deleteLocalFilesTitle', { name: p.name }),
            desc: G.t('menu.deleteLocalFilesDesc'),
            pathText: G.t('menu.deleteLocalFilesPath', { path: workingDir }),
            requireCheck: true,
            confirmLabel: G.t('menu.deleteFilesConfirm'),
            confirmClass: 'btn-danger',
            onConfirm: async () => {
              await window.gsm.deleteProfile(p.id, { deleteFiles: true });
              G.showToast(G.t('toast.filesDeleted', { name: p.name }), 'success');
              await afterProfileRemoved(p.id);
            },
          });
        },
      });
      return items;
    }

    // Monitor-only local profile (e.g. LAN scan import, no workingDir)
    items.push({
      label: G.t('menu.disconnect'),
      sub: G.t('menu.disconnectMonitorSub'),
      onClick: () => {
        openServerActionModal({
          title: G.t('menu.disconnectMonitorTitle', { name: p.name }),
          desc: G.t('menu.disconnectMonitorDesc'),
          confirmLabel: G.t('menu.disconnectMonitorConfirm'),
          confirmClass: 'btn-warning',
          onConfirm: async () => {
            await window.gsm.deleteProfile(p.id, { deleteFiles: false });
            G.showToast(G.t('toast.monitorDisconnected', { name: p.name }), 'info');
            await afterProfileRemoved(p.id);
          },
        });
      },
    });
    items.push({
      label: G.t('menu.deleteFiles'),
      sub: G.t('menu.deleteMonitorDisabledSub'),
      danger: true,
      disabled: true,
    });
    return items;
  }

  function openProfileMenu(anchorRect, item, isRemote, triggerBtn) {
    const p = isRemote ? item.profile : item;
    if (openMenuTargetId === p.id) {
      closeProfileMenu();
      return;
    }
    closeProfileMenu();

    const menu = document.getElementById('profile-context-menu');
    if (!menu) return;

    const actions = buildMenuItems(item, isRemote);
    menu.innerHTML = '';
    for (const act of actions) {
      if (act.divider) {
        const div = document.createElement('div');
        div.className = 'context-menu-divider';
        menu.appendChild(div);
        continue;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `context-menu-item ${act.danger ? 'danger' : ''}`;
      btn.setAttribute('role', 'menuitem');
      btn.disabled = Boolean(act.disabled);

      const title = document.createElement('span');
      title.className = 'context-menu-item-title';
      title.textContent = act.label;
      btn.appendChild(title);

      if (act.sub) {
        const sub = document.createElement('span');
        sub.className = 'context-menu-item-sub';
        sub.textContent = act.sub;
        btn.appendChild(sub);
      }

      if (!act.disabled && act.onClick) {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          closeProfileMenu();
          void act.onClick();
        });
      }
      menu.appendChild(btn);
    }

    menu.classList.remove('hidden');
    openMenuTargetId = p.id;
    triggerBtn?.classList.add('menu-open');

    const pad = 8;
    const menuRect = menu.getBoundingClientRect();
    let left = anchorRect.left;
    let top = anchorRect.bottom + 4;
    if (left + menuRect.width + pad > window.innerWidth) {
      left = Math.max(pad, window.innerWidth - menuRect.width - pad);
    }
    if (top + menuRect.height + pad > window.innerHeight) {
      top = Math.max(pad, anchorRect.top - menuRect.height - 4);
    }
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  }

  function renderSidebarGroup(container, title, items, isRemote) {
    if (items.length === 0) return;
    const header = document.createElement('div');
    header.className = 'sidebar-group-title';
    header.textContent = title;
    container.appendChild(header);

    for (const item of items) {
      const p = isRemote ? item.profile : item;
      const snap = G.state.snapshots.get(p.id) || (isRemote ? item.snapshot : undefined);
      const st = snap?.state || 'offline';
      const isDisabled = !isRemote && p.enabled === false;

      const row = document.createElement('div');
      row.className = `profile-item ${p.id === G.state.activeProfileId && !G.state.isNewDraft ? 'active' : ''} ${isDisabled ? 'is-disabled' : ''}`;
      row.setAttribute('role', 'button');
      row.setAttribute('tabindex', '0');

      const menuBtn = document.createElement('button');
      menuBtn.type = 'button';
      menuBtn.className = `profile-menu-btn ${openMenuTargetId === p.id ? 'menu-open' : ''}`;
      menuBtn.title = G.t('sidebar.moreActions');
      menuBtn.setAttribute('aria-label', G.t('sidebar.moreActions'));
      menuBtn.textContent = '⋮';
      menuBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openProfileMenu(menuBtn.getBoundingClientRect(), item, isRemote, menuBtn);
      });

      const dot = document.createElement('span');
      dot.className = `dot ${isDisabled ? 'offline' : st}`;

      const meta = document.createElement('div');
      meta.className = 'profile-item-meta';

      const nameEl = document.createElement('div');
      nameEl.className = 'profile-item-name';
      nameEl.textContent = p.name;

      const subEl = document.createElement('div');
      subEl.className = 'profile-item-sub';
      const playerInfo = isDisabled
        ? G.t('sidebar.disconnected')
        : st === 'online' || st === 'closing'
          ? G.t('sidebar.onlinePlayers', { count: snap?.playerCount ?? 0 })
          : G.STATE_LABEL[st];
      subEl.textContent = isRemote
        ? `${item.nodeName} · ${playerInfo}`
        : `${snap?.version || p.adapter.toUpperCase()} · ${playerInfo}`;

      meta.append(nameEl, subEl);
      row.append(menuBtn, dot, meta);

      row.addEventListener('click', () => {
        closeProfileMenu();
        void G.selectProfile(p.id);
      });
      row.addEventListener('keydown', (e) => {
        if (e.target !== row) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          void G.selectProfile(p.id);
        }
      });
      row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        openProfileMenu(
          { left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY },
          item,
          isRemote,
          menuBtn
        );
      });

      container.appendChild(row);
    }
  }

  function renderSidebar() {
    const list = document.getElementById('profile-list');
    list.innerHTML = '';

    const remoteServers = G.state.remoteServers || [];
    if (G.state.profiles.length === 0 && remoteServers.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'muted';
      empty.style.padding = '12px 4px';
      empty.textContent = G.t('sidebar.empty');
      list.appendChild(empty);
    } else {
      if (G.state.profiles.length > 0) {
        renderSidebarGroup(list, G.t('sidebar.group.local'), G.state.profiles, false);
      }
      if (remoteServers.length > 0) {
        renderSidebarGroup(list, G.t('sidebar.group.remote'), remoteServers, true);
      }
    }

    const agent = G.state.services.agentServer || {};
    const nodeCount = (G.state.nodes || []).length;
    const onlineNodes = (G.state.nodes || []).filter((n) => n.state === 'online').length;
    const agentDot = document.getElementById('agent-dot');
    const agentDetail = document.getElementById('agent-detail');
    if (agentDot) agentDot.className = `dot ${agent.running || onlineNodes > 0 ? 'online' : 'offline'}`;
    if (agentDetail) {
      agentDetail.textContent =
        nodeCount > 0
          ? G.t('sidebar.agent.paired', {
              online: onlineNodes,
              total: nodeCount,
              port: agent.port || 3456,
            })
          : agent.running
            ? G.t('sidebar.agent.portIdle', { port: agent.port || 3456 })
            : agent.error || G.t('sidebar.agent.stopped');
      agentDetail.title = !agent.running && agent.error ? agent.error : '';
    }

    const dc = G.state.services.discordBot || {};
    document.getElementById('discord-dot').className = `dot ${dc.running ? 'online' : 'offline'}`;
    document.getElementById('discord-detail').textContent = dc.running
      ? dc.tag || G.t('sidebar.discord.online')
      : dc.error || G.t('sidebar.discord.disabled');
  }

  function renderHeaderAndMetrics() {
    const profile = G.getActiveProfile();
    const snap = G.getActiveSnapshot();

    const nameEl = document.getElementById('active-name');
    const pillEl = document.getElementById('active-state-pill');
    const stateTextEl = document.getElementById('active-state-text');
    const managedTag = document.getElementById('active-managed-tag');
    const subtitleEl = document.getElementById('active-subtitle');

    const btnStart = document.getElementById('btn-start');
    const btnSave = document.getElementById('btn-save');
    const btnBackup = document.getElementById('btn-backup');
    const btnRestart = document.getElementById('btn-restart');
    const btnStop = document.getElementById('btn-stop');

    if (!profile || G.state.isNewDraft) {
      nameEl.textContent = G.t(G.state.isNewDraft ? 'topbar.newDraftTitle' : 'topbar.noSelection');
      pillEl.className = 'state-pill offline';
      pillEl.querySelector('.dot').className = 'dot offline';
      stateTextEl.textContent = '—';
      managedTag.classList.add('hidden');
      subtitleEl.textContent = G.t(G.state.isNewDraft ? 'topbar.newDraftSub' : 'topbar.noSelectionSub');
      [btnStart, btnSave, btnBackup, btnRestart, btnStop].forEach((b) => (b.disabled = true));
      document.getElementById('metric-state').textContent = '—';
      document.getElementById('metric-state-sub').textContent = G.t('metric.waitSelect');
      document.getElementById('metric-players').textContent = '—';
      document.getElementById('metric-players-list').textContent = '—';
      document.getElementById('metric-resources').textContent = '—';
      document.getElementById('metric-uptime').textContent = '—';
      document.getElementById('metric-version').textContent = '—';
      document.getElementById('metric-latency').textContent = '—';
      return;
    }

    const st = snap?.state || 'offline';
    nameEl.textContent = profile.name;
    pillEl.className = `state-pill ${st}`;
    pillEl.querySelector('.dot').className = `dot ${st}`;

    let stateDisplay = G.STATE_LABEL[st];
    if (st === 'closing' && snap?.closing) {
      const secs = Math.max(0, Math.ceil((new Date(snap.closing.until).getTime() - Date.now()) / 1000));
      stateDisplay = G.t('state.closingCountdown', { sec: secs });
    }
    stateTextEl.textContent = stateDisplay;

    if (st !== 'offline' && snap && !snap.managedByApp) {
      managedTag.classList.remove('hidden');
    } else {
      managedTag.classList.add('hidden');
    }

    const activePort = snap?.port || profile.network.port;
    const remoteMeta = profile._remoteNode;
    subtitleEl.textContent = remoteMeta
      ? G.t('topbar.remoteSub', {
          nodeName: remoteMeta.nodeName,
          host: remoteMeta.nodeHost,
          port: remoteMeta.nodePort,
          srvPort: activePort,
        })
      : `${profile.adapter.toUpperCase()} · ${profile.network.host}:${activePort} (${profile.network.protocol.toUpperCase()}) · ${profile.launch.workingDir || G.t('topbar.noPath')}`;

    const isMonitorOnly = !profile._remoteNode && !(profile.launch?.workingDir || '').trim() && !(profile.launch?.executable || '').trim();
    const isBackupBlocked =
      !profile.backup?.enabled || Boolean(snap?.backingUp) || st === 'starting' || st === 'closing';
    btnStart.disabled = st !== 'offline' || isMonitorOnly;
    btnSave.disabled = st === 'offline';
    btnBackup.disabled = isBackupBlocked;
    const btnBackupLabel = btnBackup.querySelector('[data-i18n]') || btnBackup;
    btnBackupLabel.textContent = snap?.backingUp ? G.t('btn.backupBusy') : G.t('btn.backup');
    btnRestart.disabled = st === 'offline' || st === 'closing';
    btnStop.disabled = st === 'offline' || st === 'closing';
    const backupNowBtn = document.getElementById('btn-backup-now');
    if (backupNowBtn) {
      backupNowBtn.disabled = isBackupBlocked;
      backupNowBtn.textContent = snap?.backingUp ? G.t('btn.backupBusy') : G.t('backups.createNow');
    }

    document.getElementById('metric-state').textContent = stateDisplay;
    document.getElementById('metric-state-sub').textContent =
      st === 'closing' && snap?.closing?.message
        ? snap.closing.message
        : snap?.managedByApp
          ? G.t('metric.managed', { pid: snap.pid || '—' })
          : st === 'online'
            ? G.t('metric.external')
            : G.t('metric.ready');

    const countText =
      snap?.maxPlayers != null
        ? `${snap.playerCount} / ${snap.maxPlayers}`
        : `${snap?.playerCount ?? 0}`;
    document.getElementById('metric-players').textContent = countText;
    document.getElementById('metric-players-list').textContent =
      snap?.players?.length > 0
        ? snap.players.map((p) => (p.level != null ? `${p.name}(Lv.${p.level})` : p.name)).join(', ')
        : G.t('metric.noPlayers');

    const mem = snap?.metrics?.memoryMB != null ? `${snap.metrics.memoryMB} MB` : '—';
    const cpu = snap?.metrics?.cpuPercent != null ? `${snap.metrics.cpuPercent}% CPU` : '';
    document.getElementById('metric-resources').textContent = cpu ? `${mem} · ${cpu}` : mem;
    document.getElementById('metric-uptime').textContent =
      snap?.metrics?.uptimeSec != null
        ? G.t('metric.uptime', { dur: G.formatDuration(snap.metrics.uptimeSec) })
        : G.t('metric.noProc');

    const versionText = snap?.version
      ? snap.version
      : profile.adapter === 'minecraft'
        ? G.t('metric.noCoreVersion')
        : G.t('metric.noVersion');
    document.getElementById('metric-version').textContent = versionText;

    let latencyText = G.t('metric.latOffline');
    if (st === 'online' || st === 'closing') {
      if (snap?.latencyMs != null) {
        latencyText = G.t('metric.latValue', { ms: snap.latencyMs });
      } else if (snap?.probeError) {
        latencyText = G.t('metric.latErr', { err: snap.probeError });
      } else {
        latencyText = G.t('metric.latMeasuring');
      }
    } else if (st === 'starting') {
      latencyText = G.t('metric.latStarting');
    }
    document.getElementById('metric-latency').textContent = latencyText;
  }

  function createLogRow(evt) {
    const row = document.createElement('div');
    row.className = `log-line log-${evt.level || 'info'}`;
    const time = new Date(evt.timestamp).toLocaleTimeString('zh-TW', { hour12: false });
    const timeSpan = document.createElement('span');
    timeSpan.className = 'log-time';
    timeSpan.textContent = `[${time}]`;
    row.appendChild(timeSpan);
    row.appendChild(document.createTextNode(evt.line));
    return row;
  }

  function renderConsole() {
    const container = document.getElementById('console-output');
    const filter = document.getElementById('console-filter').value.trim().toLowerCase();
    const autoScroll = document.getElementById('console-autoscroll').checked;
    const wasAtBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 40;

    const entries = G.state.logs.get(G.state.activeProfileId) || [];
    container.innerHTML = '';

    for (const evt of entries) {
      if (filter && !evt.line.toLowerCase().includes(filter)) continue;
      container.appendChild(createLogRow(evt));
    }

    if (autoScroll && wasAtBottom) {
      container.scrollTop = container.scrollHeight;
    }
  }

  function appendConsoleLine(evt) {
    let arr = G.state.logs.get(evt.profileId);
    if (!arr) {
      arr = [];
      G.state.logs.set(evt.profileId, arr);
    }
    arr.push(evt);
    if (arr.length > 600) {
      arr.splice(0, arr.length - 600);
    }

    if (evt.profileId !== G.state.activeProfileId) return;
    const filter = document.getElementById('console-filter').value.trim().toLowerCase();
    if (filter && !evt.line.toLowerCase().includes(filter)) return;

    const container = document.getElementById('console-output');
    const autoScroll = document.getElementById('console-autoscroll').checked;
    const wasAtBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 40;
    container.appendChild(createLogRow(evt));
    while (container.children.length > 600) {
      container.firstElementChild?.remove();
    }
    if (autoScroll && wasAtBottom) {
      container.scrollTop = container.scrollHeight;
    }
  }

  function openShutdownModal(mode) {
    const profile = G.getActiveProfile();
    if (!profile) return;
    G.state.modalAction = mode;
    const title = document.getElementById('modal-shutdown-title');
    const secInput = document.getElementById('sd-seconds');
    const msgInput = document.getElementById('sd-message');
    const confirmBtn = document.getElementById('sd-confirm');

    title.textContent = G.t(mode === 'restart' ? 'sd.titleRestart' : 'sd.titleStop');
    secInput.value = profile.adapterOptions?.defaultShutdownCountdownSec ?? 30;
    msgInput.value =
      mode === 'restart'
        ? G.t('sd.defaultRestartMsg')
        : profile.adapterOptions?.defaultShutdownMessage || G.t('sd.defaultStopMsg');
    confirmBtn.textContent = G.t(mode === 'restart' ? 'sd.confirmRestart' : 'sd.confirmStop');
    confirmBtn.className = mode === 'restart' ? 'btn btn-warning' : 'btn btn-danger';
    document.getElementById('modal-shutdown').classList.remove('hidden');
  }

  function wireDashboardEvents() {
    document.getElementById('btn-start').addEventListener('click', async () => {
      const id = G.state.activeProfileId;
      if (!id) return;
      try {
        await window.gsm.startServer(id);
        G.showToast(G.t('toast.startSent'), 'success');
      } catch (err) {
        G.showToast(G.translateError(err), 'error');
      }
    });

    document.getElementById('btn-save').addEventListener('click', async () => {
      const id = G.state.activeProfileId;
      if (!id) return;
      try {
        await window.gsm.saveWorld(id);
        G.showToast(G.t('toast.saveSent'), 'success');
      } catch (err) {
        G.showToast(G.translateError(err), 'error');
      }
    });

    document.getElementById('btn-backup').addEventListener('click', async () => {
      const id = G.state.activeProfileId;
      if (!id) return;
      const btn = document.getElementById('btn-backup');
      const nowBtn = document.getElementById('btn-backup-now');
      if (btn) {
        btn.disabled = true;
        const lbl = btn.querySelector('[data-i18n]') || btn;
        lbl.textContent = G.t('btn.backupBusy');
      }
      if (nowBtn) {
        nowBtn.disabled = true;
        nowBtn.textContent = G.t('btn.backupBusy');
      }
      try {
        G.showToast(G.t('toast.backupStarted'));
        const rec = await window.gsm.createBackup(id);
        G.showToast(G.t('toast.backupDone', { name: rec.fileName }), 'success');
        await G.refreshBackups();
      } catch (err) {
        G.showToast(G.translateError(err), 'error');
      } finally {
        G.renderHeaderAndMetrics();
        await G.refreshBackups();
      }
    });

    document.getElementById('btn-console-pull-log')?.addEventListener('click', async () => {
      const id = G.state.activeProfileId;
      if (!id) {
        G.showToast(G.t('common.selectServer'), 'info');
        return;
      }
      const pullBtn = document.getElementById('btn-console-pull-log');
      if (pullBtn) pullBtn.disabled = true;
      try {
        G.showToast(G.t('files.logPulling'));
        const res = await window.gsm.pullLatestLog(id, 3);
        G.showToast(G.t('files.logsPulledMulti', { count: res.count || 1, dir: res.dirPath }), 'success');
      } catch (err) {
        G.showToast(G.t('files.logPullFail', { err: G.translateError(err) }), 'error');
      } finally {
        if (pullBtn) pullBtn.disabled = false;
      }
    });

    document.getElementById('btn-stop').addEventListener('click', () => openShutdownModal('stop'));
    document.getElementById('btn-restart').addEventListener('click', () => openShutdownModal('restart'));

    document.getElementById('sd-cancel').addEventListener('click', () => {
      document.getElementById('modal-shutdown').classList.add('hidden');
    });

    document.getElementById('sd-confirm').addEventListener('click', async () => {
      const id = G.state.activeProfileId;
      if (!id) return;
      const countdownSec = Math.max(0, Number(document.getElementById('sd-seconds').value || 30));
      const message = document.getElementById('sd-message').value.trim();
      document.getElementById('modal-shutdown').classList.add('hidden');

      try {
        if (G.state.modalAction === 'restart') {
          G.showToast(G.t('toast.restartCountdown', { sec: countdownSec }));
          await window.gsm.restartServer(id, { countdownSec, message });
        } else {
          G.showToast(G.t('toast.stopCountdown', { sec: countdownSec }));
          await window.gsm.stopServer(id, { countdownSec, message });
        }
      } catch (err) {
        G.showToast(G.translateError(err), 'error');
      }
    });

    document.getElementById('console-filter').addEventListener('input', renderConsole);
    document.getElementById('btn-console-clear').addEventListener('click', () => {
      if (G.state.activeProfileId) {
        G.state.logs.set(G.state.activeProfileId, []);
        renderConsole();
      }
    });

    const consoleInput = document.getElementById('console-input');
    consoleInput.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowUp' && G.state.cmdHistory.length > 0) {
        e.preventDefault();
        G.state.cmdHistoryIndex = Math.min(
          G.state.cmdHistory.length - 1,
          G.state.cmdHistoryIndex + 1
        );
        consoleInput.value =
          G.state.cmdHistory[G.state.cmdHistory.length - 1 - G.state.cmdHistoryIndex] || '';
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        G.state.cmdHistoryIndex = Math.max(-1, G.state.cmdHistoryIndex - 1);
        consoleInput.value =
          G.state.cmdHistoryIndex === -1
            ? ''
            : G.state.cmdHistory[G.state.cmdHistory.length - 1 - G.state.cmdHistoryIndex] || '';
      }
    });

    document.getElementById('console-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = G.state.activeProfileId;
      const cmd = consoleInput.value.trim();
      if (!id || !cmd) return;
      G.state.cmdHistory.push(cmd);
      G.state.cmdHistoryIndex = -1;
      consoleInput.value = '';
      try {
        await window.gsm.sendCommand(id, cmd);
      } catch (err) {
        G.showToast(G.translateError(err), 'error');
      }
    });

    // Sidebar context menu close listeners
    document.addEventListener('click', (e) => {
      const menu = document.getElementById('profile-context-menu');
      if (menu && !menu.classList.contains('hidden') && !menu.contains(e.target)) {
        closeProfileMenu();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeProfileMenu();
        closeServerActionModal();
        document.getElementById('modal-shutdown')?.classList.add('hidden');
        document.getElementById('modal-quickcmd-params')?.classList.add('hidden');
        document.getElementById('modal-quickcmd-mgr')?.classList.add('hidden');
      }
    });
    document.getElementById('modal-shutdown')?.querySelector('.modal-backdrop')?.addEventListener('click', () => {
      document.getElementById('modal-shutdown')?.classList.add('hidden');
    });
    document.getElementById('modal-quickcmd-params')?.querySelector('.modal-backdrop')?.addEventListener('click', () => {
      document.getElementById('modal-quickcmd-params')?.classList.add('hidden');
    });
    document.getElementById('modal-quickcmd-mgr')?.querySelector('.modal-backdrop')?.addEventListener('click', () => {
      document.getElementById('modal-quickcmd-mgr')?.classList.add('hidden');
    });
    document.getElementById('profile-list')?.addEventListener('scroll', closeProfileMenu);
    window.addEventListener('resize', closeProfileMenu);

    // Server action confirm modal listeners
    document.getElementById('sa-danger-check')?.addEventListener('change', (e) => {
      const confirmBtn = document.getElementById('sa-confirm');
      if (confirmBtn) confirmBtn.disabled = !e.target.checked;
    });
    document.getElementById('sa-cancel')?.addEventListener('click', closeServerActionModal);
    document.getElementById('modal-server-action')?.querySelector('.modal-backdrop')?.addEventListener('click', closeServerActionModal);
    document.getElementById('sa-confirm')?.addEventListener('click', async () => {
      const fn = pendingServerAction;
      if (!fn) return;
      const btn = document.getElementById('sa-confirm');
      if (btn) btn.disabled = true;
      try {
        await fn();
        closeServerActionModal();
      } catch (err) {
        G.showToast(G.translateError(err), 'error');
        if (btn) {
          const checkWrap = document.getElementById('sa-danger-check-wrap');
          const checkInput = document.getElementById('sa-danger-check');
          const needCheck = checkWrap && !checkWrap.classList.contains('hidden');
          btn.disabled = needCheck ? !checkInput?.checked : false;
        }
      }
    });
  }

  Object.assign(G, {
    renderSidebar,
    renderHeaderAndMetrics,
    renderConsole,
    appendConsoleLine,
    openShutdownModal,
    afterProfileRemoved,
    wireDashboardEvents,
  });
})();
