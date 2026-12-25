(() => {
  const G = window.GSM_APP;

  const PLACEHOLDER_REGEX = /\{([^{}\r\n]+)\}/g;
  const ALL_CAT_SENTINEL = '__ALL__';
  let activeCategory = ALL_CAT_SENTINEL;
  let pendingParamCmd = null;
  let draftCommands = [];
  let editingIndex = -1;

  function extractPlaceholders(template) {
    const seen = new Set();
    const list = [];
    for (const m of String(template || '').matchAll(PLACEHOLDER_REGEX)) {
      const key = m[1].trim();
      if (key && !key.includes(':') && !seen.has(key)) {
        seen.add(key);
        list.push(key);
      }
    }
    return list;
  }

  function renderLines(template, values) {
    const substituted = String(template || '').replace(PLACEHOLDER_REGEX, (full, rawKey) => {
      const key = rawKey.trim();
      if (key.includes(':')) return full;
      return values[key] ?? '';
    });
    return substituted
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  }

  function getProfileCommands() {
    const profile = G.getActiveProfile();
    if (!profile) return [];
    return Array.isArray(profile.quickCommands) ? profile.quickCommands : [];
  }

  function renderQuickCommands() {
    const catsEl = document.getElementById('quick-categories');
    const listEl = document.getElementById('quick-cmd-list');
    const manageBtn = document.getElementById('btn-manage-quickcmds');
    if (!catsEl || !listEl) return;

    const profile = G.getActiveProfile();
    if (manageBtn) manageBtn.disabled = !profile;

    if (!profile) {
      catsEl.innerHTML = '';
      listEl.innerHTML = `<span class="muted">${G.escapeHtml(G.t('common.selectServer'))}</span>`;
      return;
    }

    const commands = getProfileCommands();
    const uncat = G.t('qc.uncategorized');
    const categories = [ALL_CAT_SENTINEL];
    for (const c of commands) {
      const cat = (c.category || uncat).trim();
      if (!categories.includes(cat)) categories.push(cat);
    }
    if (!categories.includes(activeCategory)) activeCategory = ALL_CAT_SENTINEL;

    catsEl.innerHTML = '';
    for (const cat of categories) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `quick-cat-btn ${cat === activeCategory ? 'active' : ''}`;
      btn.textContent = cat === ALL_CAT_SENTINEL ? G.t('qc.all') : cat;
      btn.onclick = () => {
        activeCategory = cat;
        renderQuickCommands();
      };
      catsEl.appendChild(btn);
    }

    listEl.innerHTML = '';
    const filtered =
      activeCategory === ALL_CAT_SENTINEL
        ? commands
        : commands.filter((c) => (c.category || uncat).trim() === activeCategory);

    if (filtered.length === 0) {
      listEl.innerHTML = `<span class="muted">${G.escapeHtml(G.t('qc.empty'))}</span>`;
      return;
    }

    for (const cmd of filtered) {
      const placeholders = extractPlaceholders(cmd.command);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chip';
      if (cmd.confirm) btn.classList.add('chip-danger');
      else if (placeholders.length > 0) btn.classList.add('chip-param');

      btn.title = cmd.command;
      btn.textContent = placeholders.length > 0 ? `${cmd.label} …` : cmd.label;
      btn.onclick = () => void handleQuickCommandClick(cmd);
      listEl.appendChild(btn);
    }
  }

  async function executeLines(lines, confirmText) {
    const id = G.state.activeProfileId;
    if (!id || lines.length === 0) return;
    if (confirmText && !confirm(confirmText)) return;
    try {
      const count = await window.gsm.runQuickCommand(id, lines);
      if (count > 1) {
        G.showToast(G.t('qc.sentMany', { count }), 'success');
      }
    } catch (err) {
      G.showToast(G.translateError(err), 'error');
    }
  }

  async function handleQuickCommandClick(cmd) {
    if (!G.state.activeProfileId) return;
    if (cmd.fillOnly) {
      const input = document.getElementById('console-input');
      input.value = cmd.command;
      input.focus();
      return;
    }

    const placeholders = extractPlaceholders(cmd.command);
    if (placeholders.length > 0) {
      openParamModal(cmd, placeholders);
      return;
    }

    const lines = renderLines(cmd.command, {});
    const confirmMsg = cmd.confirm
      ? G.t('qc.confirmExec', { label: cmd.label, lines: lines.join('\n') })
      : '';
    await executeLines(lines, confirmMsg);
  }

  function openParamModal(cmd, placeholders) {
    pendingParamCmd = cmd;
    document.getElementById('qc-params-title').textContent = G.t('qc.paramsTitleNamed', { label: cmd.label });
    const fieldsEl = document.getElementById('qc-params-fields');
    fieldsEl.innerHTML = '';

    const snap = G.getActiveSnapshot();
    const onlinePlayers = snap?.players || [];
    const values = {};

    const updatePreview = () => {
      const lines = renderLines(cmd.command, values);
      document.getElementById('qc-preview').textContent = lines.join('\n') || G.t('qc.previewEmpty');
    };

    placeholders.forEach((paramName, idx) => {
      const wrap = document.createElement('label');
      wrap.className = 'field';
      const labelSpan = document.createElement('span');
      labelSpan.textContent = paramName;

      const input = document.createElement('input');
      input.type = 'text';
      input.required = true;
      input.placeholder = G.t('qc.paramPlaceholder', { name: paramName });
      input.addEventListener('input', () => {
        values[paramName] = input.value;
        updatePreview();
      });

      wrap.append(labelSpan, input);

      if (/(?:\u73a9\u5bb6|player|\u76ee\u6a19)/i.test(paramName) && onlinePlayers.length > 0) {
        const picks = document.createElement('div');
        picks.className = 'qc-player-picks';
        for (const pl of onlinePlayers) {
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'chip';
          chip.textContent = pl.name;
          chip.onclick = () => {
            input.value = pl.name;
            values[paramName] = pl.name;
            updatePreview();
          };
          picks.appendChild(chip);
        }
        wrap.appendChild(picks);
      }

      fieldsEl.appendChild(wrap);
      if (idx === 0) setTimeout(() => input.focus(), 20);
    });

    updatePreview();
    document.getElementById('modal-quickcmd-params').classList.remove('hidden');
  }

  function renderManagerList() {
    const listEl = document.getElementById('qc-mgr-list');
    listEl.innerHTML = '';

    if (draftCommands.length === 0) {
      listEl.innerHTML = `<div class="muted">${G.escapeHtml(G.t('qc.mgrEmpty'))}</div>`;
      return;
    }

    draftCommands.forEach((item, idx) => {
      const row = document.createElement('div');
      row.className = 'qc-mgr-item';

      const info = document.createElement('div');
      info.className = 'qc-mgr-item-info';
      const title = document.createElement('div');
      title.className = 'qc-mgr-item-title';
      title.textContent = `[${item.category || G.t('qc.uncategorized')}] ${item.label}${item.confirm ? ' ⚠️' : ''}`;
      const cmdPreview = document.createElement('div');
      cmdPreview.className = 'qc-mgr-item-cmd';
      cmdPreview.textContent = item.command.replace(/\r?\n/g, ' ; ');
      info.append(title, cmdPreview);

      const actions = document.createElement('div');
      actions.className = 'btn-group';

      const btnUp = document.createElement('button');
      btnUp.type = 'button';
      btnUp.className = 'btn-ghost-sm';
      btnUp.textContent = '↑';
      btnUp.disabled = idx === 0;
      btnUp.onclick = () => {
        [draftCommands[idx - 1], draftCommands[idx]] = [draftCommands[idx], draftCommands[idx - 1]];
        if (editingIndex === idx) editingIndex = idx - 1;
        else if (editingIndex === idx - 1) editingIndex = idx;
        renderManagerList();
      };

      const btnDown = document.createElement('button');
      btnDown.type = 'button';
      btnDown.className = 'btn-ghost-sm';
      btnDown.textContent = '↓';
      btnDown.disabled = idx === draftCommands.length - 1;
      btnDown.onclick = () => {
        [draftCommands[idx], draftCommands[idx + 1]] = [draftCommands[idx + 1], draftCommands[idx]];
        if (editingIndex === idx) editingIndex = idx + 1;
        else if (editingIndex === idx + 1) editingIndex = idx;
        renderManagerList();
      };

      const btnEdit = document.createElement('button');
      btnEdit.type = 'button';
      btnEdit.className = 'btn-ghost-sm';
      btnEdit.textContent = G.t('common.edit');
      btnEdit.onclick = () => startEditItem(idx);

      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'btn-ghost-sm';
      btnDel.textContent = G.t('common.delete');
      btnDel.onclick = () => {
        draftCommands.splice(idx, 1);
        if (editingIndex === idx) resetEditorForm();
        else if (idx < editingIndex) editingIndex -= 1;
        renderManagerList();
      };

      actions.append(btnUp, btnDown, btnEdit, btnDel);
      row.append(info, actions);
      listEl.appendChild(row);
    });
  }

  function startEditItem(idx) {
    const item = draftCommands[idx];
    if (!item) return;
    editingIndex = idx;
    document.getElementById('qc-editor-title').textContent = G.t('qc.editorEdit', { label: item.label });
    document.getElementById('qc-ed-label').value = item.label;
    document.getElementById('qc-ed-category').value = item.category || '';
    document.getElementById('qc-ed-command').value = item.command;
    document.getElementById('qc-ed-confirm').checked = item.confirm === true;
    document.getElementById('qc-ed-fillonly').checked = item.fillOnly === true;
    document.getElementById('qc-ed-submit').textContent = G.t('qc.edUpdateBtn');
    document.getElementById('qc-ed-cancel-edit').classList.remove('hidden');
  }

  function resetEditorForm() {
    editingIndex = -1;
    document.getElementById('qc-editor-title').textContent = G.t('qc.editorAdd');
    document.getElementById('qc-ed-label').value = '';
    document.getElementById('qc-ed-category').value = G.t('qc.defaultCat');
    document.getElementById('qc-ed-command').value = '';
    document.getElementById('qc-ed-confirm').checked = false;
    document.getElementById('qc-ed-fillonly').checked = false;
    document.getElementById('qc-ed-submit').textContent = G.t('qc.edAddBtn');
    document.getElementById('qc-ed-cancel-edit').classList.add('hidden');
  }

  function openManagerModal() {
    const profile = G.getActiveProfile();
    if (!profile) return;
    draftCommands = getProfileCommands().map((c) => ({ ...c }));
    resetEditorForm();
    renderManagerList();
    document.getElementById('modal-quickcmd-mgr').classList.remove('hidden');
  }

  function wireQuickCommandsEvents() {
    document.getElementById('btn-manage-quickcmds').addEventListener('click', openManagerModal);

    document.getElementById('qc-params-cancel').addEventListener('click', () => {
      document.getElementById('modal-quickcmd-params').classList.add('hidden');
      pendingParamCmd = null;
    });

    document.getElementById('qc-params-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!pendingParamCmd) return;
      const placeholders = extractPlaceholders(pendingParamCmd.command);
      const inputs = document.querySelectorAll('#qc-params-fields input');
      const values = {};
      placeholders.forEach((key, idx) => {
        values[key] = inputs[idx]?.value.trim() || '';
      });
      const lines = renderLines(pendingParamCmd.command, values);
      const cmdCopy = pendingParamCmd;
      document.getElementById('modal-quickcmd-params').classList.add('hidden');
      pendingParamCmd = null;

      const confirmMsg = cmdCopy.confirm
        ? G.t('qc.confirmExec', { label: cmdCopy.label, lines: lines.join('\n') })
        : '';
      await executeLines(lines, confirmMsg);
    });

    document.getElementById('qc-ed-cancel-edit').addEventListener('click', resetEditorForm);

    document.getElementById('qc-mgr-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const label = document.getElementById('qc-ed-label').value.trim();
      const category = document.getElementById('qc-ed-category').value.trim() || G.t('qc.defaultCat');
      const command = document.getElementById('qc-ed-command').value.trim();
      const confirmFlag = document.getElementById('qc-ed-confirm').checked;
      const fillOnly = document.getElementById('qc-ed-fillonly').checked;

      if (!label || !command) {
        G.showToast(G.t('qc.needFields'), 'error');
        return;
      }

      const nextItem = {
        id: editingIndex >= 0 ? draftCommands[editingIndex].id : `qc-${Date.now()}`,
        label,
        category,
        command,
        ...(confirmFlag ? { confirm: true } : {}),
        ...(fillOnly ? { fillOnly: true } : {}),
      };

      if (editingIndex >= 0) {
        draftCommands[editingIndex] = nextItem;
      } else {
        draftCommands.push(nextItem);
      }

      resetEditorForm();
      renderManagerList();
    });

    document.getElementById('qc-mgr-load-defaults').addEventListener('click', async () => {
      const profile = G.getActiveProfile();
      if (!profile) return;
      if (!confirm(G.t('qc.confirmLoadDefaults'))) {
        return;
      }
      try {
        draftCommands = await window.gsm.getDefaultQuickCommands(profile.adapter);
        resetEditorForm();
        renderManagerList();
      } catch (err) {
        G.showToast(G.t('qc.loadDefaultsFail', { err: G.translateError(err) }), 'error');
      }
    });

    document.getElementById('qc-mgr-close').addEventListener('click', () => {
      document.getElementById('modal-quickcmd-mgr').classList.add('hidden');
    });

    document.getElementById('qc-mgr-save').addEventListener('click', async () => {
      const profile = G.getActiveProfile();
      if (!profile) return;
      try {
        const base = { ...profile };
        delete base._remoteNode;
        const saved = await window.gsm.upsertProfile({
          ...base,
          quickCommands: draftCommands,
        });
        G.syncUpsertedProfile(saved);
        document.getElementById('modal-quickcmd-mgr').classList.add('hidden');
        renderQuickCommands();
        G.showToast(G.t('qc.saved'), 'success');
      } catch (err) {
        G.showToast(G.t('common.saveFailed', { err: G.translateError(err) }), 'error');
      }
    });
  }

  Object.assign(G, { renderQuickCommands, wireQuickCommandsEvents });
})();
