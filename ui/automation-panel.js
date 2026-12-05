(function initAutomationPanel(root) {
  'use strict';

  const CATEGORY_OPTIONS = [
    { value: 'conventions', label: '编码规范' },
    { value: 'architecture', label: '架构决策' },
    { value: 'pitfalls', label: '已知避坑' },
    { value: 'commands', label: '常用命令' },
    { value: 'custom', label: '自定义规则' },
  ];

  const CATEGORY_MAP = Object.fromEntries(CATEGORY_OPTIONS.map(c => [c.value, c.label]));

  const CRON_PRESETS = [
    { label: '每日早报 09:00', expr: '0 9 * * *', name: '每日项目巡检', prompt: '检查最近提交与工作区待办，输出简明风险与进展摘要。' },
    { label: '工作日 18:00', expr: '0 18 * * 1-5', name: '工作日测试巡检', prompt: '运行项目测试套件，如发现失败项则分析原因并给出修复方案。' },
    { label: '每小时检查', expr: '0 * * * *', name: '每小时健康检查', prompt: '检查关键服务与最近构建状态，发现异常立即报告。' },
    { label: '每 30 分钟', expr: '*/30 * * * *', name: '高频待办跟进', prompt: '检查未完成的自动化事项并继续推进。' },
  ];

  function formatIsoShort(iso) {
    if (!iso) return '—';
    try {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return String(iso);
      return d.toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return String(iso);
    }
  }

  function createAutomationPanel({
    el,
    desktop,
    getProjectRoot,
  }) {
    let activeSubTab = 'schedules'; // 'schedules' | 'memory'
    let editingSchedId = null;
    let editingMemId = null;
    let cronCheckTimer = null;
    let lastCronValid = true;
    let unsubUpdated = null;

    function setBannerStatus(text, tone = '') {
      const node = el('auto-status-msg');
      if (!node) return;
      node.textContent = text || '';
      node.className = 'auto-status-msg' + (tone ? ` is-${tone}` : '') + (text ? '' : ' hidden');
    }

    function switchSubTab(tab) {
      activeSubTab = tab === 'memory' ? 'memory' : 'schedules';
      el('auto-tab-schedules-btn')?.classList.toggle('active', activeSubTab === 'schedules');
      el('auto-tab-memory-btn')?.classList.toggle('active', activeSubTab === 'memory');
      el('auto-pane-schedules')?.classList.toggle('hidden', activeSubTab !== 'schedules');
      el('auto-pane-memory')?.classList.toggle('hidden', activeSubTab !== 'memory');
      if (activeSubTab === 'schedules') void loadSchedules();
      else void loadMemory();
    }

    async function validateCronPreview() {
      const exprInput = el('auto-sched-cron');
      const previewEl = el('auto-sched-cron-preview');
      if (!exprInput || !previewEl || typeof desktop.validateCronExpr !== 'function') return true;
      const expr = exprInput.value.trim();
      if (!expr) {
        lastCronValid = false;
        previewEl.textContent = '请输入 Cron 表达式（5 段或 6 段）';
        previewEl.className = 'auto-cron-preview is-err';
        return false;
      }
      try {
        const res = await desktop.validateCronExpr(expr);
        if (res?.valid) {
          lastCronValid = true;
          const nextText = (res.nextRuns || []).map(formatIsoShort).join('  ·  ');
          previewEl.textContent = nextText ? `接下来运行：${nextText}` : '表达式有效';
          previewEl.className = 'auto-cron-preview is-ok';
          return true;
        }
        lastCronValid = false;
        previewEl.textContent = res?.error || 'Cron 表达式格式无效';
        previewEl.className = 'auto-cron-preview is-err';
        return false;
      } catch {
        lastCronValid = false;
        return false;
      }
    }

    function resetScheduleForm() {
      editingSchedId = null;
      if (el('auto-sched-name')) el('auto-sched-name').value = '';
      if (el('auto-sched-cron')) el('auto-sched-cron').value = '0 9 * * *';
      if (el('auto-sched-prompt')) el('auto-sched-prompt').value = '';
      if (el('auto-sched-autopilot')) el('auto-sched-autopilot').checked = true;
      if (el('auto-sched-save-btn')) el('auto-sched-save-btn').textContent = '创建定时任务';
      el('auto-sched-cancel-btn')?.classList.add('hidden');
      void validateCronPreview();
    }

    function populateScheduleForm(task) {
      editingSchedId = task.id;
      if (el('auto-sched-name')) el('auto-sched-name').value = task.name || '';
      if (el('auto-sched-cron')) el('auto-sched-cron').value = task.cronExpr || '0 9 * * *';
      if (el('auto-sched-prompt')) el('auto-sched-prompt').value = task.prompt || '';
      if (el('auto-sched-autopilot')) el('auto-sched-autopilot').checked = Boolean(task.autopilotMode);
      if (el('auto-sched-save-btn')) el('auto-sched-save-btn').textContent = '保存修改';
      el('auto-sched-cancel-btn')?.classList.remove('hidden');
      void validateCronPreview();
      el('auto-sched-name')?.focus();
    }

    function renderSchedulePresets() {
      const host = el('auto-sched-presets');
      if (!host) return;
      host.replaceChildren(...CRON_PRESETS.map(p => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'auto-preset-chip';
        btn.textContent = p.label;
        btn.title = `${p.expr} · ${p.prompt}`;
        btn.onclick = () => {
          if (el('auto-sched-cron')) el('auto-sched-cron').value = p.expr;
          if (el('auto-sched-name') && !el('auto-sched-name').value.trim()) {
            el('auto-sched-name').value = p.name;
          }
          if (el('auto-sched-prompt') && !el('auto-sched-prompt').value.trim()) {
            el('auto-sched-prompt').value = p.prompt;
          }
          void validateCronPreview();
        };
        return btn;
      }));
    }

    async function loadSchedules() {
      const listEl = el('auto-sched-list');
      if (!listEl || typeof desktop.listScheduledTasks !== 'function') return;
      const rootDir = getProjectRoot?.() || '';
      try {
        const tasks = await desktop.listScheduledTasks({ projectRoot: rootDir || undefined });
        if (!Array.isArray(tasks) || tasks.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'auto-empty';
          empty.textContent = '当前项目还没有定时任务。上方填入 Cron 与提示词即可让 Orca 定期自动巡检。';
          listEl.replaceChildren(empty);
          return;
        }

        listEl.replaceChildren(...tasks.map(task => {
          const card = document.createElement('div');
          card.className = 'auto-card' + (task.enabled ? '' : ' is-disabled');
          card.dataset.scheduleId = task.id;

          const head = document.createElement('div');
          head.className = 'auto-card-head';

          const titleWrap = document.createElement('div');
          titleWrap.className = 'auto-card-title-wrap';
          const title = document.createElement('strong');
          title.className = 'auto-card-title';
          title.textContent = task.name;
          const cronTag = document.createElement('span');
          cronTag.className = 'mono-tag';
          cronTag.textContent = task.cronExpr;
          const stateBadge = document.createElement('span');
          stateBadge.className = `auto-pill ${task.enabled ? 'is-on' : 'is-off'}`;
          stateBadge.textContent = task.enabled ? '已启用' : '已暂停';
          titleWrap.append(title, cronTag, stateBadge);
          if (task.autopilotMode) {
            const apBadge = document.createElement('span');
            apBadge.className = 'auto-pill is-ap';
            apBadge.textContent = '无人值守';
            titleWrap.append(apBadge);
          }

          const actions = document.createElement('div');
          actions.className = 'btn-row';

          const runNowBtn = document.createElement('button');
          runNowBtn.type = 'button';
          runNowBtn.className = 'btn-secondary small';
          runNowBtn.textContent = '立即运行';
          runNowBtn.onclick = async () => {
            runNowBtn.disabled = true;
            setBannerStatus(`正在立即执行「${task.name}」…`);
            try {
              const res = await desktop.runScheduledTaskNow(task.id);
              if (res?.ok) {
                setBannerStatus(`✓ 已触发「${task.name}」执行`, 'ok');
              } else {
                setBannerStatus(res?.error || '触发执行失败', 'err');
              }
              await loadSchedules();
            } catch (err) {
              setBannerStatus(String(err?.message || '触发执行失败'), 'err');
            } finally {
              runNowBtn.disabled = false;
            }
          };

          const toggleBtn = document.createElement('button');
          toggleBtn.type = 'button';
          toggleBtn.className = 'text-btn';
          toggleBtn.textContent = task.enabled ? '暂停' : '启用';
          toggleBtn.onclick = async () => {
            await desktop.toggleScheduledTask({ id: task.id, enabled: !task.enabled });
            await loadSchedules();
          };

          const editBtn = document.createElement('button');
          editBtn.type = 'button';
          editBtn.className = 'text-btn';
          editBtn.textContent = '编辑';
          editBtn.onclick = () => populateScheduleForm(task);

          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'text-btn danger';
          delBtn.textContent = '删除';
          delBtn.onclick = async () => {
            await desktop.deleteScheduledTask(task.id);
            if (editingSchedId === task.id) resetScheduleForm();
            setBannerStatus(`已删除定时任务「${task.name}」`, 'ok');
            await loadSchedules();
          };

          actions.append(runNowBtn, toggleBtn, editBtn, delBtn);
          head.append(titleWrap, actions);

          const promptEl = document.createElement('div');
          promptEl.className = 'auto-card-body';
          promptEl.textContent = task.prompt;

          const meta = document.createElement('div');
          meta.className = 'auto-card-meta';
          const statusMap = { succeeded: '上次成功', failed: '上次失败', running: '运行中' };
          const statusText = task.lastRunStatus ? (statusMap[task.lastRunStatus] || task.lastRunStatus) : '尚未运行';
          meta.textContent = `下次触发：${task.enabled ? formatIsoShort(task.nextRunAt) : '已暂停'}  ·  ${statusText}${task.lastRunAt ? ` (${formatIsoShort(task.lastRunAt)})` : ''}`;

          card.append(head, promptEl, meta);
          if (task.lastError) {
            const errLine = document.createElement('div');
            errLine.className = 'auto-card-err';
            errLine.textContent = `错误：${task.lastError}`;
            card.append(errLine);
          }
          return card;
        }));
      } catch (err) {
        listEl.textContent = `加载定时任务失败：${err?.message || err}`;
      }
    }

    function resetMemoryForm() {
      editingMemId = null;
      if (el('auto-mem-category')) el('auto-mem-category').value = 'conventions';
      if (el('auto-mem-title')) el('auto-mem-title').value = '';
      if (el('auto-mem-content')) el('auto-mem-content').value = '';
      if (el('auto-mem-pinned')) el('auto-mem-pinned').checked = false;
      if (el('auto-mem-save-btn')) el('auto-mem-save-btn').textContent = '保存项目记忆';
      el('auto-mem-cancel-btn')?.classList.add('hidden');
    }

    function populateMemoryForm(entry) {
      editingMemId = entry.id;
      if (el('auto-mem-category')) el('auto-mem-category').value = entry.category || 'conventions';
      if (el('auto-mem-title')) el('auto-mem-title').value = entry.title || '';
      if (el('auto-mem-content')) el('auto-mem-content').value = entry.content || '';
      if (el('auto-mem-pinned')) el('auto-mem-pinned').checked = Boolean(entry.pinned);
      if (el('auto-mem-save-btn')) el('auto-mem-save-btn').textContent = '更新记忆条目';
      el('auto-mem-cancel-btn')?.classList.remove('hidden');
      el('auto-mem-title')?.focus();
    }

    async function loadMemory() {
      const filesEl = el('auto-mem-files');
      const listEl = el('auto-mem-list');
      const preEl = el('auto-mem-preview-pre');
      if (!listEl || typeof desktop.listProjectMemory !== 'function') return;
      const rootDir = getProjectRoot?.() || '';
      try {
        const res = await desktop.listProjectMemory({ projectRoot: rootDir });
        if (filesEl) {
          const files = Array.isArray(res?.discoveredFiles) ? res.discoveredFiles : [];
          if (!files.length) {
            filesEl.replaceChildren();
            const span = document.createElement('span');
            span.className = 'muted';
            span.textContent = rootDir
              ? '当前仓库未发现 AGENTS.md / CLAUDE.md / .orca/rules.md（下方手动条目同样会自动注入）'
              : '尚未打开项目目录，仅展示全局记忆条目';
            filesEl.append(span);
          } else {
            filesEl.replaceChildren(...files.map(f => {
              const badge = document.createElement('span');
              badge.className = 'auto-file-chip';
              badge.textContent = `${f.relPath} (${Math.max(1, Math.round((f.bytes || 0) / 1024))} KB)`;
              badge.title = f.excerpt || '';
              return badge;
            }));
          }
        }

        if (preEl) {
          preEl.textContent = res?.previewPrompt?.trim()
            ? res.previewPrompt
            : '（当前无启用的规则或仓库说明文件）';
        }

        const entries = Array.isArray(res?.entries) ? res.entries : [];
        if (!entries.length) {
          const empty = document.createElement('div');
          empty.className = 'auto-empty';
          empty.textContent = '暂无项目记忆条目。在此沉淀架构约定、测试命令或避坑指南后，每次对话与子任务都会自动携带。';
          listEl.replaceChildren(empty);
          return;
        }

        listEl.replaceChildren(...entries.map(entry => {
          const card = document.createElement('div');
          card.className = 'auto-card' + (entry.enabled ? '' : ' is-disabled');
          card.dataset.memoryId = entry.id;

          const head = document.createElement('div');
          head.className = 'auto-card-head';

          const titleWrap = document.createElement('div');
          titleWrap.className = 'auto-card-title-wrap';
          if (entry.pinned) {
            const pin = document.createElement('span');
            pin.className = 'auto-pill is-ap';
            pin.textContent = '置顶';
            titleWrap.append(pin);
          }
          const catPill = document.createElement('span');
          catPill.className = 'auto-pill';
          catPill.textContent = CATEGORY_MAP[entry.category] || '规则';
          const title = document.createElement('strong');
          title.className = 'auto-card-title';
          title.textContent = entry.title;
          titleWrap.append(catPill, title);

          const actions = document.createElement('div');
          actions.className = 'btn-row';

          const toggleBtn = document.createElement('button');
          toggleBtn.type = 'button';
          toggleBtn.className = 'text-btn';
          toggleBtn.textContent = entry.enabled ? '停用' : '启用';
          toggleBtn.onclick = async () => {
            await desktop.toggleProjectMemory({ id: entry.id, enabled: !entry.enabled });
            await loadMemory();
          };

          const editBtn = document.createElement('button');
          editBtn.type = 'button';
          editBtn.className = 'text-btn';
          editBtn.textContent = '编辑';
          editBtn.onclick = () => populateMemoryForm(entry);

          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'text-btn danger';
          delBtn.textContent = '删除';
          delBtn.onclick = async () => {
            await desktop.deleteProjectMemory(entry.id);
            if (editingMemId === entry.id) resetMemoryForm();
            setBannerStatus(`已删除记忆「${entry.title}」`, 'ok');
            await loadMemory();
          };

          actions.append(toggleBtn, editBtn, delBtn);
          head.append(titleWrap, actions);

          const body = document.createElement('div');
          body.className = 'auto-card-body';
          body.textContent = entry.content;

          const meta = document.createElement('div');
          meta.className = 'auto-card-meta';
          meta.textContent = `作用域：${entry.projectRoot || '全局项目'}  ·  更新于 ${formatIsoShort(entry.updated)}`;

          card.append(head, body, meta);
          return card;
        }));
      } catch (err) {
        listEl.textContent = `加载项目记忆失败：${err?.message || err}`;
      }
    }

    function wireEvents() {
      el('auto-tab-schedules-btn')?.addEventListener('click', () => switchSubTab('schedules'));
      el('auto-tab-memory-btn')?.addEventListener('click', () => switchSubTab('memory'));

      el('auto-sched-cron')?.addEventListener('input', () => {
        if (cronCheckTimer) clearTimeout(cronCheckTimer);
        cronCheckTimer = setTimeout(() => void validateCronPreview(), 150);
      });

      el('auto-sched-cancel-btn')?.addEventListener('click', () => resetScheduleForm());
      el('auto-sched-save-btn')?.addEventListener('click', async () => {
        const name = String(el('auto-sched-name')?.value || '').trim();
        const cronExpr = String(el('auto-sched-cron')?.value || '').trim();
        const prompt = String(el('auto-sched-prompt')?.value || '').trim();
        const autopilotMode = Boolean(el('auto-sched-autopilot')?.checked);
        const valid = await validateCronPreview();
        if (!name || !prompt || !valid || !lastCronValid) {
          setBannerStatus('请完整填写任务名称、合法的 Cron 表达式以及执行指令', 'err');
          return;
        }
        const btn = el('auto-sched-save-btn');
        if (btn) btn.disabled = true;
        try {
          await desktop.saveScheduledTask({
            id: editingSchedId || undefined,
            name,
            cronExpr,
            prompt,
            autopilotMode,
            enabled: true,
            projectRoot: getProjectRoot?.() || '',
          });
          setBannerStatus(`✓ 已保存定时任务「${name}」`, 'ok');
          resetScheduleForm();
          await loadSchedules();
        } catch (err) {
          setBannerStatus(String(err?.message || '保存定时任务失败'), 'err');
        } finally {
          if (btn) btn.disabled = false;
        }
      });

      const catEl = el('auto-mem-category');
      if (catEl && catEl.options.length === 0) {
        for (const opt of CATEGORY_OPTIONS) {
          const option = document.createElement('option');
          option.value = opt.value;
          option.textContent = opt.label;
          catEl.append(option);
        }
      }

      el('auto-mem-cancel-btn')?.addEventListener('click', () => resetMemoryForm());
      el('auto-mem-save-btn')?.addEventListener('click', async () => {
        const category = String(el('auto-mem-category')?.value || 'conventions');
        const title = String(el('auto-mem-title')?.value || '').trim();
        const content = String(el('auto-mem-content')?.value || '').trim();
        const pinned = Boolean(el('auto-mem-pinned')?.checked);
        if (!title || !content) {
          setBannerStatus('记忆标题与内容均不能为空', 'err');
          return;
        }
        const btn = el('auto-mem-save-btn');
        if (btn) btn.disabled = true;
        try {
          await desktop.saveProjectMemory({
            id: editingMemId || undefined,
            projectRoot: getProjectRoot?.() || '',
            category,
            title,
            content,
            pinned,
            enabled: true,
          });
          setBannerStatus(`✓ 已保存项目记忆「${title}」`, 'ok');
          resetMemoryForm();
          await loadMemory();
        } catch (err) {
          setBannerStatus(String(err?.message || '保存项目记忆失败'), 'err');
        } finally {
          if (btn) btn.disabled = false;
        }
      });

      if (typeof desktop.onAutomationUpdated === 'function') {
        unsubUpdated = desktop.onAutomationUpdated(() => {
          const pane = el('view-automation');
          if (!pane || pane.classList.contains('hidden')) return;
          if (activeSubTab === 'schedules') void loadSchedules();
          else void loadMemory();
        });
      }
    }

    renderSchedulePresets();
    wireEvents();
    void validateCronPreview();

    return {
      refresh: () => {
        if (activeSubTab === 'schedules') return loadSchedules();
        return loadMemory();
      },
      switchSubTab,
      dispose: () => {
        try { unsubUpdated?.(); } catch {}
      },
    };
  }

  root.createAutomationPanel = createAutomationPanel;
})(globalThis);
