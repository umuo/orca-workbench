(function initRolesPanel(root) {
  'use strict';

  function createRolesPanel({
    el,
    desktop,
    getAgents,
    setAgents,
    getRoles,
    setRoles,
    getExcluded,
    setExcluded,
    getTeam,
    getReplyingCount,
    getCurrentView,
    getInstalledSkills,
    scan,
    displayDrafts,
    renderSettingsAgents,
    populateAgentModelSelectElement,
    createTomSelectForModel,
    openConfirmActionDialog,
    setConfirmDialogBusy,
    closeConfirmDialog,
    cleanIpcError,
  }) {
    let roleCapabilities = [
      { id: 'plan', label: '规划设计' },
      { id: 'implement', label: '编码实现' },
      { id: 'review', label: '审查验收' },
      { id: 'test', label: '测试验证' },
    ];
    let roleCapabilitiesLoaded = false;
    let roleDraft = null;
    const roleEdits = new Map();
    const rolePickers = new Set();
    let rolesStatusTimer = null;

    function destroyRolePickers(pickers = rolePickers) {
      for (const picker of [...pickers]) {
        try { picker.destroy(); } catch {}
        pickers.delete(picker);
        rolePickers.delete(picker);
      }
    }

    function emptyRoleConfig() {
      return { capabilities: [], model: null, agentConfig: {}, skills: [] };
    }

    function cloneRoleForEdit(role) {
      const config = role.config || {};
      return {
        ...role,
        config: {
          ...emptyRoleConfig(),
          capabilities: [...(config.capabilities || [])],
          model: config.model || null,
          agentConfig: { ...(config.agentConfig || {}) },
          skills: [...(config.skills || [])],
        },
      };
    }

    async function ensureRoleCapabilities() {
      if (roleCapabilitiesLoaded || typeof desktop.getRoleMeta !== 'function') return;
      try {
        const meta = await desktop.getRoleMeta();
        if (Array.isArray(meta?.capabilities) && meta.capabilities.length) {
          roleCapabilities = meta.capabilities;
        }
        roleCapabilitiesLoaded = true;
      } catch {}
    }

    function showRolesStatus(text, { error = false, persist = false } = {}) {
      const node = el('roles-status');
      if (!node) return;
      clearTimeout(rolesStatusTimer);
      node.textContent = text || '';
      node.classList.toggle('is-error', error);
      node.classList.toggle('hidden', !text);
      if (text && !persist && !error) {
        rolesStatusTimer = setTimeout(() => node.classList.add('hidden'), 4000);
      }
    }

    function renderTeamMatrix() {
      const container = el('team-matrix');
      if (!container) return;
      const agents = getAgents() || [];
      container.replaceChildren(...agents.map(agent => {
        const card = document.createElement('div');
        card.className = 'matrix-card';

        const top = document.createElement('div');
        top.className = 'matrix-top';
        const info = document.createElement('div');
        const title = document.createElement('strong');
        title.textContent = `${agent.name} (${agent.vendor})`;
        const pathLine = document.createElement('div');
        pathLine.className = 'muted';
        pathLine.textContent = agent.binary ? `CLI: ${agent.binary}` : '未在本机 PATH 中检测到 CLI';
        info.append(title, pathLine);

        const pill = document.createElement('span');
        pill.className = 'pill ' + (agent.canExecute ? 'success' : agent.nativeAcp ? 'info' : '');
        pill.textContent = agent.canExecute ? 'ACP 可执行' : agent.nativeAcp ? 'ACP 仅握手' : '已禁用';
        top.append(info, pill);

        const capsRow = document.createElement('div');
        capsRow.className = 'caps-row';
        for (const [key, supported] of Object.entries(agent.capabilities || {})) {
          const c = document.createElement('span');
          c.className = 'pill ' + (supported ? 'info' : '');
          c.textContent = `${key}: ${supported ? '支持' : '不支持'}`;
          capsRow.append(c);
        }

        card.append(top, capsRow);
        return card;
      }));
    }

    function displayTeam() {
      const agents = getAgents() || [];
      const teamList = getTeam() || [];
      if (!agents.length) {
        const empty = document.createElement('div');
        empty.className = 'muted';
        empty.style.fontSize = '12px';
        empty.textContent = '尚未添加 ACP Agent（请在 ⚙ 设置 → Agent 手动添加）';
        el('agents').replaceChildren(empty);
        return;
      }
      el('agents').replaceChildren(...agents.map(agent => {
        const row = document.createElement('div');
        row.className = 'member ' + agent.id;

        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = { codex: '›_', antigravity: '✦', claude: '✳', opencode: '[]' }[agent.driverId || agent.id] || '●';

        const label = document.createElement('label');
        label.textContent = agent.name;
        const sub = document.createElement('small');
        sub.textContent = agent.canExecute
          ? 'ACP · 可参与编排执行'
          : agent.nativeAcp
            ? 'ACP · 仅连接测试'
            : agent.binary
              ? '已安装 · 缺少 ACP 适配器'
              : '未检测到本机 CLI';
        label.append(sub);

        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.id = 'allow-' + agent.id;
        label.htmlFor = checkbox.id;
        checkbox.checked = teamList.some(a => a.id === agent.id);
        checkbox.disabled = !agent.canExecute || getReplyingCount() > 0;
        checkbox.onchange = () => {
          const nextExcl = (getExcluded() || []).filter(id => id !== agent.id);
          if (!checkbox.checked) nextExcl.push(agent.id);
          setExcluded(nextExcl);
          try { root.localStorage?.setItem('super-agent.excluded', JSON.stringify(nextExcl)); } catch {}
          displayTeam();
          displayDrafts();
        };

        row.append(badge, label, checkbox);

        if (agent.nativeAcp) {
          const test = document.createElement('button');
          test.className = 'test';
          test.textContent = '测试 ACP 连接';
          test.onclick = async () => {
            test.disabled = true;
            el('connection').textContent = `正在测试 ${agent.name} ACP 握手…`;
            try {
              const res = await desktop.probe(agent.id);
              const ver = typeof res === 'object' ? res.protocolVersion : res;
              el('connection').textContent = `${agent.name} · ACP v${ver} 握手成功`;
              await scan();
            } catch {
              el('connection').textContent = `${agent.name} 连接失败，请检查官方 CLI 及认证状态。`;
            } finally {
              test.disabled = false;
            }
          };
          row.append(test);
        }
        return row;
      }));

      const count = getTeam().length;
      el('status').textContent = `${count} 位手下已启用`;
      el('composer-team-label').textContent = `${count} 位手下`;
      renderTeamMatrix();
      if (getCurrentView() === 'settings') renderSettingsAgents?.();
    }

    function buildRoleExecSection(values) {
      const agents = getAgents() || [];
      const installedSkills = getInstalledSkills() || [];
      const pickers = new Set();
      const track = picker => {
        if (!picker) return;
        pickers.add(picker);
        rolePickers.add(picker);
      };
      const agent = agents.find(a => a.id === values.profileId) || null;

      const section = document.createElement('fieldset');
      section.className = 'role-exec';
      const legend = document.createElement('legend');
      legend.textContent = '个性化执行';
      const hint = document.createElement('p');
      hint.className = 'role-exec-hint';
      hint.textContent = '仅对该职位的新任务生效，留空则跟随 Agent 默认；已创建的任务沿用创建时的配置。';
      section.append(legend, hint);

      const modelSel = document.createElement('select');
      modelSel.className = 'role-model-select';
      populateAgentModelSelectElement(modelSel, agent, values.config.model || '', { emptyLabel: '跟随 Agent 默认' });
      const modelWrap = document.createElement('div');
      modelWrap.className = 'role-picker-wrap';
      modelWrap.append(modelSel);
      const modelLabel = document.createElement('label');
      modelLabel.append('模型', modelWrap);
      section.append(modelLabel);
      const modelPicker = createTomSelectForModel(modelSel, val => {
        values.config.model = val || null;
      }, { placeholder: '跟随 Agent 默认 / 搜索或输入模型 ID…' });
      if (modelPicker) {
        modelPicker.setValue(values.config.model || '', true);
        track(modelPicker);
      } else {
        modelSel.onchange = () => { values.config.model = modelSel.value || null; };
      }

      const configOptions = (Array.isArray(agent?.configOptions) ? agent.configOptions : [])
        .filter(cfg => cfg?.id && Array.isArray(cfg.options) && cfg.options.length)
        .slice(0, 6);
      if (configOptions.length) {
        const grid = document.createElement('div');
        grid.className = 'role-exec-grid';
        for (const cfg of configOptions) {
          const sel = document.createElement('select');
          const inherited = agent.selectedConfig?.[cfg.id] || cfg.currentValue || '';
          const inheritOpt = document.createElement('option');
          inheritOpt.value = '';
          inheritOpt.textContent = inherited ? `跟随 Agent 默认（${inherited}）` : '跟随 Agent 默认';
          sel.append(inheritOpt);
          const current = values.config.agentConfig?.[cfg.id] || '';
          let hasCurrent = !current;
          for (const optDef of cfg.options) {
            const opt = document.createElement('option');
            opt.value = String(optDef.value ?? '');
            opt.textContent = optDef.name || String(optDef.value ?? '');
            if (opt.value === current) hasCurrent = true;
            sel.append(opt);
          }
          if (!hasCurrent) {
            const stale = document.createElement('option');
            stale.value = current;
            stale.textContent = `${current}（Agent 未提供）`;
            sel.append(stale);
          }
          sel.value = current;
          sel.onchange = () => {
            const next = { ...(values.config.agentConfig || {}) };
            if (sel.value) next[cfg.id] = sel.value;
            else delete next[cfg.id];
            values.config.agentConfig = next;
          };
          const label = document.createElement('label');
          label.title = cfg.description || cfg.name || cfg.id;
          label.append(cfg.name || cfg.id, sel);
          grid.append(label);
        }
        section.append(grid);
      }

      const skillSel = document.createElement('select');
      skillSel.multiple = true;
      skillSel.className = 'role-skills-select';
      const selectedSkills = new Set(values.config.skills || []);
      const known = new Set();
      for (const sk of installedSkills) {
        if (!sk?.id || known.has(sk.id)) continue;
        known.add(sk.id);
        const opt = document.createElement('option');
        opt.value = sk.id;
        opt.textContent = sk.name && sk.name !== sk.id ? `${sk.name} (${sk.id})` : sk.id;
        opt.selected = selectedSkills.has(sk.id);
        skillSel.append(opt);
      }
      for (const id of selectedSkills) {
        if (known.has(id)) continue;
        const opt = document.createElement('option');
        opt.value = id;
        opt.textContent = `${id}（当前项目未找到）`;
        opt.selected = true;
        skillSel.append(opt);
      }
      const skillWrap = document.createElement('div');
      skillWrap.className = 'role-picker-wrap';
      skillWrap.append(skillSel);
      const skillLabel = document.createElement('label');
      skillLabel.append('职位 Skills（自动注入该职位的每个任务，最多 12 个）', skillWrap);
      section.append(skillLabel);
      const readSkills = raw => (Array.isArray(raw) ? raw : String(raw || '').split(',')).map(s => s.trim()).filter(Boolean);
      if (typeof root.TomSelect === 'function') {
        const skillPicker = new root.TomSelect(skillSel, {
          plugins: ['remove_button'],
          dropdownParent: 'body',
          maxItems: 12,
          maxOptions: null,
          create: false,
          hideSelected: true,
          searchField: ['text', 'value'],
          placeholder: known.size ? '搜索并添加 Skill…' : '未发现本地 Skill（.agents/skills 等）',
          render: {
            option: data => {
              const div = document.createElement('div');
              div.className = 'duo-ts-option';
              div.textContent = data.text || data.value || '';
              return div;
            },
            item: data => {
              const div = document.createElement('div');
              div.className = 'role-skill-item';
              div.textContent = data.text || data.value || '';
              return div;
            },
            no_results: () => {
              const div = document.createElement('div');
              div.className = 'no-results';
              div.textContent = '没有匹配的 Skill';
              return div;
            },
          },
          onChange: raw => { values.config.skills = readSkills(raw); },
        });
        skillPicker.setValue([...(values.config.skills || [])], true);
        track(skillPicker);
      } else {
        skillSel.onchange = () => {
          values.config.skills = [...skillSel.selectedOptions].map(o => o.value);
        };
      }

      return { el: section, pickers };
    }

    function buildRoleCard(role, { isNew = false } = {}) {
      const agents = getAgents() || [];
      const values = isNew ? role : (roleEdits.get(role.id) || cloneRoleForEdit(role));
      const hadUnsavedEdits = !isNew && roleEdits.has(role.id);

      const card = document.createElement('form');
      card.className = isNew ? 'role-card is-new' : 'role-card';
      card.dataset.roleId = role.id || '';
      if (!isNew) {
        const markDirty = () => {
          roleEdits.set(role.id, values);
          card.classList.add('is-dirty');
        };
        card.addEventListener('input', markDirty);
        card.addEventListener('change', markDirty);
        if (hadUnsavedEdits) card.classList.add('is-dirty');
      }

      const head = document.createElement('div');
      head.className = 'role-card-head';
      const h = document.createElement('strong');
      h.textContent = isNew ? '新建职位' : `@${role.name}`;
      const tags = document.createElement('div');
      tags.className = 'role-card-tags';
      if (!isNew) {
        if (role.builtin) {
          const builtinTag = document.createElement('span');
          builtinTag.className = 'role-tag';
          builtinTag.textContent = '内置';
          tags.append(builtinTag);
        }
        const idTag = document.createElement('span');
        idTag.className = 'mono-tag';
        idTag.textContent = role.id;
        tags.append(idTag);
      }
      head.append(h, tags);

      const fields = [];
      const nameInput = document.createElement('input');
      nameInput.value = values.name || '';
      nameInput.required = true;
      nameInput.maxLength = 64;
      nameInput.pattern = '[^\\s@]+';
      nameInput.title = '职位名称不能包含空格或 @';
      nameInput.placeholder = '例如：测试工程师';
      nameInput.oninput = () => { values.name = nameInput.value; };
      const nameLabel = document.createElement('label');
      nameLabel.append('职位名称（用于 @ 指派，不含空格）', nameInput);

      if (isNew) {
        const idInput = document.createElement('input');
        idInput.value = values.id || '';
        idInput.required = true;
        idInput.maxLength = 40;
        idInput.pattern = '[a-z][a-z0-9_\\-]{0,39}';
        idInput.placeholder = '例如：qa';
        idInput.className = 'mono-input';
        idInput.oninput = () => { values.id = idInput.value.trim(); };
        const idLabel = document.createElement('label');
        idLabel.append('职位 ID（创建后不可修改）', idInput);
        const row = document.createElement('div');
        row.className = 'role-card-row';
        row.append(nameLabel, idLabel);
        fields.push(row);
      } else {
        fields.push(nameLabel);
      }

      const descInput = document.createElement('textarea');
      descInput.rows = 2;
      descInput.maxLength = 400;
      descInput.value = values.description || '';
      descInput.placeholder = '职责说明，主控会据此决定把任务派给谁';
      descInput.oninput = () => { values.description = descInput.value; };
      const descLabel = document.createElement('label');
      descLabel.append('职责描述', descInput);
      fields.push(descLabel);

      const profileSelect = document.createElement('select');
      const knownAgent = agents.some(a => a.id === values.profileId);
      if (values.profileId && !knownAgent) {
        const opt = document.createElement('option');
        opt.value = values.profileId;
        opt.textContent = `${values.profileId}（未检测到）`;
        opt.selected = true;
        profileSelect.append(opt);
      }
      for (const a of agents) {
        const opt = document.createElement('option');
        opt.value = a.id;
        opt.textContent = `${a.name}${a.canExecute ? '' : '（不可用）'}`;
        opt.selected = a.id === values.profileId;
        profileSelect.append(opt);
      }
      const profileLabel = document.createElement('label');
      profileLabel.append('绑定执行 Agent', profileSelect);

      const modeSelect = document.createElement('select');
      for (const [val, text] of [['read-only', '只读模式（read-only）'], ['workspace-write', '隔离 Worktree 写模式（workspace-write）']]) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = text;
        opt.selected = val === values.mode;
        modeSelect.append(opt);
      }
      modeSelect.onchange = () => { values.mode = modeSelect.value; };
      const modeLabel = document.createElement('label');
      modeLabel.append('默认工作模式', modeSelect);
      fields.push(profileLabel, modeLabel);

      let execSection = buildRoleExecSection(values);
      fields.push(execSection.el);
      profileSelect.onchange = () => {
        values.profileId = profileSelect.value;
        values.config.model = null;
        values.config.agentConfig = {};
        destroyRolePickers(execSection.pickers);
        const next = buildRoleExecSection(values);
        execSection.el.replaceWith(next.el);
        execSection = next;
      };

      const capsField = document.createElement('fieldset');
      capsField.className = 'role-caps';
      const capsLegend = document.createElement('legend');
      capsLegend.textContent = '职位能力（用于自动选择审查 / 返工职位）';
      const capsList = document.createElement('div');
      capsList.className = 'role-caps-list';
      for (const cap of roleCapabilities) {
        const chip = document.createElement('label');
        chip.className = 'role-cap-chip';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.value = cap.id;
        box.checked = values.config.capabilities.includes(cap.id);
        box.onchange = () => {
          const set = new Set(values.config.capabilities);
          if (box.checked) set.add(cap.id);
          else set.delete(cap.id);
          values.config.capabilities = roleCapabilities.map(c => c.id).filter(id => set.has(id));
        };
        const text = document.createElement('span');
        text.textContent = cap.label;
        chip.append(box, text);
        capsList.append(chip);
      }
      capsField.append(capsLegend, capsList);
      fields.push(capsField);

      const instrInput = document.createElement('textarea');
      instrInput.rows = 3;
      instrInput.maxLength = 4000;
      instrInput.value = values.instructions || '';
      instrInput.placeholder = '执行该职位任务时注入给 Agent 的固定指令';
      instrInput.oninput = () => { values.instructions = instrInput.value; };
      const instrLabel = document.createElement('label');
      instrLabel.append('职位指令', instrInput);
      fields.push(instrLabel);

      const status = document.createElement('span');
      status.className = 'muted role-card-status';
      const setStatus = (text, { error = false, transient = false } = {}) => {
        status.textContent = text;
        status.classList.toggle('is-error', error);
        if (transient) setTimeout(() => { if (status.textContent === text) status.textContent = ''; }, 1500);
      };

      const actions = document.createElement('div');
      actions.className = 'btn-row';
      const saveBtn = document.createElement('button');
      saveBtn.type = 'submit';
      saveBtn.className = isNew ? 'btn-primary small' : 'btn-secondary small';
      saveBtn.textContent = isNew ? '创建职位' : '保存职位绑定';

      if (isNew) {
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'btn-secondary small';
        cancelBtn.textContent = '取消';
        cancelBtn.onclick = () => {
          roleDraft = null;
          renderRolesView();
        };
        actions.append(cancelBtn);
      } else {
        if (role.builtin) {
          const resetBtn = document.createElement('button');
          resetBtn.type = 'button';
          resetBtn.className = 'btn-secondary small';
          resetBtn.textContent = '恢复默认';
          resetBtn.title = '恢复内置的名称、描述、指令、模式与能力（保留绑定的 Agent）';
          resetBtn.onclick = async () => {
            resetBtn.disabled = true;
            try {
              setRoles(await desktop.resetRole(role.id));
              roleEdits.delete(role.id);
              renderRolesView();
            } catch (err) {
              setStatus(cleanIpcError(err, '恢复失败'), { error: true });
              resetBtn.disabled = false;
            }
          };
          actions.append(resetBtn);
        }
        const deleteBtn = document.createElement('button');
        deleteBtn.type = 'button';
        deleteBtn.className = 'btn-danger-ghost small';
        deleteBtn.textContent = '删除';
        deleteBtn.onclick = () => {
          openConfirmActionDialog({
            title: '确认删除职位',
            desc: `确定要删除职位「@${role.name}」吗？`,
            warningLines: [
              '删除后无法再通过 @ 指派该职位，主控也不会再向它派发任务。',
              '历史任务的执行者与职位名称保持不变。',
              role.builtin ? '内置职位可通过重新创建同 ID 职位恢复。' : '',
            ],
            confirmLabel: '删除职位',
            busyLabel: '正在删除…',
            returnFocusEl: deleteBtn,
            onConfirm: async () => {
              setConfirmDialogBusy(true, '正在删除…');
              try {
                setRoles(await desktop.deleteRole(role.id));
                roleEdits.delete(role.id);
                closeConfirmDialog({ restoreFocus: false });
                renderRolesView();
              } catch (err) {
                closeConfirmDialog({ restoreFocus: true });
                setStatus(cleanIpcError(err, '删除失败'), { error: true });
              }
            },
          });
        };
        actions.append(deleteBtn);
      }
      actions.append(saveBtn);

      const foot = document.createElement('div');
      foot.className = 'role-card-foot';
      foot.append(status, actions);

      card.onsubmit = async e => {
        e.preventDefault();
        saveBtn.disabled = true;
        const payload = {
          id: isNew ? String(values.id || '').trim() : role.id,
          name: String(values.name || '').trim(),
          description: String(values.description || '').trim(),
          profileId: values.profileId,
          mode: values.mode,
          instructions: String(values.instructions || '').trim(),
          config: {
            capabilities: [...values.config.capabilities],
            model: values.config.model || null,
            agentConfig: { ...(values.config.agentConfig || {}) },
            skills: [...(values.config.skills || [])],
          },
        };
        try {
          if (isNew) {
            setRoles(await desktop.createRole(payload));
            roleDraft = null;
          } else {
            setRoles(await desktop.saveRole(payload));
            roleEdits.delete(role.id);
          }
          renderRolesView();
          if (!isNew) {
            const refreshed = el('roles-grid')?.querySelector(`.role-card[data-role-id="${CSS.escape(role.id)}"] .role-card-status`);
            if (refreshed) {
              refreshed.textContent = '已保存';
              setTimeout(() => { if (refreshed.textContent === '已保存') refreshed.textContent = ''; }, 1500);
            }
          }
        } catch (err) {
          setStatus(cleanIpcError(err, isNew ? '创建失败' : '保存失败'), { error: true });
        } finally {
          saveBtn.disabled = false;
        }
      };

      card.append(head, ...fields, foot);
      return card;
    }

    function renderRolesView() {
      const grid = el('roles-grid');
      if (!grid) return;
      const roles = getRoles() || [];
      if (!roleCapabilitiesLoaded) {
        void ensureRoleCapabilities().then(() => { if (roleCapabilitiesLoaded) renderRolesView(); });
      }
      const newBtn = el('roles-new');
      if (newBtn) newBtn.disabled = Boolean(roleDraft);
      destroyRolePickers();
      for (const id of [...roleEdits.keys()]) {
        if (!roles.some(r => r.id === id)) roleEdits.delete(id);
      }
      const cards = roles.map(role => buildRoleCard(role));
      if (roleDraft) cards.unshift(buildRoleCard(roleDraft, { isNew: true }));
      if (!cards.length) {
        const empty = document.createElement('p');
        empty.className = 'muted roles-empty';
        empty.textContent = '暂无职位，点击右上角「新建职位」添加。';
        cards.push(empty);
      }
      grid.replaceChildren(...cards);
    }

    function openNewRoleDraft() {
      const agents = getAgents() || [];
      const defaultAgent = agents.find(a => a.canExecute) || agents[0];
      roleDraft = {
        id: '',
        name: '',
        description: '',
        profileId: defaultAgent?.id || '',
        mode: 'read-only',
        instructions: '',
        config: emptyRoleConfig(),
      };
      renderRolesView();
      const firstInput = el('roles-grid')?.querySelector('.role-card.is-new input');
      firstInput?.focus();
    }

    function wireEvents() {
      if (el('roles-new')) {
        el('roles-new').onclick = () => {
          if (!roleDraft) openNewRoleDraft();
        };
      }
      if (el('roles-export')) {
        el('roles-export').onclick = async () => {
          const btn = el('roles-export');
          btn.disabled = true;
          try {
            const res = await desktop.exportRoles(null);
            if (!res?.canceled) showRolesStatus(`✓ 已导出 ${res.count} 个职位到 ${res.filePath}`);
          } catch (err) {
            showRolesStatus(cleanIpcError(err, '导出失败'), { error: true });
          } finally {
            btn.disabled = false;
          }
        };
      }
      if (el('roles-import')) {
        el('roles-import').onclick = async () => {
          const btn = el('roles-import');
          btn.disabled = true;
          showRolesStatus('');
          let preview;
          try {
            preview = await desktop.pickRoleImport();
          } catch (err) {
            showRolesStatus(cleanIpcError(err, '导入失败'), { error: true });
            return;
          } finally {
            btn.disabled = false;
          }
          if (!preview || preview.canceled) return;
          const listNames = names => names.map(n => `@${n}`).join('、');
          const importCount = preview.created.length + preview.revived.length;
          const canOverwrite = preview.replaceable.length > 0;
          if (!importCount && !canOverwrite) {
            const reason = preview.overwriteError ? `；无法覆盖：${preview.overwriteError}` : '';
            showRolesStatus(`「${preview.fileName}」中的 ${preview.total} 个职位均已存在，未导入任何内容${reason}`, { error: true });
            return;
          }
          const missingAgents = preview.unknownAgents.filter(u => !u.existing);
          const missingIfOverwrite = preview.unknownAgents.filter(u => u.existing);
          const describe = overwrite => {
            const n = importCount + (overwrite ? preview.replaceable.length : 0);
            return `将从「${preview.fileName}」导入 ${n} 个职位（共 ${preview.total} 个）。`;
          };
          openConfirmActionDialog({
            title: '导入职位模板',
            desc: describe(false),
            warningLines: [
              preview.created.length ? `新建：${listNames(preview.created)}` : '',
              preview.revived.length ? `恢复已删除的职位：${listNames(preview.revived)}` : '',
              preview.skipped.length
                ? (canOverwrite
                    ? `同 ID 已存在：${listNames(preview.skipped)}（默认保留本地版本，可勾选下方选项用模板覆盖）`
                    : `同 ID 已存在，保留本地版本：${listNames(preview.skipped)}${preview.overwriteError ? `（无法覆盖：${preview.overwriteError}）` : ''}`)
                : '',
              missingAgents.length
                ? `未检测到绑定的 Agent：${missingAgents.map(u => `@${u.name}（${u.profileId}）`).join('、')}，导入后请重新绑定`
                : '',
              canOverwrite && missingIfOverwrite.length
                ? `覆盖后以下职位绑定的 Agent 未检测到：${missingIfOverwrite.map(u => `@${u.name}（${u.profileId}）`).join('、')}`
                : '',
            ],
            option: canOverwrite
              ? {
                  label: `用模板覆盖同 ID 的 ${preview.replaceable.length} 个本地职位（模板中提供的字段会替换本地值）`,
                  checked: !importCount,
                  onChange: checked => {
                    const descEl = el('confirm-dialog-desc');
                    if (descEl) descEl.textContent = describe(checked);
                    const confirmBtn = el('confirm-dialog-confirm');
                    if (confirmBtn) confirmBtn.disabled = !checked && !importCount;
                  },
                }
              : null,
            confirmLabel: '导入',
            busyLabel: '正在导入…',
            tone: 'primary',
            returnFocusEl: btn,
            onConfirm: async ({ optionChecked } = {}) => {
              setConfirmDialogBusy(true, '正在导入…');
              try {
                const res = await desktop.applyRoleImport(preview.token, { overwrite: optionChecked === true });
                setRoles(res.roles);
                for (const id of res.replacedIds || []) roleEdits.delete(id);
                closeConfirmDialog({ restoreFocus: true });
                renderRolesView();
                const parts = [];
                if (res.created) parts.push(`新建 ${res.created} 个`);
                if (res.revived) parts.push(`恢复 ${res.revived} 个`);
                if (res.replaced) parts.push(`覆盖 ${res.replaced} 个`);
                if (res.skipped) parts.push(`跳过 ${res.skipped} 个`);
                showRolesStatus(`✓ 导入完成：${parts.join('，') || '无变更'}`);
              } catch (err) {
                closeConfirmDialog({ restoreFocus: true });
                showRolesStatus(cleanIpcError(err, '导入失败'), { error: true });
              }
            },
          });
        };
      }
    }

    wireEvents();

    return {
      displayTeam,
      renderTeamMatrix,
      renderRolesView,
      showRolesStatus,
      destroyRolePickers,
    };
  }

  root.createRolesPanel = createRolesPanel;
})(globalThis);
