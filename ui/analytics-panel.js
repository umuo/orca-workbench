(function initAnalyticsPanel(root) {
  'use strict';

  function formatCompactNumber(n) {
    const num = Number(n || 0);
    if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
    if (num >= 10_000) return `${(num / 1000).toFixed(1)}k`;
    return num.toLocaleString('en-US');
  }

  function formatUsd(val) {
    const n = Number(val || 0);
    if (n === 0) return '$0.00';
    if (n < 0.01) return `$${n.toFixed(4)}`;
    return `$${n.toFixed(2)}`;
  }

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

  function formatLocalClock(isoStr) {
    if (!isoStr) return '';
    const d = new Date(isoStr);
    if (!Number.isFinite(d.getTime())) return '';
    const now = new Date();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const sameDay = d.getFullYear() === now.getFullYear()
      && d.getMonth() === now.getMonth()
      && d.getDate() === now.getDate();
    if (sameDay) return `${hh}:${mm}`;
    const mo = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${mo}-${dd} ${hh}:${mm}`;
  }

  function formatResetDisplay(resetAt, resetText) {
    if (resetAt) {
      const targetMs = Date.parse(resetAt);
      if (Number.isFinite(targetMs)) {
        const diffMs = targetMs - Date.now();
        const clock = formatLocalClock(resetAt);
        if (diffMs <= 0) return `${clock}（已到重置时间）`;
        const totalMin = Math.ceil(diffMs / 60000);
        if (totalMin < 60) return `${clock}（约 ${totalMin} 分钟后重置）`;
        const hours = Math.floor(totalMin / 60);
        const remMin = totalMin % 60;
        if (hours < 24) {
          return remMin > 0
            ? `${clock}（约 ${hours} 小时 ${remMin} 分后重置）`
            : `${clock}（约 ${hours} 小时后重置）`;
        }
        const days = Math.floor(hours / 24);
        const remHours = hours % 24;
        return remHours > 0
          ? `${clock}（约 ${days} 天 ${remHours} 小时后重置）`
          : `${clock}（约 ${days} 天后重置）`;
      }
    }
    if (resetText) return `预计 ${resetText} 后重置`;
    return '重置时间未知';
  }

  function formatPercentText(val) {
    if (val == null || !Number.isFinite(Number(val))) return '未知';
    const n = Number(val);
    return Number.isInteger(n) ? `${n}%` : `${n.toFixed(1)}%`;
  }

  function quotaStatusMeta(provider) {
    const st = provider?.status || 'idle';
    if (st === 'ok') {
      if (provider.advisoryLevel === 'exhausted') return { label: '已耗尽', cls: 'is-danger' };
      if (provider.advisoryLevel === 'warning') return { label: '用量 ≥80%', cls: 'is-warn' };
      return { label: '正常', cls: 'is-ok' };
    }
    if (st === 'stale') return { label: '已过期', cls: 'is-muted' };
    if (st === 'idle') return { label: '未查询', cls: 'is-muted' };
    if (st === 'unauthenticated') return { label: '未登录', cls: 'is-warn' };
    if (st === 'cli_missing') return { label: '未检测到 CLI', cls: 'is-muted' };
    if (st === 'unsupported_version') return { label: '版本过低', cls: 'is-warn' };
    if (st === 'forbidden') return { label: '禁止访问 (403)', cls: 'is-danger' };
    if (st === 'rate_limited') return { label: '限流退避 (429)', cls: 'is-danger' };
    if (st === 'timeout') return { label: '查询超时', cls: 'is-warn' };
    if (st === 'unknown_schema') return { label: '结构未知', cls: 'is-warn' };
    if (st === 'error') return { label: '查询失败', cls: 'is-danger' };
    return { label: '不支持', cls: 'is-muted' };
  }

  function createAnalyticsPanel({
    el,
    desktop,
    getProjectRoot,
    onOpenConversation,
    onSettingsUpdated,
  }) {
    let selectedDays = 14;
    let selectedScope = 'project'; // 'project' | 'all'
    let lastReport = null;
    let lastQuotaSnapshot = null;
    let quotaExpiryTimer = null;
    const queryingProviders = new Set();
    const lastActionNoteByProvider = new Map();

    function applyLocalTimeTransitions(snapshot) {
      if (!snapshot || !Array.isArray(snapshot.checkedProviders)) return snapshot;
      const nowMs = Date.now();
      let changed = false;
      const nextProviders = snapshot.checkedProviders.map(p => {
        if (!p || typeof p !== 'object') return p;
        const expMs = p.expiresAt ? Date.parse(p.expiresAt) : NaN;
        const nextMs = p.nextAllowedAt ? Date.parse(p.nextAllowedAt) : NaN;
        const expiredNow = Boolean(p.lastSuccessAt && Number.isFinite(expMs) && nowMs >= expMs);
        const cooldownEnded = Boolean(p.nextAllowedAt && Number.isFinite(nextMs) && nowMs >= nextMs);
        if ((expiredNow && (!p.isStale || p.status === 'ok')) || cooldownEnded) {
          changed = true;
          const nextStatus = expiredNow && p.status === 'ok' ? 'stale' : p.status;
          if (cooldownEnded) lastActionNoteByProvider.delete(p.providerId);
          return {
            ...p,
            status: nextStatus,
            isStale: expiredNow ? true : Boolean(p.isStale),
            summaryText: nextStatus === 'stale'
              ? '上次快照已过缓存有效期，以下为旧快照，可手动刷新'
              : p.summaryText,
            nextAllowedAt: cooldownEnded ? null : p.nextAllowedAt,
          };
        }
        return p;
      });
      return changed ? { ...snapshot, checkedProviders: nextProviders } : snapshot;
    }

    function scheduleLocalExpiryTick(snapshot) {
      clearTimeout(quotaExpiryTimer);
      quotaExpiryTimer = null;
      const providers = Array.isArray(snapshot?.checkedProviders) ? snapshot.checkedProviders : [];
      const nowMs = Date.now();
      let soonestMs = Infinity;
      for (const p of providers) {
        for (const iso of [p?.expiresAt, p?.nextAllowedAt]) {
          if (!iso) continue;
          const t = Date.parse(iso);
          if (Number.isFinite(t) && t > nowMs && t < soonestMs) {
            soonestMs = t;
          }
        }
      }
      if (!Number.isFinite(soonestMs) || soonestMs === Infinity) return;
      const delayMs = Math.min(2147483647, Math.max(40, soonestMs - nowMs + 25));
      // Strictly local UI state transition when cache/cooldown expires; ZERO CLI calls or polling.
      quotaExpiryTimer = setTimeout(() => {
        quotaExpiryTimer = null;
        if (!lastQuotaSnapshot) return;
        const updated = applyLocalTimeTransitions(lastQuotaSnapshot);
        if (updated !== lastQuotaSnapshot) {
          lastQuotaSnapshot = updated;
          renderAccountQuotas(updated);
          try {
            root.dispatchEvent(new CustomEvent('orca:quota-updated', { detail: updated }));
          } catch {}
        } else {
          scheduleLocalExpiryTick(lastQuotaSnapshot);
        }
      }, delayMs);
    }

    function syncControlButtons() {
      for (const btn of document.querySelectorAll('.analytics-range-btn')) {
        btn.classList.toggle('active', Number(btn.dataset.days) === selectedDays);
      }
      for (const btn of document.querySelectorAll('.analytics-scope-btn')) {
        btn.classList.toggle('active', btn.dataset.scope === selectedScope);
      }
    }

    function renderBudgetAlert(budget) {
      const box = el('analytics-budget-alert');
      if (!box) return;
      const warn = Number(budget?.dailyBudgetWarnUsd || 0);
      const today = Number(budget?.todayCostUsd || 0);
      const input = el('analytics-budget-input');
      if (input && document.activeElement !== input) {
        input.value = warn > 0 ? String(warn) : '';
      }
      if (!budget?.exceeded) {
        box.classList.add('hidden');
        box.textContent = '';
        return;
      }
      box.textContent = `⚠ 今日累计估算成本已达 ${formatUsd(today)}，超过设定的每日预算预警阈值 ${formatUsd(warn)}。`;
      box.classList.remove('hidden');
    }

    function renderKpis(summary) {
      const host = el('analytics-kpis');
      if (!host) return;
      const cards = [
        {
          label: `总 Tokens（近 ${summary.days || selectedDays} 天）`,
          value: formatCompactNumber(summary.totalTokens),
          sub: `输入 ${formatCompactNumber(summary.inputTokens)} · 输出 ${formatCompactNumber(summary.outputTokens)}`,
        },
        {
          label: '累计估算成本',
          value: formatUsd(summary.totalCostUsd),
          sub: `今日 ${formatUsd(summary.todayCostUsd)} · ${summary.runCount || 0} 次 Run`,
        },
        {
          label: '任务完成率',
          value: summary.taskSuccessRate != null ? `${summary.taskSuccessRate}%` : '—',
          sub: summary.totalTasks > 0
            ? `${summary.completedTasks} 完成 / ${summary.failedTasks} 失败（共 ${summary.totalTasks}）`
            : '暂无子任务记录',
        },
        {
          label: '交付验收通过率',
          value: summary.deliveryAcceptRate != null ? `${summary.deliveryAcceptRate}%` : '—',
          sub: summary.totalDeliveries > 0
            ? `${summary.acceptedDeliveries} / ${summary.totalDeliveries} 次交付已验收`
            : '暂无交付验收记录',
        },
      ];

      host.replaceChildren(...cards.map(c => {
        const card = document.createElement('div');
        card.className = 'analytics-kpi-card';
        const labelEl = document.createElement('div');
        labelEl.className = 'analytics-kpi-label';
        labelEl.textContent = c.label;
        const valEl = document.createElement('div');
        valEl.className = 'analytics-kpi-value';
        valEl.textContent = c.value;
        const subEl = document.createElement('div');
        subEl.className = 'analytics-kpi-sub';
        subEl.textContent = c.sub;
        card.append(labelEl, valEl, subEl);
        return card;
      }));
    }

    function renderDailyChart(dailySeries = []) {
      const host = el('analytics-chart-host');
      if (!host) return;
      host.replaceChildren();

      const d3 = root.d3;
      if (!d3) {
        const fallback = document.createElement('div');
        fallback.className = 'auto-empty';
        fallback.textContent = '图表库 d3 未加载';
        host.append(fallback);
        return;
      }

      const data = Array.isArray(dailySeries) ? dailySeries : [];
      const width = 680;
      const height = 220;
      const margin = { top: 18, right: 18, bottom: 28, left: 52 };
      const innerW = width - margin.left - margin.right;
      const innerH = height - margin.top - margin.bottom;

      const svg = d3.select(host)
        .append('svg')
        .attr('class', 'analytics-svg-chart')
        .attr('viewBox', `0 0 ${width} ${height}`)
        .attr('preserveAspectRatio', 'xMidYMid meet')
        .attr('role', 'img')
        .attr('aria-label', '每日 Token 用量趋势图');

      const g = svg.append('g')
        .attr('transform', `translate(${margin.left},${margin.top})`);

      const maxTokens = d3.max(data, d => Number(d.totalTokens || 0)) || 0;
      const yMax = maxTokens > 0 ? maxTokens * 1.15 : 1000;

      const x = d3.scaleBand()
        .domain(data.map(d => d.date))
        .range([0, innerW])
        .padding(0.28);

      const y = d3.scaleLinear()
        .domain([0, yMax])
        .nice()
        .range([innerH, 0]);

      // Horizontal subtle gridlines
      const yTicks = y.ticks(4);
      g.selectAll('.analytics-grid-line')
        .data(yTicks)
        .enter()
        .append('line')
        .attr('class', 'analytics-grid-line')
        .attr('x1', 0)
        .attr('x2', innerW)
        .attr('y1', d => y(d))
        .attr('y2', d => y(d));

      const yAxis = d3.axisLeft(y)
        .ticks(4)
        .tickFormat(v => formatCompactNumber(v));

      const step = data.length > 16 ? 4 : (data.length > 9 ? 2 : 1);
      const tickVals = data.filter((_, i) => i % step === 0 || i === data.length - 1).map(d => d.date);
      const xAxis = d3.axisBottom(x)
        .tickValues(tickVals)
        .tickFormat(s => String(s).slice(5));

      g.append('g')
        .attr('class', 'analytics-axis analytics-axis-y')
        .call(yAxis);

      g.append('g')
        .attr('class', 'analytics-axis analytics-axis-x')
        .attr('transform', `translate(0,${innerH})`)
        .call(xAxis);

      if (maxTokens <= 0) {
        g.append('text')
          .attr('class', 'analytics-empty-svg-label')
          .attr('x', innerW / 2)
          .attr('y', innerH / 2)
          .attr('text-anchor', 'middle')
          .text('暂无用量数据 · 发起协作任务后将在此展示每日消耗趋势');
        return;
      }

      const bars = g.selectAll('.analytics-bar')
        .data(data)
        .enter()
        .append('rect')
        .attr('class', 'analytics-bar')
        .attr('x', d => x(d.date))
        .attr('y', d => y(Number(d.totalTokens || 0)))
        .attr('width', x.bandwidth())
        .attr('height', d => Math.max(0, innerH - y(Number(d.totalTokens || 0))))
        .attr('rx', 3);

      bars.append('title')
        .text(d => `${d.date}\nTokens: ${Number(d.totalTokens || 0).toLocaleString()}\n成本: ${formatUsd(d.costUsd)}\nRun 数: ${d.runs || 0}`);
    }

    function renderAgentsTable(byAgent = []) {
      const tbody = el('analytics-agents-body');
      if (!tbody) return;
      if (!byAgent.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = 4;
        td.className = 'analytics-table-empty';
        td.textContent = '暂无按 Agent 统计的消耗明细';
        tr.append(td);
        tbody.replaceChildren(tr);
        return;
      }

      tbody.replaceChildren(...byAgent.map(item => {
        const tr = document.createElement('tr');
        const tdAgent = document.createElement('td');
        tdAgent.className = 'mono-cell';
        tdAgent.textContent = item.agentId || 'unknown';
        const tdTokens = document.createElement('td');
        tdTokens.textContent = formatCompactNumber(item.totalTokens);
        const tdCost = document.createElement('td');
        tdCost.textContent = formatUsd(item.costUsd);
        const tdCount = document.createElement('td');
        tdCount.textContent = String(item.entriesCount || 0);
        tr.append(tdAgent, tdTokens, tdCost, tdCount);
        return tr;
      }));
    }

    function renderTopRuns(topRuns = []) {
      const host = el('analytics-runs-list');
      if (!host) return;
      if (!topRuns.length) {
        const empty = document.createElement('div');
        empty.className = 'auto-empty';
        empty.textContent = '暂无高消耗 Run 排行记录';
        host.replaceChildren(empty);
        return;
      }

      host.replaceChildren(...topRuns.map((run, idx) => {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'analytics-run-row';
        const rank = document.createElement('span');
        rank.className = 'analytics-run-rank';
        rank.textContent = `#${idx + 1}`;
        const title = document.createElement('span');
        title.className = 'analytics-run-title';
        title.textContent = run.title || run.runId;
        const stats = document.createElement('span');
        stats.className = 'analytics-run-stats';
        stats.textContent = `${formatCompactNumber(run.totalTokens)} tok · ${formatUsd(run.costUsd)}`;
        row.append(rank, title, stats);
        row.onclick = () => {
          if (run.conversationId && typeof onOpenConversation === 'function') {
            onOpenConversation(run.conversationId);
          }
        };
        return row;
      }));
    }

    function renderAccountQuotas(snapshot) {
      const cardsHost = el('analytics-quota-cards');
      const unsupHost = el('analytics-quota-unsupported');
      const disclaimerEl = el('analytics-quota-disclaimer');
      if (!cardsHost) return;

      const safeSnap = snapshot && typeof snapshot === 'object'
        ? applyLocalTimeTransitions(snapshot)
        : null;
      if (safeSnap && safeSnap !== snapshot) {
        lastQuotaSnapshot = safeSnap;
      }
      scheduleLocalExpiryTick(safeSnap);
      if (disclaimerEl && safeSnap?.disclaimer) {
        disclaimerEl.textContent = safeSnap.disclaimer;
      }

      const providers = Array.isArray(safeSnap?.checkedProviders) ? safeSnap.checkedProviders : [];
      if (!providers.length) {
        const empty = document.createElement('div');
        empty.className = 'auto-empty';
        empty.textContent = '账号额度服务暂不可用（请确认主进程 IPC 已就绪）';
        cardsHost.replaceChildren(empty);
      } else {
        cardsHost.replaceChildren(...providers.map(provider => {
          const isLoading = queryingProviders.has(provider.providerId) || Boolean(provider.inFlight);
          const meta = quotaStatusMeta(provider);
          const card = document.createElement('article');
          card.className = `quota-card quota-status-${provider.status || 'idle'}`;
          if (provider.advisoryLevel === 'exhausted') card.classList.add('is-exhausted');
          else if (provider.advisoryLevel === 'warning') card.classList.add('is-warning');
          card.dataset.quotaProvider = provider.providerId;

          const head = document.createElement('div');
          head.className = 'quota-card-head';

          const titleCol = document.createElement('div');
          titleCol.className = 'quota-card-title-col';

          const titleRow = document.createElement('div');
          titleRow.className = 'quota-card-title-row';

          const iconWrap = document.createElement('span');
          iconWrap.className = 'quota-provider-ico';
          iconWrap.append(
            provider.providerId === 'antigravity'
              ? createSvgIcon([{ d: 'M8 2.2 13.4 13.2H9.9L8 9.2l-1.9 4H2.6L8 2.2Z' }])
              : createSvgIcon([{ tag: 'rect', x: 2.2, y: 2.8, width: 11.6, height: 10.4, rx: 2 }, { d: 'm5.2 6.4 2 1.6-2 1.6M8.6 9.8h2.4' }]),
          );

          const nameEl = document.createElement('strong');
          nameEl.className = 'quota-provider-name';
          nameEl.textContent = provider.providerName || provider.providerId;

          const statusPill = document.createElement('span');
          statusPill.className = `quota-status-pill ${meta.cls}`;
          statusPill.textContent = isLoading ? '查询中…' : meta.label;

          titleRow.append(iconWrap, nameEl, statusPill);
          if (provider.planLabel) {
            const planPill = document.createElement('span');
            planPill.className = 'quota-plan-pill';
            planPill.textContent = provider.planLabel;
            titleRow.append(planPill);
          }

          const srcEl = document.createElement('div');
          srcEl.className = 'quota-source-line';
          srcEl.textContent = `来源：${provider.sourceLabel || '官方 CLI 只读'}`;
          titleCol.append(titleRow, srcEl);

          const queryBtn = document.createElement('button');
          queryBtn.type = 'button';
          queryBtn.className = 'btn-secondary small quota-query-btn';
          queryBtn.dataset.quotaQuery = provider.providerId;
          queryBtn.disabled = isLoading;
          queryBtn.setAttribute('aria-busy', String(isLoading));
          queryBtn.append(
            createSvgIcon([{ d: 'M13.2 8a5.2 5.2 0 1 1-1.4-3.55' }, { d: 'M13.2 3.2v3.3H9.9' }]),
          );
          const btnLabel = document.createElement('span');
          btnLabel.textContent = isLoading ? '查询中…' : (provider.lastSuccessAt ? '刷新额度' : '查询额度');
          queryBtn.append(btnLabel);
          queryBtn.onclick = () => void handleManualQuotaQuery(provider.providerId);

          head.append(titleCol, queryBtn);
          card.append(head);

          // Summary / advisory banner
          const summaryEl = document.createElement('div');
          summaryEl.className = 'quota-card-summary';
          if (
            provider.status === 'rate_limited'
            || provider.status === 'forbidden'
            || provider.status === 'error'
            || provider.advisoryLevel === 'exhausted'
          ) {
            summaryEl.classList.add('is-danger');
          } else if (
            provider.advisoryLevel === 'warning'
            || provider.status === 'unauthenticated'
            || provider.status === 'timeout'
            || provider.status === 'unknown_schema'
          ) {
            summaryEl.classList.add('is-warn');
          }
          summaryEl.textContent = provider.summaryText || '';
          card.append(summaryEl);

          // Quota windows list
          const windows = Array.isArray(provider.windows) ? provider.windows : [];
          if (windows.length) {
            const winList = document.createElement('div');
            winList.className = 'quota-windows-list';
            for (const w of windows) {
              const row = document.createElement('div');
              row.className = 'quota-window-row';
              if (w.advisoryLevel === 'exhausted') row.classList.add('is-exhausted');
              else if (w.advisoryLevel === 'warning') row.classList.add('is-warning');

              const top = document.createElement('div');
              top.className = 'quota-window-top';

              const wName = document.createElement('span');
              wName.className = 'quota-window-name';
              wName.textContent = w.label || '额度窗口';
              wName.title = w.label || '';

              const wMetrics = document.createElement('span');
              wMetrics.className = 'quota-window-metrics';
              const parts = [];
              if (w.remainingPercent != null) {
                parts.push(w.advisoryLevel === 'exhausted' ? '剩余 0%' : `剩余 ${formatPercentText(w.remainingPercent)}`);
              }
              if (w.remainingCount != null) {
                parts.push(w.limitCount != null ? `${w.remainingCount}/${w.limitCount} 次` : `余 ${w.remainingCount} 次`);
              }
              wMetrics.textContent = parts.join(' · ') || '未知';
              if (w.usedPercent != null && w.remainingPercent != null) {
                wMetrics.title = `剩余 ${formatPercentText(w.remainingPercent)}（已用 ${formatPercentText(w.usedPercent)}）`;
              }

              if (w.advisoryLevel === 'exhausted' || w.advisoryLevel === 'warning') {
                const alertTag = document.createElement('span');
                alertTag.className = `quota-window-tag ${w.advisoryLevel === 'exhausted' ? 'is-danger' : 'is-warn'}`;
                alertTag.textContent = w.advisoryLevel === 'exhausted' ? '已耗尽' : '≥80% 已用';
                top.append(wName, alertTag, wMetrics);
              } else {
                top.append(wName, wMetrics);
              }

              const remVal = w.remainingPercent != null
                ? Math.max(0, Math.min(100, Number(w.remainingPercent)))
                : (w.usedPercent != null ? Math.max(0, Math.min(100, 100 - Number(w.usedPercent))) : 0);
              const barTrack = document.createElement('div');
              barTrack.className = 'quota-window-bar';
              barTrack.dataset.barMode = 'remaining';
              barTrack.setAttribute('role', 'progressbar');
              barTrack.setAttribute('aria-valuemin', '0');
              barTrack.setAttribute('aria-valuemax', '100');
              barTrack.setAttribute('aria-valuenow', String(Math.round(remVal)));
              barTrack.setAttribute('aria-label', `${w.label || '额度窗口'} 剩余 ${formatPercentText(remVal)}`);
              const barFill = document.createElement('i');
              barFill.style.width = `${remVal}%`;
              barTrack.append(barFill);

              const resetEl = document.createElement('div');
              resetEl.className = 'quota-window-reset';
              resetEl.textContent = formatResetDisplay(w.resetAt, w.resetText);

              row.append(top, barTrack, resetEl);
              winList.append(row);
            }
            card.append(winList);
          }

          // Footer meta: last success time, stale/expiry status, next allowed query time
          const foot = document.createElement('div');
          foot.className = 'quota-card-foot';
          const footParts = [];
          footParts.push(
            provider.lastSuccessAt
              ? `上次成功：${formatLocalClock(provider.lastSuccessAt)}${provider.isStale ? '（已过期）' : ''}`
              : '上次成功：暂无',
          );
          if (provider.nextAllowedAt) {
            const nextClock = formatLocalClock(provider.nextAllowedAt);
            const isCooling = provider.status !== 'ok' && provider.status !== 'stale';
            footParts.push(isCooling ? `冷却/退避至 ${nextClock}` : `下次可查：${nextClock}`);
          } else if (provider.isStale) {
            footParts.push('可手动刷新');
          }
          const actionNote = lastActionNoteByProvider.get(provider.providerId);
          if (actionNote) footParts.push(actionNote);
          foot.textContent = footParts.join(' · ');
          card.append(foot);

          return card;
        }));
      }

      if (unsupHost) {
        const unsup = Array.isArray(safeSnap?.unsupportedProviders) ? safeSnap.unsupportedProviders : [];
        const names = unsup.map(u => u.providerName).filter(Boolean).join('、') || 'Claude / Anthropic、OpenAI API、DeepSeek API';
        unsupHost.replaceChildren();
        unsupHost.append(
          createSvgIcon([{ tag: 'circle', cx: 8, cy: 8, r: 5.5 }, { d: 'M8 7.2v3.6M8 5.2v.2' }]),
        );
        const textSpan = document.createElement('span');
        textSpan.textContent = `${names} 及其他未支持/自定义提供方暂不提供应用内额度查询（不抓取私有接口、不读取凭据），请前往各厂商官方控制台查看。`;
        unsupHost.append(textSpan);
      }
    }

    async function loadCachedQuotasOnly() {
      if (typeof desktop?.getAccountQuotas !== 'function') return null;
      try {
        const snap = await desktop.getAccountQuotas();
        lastQuotaSnapshot = snap;
        renderAccountQuotas(snap);
        return snap;
      } catch {
        return null;
      }
    }

    async function handleManualQuotaQuery(providerId) {
      if (!providerId || typeof desktop?.queryAccountQuota !== 'function') return null;
      if (queryingProviders.has(providerId)) return null;
      queryingProviders.add(providerId);
      lastActionNoteByProvider.delete(providerId);
      renderAccountQuotas(lastQuotaSnapshot);
      try {
        const res = await desktop.queryAccountQuota(providerId);
        if (res?.provider?.fromCache && res?.provider?.nextAllowedAt) {
          const isCooling = res.provider.status !== 'ok' && res.provider.status !== 'stale';
          lastActionNoteByProvider.set(
            providerId,
            isCooling ? '冷却期内未重复调用 CLI' : '命中 5 分钟缓存（未重复调用 CLI）',
          );
        }
        if (res?.snapshot) {
          lastQuotaSnapshot = res.snapshot;
          renderAccountQuotas(res.snapshot);
          try {
            root.dispatchEvent(new CustomEvent('orca:quota-updated', { detail: res.snapshot }));
          } catch {}
        }
        return res;
      } catch {
        lastActionNoteByProvider.set(providerId, '查询异常，请稍后手动重试');
        await loadCachedQuotasOnly();
        return null;
      } finally {
        queryingProviders.delete(providerId);
        renderAccountQuotas(lastQuotaSnapshot);
      }
    }

    async function refresh() {
      syncControlButtons();
      // Read-only in-memory quota cache render ONLY (ZERO CLI spawn on view switch or local refresh!)
      void loadCachedQuotasOnly();
      if (typeof desktop.getUsageAnalytics !== 'function') return;
      try {
        const report = await desktop.getUsageAnalytics({
          days: selectedDays,
          scope: selectedScope,
          projectRoot: selectedScope === 'project' ? (getProjectRoot?.() || '') : null,
        });
        lastReport = report;
        renderBudgetAlert(report?.budget);
        renderKpis(report?.summary || { days: selectedDays });
        renderDailyChart(report?.dailySeries || []);
        renderAgentsTable(report?.byAgent || []);
        renderTopRuns(report?.topRuns || []);
      } catch (err) {
        const host = el('analytics-chart-host');
        if (host) host.textContent = `加载用量统计失败：${err?.message || err}`;
      }
    }

    function wireEvents() {
      for (const btn of document.querySelectorAll('.analytics-range-btn')) {
        btn.addEventListener('click', () => {
          selectedDays = Number(btn.dataset.days) || 14;
          void refresh();
        });
      }
      for (const btn of document.querySelectorAll('.analytics-scope-btn')) {
        btn.addEventListener('click', () => {
          selectedScope = btn.dataset.scope === 'all' ? 'all' : 'project';
          void refresh();
        });
      }
      el('analytics-refresh-btn')?.addEventListener('click', () => void refresh());
      el('analytics-budget-save-btn')?.addEventListener('click', async () => {
        const input = el('analytics-budget-input');
        const val = Number(input?.value || 0);
        const cleanVal = Number.isFinite(val) && val > 0 ? Math.min(10000, Math.round(val * 100) / 100) : 0;
        const btn = el('analytics-budget-save-btn');
        if (btn) btn.disabled = true;
        try {
          const saved = await desktop.saveSettings?.({ dailyBudgetWarnUsd: cleanVal });
          if (saved && typeof onSettingsUpdated === 'function') onSettingsUpdated(saved);
          await refresh();
        } finally {
          if (btn) btn.disabled = false;
        }
      });
    }

    wireEvents();

    return {
      refresh,
      getLastReport: () => lastReport,
      getLastQuotaSnapshot: () => lastQuotaSnapshot,
      queryProviderQuota: handleManualQuotaQuery,
    };
  }

  root.createAnalyticsPanel = createAnalyticsPanel;
})(globalThis);
