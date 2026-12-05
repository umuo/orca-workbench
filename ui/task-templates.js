(function initTaskTemplatesModal(root) {
  'use strict';

  const VAR_RE = /\{\{\s*([a-zA-Z0-9_\-\u4e00-\u9fa5]+)\s*\}\}/g;

  function extractTemplateVariables(promptText) {
    const text = String(promptText ?? '');
    const seen = new Set();
    const vars = [];
    for (const match of text.matchAll(VAR_RE)) {
      const key = match[1];
      if (key && !seen.has(key)) {
        seen.add(key);
        vars.push(key);
      }
    }
    return vars;
  }

  function renderTemplatePrompt(promptText, values = {}) {
    const text = String(promptText ?? '');
    const map = values && typeof values === 'object' ? values : {};
    return text.replace(VAR_RE, (full, key) => {
      if (!Object.hasOwn(map, key)) return full;
      const raw = map[key];
      return raw == null ? '' : String(raw).trim();
    });
  }

  function parseBatchTasksInput(rawText, { maxItems = 20 } = {}) {
    const raw = String(rawText ?? '').replace(/\r\n/g, '\n').trim();
    if (!raw) return [];
    const hasSeparator = /^\s*---\s*$/m.test(raw);
    const candidates = hasSeparator ? raw.split(/^\s*---\s*$/m) : raw.split('\n');
    const items = [];
    for (const entry of candidates) {
      let text = String(entry ?? '').trim();
      if (!text) continue;
      if (!hasSeparator && text.startsWith('#')) continue;
      if (!hasSeparator) {
        text = text.replace(/^(?:[-*•]\s+|\d+[.)、]\s*)/, '').trim();
      }
      if (!text) continue;
      items.push({ goal: text.slice(0, 4000) });
      if (items.length >= maxItems) break;
    }
    return items;
  }

  root.OrcaTemplateUtils = {
    extractTemplateVariables,
    renderTemplatePrompt,
    parseBatchTasksInput,
  };

  function createTaskTemplatesModal({
    el,
    desktop,
    getRoles,
    getAutopilotDefault,
    onFillComposer,
    onCreateDelegatedTask,
    onOpenTaskBoard,
  }) {
    let isOpen = false;
    let activeTab = 'templates'; // 'templates' | 'batch'
    let templates = [];
    let selectedTemplateId = '';
    let filterText = '';
    let varValues = {};
    let editorMode = false; // false: preview/fill, true: create/edit template form
    let editingId = '';
    let pendingDeleteId = '';
    let modalAutopilotOverride = null;

    // Batch Delegation Queue state
    let batchQueue = []; // { id, goal, status: 'pending'|'dispatching'|'started'|'failed', error?, conversationId?, autopilotMode }
    let batchConcurrency = 2;
    let batchAllAutopilot = null;
    let batchRunning = false;

    function resolveSelectedTemplate() {
      return templates.find(t => t.id === selectedTemplateId) || templates[0] || null;
    }

    function getFilteredTemplates() {
      const q = filterText.trim().toLowerCase();
      if (!q) return templates;
      return templates.filter(t =>
        `${t.name} ${t.description} ${(t.tags || []).join(' ')} ${t.prompt}`.toLowerCase().includes(q),
      );
    }

    function buildRenderedPromptWithRole(tpl) {
      if (!tpl) return '';
      const rendered = renderTemplatePrompt(tpl.prompt, varValues).trim();
      if (!tpl.roleId) return rendered;
      const roles = typeof getRoles === 'function' ? getRoles() : [];
      const role = roles.find(r => r.id === tpl.roleId);
      const roleTag = role ? `@${role.name || role.id}` : `@${tpl.roleId}`;
      return rendered.startsWith('@') ? rendered : `${roleTag} ${rendered}`;
    }

    function showBanner(msg, tone = 'info') {
      const banner = el('tpl-status-banner');
      if (!banner) return;
      banner.textContent = msg || '';
      banner.className = `tpl-status-banner is-${tone}`;
      banner.classList.toggle('hidden', !msg);
    }

    async function loadTemplates() {
      if (typeof desktop.listTaskTemplates !== 'function') return;
      try {
        const list = await desktop.listTaskTemplates();
        templates = Array.isArray(list) ? list : [];
        if (!selectedTemplateId || !templates.some(t => t.id === selectedTemplateId)) {
          selectedTemplateId = templates[0]?.id || '';
          varValues = {};
        }
      } catch {
        templates = [];
      }
      render();
    }

    function renderTabs() {
      const tabTpl = el('tpl-tab-templates');
      const tabBatch = el('tpl-tab-batch');
      const paneTpl = el('tpl-pane-templates');
      const paneBatch = el('tpl-pane-batch');
      const badgeEl = el('tpl-batch-badge');

      tabTpl?.classList.toggle('active', activeTab === 'templates');
      tabBatch?.classList.toggle('active', activeTab === 'batch');
      paneTpl?.classList.toggle('hidden', activeTab !== 'templates');
      paneBatch?.classList.toggle('hidden', activeTab !== 'batch');

      if (badgeEl) {
        const pendingCount = batchQueue.filter(i => i.status === 'pending').length;
        const count = pendingCount || batchQueue.length;
        badgeEl.textContent = String(count);
        badgeEl.classList.toggle('hidden', count === 0);
      }
    }

    function renderTemplateList() {
      const listEl = el('tpl-list');
      if (!listEl) return;
      const items = getFilteredTemplates();
      if (!items.length) {
        const empty = document.createElement('div');
        empty.className = 'diff-empty';
        empty.textContent = '没有匹配的模板';
        listEl.replaceChildren(empty);
        return;
      }

      listEl.replaceChildren(...items.map(tpl => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'tpl-list-item' + (!editorMode && tpl.id === selectedTemplateId ? ' is-selected' : '');

        const top = document.createElement('div');
        top.className = 'tpl-item-top';
        const title = document.createElement('strong');
        title.textContent = tpl.name;
        const tag = document.createElement('span');
        tag.className = 'tpl-kind-tag' + (tpl.builtin ? ' is-builtin' : '');
        tag.textContent = tpl.builtin ? '内置' : '自定义';
        top.append(title, tag);

        const desc = document.createElement('span');
        desc.className = 'tpl-item-desc';
        desc.textContent = tpl.description || '点击查看与填充参数';

        btn.append(top, desc);
        btn.onclick = () => {
          selectedTemplateId = tpl.id;
          editorMode = false;
          pendingDeleteId = '';
          modalAutopilotOverride = tpl.autopilotMode;
          varValues = {};
          render();
        };
        return btn;
      }));
    }

    function renderTemplateDetail() {
      const detailEl = el('tpl-detail');
      if (!detailEl) return;

      if (editorMode) {
        renderTemplateEditor(detailEl);
        return;
      }

      const tpl = resolveSelectedTemplate();
      if (!tpl) {
        const empty = document.createElement('div');
        empty.className = 'diff-empty';
        empty.textContent = '请选择一个模板或点击「+ 新建模板」';
        detailEl.replaceChildren(empty);
        return;
      }

      const head = document.createElement('div');
      head.className = 'tpl-detail-head';
      const titleWrap = document.createElement('div');
      const h4 = document.createElement('h4');
      h4.textContent = tpl.name;
      const p = document.createElement('p');
      p.className = 'muted';
      p.textContent = tpl.description || '';
      titleWrap.append(h4, p);

      const headBtns = document.createElement('div');
      headBtns.className = 'btn-row';
      if (tpl.builtin) {
        const cloneBtn = document.createElement('button');
        cloneBtn.type = 'button';
        cloneBtn.className = 'text-btn';
        cloneBtn.textContent = '另存为副本';
        cloneBtn.onclick = () => openEditorFromTemplate(tpl, { asCopy: true });
        headBtns.append(cloneBtn);
      } else {
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'text-btn';
        editBtn.textContent = '编辑';
        editBtn.onclick = () => openEditorFromTemplate(tpl, { asCopy: false });

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'text-btn danger';
        delBtn.textContent = pendingDeleteId === tpl.id ? '确认删除？' : '删除';
        delBtn.onclick = async () => {
          if (pendingDeleteId !== tpl.id) {
            pendingDeleteId = tpl.id;
            renderTemplateDetail();
            return;
          }
          pendingDeleteId = '';
          try {
            await desktop.deleteTaskTemplate(tpl.id);
            showBanner(`已删除模板「${tpl.name}」`, 'ok');
            selectedTemplateId = '';
            await loadTemplates();
          } catch (err) {
            showBanner(String(err?.message || '删除失败'), 'err');
          }
        };
        headBtns.append(editBtn, delBtn);
      }
      head.append(titleWrap, headBtns);

      const vars = extractTemplateVariables(tpl.prompt);
      const formWrap = document.createElement('div');
      formWrap.className = 'tpl-vars-grid';
      const previewEl = document.createElement('pre');
      previewEl.className = 'tpl-prompt-preview';

      const updatePreview = () => {
        previewEl.textContent = buildRenderedPromptWithRole(tpl);
      };

      for (const v of vars) {
        const row = document.createElement('label');
        row.className = 'tpl-var-field';
        const lbl = document.createElement('span');
        lbl.textContent = v;
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.placeholder = `输入 ${v}…`;
        inp.value = varValues[v] ?? '';
        inp.oninput = () => {
          varValues[v] = inp.value;
          updatePreview();
        };
        row.append(lbl, inp);
        formWrap.append(row);
      }
      updatePreview();

      const optRow = document.createElement('label');
      optRow.className = 'tpl-check-row';
      const apCb = document.createElement('input');
      apCb.type = 'checkbox';
      const apChecked = modalAutopilotOverride !== null ? modalAutopilotOverride : Boolean(tpl.autopilotMode);
      apCb.checked = apChecked;
      apCb.onchange = () => { modalAutopilotOverride = apCb.checked; };
      const apTxt = document.createElement('span');
      apTxt.textContent = '无人值守自动完成（自动放行权限、本地合并并验收交付，永不 push）';
      optRow.append(apCb, apTxt);

      const actions = document.createElement('div');
      actions.className = 'tpl-detail-actions';

      const fillBtn = document.createElement('button');
      fillBtn.type = 'button';
      fillBtn.className = 'btn-secondary small';
      fillBtn.textContent = '填入对话输入框';
      fillBtn.onclick = () => {
        const goal = buildRenderedPromptWithRole(tpl);
        close();
        onFillComposer?.({ goal, autopilotMode: apCb.checked, template: tpl });
      };

      const queueBtn = document.createElement('button');
      queueBtn.type = 'button';
      queueBtn.className = 'btn-secondary small';
      queueBtn.textContent = '加入批量队列';
      queueBtn.onclick = () => {
        const goal = buildRenderedPromptWithRole(tpl);
        if (!goal) return;
        batchQueue.push({
          id: root.crypto?.randomUUID?.() || `b-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          goal,
          status: 'pending',
          autopilotMode: apCb.checked,
        });
        showBanner(`已加入批量队列（当前共 ${batchQueue.length} 项）`, 'ok');
        renderTabs();
      };

      const dispatchBtn = document.createElement('button');
      dispatchBtn.type = 'button';
      dispatchBtn.className = 'btn-primary small';
      dispatchBtn.textContent = '直接派发执行';
      dispatchBtn.onclick = async () => {
        const goal = buildRenderedPromptWithRole(tpl);
        if (!goal) return;
        dispatchBtn.disabled = true;
        try {
          await onCreateDelegatedTask?.({
            goal,
            autopilotMode: apCb.checked,
          });
          showBanner('✓ 已启动委派执行会话', 'ok');
          renderTabs();
        } catch (err) {
          showBanner(String(err?.message || '派发失败'), 'err');
        } finally {
          dispatchBtn.disabled = false;
        }
      };

      actions.append(fillBtn, queueBtn, dispatchBtn);
      detailEl.replaceChildren(
        head,
        ...(vars.length ? [formWrap] : []),
        previewEl,
        optRow,
        actions,
      );
    }

    function openEditorFromTemplate(tpl, { asCopy = false } = {}) {
      editorMode = true;
      editingId = asCopy ? '' : (tpl?.id || '');
      renderTemplateDetailWithValues({
        name: asCopy && tpl ? `${tpl.name} 副本` : (tpl?.name || ''),
        description: tpl?.description || '',
        prompt: tpl?.prompt || '',
        roleId: tpl?.roleId || '',
        autopilotMode: Boolean(tpl?.autopilotMode),
      });
    }

    let draftEditorValues = { name: '', description: '', prompt: '', roleId: '', autopilotMode: false };
    function renderTemplateEditor(detailEl) {
      renderTemplateDetailWithValues(draftEditorValues, detailEl);
    }

    function renderTemplateDetailWithValues(initVals, container = el('tpl-detail')) {
      if (!container) return;
      draftEditorValues = { ...initVals };

      const h4 = document.createElement('h4');
      h4.textContent = editingId ? '编辑自定义模板' : '新建任务模板';

      const makeInput = (labelText, value, placeholder, onChange, multiline = false) => {
        const lbl = document.createElement('label');
        lbl.className = 'tpl-var-field';
        const sp = document.createElement('span');
        sp.textContent = labelText;
        const ctrl = document.createElement(multiline ? 'textarea' : 'input');
        if (!multiline) ctrl.type = 'text';
        else ctrl.rows = 5;
        ctrl.placeholder = placeholder;
        ctrl.value = value || '';
        ctrl.oninput = () => onChange(ctrl.value);
        lbl.append(sp, ctrl);
        return lbl;
      };

      const fName = makeInput('模板名称 *', draftEditorValues.name, '例如：API 接口开发与单测', v => { draftEditorValues.name = v; });
      const fDesc = makeInput('一句话说明', draftEditorValues.description, '说明该模板适用场景', v => { draftEditorValues.description = v; });
      const fPrompt = makeInput('提示词模板 *（支持 {{变量名}} 占位符）', draftEditorValues.prompt, '例如：请完成 {{feature}} 并为 {{module}} 补充测试…', v => { draftEditorValues.prompt = v; }, true);

      const roleField = document.createElement('label');
      roleField.className = 'tpl-var-field';
      const roleSpan = document.createElement('span');
      roleSpan.textContent = '默认 @ 职位（可选）';
      const roleSel = document.createElement('select');
      const noneOpt = document.createElement('option');
      noneOpt.value = '';
      noneOpt.textContent = '不指定（由 Orca 主控编排）';
      roleSel.append(noneOpt);
      const roles = typeof getRoles === 'function' ? getRoles() : [];
      for (const r of roles) {
        const opt = document.createElement('option');
        opt.value = r.id;
        opt.textContent = `${r.name || r.id} (@${r.name || r.id})`;
        if (r.id === draftEditorValues.roleId) opt.selected = true;
        roleSel.append(opt);
      }
      roleSel.onchange = () => { draftEditorValues.roleId = roleSel.value; };
      roleField.append(roleSpan, roleSel);

      const apRow = document.createElement('label');
      apRow.className = 'tpl-check-row';
      const apCb = document.createElement('input');
      apCb.type = 'checkbox';
      apCb.checked = Boolean(draftEditorValues.autopilotMode);
      apCb.onchange = () => { draftEditorValues.autopilotMode = apCb.checked; };
      const apSpan = document.createElement('span');
      apSpan.textContent = '默认启用无人值守（免审批托管）';
      apRow.append(apCb, apSpan);

      const foot = document.createElement('div');
      foot.className = 'tpl-detail-actions';
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn-secondary small';
      cancelBtn.textContent = '取消';
      cancelBtn.onclick = () => {
        editorMode = false;
        render();
      };

      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'btn-primary small';
      saveBtn.textContent = '保存模板';
      saveBtn.onclick = async () => {
        try {
          const saved = await desktop.saveTaskTemplate({
            ...(editingId ? { id: editingId } : {}),
            name: draftEditorValues.name,
            description: draftEditorValues.description,
            prompt: draftEditorValues.prompt,
            roleId: draftEditorValues.roleId,
            autopilotMode: draftEditorValues.autopilotMode,
          });
          editorMode = false;
          selectedTemplateId = saved.id;
          modalAutopilotOverride = saved.autopilotMode;
          showBanner(`✓ 模板「${saved.name}」已保存`, 'ok');
          await loadTemplates();
        } catch (err) {
          showBanner(String(err?.message || '保存失败'), 'err');
        }
      };

      foot.append(cancelBtn, saveBtn);
      container.replaceChildren(h4, fName, fDesc, fPrompt, roleField, apRow, foot);
    }

    function renderBatchPane() {
      const listEl = el('batch-queue-list');
      const startBtn = el('batch-start-btn');
      const clearBtn = el('batch-clear-btn');
      const apCheckbox = el('batch-autopilot-all');
      const concSelect = el('batch-concurrency');

      if (apCheckbox) {
        if (batchAllAutopilot === null) {
          batchAllAutopilot = Boolean(getAutopilotDefault?.());
        }
        apCheckbox.checked = Boolean(batchAllAutopilot);
      }
      if (concSelect) concSelect.value = String(batchConcurrency);

      const pendingCount = batchQueue.filter(i => i.status === 'pending').length;
      if (startBtn) {
        startBtn.disabled = batchRunning || pendingCount === 0;
        startBtn.textContent = batchRunning ? '正在派发队列…' : `开始批量派发 (${pendingCount})`;
      }
      if (clearBtn) {
        clearBtn.disabled = batchRunning || batchQueue.length === 0;
      }

      if (!listEl) return;
      if (!batchQueue.length) {
        const empty = document.createElement('div');
        empty.className = 'diff-empty';
        empty.textContent = '队列为空：可在上方粘贴多行任务点击「解析加入队列」，或从「任务模板」一键加入。';
        listEl.replaceChildren(empty);
        return;
      }

      const statusLabel = {
        pending: '待派发',
        dispatching: '派发中…',
        started: '已启动',
        failed: '失败',
      };

      listEl.replaceChildren(...batchQueue.map((item, idx) => {
        const card = document.createElement('div');
        card.className = `batch-queue-card status-${item.status}`;

        const num = document.createElement('span');
        num.className = 'batch-item-idx';
        num.textContent = `#${idx + 1}`;

        const inp = document.createElement('input');
        inp.type = 'text';
        inp.className = 'batch-item-goal';
        inp.value = item.goal;
        inp.disabled = item.status !== 'pending' || batchRunning;
        inp.oninput = () => { item.goal = inp.value; };

        const st = document.createElement('span');
        st.className = `batch-item-status status-${item.status}`;
        st.textContent = item.status === 'failed' && item.error
          ? `失败: ${item.error}`
          : (statusLabel[item.status] || item.status);

        const rmBtn = document.createElement('button');
        rmBtn.type = 'button';
        rmBtn.className = 'text-btn';
        rmBtn.textContent = '移除';
        rmBtn.disabled = item.status === 'dispatching' || batchRunning;
        rmBtn.onclick = () => {
          batchQueue = batchQueue.filter(x => x.id !== item.id);
          render();
        };

        card.append(num, inp, st, rmBtn);
        return card;
      }));
    }

    async function runBatchQueue() {
      const pending = batchQueue.filter(i => i.status === 'pending' && i.goal.trim());
      if (!pending.length || batchRunning) return;
      batchRunning = true;
      showBanner(`正在以并发度 ${batchConcurrency} 派发 ${pending.length} 个任务…`, 'info');
      render();

      const concurrency = Math.min(5, Math.max(1, Number(batchConcurrency) || 2));
      let cursor = 0;
      let startedOk = 0;
      let failedCount = 0;

      const worker = async () => {
        while (cursor < pending.length) {
          const item = pending[cursor++];
          item.status = 'dispatching';
          render();
          try {
            const useAp = batchAllAutopilot !== null
              ? Boolean(batchAllAutopilot)
              : (typeof item.autopilotMode === 'boolean' ? item.autopilotMode : Boolean(getAutopilotDefault?.()));
            const res = await onCreateDelegatedTask?.({
              goal: item.goal.trim(),
              autopilotMode: useAp,
            });
            item.status = 'started';
            item.conversationId = res?.conversationId || null;
            startedOk += 1;
          } catch (err) {
            item.status = 'failed';
            item.error = String(err?.message || '派发失败').slice(0, 80);
            failedCount += 1;
          }
          render();
        }
      };

      await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, worker));
      batchRunning = false;
      showBanner(
        failedCount === 0
          ? `✓ 已成功批量启动 ${startedOk} 个委派任务，可在任务看板实时追踪进度`
          : `批量派发结束：${startedOk} 个已启动，${failedCount} 个失败`,
        failedCount === 0 ? 'ok' : 'err',
      );
      render();
    }

    function render() {
      renderTabs();
      renderTemplateList();
      renderTemplateDetail();
      renderBatchPane();
    }

    function open({ tab = 'templates' } = {}) {
      const backdrop = el('templates-modal-backdrop');
      if (!backdrop) return;
      isOpen = true;
      activeTab = tab === 'batch' ? 'batch' : 'templates';
      showBanner('');
      backdrop.classList.remove('hidden');
      void loadTemplates();
    }

    function close() {
      isOpen = false;
      el('templates-modal-backdrop')?.classList.add('hidden');
    }

    function wireEvents() {
      const backdrop = el('templates-modal-backdrop');
      backdrop?.addEventListener('click', e => {
        if (e.target === backdrop) close();
      });
      el('tpl-modal-close')?.addEventListener('click', close);
      el('tpl-tab-templates')?.addEventListener('click', () => {
        activeTab = 'templates';
        renderTabs();
      });
      el('tpl-tab-batch')?.addEventListener('click', () => {
        activeTab = 'batch';
        renderTabs();
        renderBatchPane();
      });
      el('tpl-search-input')?.addEventListener('input', e => {
        filterText = e.target.value || '';
        renderTemplateList();
      });
      el('tpl-new-btn')?.addEventListener('click', () => {
        editorMode = true;
        editingId = '';
        renderTemplateDetailWithValues({
          name: '',
          description: '',
          prompt: '',
          roleId: '',
          autopilotMode: Boolean(getAutopilotDefault?.()),
        });
      });

      el('batch-parse-btn')?.addEventListener('click', () => {
        const inputEl = el('batch-raw-input');
        const parsed = parseBatchTasksInput(inputEl?.value || '');
        if (!parsed.length) {
          showBanner('请输入至少一条任务内容（每行一条或以 --- 分隔）', 'err');
          return;
        }
        const apVal = Boolean(el('batch-autopilot-all')?.checked ?? getAutopilotDefault?.());
        for (const p of parsed) {
          batchQueue.push({
            id: root.crypto?.randomUUID?.() || `b-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            goal: p.goal,
            status: 'pending',
            autopilotMode: apVal,
          });
        }
        if (inputEl) inputEl.value = '';
        showBanner(`✓ 已解析并加入 ${parsed.length} 条任务`, 'ok');
        render();
      });

      el('batch-autopilot-all')?.addEventListener('change', e => {
        batchAllAutopilot = e.target.checked;
      });
      el('batch-concurrency')?.addEventListener('change', e => {
        batchConcurrency = Number(e.target.value) || 2;
      });
      el('batch-clear-btn')?.addEventListener('click', () => {
        if (batchRunning) return;
        batchQueue = [];
        render();
      });
      el('batch-start-btn')?.addEventListener('click', () => void runBatchQueue());
      el('batch-open-board-btn')?.addEventListener('click', () => {
        close();
        onOpenTaskBoard?.();
      });

      root.addEventListener('keydown', e => {
        if (e.key === 'Escape' && isOpen) {
          e.preventDefault();
          e.stopPropagation();
          close();
        }
      });
    }

    wireEvents();

    return {
      open,
      close,
      isOpen: () => isOpen,
      enqueueGoal: goal => {
        const clean = String(goal || '').trim();
        if (!clean) return;
        batchQueue.push({
          id: root.crypto?.randomUUID?.() || `b-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          goal: clean,
          status: 'pending',
          autopilotMode: Boolean(getAutopilotDefault?.()),
        });
        renderTabs();
      },
    };
  }

  root.createTaskTemplatesModal = createTaskTemplatesModal;
})(globalThis);
