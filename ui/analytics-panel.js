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

    async function refresh() {
      syncControlButtons();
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
    };
  }

  root.createAnalyticsPanel = createAnalyticsPanel;
})(globalThis);
