(function initRolesPanel(root) {
  'use strict';

  const CAPABILITY_LABELS = {
    fileRead: '读取文件',
    fileWrite: '编辑文件',
    shell: '终端命令',
    mcp: 'MCP 工具',
    streaming: '流式输出',
    vision: '图像理解',
    image: '图像输入',
    audio: '音频输入',
    embeddedContext: '上下文嵌入',
    loadSession: '会话恢复',
    forkSession: '分支会话',
    resumeSession: '断点续跑',
    prompt: '对话执行',
  };

  function createSvgIcon(pathDefs) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'ico');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    for (const def of pathDefs) {
      const node = document.createElementNS('http://www.w3.org/2000/svg', def.tag || 'path');
      for (const [k, v] of Object.entries(def)) {
        if (k === 'tag') continue;
        node.setAttribute(k, String(v));
      }
      svg.append(node);
    }
    return svg;
  }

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
    isTeamBusy,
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
    switchView,
  }) {
    let roleCapabilities = [
      { id: 'plan', label: '规划设计' },
      { id: 'implement', label: '编码实现' },
      { id: 'review', label: '审查验收' },
      { id: 'test', label: '测试验证' },
    ];
    let roleCapabilitiesLoaded = false;
    let roleCapabilitiesInFlight = null;
    let roleDraft = null;
    const roleEdits = new Map();
    const rolePickers = new Set();
    const expandedRoleIds = new Set();
    const inFlightRoleOps = new Set();
    const mountedRoleCards = new Map(); // cardKey -> descriptor
    const openTeamTechIds = new Set();
    let lastTeamMatrixSig = '';
    let lastRenderedTeamBusy = null;
    let rolesStatusTimer = null;

    function isBusyNow() {
      return typeof isTeamBusy === 'function' ? Boolean(isTeamBusy()) : getReplyingCount() > 0;
    }

    function destroyRolePickers(pickers = rolePickers) {
      for (const picker of [...pickers]) {
        try { picker.destroy(); } catch {}
        pickers.delete(picker);
        rolePickers.delete(picker);
      }
      if (pickers === rolePickers) {
        mountedRoleCards.clear();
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
      if (roleCapabilitiesInFlight) return roleCapabilitiesInFlight;
      roleCapabilitiesInFlight = (async () => {
        try {
          const meta = await desktop.getRoleMeta();
          if (Array.isArray(meta?.capabilities) && meta.capabilities.length) {
            roleCapabilities = meta.capabilities;
          }
          roleCapabilitiesLoaded = true;
        } catch {
          // Keep default capability definitions if metadata call fails.
        } finally {
          roleCapabilitiesInFlight = null;
        }
      })();
      return roleCapabilitiesInFlight;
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

    function toggleAgentEnabled(agentId, enabled) {
      if (isBusyNow()) return;
      const nextExcl = (getExcluded() || []).filter(id => id !== agentId);
      if (!enabled) nextExcl.push(agentId);
      setExcluded(nextExcl);
      try { root.localStorage?.setItem('super-agent.excluded', JSON.stringify(nextExcl)); } catch {}
      displayTeam();
      displayDrafts();
    }

    async function runAgentProbe(agent, triggerBtn, inlineNoteEl) {
      if (triggerBtn) triggerBtn.disabled = true;
      const busyMsg = `正在测试 ${agent.name} ACP 握手…`;
      if (el('connection')) el('connection').textContent = busyMsg;
      if (inlineNoteEl) {
        inlineNoteEl.textContent = busyMsg;
        inlineNoteEl.classList.remove('hidden', 'is-error');
      }
      try {
        const res = await desktop.probe(agent.id);
        const ver = typeof res === 'object' ? res.protocolVersion : res;
        const okMsg = `${agent.name} · ACP v${ver} 握手成功`;
        if (el('connection')) el('connection').textContent = okMsg;
        if (inlineNoteEl) {
          inlineNoteEl.textContent = okMsg;
          inlineNoteEl.classList.remove('hidden', 'is-error');
        }
        await scan();
      } catch {
        const failMsg = `${agent.name} 连接失败，请检查官方 CLI 及认证状态。`;
        if (el('connection')) el('connection').textContent = failMsg;
        if (inlineNoteEl) {
          inlineNoteEl.textContent = failMsg;
          inlineNoteEl.classList.remove('hidden');
          inlineNoteEl.classList.add('is-error');
        }
      } finally {
        if (triggerBtn && triggerBtn.isConnected) triggerBtn.disabled = false;
      }
    }

    function openRoleForEdit(roleId) {
      if (roleId) expandedRoleIds.add(roleId);
      if (typeof switchView === 'function') {
        switchView('roles');
      } else {
        renderRolesView();
      }
      requestAnimationFrame(() => {
        const target = el('roles-grid')?.querySelector(`.role-card[data-role-id="${CSS.escape(roleId)}"]`);
        if (target) {
          target.scrollIntoView?.({ block: 'nearest' });
          target.querySelector('input, select, textarea, button')?.focus?.();
        }
      });
    }

    function renderTeamSummaryBar(agents, teamList, isBusy) {
      const bar = el('team-summary-bar');
      if (!bar) return;
      const execCount = agents.filter(a => a.canExecute).length;
      const enabledCount = teamList.length;
      const handshakeOnlyCount = agents.filter(a => !a.canExecute && a.nativeAcp).length;
      const unavailableCount = agents.filter(a => !a.canExecute && !a.nativeAcp).length;

      const stats = document.createElement('div');
      stats.className = 'u4-summary-stats';

      const items = [
        { label: `共 ${agents.length} 个 Agent`, cls: 'u4-stat-chip' },
        { label: `可执行 ${execCount}`, cls: `u4-stat-chip${execCount > 0 ? ' is-success' : ' is-warn'}` },
        { label: `已启用 ${enabledCount}`, cls: `u4-stat-chip${enabledCount > 0 ? ' is-info' : ''}` },
      ];
      if (handshakeOnlyCount > 0) {
        items.push({ label: `仅握手 ${handshakeOnlyCount}`, cls: 'u4-stat-chip is-info' });
      }
      if (unavailableCount > 0) {
        items.push({ label: `不可执行 ${unavailableCount}`, cls: 'u4-stat-chip is-muted' });
      }
      if (isBusy) {
        items.push({ label: '任务运行中 · 启用切换已锁定', cls: 'u4-stat-chip is-warn' });
      }
      for (const item of items) {
        const chip = document.createElement('span');
        chip.className = item.cls;
        chip.textContent = item.label;
        stats.append(chip);
      }

      const actions = document.createElement('div');
      actions.className = 'u4-summary-actions';
      if (typeof switchView === 'function') {
        const manageAgentsBtn = document.createElement('button');
        manageAgentsBtn.id = 'team-manage-agents';
        manageAgentsBtn.type = 'button';
        manageAgentsBtn.className = 'btn-secondary small';
        manageAgentsBtn.append(
          createSvgIcon([{ d: 'M8 3.2v9.6M3.2 8h9.6' }]),
          document.createTextNode('管理本地 Agent'),
        );
        manageAgentsBtn.onclick = () => switchView('settings', 'agents');

        const gotoRolesBtn = document.createElement('button');
        gotoRolesBtn.id = 'team-goto-roles';
        gotoRolesBtn.type = 'button';
        gotoRolesBtn.className = 'btn-secondary small';
        gotoRolesBtn.textContent = '职位配置（@Role）';
        gotoRolesBtn.onclick = () => switchView('roles');

        actions.append(manageAgentsBtn, gotoRolesBtn);
      }

      bar.replaceChildren(stats, actions);
    }

    function renderTeamMatrix({ force = false } = {}) {
      const container = el('team-matrix');
      if (!container) return;
      const agents = getAgents() || [];
      const teamList = getTeam() || [];
      const roles = getRoles() || [];
      const isBusy = isBusyNow();

      renderTeamSummaryBar(agents, teamList, isBusy);

      const enabledSet = new Set(teamList.map(a => a.id));
      const rolesByAgent = new Map();
      for (const r of roles) {
        if (!r?.profileId) continue;
        if (!rolesByAgent.has(r.profileId)) rolesByAgent.set(r.profileId, []);
        rolesByAgent.get(r.profileId).push({ id: r.id, name: r.name });
      }

      // Prune stale openTech entries
      if (openTeamTechIds.size > 0) {
        const activeIds = new Set(agents.map(a => a.id));
        for (const id of [...openTeamTechIds]) {
          if (!activeIds.has(id)) openTeamTechIds.delete(id);
        }
      }

      const sig = JSON.stringify([
        isBusy,
        agents.map(a => [
          a.id,
          a.name,
          a.vendor || '',
          a.binary || '',
          Boolean(a.canExecute),
          Boolean(a.nativeAcp),
          enabledSet.has(a.id),
          Object.entries(a.capabilities || {}),
          rolesByAgent.get(a.id) || [],
        ]),
      ]);
      if (!force && sig === lastTeamMatrixSig && container.childNodes.length > 0) {
        return;
      }

      const activeFocusKey = document.activeElement?.closest?.('#team-matrix [data-focus-key]')?.dataset?.focusKey || '';
      const prevScrollTop = el('view-team')?.scrollTop || 0;
      lastTeamMatrixSig = sig;

      if (!agents.length) {
        const empty = document.createElement('div');
        empty.className = 'u4-empty-state';
        const iconWrap = document.createElement('div');
        iconWrap.className = 'u4-empty-icon';
        iconWrap.append(createSvgIcon([
          { tag: 'circle', cx: '6', cy: '6', r: '2.5' },
          { d: 'M2 13a4 4 0 0 1 8 0' },
          { d: 'M11.5 5.5v4M9.5 7.5h4' },
        ]));
        const heading = document.createElement('h3');
        heading.textContent = '尚未添加本地执行 Agent';
        const desc = document.createElement('p');
        desc.className = 'muted';
        desc.textContent = '出于账号合规考虑，Orca 不会在后台静默探测 CLI。前往「设置 → 本地 Agent」按需添加官方 ACP 驱动或自定义命令即可开始编排。';
        const ctaRow = document.createElement('div');
        ctaRow.className = 'btn-row';
        const goBtn = document.createElement('button');
        goBtn.id = 'team-empty-add-agent';
        goBtn.type = 'button';
        goBtn.className = 'btn-primary small';
        goBtn.dataset.focusKey = 'empty-add-agent';
        goBtn.append(
          createSvgIcon([{ d: 'M8 3.2v9.6M3.2 8h9.6' }]),
          document.createTextNode('前往设置添加本地 Agent'),
        );
        goBtn.onclick = () => switchView?.('settings', 'agents');
        ctaRow.append(goBtn);
        empty.append(iconWrap, heading, desc, ctaRow);
        container.replaceChildren(empty);
        return;
      }

      const cards = agents.map(agent => {
        const isEnabled = enabledSet.has(agent.id);
        const boundRoles = rolesByAgent.get(agent.id) || [];
        const capEntries = Object.entries(agent.capabilities || {});
        const supportedCaps = capEntries.filter(([, ok]) => Boolean(ok));

        const card = document.createElement('article');
        card.className = `matrix-card${agent.canExecute ? (isEnabled ? ' is-active' : ' is-paused') : (agent.nativeAcp ? ' is-handshake' : ' is-unavailable')}`;
        card.dataset.agentId = agent.id;

        const top = document.createElement('div');
        top.className = 'matrix-top';

        const identity = document.createElement('div');
        identity.className = 'matrix-identity';
        const titleRow = document.createElement('div');
        titleRow.className = 'matrix-title-row';
        const title = document.createElement('strong');
        title.className = 'matrix-name';
        title.textContent = agent.name;
        const vendorTag = document.createElement('span');
        vendorTag.className = 'mono-tag';
        vendorTag.textContent = agent.vendor || agent.driverId || agent.id;

        const execPill = document.createElement('span');
        execPill.className = 'pill ' + (agent.canExecute ? 'success' : (agent.nativeAcp ? 'info' : ''));
        execPill.textContent = agent.canExecute ? '可执行' : (agent.nativeAcp ? '仅握手' : '不可执行');

        titleRow.append(title, vendorTag, execPill);

        if (agent.canExecute) {
          const enablePill = document.createElement('span');
          enablePill.className = 'pill ' + (isEnabled ? 'info' : 'warn');
          enablePill.textContent = isEnabled ? '已启用' : '已停用';
          titleRow.append(enablePill);
        }

        const nextHint = document.createElement('div');
        nextHint.className = 'matrix-next-hint';
        if (agent.canExecute && isEnabled) {
          nextHint.textContent = boundRoles.length
            ? `已加入编排团队并关联 ${boundRoles.length} 个职位，可直接派发任务。`
            : '已启用，但尚未绑定到任何职位；可前往「职位配置」绑定。';
        } else if (agent.canExecute && !isEnabled) {
          nextHint.textContent = isBusy
            ? '当前已停用；待运行中任务结束后可重新启用。'
            : '已完成核验但当前停用，开启右侧开关即可加入编排团队。';
        } else if (agent.nativeAcp) {
          nextHint.textContent = '仅支持 ACP 连接握手测试，暂不可用于执行任务；可测试握手或在设置中检查适配器。';
        } else {
          nextHint.textContent = agent.binary
            ? '已检测到 CLI，但缺少可执行 ACP 适配器；请在设置中核对命令配置。'
            : '未在本机 PATH 中检测到 CLI；请在「设置 → 本地 Agent」安装或配置路径。';
        }
        identity.append(titleRow, nextHint);

        const controls = document.createElement('div');
        controls.className = 'matrix-controls';

        if (agent.canExecute) {
          const toggleLabel = document.createElement('label');
          toggleLabel.className = `team-enable-toggle${isBusy ? ' is-locked' : ''}`;
          toggleLabel.title = isBusy
            ? '当前有运行中任务，暂不可切换团队启用状态'
            : (isEnabled ? '停用后不再参与新任务编排' : '启用并加入执行团队');
          const toggleInput = document.createElement('input');
          toggleInput.type = 'checkbox';
          toggleInput.checked = isEnabled;
          toggleInput.disabled = !agent.canExecute || isBusy;
          toggleInput.dataset.teamToggle = agent.id;
          toggleInput.dataset.focusKey = `toggle:${agent.id}`;
          toggleInput.setAttribute('aria-label', `${isEnabled ? '停用' : '启用'} ${agent.name}`);
          toggleInput.onchange = () => toggleAgentEnabled(agent.id, toggleInput.checked);
          const toggleText = document.createElement('span');
          toggleText.textContent = isBusy ? '运行中锁定' : (isEnabled ? '启用中' : '启用');
          toggleLabel.append(toggleInput, toggleText);
          controls.append(toggleLabel);
        }

        const inlineNote = document.createElement('div');
        inlineNote.className = 'matrix-probe-note hidden';

        if (agent.nativeAcp) {
          const probeBtn = document.createElement('button');
          probeBtn.type = 'button';
          probeBtn.className = 'btn-secondary small';
          probeBtn.dataset.focusKey = `probe:${agent.id}`;
          probeBtn.textContent = '测试握手';
          probeBtn.onclick = () => void runAgentProbe(agent, probeBtn, inlineNote);
          controls.append(probeBtn);
        }

        if (agent.canExecute && isEnabled && !boundRoles.length && typeof switchView === 'function') {
          const bindBtn = document.createElement('button');
          bindBtn.type = 'button';
          bindBtn.className = 'btn-primary small';
          bindBtn.dataset.focusKey = `bind:${agent.id}`;
          bindBtn.textContent = '去绑定职位';
          bindBtn.onclick = () => switchView('roles');
          controls.append(bindBtn);
        } else if (!agent.canExecute && typeof switchView === 'function') {
          const setupBtn = document.createElement('button');
          setupBtn.type = 'button';
          setupBtn.className = 'btn-secondary small';
          setupBtn.dataset.focusKey = `setup:${agent.id}`;
          setupBtn.textContent = '前往设置';
          setupBtn.onclick = () => switchView('settings', 'agents');
          controls.append(setupBtn);
        }

        top.append(identity, controls);

        const metaGrid = document.createElement('div');
        metaGrid.className = 'matrix-meta-rows';

        const capsLine = document.createElement('div');
        capsLine.className = 'matrix-meta-line';
        const capsLabel = document.createElement('span');
        capsLabel.className = 'matrix-meta-label';
        capsLabel.textContent = '已实测能力';
        const capsRow = document.createElement('div');
        capsRow.className = 'caps-row';
        if (supportedCaps.length) {
          for (const [key] of supportedCaps) {
            const c = document.createElement('span');
            c.className = 'pill info';
            c.textContent = CAPABILITY_LABELS[key] || key;
            c.title = `${key}: 支持`;
            capsRow.append(c);
          }
          if (capEntries.length > supportedCaps.length) {
            const countHint = document.createElement('span');
            countHint.className = 'muted matrix-cap-summary';
            countHint.textContent = `（${supportedCaps.length}/${capEntries.length} 项支持）`;
            capsRow.append(countHint);
          }
        } else {
          const none = document.createElement('span');
          none.className = 'muted';
          none.textContent = capEntries.length ? `0/${capEntries.length} 项支持` : '尚未完成能力握手';
          capsRow.append(none);
        }
        capsLine.append(capsLabel, capsRow);

        const rolesLine = document.createElement('div');
        rolesLine.className = 'matrix-meta-line';
        const rolesLabel = document.createElement('span');
        rolesLabel.className = 'matrix-meta-label';
        rolesLabel.textContent = '关联职位';
        const rolesRow = document.createElement('div');
        rolesRow.className = 'caps-row';
        if (boundRoles.length) {
          for (const br of boundRoles) {
            const roleBtn = document.createElement('button');
            roleBtn.type = 'button';
            roleBtn.className = 'matrix-role-chip';
            roleBtn.dataset.focusKey = `role:${agent.id}:${br.id}`;
            roleBtn.textContent = `@${br.name}`;
            roleBtn.title = `前往编辑职位 @${br.name}（${br.id}）`;
            roleBtn.onclick = () => openRoleForEdit(br.id);
            rolesRow.append(roleBtn);
          }
        } else {
          const unbound = document.createElement('span');
          unbound.className = 'muted';
          unbound.textContent = '暂未绑定职位';
          rolesRow.append(unbound);
        }
        rolesLine.append(rolesLabel, rolesRow);

        metaGrid.append(capsLine, rolesLine);

        const techDetails = document.createElement('details');
        techDetails.className = 'team-tech-details';
        techDetails.open = openTeamTechIds.has(agent.id);
        techDetails.addEventListener('toggle', () => {
          if (techDetails.open) openTeamTechIds.add(agent.id);
          else openTeamTechIds.delete(agent.id);
        });
        const techSummary = document.createElement('summary');
        techSummary.textContent = '路径与技术详情';
        const techBody = document.createElement('div');
        techBody.className = 'team-tech-body';

        const kvRows = [
          ['Agent ID', agent.id],
          ['CLI 路径', agent.binary || '未在本机 PATH 中检测到 CLI'],
          ['驱动 / 厂商', `${agent.driverId || agent.driverKind || 'builtin'} · ${agent.vendor || '—'}`],
        ];
        for (const [k, v] of kvRows) {
          const row = document.createElement('div');
          row.className = 'team-tech-kv';
          const dt = document.createElement('span');
          dt.className = 'team-tech-k';
          dt.textContent = k;
          const dd = document.createElement('span');
          dd.className = 'team-tech-v';
          dd.textContent = v;
          row.append(dt, dd);
          techBody.append(row);
        }
        if (capEntries.length) {
          const rawCaps = document.createElement('div');
          rawCaps.className = 'team-raw-caps';
          for (const [key, supported] of capEntries) {
            const c = document.createElement('span');
            c.className = 'pill ' + (supported ? 'info' : '');
            c.textContent = `${key}: ${supported ? '支持' : '不支持'}`;
            rawCaps.append(c);
          }
          techBody.append(rawCaps);
        }
        techDetails.append(techSummary, techBody);

        card.append(top, inlineNote, metaGrid, techDetails);
        return card;
      });

      container.replaceChildren(...cards);
      if (el('view-team')) el('view-team').scrollTop = prevScrollTop;
      if (activeFocusKey) {
        const restoreEl = container.querySelector(`[data-focus-key="${CSS.escape(activeFocusKey)}"]`);
        if (restoreEl && !restoreEl.disabled) {
          try { restoreEl.focus({ preventScroll: true }); } catch {}
        }
      }
    }

    function displayTeam() {
      const agents = getAgents() || [];
      const teamList = getTeam() || [];
      const isBusy = isBusyNow();
      lastRenderedTeamBusy = isBusy;
      const agentsHost = el('agents');

      if (!agents.length) {
        if (agentsHost) {
          const empty = document.createElement('div');
          empty.className = 'inspector-team-empty';
          const msg = document.createElement('span');
          msg.className = 'muted';
          msg.textContent = '尚未添加本地 ACP Agent';
          empty.append(msg);
          if (typeof switchView === 'function') {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'btn-secondary small';
            btn.textContent = '去设置添加';
            btn.onclick = () => switchView('settings', 'agents');
            empty.append(btn);
          }
          agentsHost.replaceChildren(empty);
        }
      } else if (agentsHost) {
        agentsHost.replaceChildren(...agents.map(agent => {
          const row = document.createElement('div');
          row.className = 'member ' + agent.id;

          const badge = document.createElement('span');
          badge.className = 'badge';
          badge.textContent = { codex: '›_', antigravity: '✦', claude: '✳', opencode: '[]' }[agent.driverId || agent.id] || '●';

          const label = document.createElement('label');
          label.textContent = agent.name;
          const sub = document.createElement('small');
          sub.textContent = agent.canExecute
            ? (isBusy ? 'ACP · 任务运行中不可切换' : 'ACP · 可参与编排执行')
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
          checkbox.disabled = !agent.canExecute || isBusy;
          checkbox.onchange = () => toggleAgentEnabled(agent.id, checkbox.checked);

          row.append(badge, label, checkbox);

          if (agent.nativeAcp) {
            const test = document.createElement('button');
            test.type = 'button';
            test.className = 'test';
            test.textContent = '测试 ACP 连接';
            test.onclick = () => void runAgentProbe(agent, test, null);
            row.append(test);
          }
          return row;
        }));
      }

      const count = teamList.length;
      if (el('status')) el('status').textContent = `${count} 位手下已启用`;
      if (el('composer-team-label')) el('composer-team-label').textContent = `${count} 位手下`;
      renderTeamMatrix();
      if (getCurrentView() === 'settings') renderSettingsAgents?.();
    }

    function renderRolesSummaryBar(roles, agents) {
      const bar = el('roles-summary-bar');
      if (!bar) return;
      const agentMap = new Map(agents.map(a => [a.id, a]));
      let readyCount = 0;
      let attentionCount = 0;
      for (const r of roles) {
        const a = agentMap.get(r.profileId);
        if (a?.canExecute) readyCount += 1;
        else attentionCount += 1;
      }
      const dirtyCount = roleEdits.size + (roleDraft ? 1 : 0);

      const stats = document.createElement('div');
      stats.className = 'u4-summary-stats';
      const chips = [
        { label: `共 ${roles.length} 个职位`, cls: 'u4-stat-chip' },
        { label: `可执行绑定 ${readyCount}`, cls: `u4-stat-chip${readyCount > 0 ? ' is-success' : ''}` },
      ];
      if (attentionCount > 0) {
        chips.push({ label: `${attentionCount} 个职位待检查 Agent`, cls: 'u4-stat-chip is-warn' });
      }
      if (dirtyCount > 0) {
        chips.push({ label: `${dirtyCount} 项未保存修改`, cls: 'u4-stat-chip is-warn' });
      }
      for (const item of chips) {
        const chip = document.createElement('span');
        chip.className = item.cls;
        chip.textContent = item.label;
        stats.append(chip);
      }

      const actions = document.createElement('div');
      actions.className = 'u4-summary-actions';
      if (typeof switchView === 'function') {
        const teamBtn = document.createElement('button');
        teamBtn.id = 'roles-goto-team';
        teamBtn.type = 'button';
        teamBtn.className = 'btn-secondary small';
        teamBtn.textContent = '查看执行团队';
        teamBtn.onclick = () => switchView('team');
        actions.append(teamBtn);
      }
      bar.replaceChildren(stats, actions);
    }

    function syncSkillPickerInPlace(skillPicker, skillSel, installedSkills, selectedSkillIds) {
      const selectedSet = new Set(selectedSkillIds || []);
      const desiredOptions = [];
      const known = new Set();
      for (const sk of installedSkills || []) {
        if (!sk?.id || known.has(sk.id)) continue;
        known.add(sk.id);
        const text = sk.name && sk.name !== sk.id ? `${sk.name} (${sk.id})` : sk.id;
        desiredOptions.push({ value: sk.id, text });
      }
      for (const id of selectedSet) {
        if (known.has(id)) continue;
        desiredOptions.push({ value: id, text: `${id}（当前项目未找到）` });
      }

      if (skillPicker) {
        const wasOpen = Boolean(skillPicker.isOpen);
        for (const opt of desiredOptions) {
          if (skillPicker.options?.[opt.value]) {
            if (skillPicker.options[opt.value].text !== opt.text) {
              skillPicker.updateOption(opt.value, opt);
            }
          } else {
            skillPicker.addOption(opt);
          }
        }
        // Only refresh dropdown markup without forcibly opening/closing it
        if (wasOpen) {
          skillPicker.refreshOptions(false);
        }
        return;
      }

      if (skillSel) {
        const existingVals = new Set([...skillSel.options].map(o => o.value));
        for (const opt of desiredOptions) {
          if (existingVals.has(opt.value)) {
            const node = [...skillSel.options].find(o => o.value === opt.value);
            if (node && node.textContent !== opt.text) node.textContent = opt.text;
          } else {
            const node = document.createElement('option');
            node.value = opt.value;
            node.textContent = opt.text;
            node.selected = selectedSet.has(opt.value);
            skillSel.append(node);
          }
        }
      }
    }

    function syncRoleCapsInPlace(capsListEl, values, onMutate) {
      if (!capsListEl) return;
      const existingById = new Map();
      for (const chip of capsListEl.querySelectorAll('.role-cap-chip')) {
        const box = chip.querySelector('input[type="checkbox"]');
        if (box?.value) existingById.set(box.value, { chip, box, textEl: chip.querySelector('span') });
      }
      for (const cap of roleCapabilities) {
        const found = existingById.get(cap.id);
        if (found) {
          if (found.textEl && found.textEl.textContent !== cap.label) {
            found.textEl.textContent = cap.label;
          }
          continue;
        }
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
          onMutate?.();
        };
        const text = document.createElement('span');
        text.textContent = cap.label;
        chip.append(box, text);
        capsListEl.append(chip);
      }
    }

    function syncProfileSelectInPlace(profileSelect, agents, currentProfileId) {
      if (!profileSelect) return;
      const desired = [];
      const knownAgent = agents.some(a => a.id === currentProfileId);
      if (currentProfileId && !knownAgent) {
        desired.push({ value: currentProfileId, text: `${currentProfileId}（未检测到）` });
      }
      for (const a of agents) {
        const suffix = a.canExecute ? '' : (a.nativeAcp ? '（仅握手）' : '（不可用）');
        desired.push({ value: a.id, text: `${a.name}${suffix}` });
      }
      const prevSig = [...profileSelect.options].map(o => `${o.value}:${o.textContent}`).join('|');
      const nextSig = desired.map(o => `${o.value}:${o.text}`).join('|');
      if (prevSig === nextSig) return;
      const opts = desired.map(o => {
        const opt = document.createElement('option');
        opt.value = o.value;
        opt.textContent = o.text;
        opt.selected = o.value === currentProfileId;
        return opt;
      });
      profileSelect.replaceChildren(...opts);
      profileSelect.value = currentProfileId || '';
    }

    function buildRoleModelField(values, agent, { track, onMutate }) {
      const modelSel = document.createElement('select');
      modelSel.className = 'role-model-select';
      populateAgentModelSelectElement(modelSel, agent, values.config.model || '', { emptyLabel: '跟随 Agent 默认' });
      const modelWrap = document.createElement('div');
      modelWrap.className = 'role-picker-wrap';
      modelWrap.append(modelSel);
      const modelLabel = document.createElement('label');
      modelLabel.append('默认模型', modelWrap);

      const modelPicker = createTomSelectForModel(modelSel, val => {
        const nextVal = val || null;
        if (values.config.model === nextVal) return;
        values.config.model = nextVal;
        onMutate?.();
      }, { placeholder: '跟随 Agent 默认 / 搜索或输入模型 ID…' });
      if (modelPicker) {
        modelPicker.setValue(values.config.model || '', true);
        track(modelPicker);
      } else {
        modelSel.onchange = () => {
          values.config.model = modelSel.value || null;
          onMutate?.();
        };
      }
      return { el: modelLabel, modelPicker, modelSel };
    }

    function buildRoleExecSection(values, { onMutate } = {}) {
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
      legend.textContent = '技能与运行参数';
      const hint = document.createElement('p');
      hint.className = 'role-exec-hint';
      hint.textContent = '仅对该职位的新任务生效，留空则跟随 Agent 默认；已创建的任务沿用创建时的配置。';
      section.append(legend, hint);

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
            onMutate?.();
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

      let skillPicker = null;
      const readSkills = raw => (Array.isArray(raw) ? raw : String(raw || '').split(',')).map(s => s.trim()).filter(Boolean);
      if (typeof root.TomSelect === 'function') {
        skillPicker = new root.TomSelect(skillSel, {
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
          onChange: raw => {
            const nextSkills = readSkills(raw);
            const prevJoined = (values.config.skills || []).join(',');
            if (prevJoined === nextSkills.join(',')) return;
            values.config.skills = nextSkills;
            onMutate?.();
          },
        });
        skillPicker.setValue([...(values.config.skills || [])], true);
        track(skillPicker);
      } else {
        skillSel.onchange = () => {
          values.config.skills = [...skillSel.selectedOptions].map(o => o.value);
          onMutate?.();
        };
      }

      return { el: section, pickers, skillPicker, skillSel };
    }

    function buildRoleSummaryStrip(role, values, agents) {
      const agent = agents.find(a => a.id === values.profileId) || null;
      const strip = document.createElement('div');
      strip.className = 'role-summary-strip';

      const agentPill = document.createElement('span');
      if (agent?.canExecute) {
        agentPill.className = 'pill success';
        agentPill.textContent = `Agent: ${agent.name}`;
      } else if (agent?.nativeAcp) {
        agentPill.className = 'pill warn';
        agentPill.textContent = `Agent: ${agent.name}（仅握手）`;
      } else {
        agentPill.className = 'pill warn';
        agentPill.textContent = `Agent: ${values.profileId || '未绑定'}（未检测到）`;
      }
      strip.append(agentPill);

      const modePill = document.createElement('span');
      modePill.className = 'pill ' + (values.mode === 'workspace-write' ? 'info' : '');
      modePill.textContent = values.mode === 'workspace-write' ? '隔离写入' : '只读模式';
      strip.append(modePill);

      const modelPill = document.createElement('span');
      modelPill.className = 'pill';
      modelPill.textContent = values.config?.model ? `模型: ${values.config.model}` : '跟随默认模型';
      modelPill.title = values.config?.model || '跟随绑定 Agent 默认模型';
      strip.append(modelPill);

      const capLabels = roleCapabilities
        .filter(c => (values.config?.capabilities || []).includes(c.id))
        .map(c => c.label);
      if (capLabels.length) {
        const capPill = document.createElement('span');
        capPill.className = 'pill';
        capPill.textContent = capLabels.join(' · ');
        strip.append(capPill);
      }

      const skillList = values.config?.skills || [];
      if (skillList.length) {
        const skPill = document.createElement('span');
        skPill.className = 'pill info';
        skPill.textContent = `${skillList.length} 项技能`;
        skPill.title = `已注入 Skills：${skillList.join('、')}`;
        strip.append(skPill);
      }

      return strip;
    }

    function computeCollapsedRoleSig(role, values, agents) {
      const agent = agents.find(a => a.id === values.profileId) || null;
      return JSON.stringify([
        role.id,
        role.builtin,
        values.name || '',
        values.description || '',
        values.profileId || '',
        agent ? [agent.name, Boolean(agent.canExecute), Boolean(agent.nativeAcp)] : null,
        values.mode || '',
        values.config?.model || '',
        values.config?.capabilities || [],
        values.config?.skills || [],
        roleEdits.has(role.id),
      ]);
    }

    function buildRoleCardDescriptor(role, { isNew = false, isExpanded = false } = {}) {
      const agents = getAgents() || [];
      const cardKey = isNew ? '__new__' : role.id;
      const values = isNew ? role : (roleEdits.get(role.id) || cloneRoleForEdit(role));
      const hadUnsavedEdits = !isNew && roleEdits.has(role.id);
      const cardPickers = new Set();
      const trackCardPicker = picker => {
        if (!picker) return;
        cardPickers.add(picker);
        rolePickers.add(picker);
      };

      const card = document.createElement('form');
      card.className = `role-card${isNew ? ' is-new is-expanded' : (isExpanded ? ' is-expanded' : ' is-collapsed')}`;
      card.dataset.roleId = role.id || '';
      card.dataset.cardKey = cardKey;

      let summaryWrap = null;
      let discardBtn = null;
      const refreshSummaryStrip = () => {
        if (!summaryWrap) return;
        const nextStrip = buildRoleSummaryStrip(role, values, getAgents() || []);
        summaryWrap.replaceChildren(nextStrip);
      };

      const markDirty = () => {
        if (isNew) {
          refreshSummaryStrip();
          return;
        }
        roleEdits.set(role.id, values);
        card.classList.add('is-dirty');
        if (discardBtn) discardBtn.classList.remove('hidden');
        refreshSummaryStrip();
        renderRolesSummaryBar(getRoles() || [], getAgents() || []);
      };

      if (!isNew) {
        card.addEventListener('input', markDirty);
        card.addEventListener('change', markDirty);
        if (hadUnsavedEdits) card.classList.add('is-dirty');
      }

      const head = document.createElement('div');
      head.className = 'role-card-head';

      const headMain = document.createElement('div');
      headMain.className = 'role-card-head-main';
      const titleLine = document.createElement('div');
      titleLine.className = 'role-card-title-line';
      const h = document.createElement('strong');
      h.className = 'role-card-name';
      h.textContent = isNew ? '新建职位' : `@${values.name || role.name}`;
      titleLine.append(h);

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
      titleLine.append(tags);
      headMain.append(titleLine);

      if (!isNew && !isExpanded && values.description) {
        const descPreview = document.createElement('p');
        descPreview.className = 'role-desc-preview';
        descPreview.textContent = values.description;
        descPreview.title = values.description;
        headMain.append(descPreview);
      }

      const headActions = document.createElement('div');
      headActions.className = 'role-head-actions';

      const status = document.createElement('span');
      status.className = 'muted role-card-status';
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');

      if (!isNew) {
        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = isExpanded ? 'btn-secondary small role-toggle-btn' : 'btn-secondary small role-toggle-btn';
        toggleBtn.dataset.roleToggle = role.id;
        toggleBtn.setAttribute('aria-expanded', String(isExpanded));
        toggleBtn.textContent = isExpanded ? '收起' : '编辑';
        toggleBtn.onclick = () => {
          if (expandedRoleIds.has(role.id)) {
            expandedRoleIds.delete(role.id);
          } else {
            expandedRoleIds.add(role.id);
          }
          // Force structural transition for this card only
          destroyRolePickers(cardPickers);
          mountedRoleCards.delete(cardKey);
          renderRolesView();
          requestAnimationFrame(() => {
            const nextCard = el('roles-grid')?.querySelector(`.role-card[data-role-id="${CSS.escape(role.id)}"]`);
            if (expandedRoleIds.has(role.id)) {
              nextCard?.querySelector('input, select, textarea')?.focus?.();
            } else {
              nextCard?.querySelector(`[data-role-toggle="${CSS.escape(role.id)}"]`)?.focus?.();
            }
          });
        };
        headActions.append(toggleBtn);
      }

      head.append(headMain, headActions);

      summaryWrap = document.createElement('div');
      summaryWrap.className = 'role-summary-wrap';
      summaryWrap.append(buildRoleSummaryStrip(role, values, agents));

      if (!isExpanded && !isNew) {
        card.append(head, summaryWrap);
        const desc = {
          cardKey,
          card,
          isNew: false,
          isExpanded: false,
          pickers: cardPickers,
          collapsedSig: computeCollapsedRoleSig(role, values, agents),
          syncInPlace: null,
        };
        return desc;
      }

      // Expanded or New Role focused editing form
      const body = document.createElement('div');
      body.className = 'role-edit-body';

      const coreGrid = document.createElement('div');
      coreGrid.className = 'role-core-grid';

      const nameInput = document.createElement('input');
      nameInput.value = values.name || '';
      nameInput.required = true;
      nameInput.maxLength = 64;
      nameInput.pattern = '[^\\s@]+';
      nameInput.title = '职位名称不能包含空格或 @';
      nameInput.placeholder = '例如：测试工程师';
      nameInput.oninput = () => {
        values.name = nameInput.value;
        if (!isNew) h.textContent = `@${values.name || role.name}`;
      };
      const nameLabel = document.createElement('label');
      nameLabel.append('职位名称（用于 @ 指派，不含空格）', nameInput);
      coreGrid.append(nameLabel);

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
        coreGrid.append(idLabel);
      }

      const profileSelect = document.createElement('select');
      syncProfileSelectInPlace(profileSelect, agents, values.profileId);
      const profileLabel = document.createElement('label');
      profileLabel.append('绑定执行 Agent', profileSelect);
      coreGrid.append(profileLabel);

      const modeSelect = document.createElement('select');
      for (const [val, text] of [['read-only', '只读模式（read-only）'], ['workspace-write', '隔离 Worktree 写模式（workspace-write）']]) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = text;
        opt.selected = val === values.mode;
        modeSelect.append(opt);
      }
      modeSelect.onchange = () => {
        values.mode = modeSelect.value;
        markDirty();
      };
      const modeLabel = document.createElement('label');
      modeLabel.append('默认工作模式 / 权限', modeSelect);
      coreGrid.append(modeLabel);

      let currentAgent = agents.find(a => a.id === values.profileId) || null;
      let modelFieldPickers = new Set();
      let modelField = buildRoleModelField(values, currentAgent, {
        track: p => { modelFieldPickers.add(p); trackCardPicker(p); },
        onMutate: markDirty,
      });
      coreGrid.append(modelField.el);

      body.append(coreGrid);

      const descInput = document.createElement('textarea');
      descInput.rows = 2;
      descInput.maxLength = 400;
      descInput.value = values.description || '';
      descInput.placeholder = '职责说明，主控会据此决定把任务派给谁';
      descInput.oninput = () => { values.description = descInput.value; };
      const descLabel = document.createElement('label');
      descLabel.append('职责描述', descInput);
      body.append(descLabel);

      const capsField = document.createElement('fieldset');
      capsField.className = 'role-caps';
      const capsLegend = document.createElement('legend');
      capsLegend.textContent = '职位能力（用于自动选择审查 / 返工职位）';
      const capsList = document.createElement('div');
      capsList.className = 'role-caps-list';
      syncRoleCapsInPlace(capsList, values, markDirty);
      capsField.append(capsLegend, capsList);
      body.append(capsField);

      let execSection = buildRoleExecSection(values, { onMutate: markDirty });
      for (const p of execSection.pickers) cardPickers.add(p);
      body.append(execSection.el);

      profileSelect.onchange = () => {
        values.profileId = profileSelect.value;
        values.config.model = null;
        values.config.agentConfig = {};
        destroyRolePickers(modelFieldPickers);
        modelFieldPickers = new Set();
        currentAgent = (getAgents() || []).find(a => a.id === values.profileId) || null;
        const nextModel = buildRoleModelField(values, currentAgent, {
          track: p => { modelFieldPickers.add(p); trackCardPicker(p); },
          onMutate: markDirty,
        });
        modelField.el.replaceWith(nextModel.el);
        modelField = nextModel;

        for (const p of execSection.pickers) cardPickers.delete(p);
        destroyRolePickers(execSection.pickers);
        const nextExec = buildRoleExecSection(values, { onMutate: markDirty });
        for (const p of nextExec.pickers) cardPickers.add(p);
        execSection.el.replaceWith(nextExec.el);
        execSection = nextExec;
        markDirty();
      };

      const instrInput = document.createElement('textarea');
      instrInput.rows = 3;
      instrInput.maxLength = 4000;
      instrInput.value = values.instructions || '';
      instrInput.placeholder = '执行该职位任务时注入给 Agent 的固定指令';
      instrInput.oninput = () => { values.instructions = instrInput.value; };
      const instrLabel = document.createElement('label');
      instrLabel.append('职位指令', instrInput);
      body.append(instrLabel);

      const setStatus = (text, { error = false, transient = false } = {}) => {
        status.textContent = text;
        status.classList.toggle('is-error', error);
        if (transient) setTimeout(() => { if (status.textContent === text) status.textContent = ''; }, 1500);
      };

      const actions = document.createElement('div');
      actions.className = 'btn-row';
      const saveBtn = document.createElement('button');
      saveBtn.type = 'submit';
      saveBtn.className = 'btn-primary small';
      saveBtn.textContent = isNew ? '创建职位' : '保存职位绑定';

      let resetBtn = null;
      let deleteBtn = null;

      if (isNew) {
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'btn-secondary small';
        cancelBtn.textContent = '取消';
        cancelBtn.onclick = () => {
          roleDraft = null;
          destroyRolePickers(cardPickers);
          mountedRoleCards.delete(cardKey);
          renderRolesView();
        };
        actions.append(cancelBtn);
      } else {
        discardBtn = document.createElement('button');
        discardBtn.type = 'button';
        discardBtn.className = 'btn-secondary small role-discard-btn';
        discardBtn.textContent = '放弃未保存更改';
        discardBtn.classList.toggle('hidden', !roleEdits.has(role.id));
        discardBtn.onclick = () => {
          roleEdits.delete(role.id);
          destroyRolePickers(cardPickers);
          mountedRoleCards.delete(cardKey);
          renderRolesView();
        };
        actions.append(discardBtn);

        if (role.builtin) {
          resetBtn = document.createElement('button');
          resetBtn.type = 'button';
          resetBtn.className = 'btn-secondary small';
          resetBtn.textContent = '恢复默认';
          resetBtn.title = '恢复内置的名称、描述、指令、模式与能力（保留绑定的 Agent）';
          resetBtn.onclick = async () => {
            if (inFlightRoleOps.has(cardKey)) return;
            inFlightRoleOps.add(cardKey);
            resetBtn.disabled = true;
            saveBtn.disabled = true;
            try {
              setRoles(await desktop.resetRole(role.id));
              roleEdits.delete(role.id);
              destroyRolePickers(cardPickers);
              mountedRoleCards.delete(cardKey);
              renderRolesView();
              renderTeamMatrix();
            } catch (err) {
              setStatus(cleanIpcError(err, '恢复失败'), { error: true });
            } finally {
              inFlightRoleOps.delete(cardKey);
              if (resetBtn.isConnected) resetBtn.disabled = false;
              if (saveBtn.isConnected) saveBtn.disabled = false;
            }
          };
          actions.append(resetBtn);
        }

        deleteBtn = document.createElement('button');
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
                expandedRoleIds.delete(role.id);
                destroyRolePickers(cardPickers);
                mountedRoleCards.delete(cardKey);
                closeConfirmDialog({ restoreFocus: false });
                renderRolesView();
                renderTeamMatrix();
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

      const origMarkDirty = markDirty;

      card.onsubmit = async e => {
        e.preventDefault();
        if (inFlightRoleOps.has(cardKey)) return;
        inFlightRoleOps.add(cardKey);
        saveBtn.disabled = true;
        if (resetBtn) resetBtn.disabled = true;
        if (deleteBtn) deleteBtn.disabled = true;
        setStatus('');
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
            const nextRoles = await desktop.createRole(payload);
            setRoles(nextRoles);
            roleDraft = null;
            expandedRoleIds.add(payload.id);
          } else {
            const nextRoles = await desktop.saveRole(payload);
            setRoles(nextRoles);
            roleEdits.delete(role.id);
          }
          destroyRolePickers(cardPickers);
          mountedRoleCards.delete(cardKey);
          renderRolesView();
          renderTeamMatrix();
          const savedId = isNew ? payload.id : role.id;
          const refreshed = el('roles-grid')?.querySelector(`.role-card[data-role-id="${CSS.escape(savedId)}"] .role-card-status`);
          if (refreshed) {
            refreshed.textContent = '已保存';
            refreshed.classList.remove('is-error');
            setTimeout(() => { if (refreshed.textContent === '已保存') refreshed.textContent = ''; }, 1800);
          }
        } catch (err) {
          // Keep unsaved edits, focusable form, and allow immediate retry
          if (!isNew) {
            roleEdits.set(role.id, values);
            card.classList.add('is-dirty');
            if (discardBtn) discardBtn.classList.remove('hidden');
          }
          saveBtn.textContent = isNew ? '重试创建' : '重试保存';
          setStatus(cleanIpcError(err, isNew ? '创建失败' : '保存失败'), { error: true });
        } finally {
          inFlightRoleOps.delete(cardKey);
          if (saveBtn.isConnected) saveBtn.disabled = false;
          if (resetBtn && resetBtn.isConnected) resetBtn.disabled = false;
          if (deleteBtn && deleteBtn.isConnected) deleteBtn.disabled = false;
        }
      };

      card.append(head, summaryWrap, body, foot);

      return {
        cardKey,
        card,
        isNew,
        isExpanded: true,
        pickers: cardPickers,
        collapsedSig: '',
        syncInPlace: ({ nextAgents, nextSkills }) => {
          syncSkillPickerInPlace(execSection.skillPicker, execSection.skillSel, nextSkills, values.config.skills);
          syncRoleCapsInPlace(capsList, values, origMarkDirty);
          syncProfileSelectInPlace(profileSelect, nextAgents, values.profileId);
          if (!isNew && discardBtn) {
            discardBtn.classList.toggle('hidden', !roleEdits.has(role.id));
          }
          refreshSummaryStrip();
        },
      };
    }

    function renderRolesView() {
      const grid = el('roles-grid');
      if (!grid) return;
      const roles = getRoles() || [];
      const agents = getAgents() || [];
      const installedSkills = getInstalledSkills() || [];

      if (!roleCapabilitiesLoaded) {
        void ensureRoleCapabilities().then(() => {
          if (roleCapabilitiesLoaded && getCurrentView() === 'roles') {
            renderRolesView();
          }
        });
      }

      const newBtn = el('roles-new');
      if (newBtn) newBtn.disabled = Boolean(roleDraft);

      for (const id of [...roleEdits.keys()]) {
        if (!roles.some(r => r.id === id)) roleEdits.delete(id);
      }
      for (const id of [...expandedRoleIds]) {
        if (!roles.some(r => r.id === id)) expandedRoleIds.delete(id);
      }

      renderRolesSummaryBar(roles, agents);

      const desiredEntries = [];
      if (roleDraft) {
        desiredEntries.push({ key: '__new__', role: roleDraft, isNew: true, isExpanded: true });
      }
      for (const role of roles) {
        const isExpanded = expandedRoleIds.has(role.id) || roleEdits.has(role.id);
        desiredEntries.push({ key: role.id, role, isNew: false, isExpanded });
      }

      const desiredKeys = new Set(desiredEntries.map(e => e.key));
      for (const [key, desc] of [...mountedRoleCards.entries()]) {
        if (!desiredKeys.has(key)) {
          destroyRolePickers(desc.pickers);
          mountedRoleCards.delete(key);
        }
      }

      if (!desiredEntries.length) {
        const empty = document.createElement('p');
        empty.className = 'muted roles-empty';
        empty.textContent = '暂无职位，点击右上角「新建职位」添加。';
        grid.replaceChildren(empty);
        return;
      }

      const orderedNodes = [];
      for (const entry of desiredEntries) {
        const existing = mountedRoleCards.get(entry.key);
        if (existing && existing.isNew === entry.isNew && existing.isExpanded === entry.isExpanded) {
          if (entry.isExpanded) {
            // Preserve live DOM, unsaved edits, focus, selection, and open Tom Select popups!
            existing.syncInPlace?.({ nextAgents: agents, nextSkills: installedSkills });
            orderedNodes.push(existing.card);
            continue;
          }
          const values = roleEdits.get(entry.role.id) || cloneRoleForEdit(entry.role);
          const nextSig = computeCollapsedRoleSig(entry.role, values, agents);
          if (existing.collapsedSig === nextSig) {
            orderedNodes.push(existing.card);
            continue;
          }
          destroyRolePickers(existing.pickers);
          mountedRoleCards.delete(entry.key);
        } else if (existing) {
          destroyRolePickers(existing.pickers);
          mountedRoleCards.delete(entry.key);
        }

        const fresh = buildRoleCardDescriptor(entry.role, {
          isNew: entry.isNew,
          isExpanded: entry.isExpanded,
        });
        mountedRoleCards.set(entry.key, fresh);
        orderedNodes.push(fresh.card);
      }

      // Reconcile children without clobbering focus/scroll when order & node identities match
      const currentChildren = [...grid.children];
      const identicalOrder = currentChildren.length === orderedNodes.length
        && currentChildren.every((node, idx) => node === orderedNodes[idx]);
      if (!identicalOrder) {
        const prevScrollTop = el('view-roles')?.scrollTop || 0;
        // Remove obsolete nodes first, then insert in order without detaching already-connected active cards unnecessarily
        const wantedSet = new Set(orderedNodes);
        for (const child of currentChildren) {
          if (!wantedSet.has(child)) child.remove();
        }
        orderedNodes.forEach((node, idx) => {
          const refNode = grid.children[idx] || null;
          if (refNode !== node) {
            grid.insertBefore(node, refNode);
          }
        });
        if (el('view-roles')) el('view-roles').scrollTop = prevScrollTop;
      }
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
                for (const id of res.replacedIds || []) {
                  roleEdits.delete(id);
                  const desc = mountedRoleCards.get(id);
                  if (desc) {
                    destroyRolePickers(desc.pickers);
                    mountedRoleCards.delete(id);
                  }
                }
                closeConfirmDialog({ restoreFocus: true });
                renderRolesView();
                renderTeamMatrix();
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

    function syncTeamBusyState() {
      const busy = isBusyNow();
      if (lastRenderedTeamBusy === null || busy !== lastRenderedTeamBusy) {
        displayTeam();
      }
    }

    wireEvents();

    return {
      displayTeam,
      renderTeamMatrix,
      syncTeamBusyState,
      renderRolesView,
      showRolesStatus,
      destroyRolePickers,
    };
  }

  root.createRolesPanel = createRolesPanel;
})(globalThis);
