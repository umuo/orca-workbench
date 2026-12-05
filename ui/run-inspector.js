(function initRunInspector(root) {
  'use strict';

  function createRunInspector({
    el,
    desktop,
    refreshActiveRun,
    renderUnifiedDiff,
  }) {
    function renderInspectorRunDetails(runDetail) {
      const wtBox = el('run-worktrees-box');
      const wsList = el('ws-list');
      const worktrees = runDetail?.workspaces || [];
      const diffArtifacts = (runDetail?.artifacts || []).filter(a =>
        ['git_diff', 'integration_diff', 'merge_conflict'].includes(a.kind),
      );

      if (wtBox) wtBox.classList.toggle('hidden', worktrees.length === 0);
      const hasCleanable = worktrees.some(ws => ['COMPLETED', 'MERGED', 'INTEGRATED'].includes(ws.status));
      const cleanupBtn = el('btn-cleanup-worktrees');
      if (cleanupBtn) {
        cleanupBtn.classList.toggle('hidden', !hasCleanable);
        cleanupBtn.onclick = async () => {
          if (!runDetail?.runId) return;
          cleanupBtn.disabled = true;
          try {
            await desktop.cleanupWorktrees(runDetail.runId);
            await refreshActiveRun();
          } finally {
            cleanupBtn.disabled = false;
          }
        };
      }
      if (worktrees.length && wsList) {
        wsList.replaceChildren(...worktrees.map(ws => {
          const item = document.createElement('div');
          item.className = 'ws-item';
          const head = document.createElement('strong');
          head.textContent = `${ws.branch || 'isolated-dir'} · ${ws.status}`;
          const meta = document.createElement('div');
          meta.className = 'mono-block';
          meta.textContent = `base: ${ws.baseCommit?.slice(0, 8) || '-'} → head: ${ws.headCommit?.slice(0, 8) || '-'}\n${ws.diffSummary || ''}`;
          item.append(head, meta);

          const matchingArt = diffArtifacts.find(a => a.uri === ws.rootPath || a.metadata?.branch === ws.branch);
          if (matchingArt?.content) {
            const viewBtn = document.createElement('button');
            viewBtn.type = 'button';
            viewBtn.className = 'text-btn';
            viewBtn.style.marginTop = '4px';
            viewBtn.textContent = '查看 Worktree Diff →';
            viewBtn.onclick = () => renderUnifiedDiff(`${ws.branch} (${matchingArt.kind})`, matchingArt.content);
            item.append(viewBtn);
          }

          if (ws.conflicts?.length) {
            const conf = document.createElement('div');
            conf.className = 'pill danger';
            conf.style.marginTop = '5px';
            conf.textContent = `冲突文件: ${ws.conflicts.join(', ')}`;
            item.append(conf);
          }
          return item;
        }));
      }

      const artList = el('artifact-list');
      if (artList) {
        if (!runDetail?.artifacts?.length) {
          artList.textContent = '暂无产物记录';
        } else {
          artList.replaceChildren(...runDetail.artifacts.map(art => {
            const item = document.createElement('div');
            item.className = 'ws-item';
            const head = document.createElement('strong');
            head.textContent = `${art.kind} · sha256:${art.sha256.slice(0, 10)}`;
            const meta = document.createElement('div');
            meta.className = 'muted';
            meta.textContent = art.uri || `taskId: ${art.taskId.slice(0, 8)}`;
            item.append(head, meta);
            return item;
          }));
        }
      }

      const usage = runDetail?.usage;
      const usageKv = el('usage-kv');
      if (usageKv) {
        usageKv.replaceChildren();
        const rows = [
          ['总 Tokens', usage && typeof usage.totalTokens === 'number' ? String(usage.totalTokens) : '未知'],
          ['估算成本', usage && typeof usage.costUsd === 'number' ? `$${usage.costUsd.toFixed(4)}` : '未知'],
          ['数据来源', usage?.entries?.length ? (usage.hasUnknown ? '部分/外部 ACP 未回报' : '官方 API 回报') : '暂无记录'],
        ];
        for (const [k, v] of rows) {
          const row = document.createElement('div');
          const dt = document.createElement('dt');
          dt.textContent = k;
          const dd = document.createElement('dd');
          dd.textContent = v;
          row.append(dt, dd);
          usageKv.append(row);
        }
      }
    }

    function renderEventLog({ eventCursor = 0, eventStream = [] } = {}) {
      const cursorEl = el('event-cursor');
      if (cursorEl) cursorEl.textContent = `seq ${eventCursor}`;
      const container = el('event-log');
      if (!container) return;
      const recent = eventStream.slice(-60).reverse();
      container.replaceChildren(...recent.map(evt => {
        const row = document.createElement('div');
        row.className = 'event-row';
        const seq = document.createElement('span');
        seq.className = 'event-seq';
        seq.textContent = `#${evt.seq}`;
        const type = document.createElement('span');
        type.className = 'event-type';
        type.textContent = evt.type;
        const extra = document.createElement('span');
        extra.textContent = evt.payload?.state
          ? ` → ${evt.payload.state}`
          : evt.payload?.text ? ` "${evt.payload.text.slice(0, 40)}"` : '';
        row.append(seq, type, extra);
        return row;
      }));
    }

    return {
      renderInspectorRunDetails,
      renderEventLog,
    };
  }

  root.createRunInspector = createRunInspector;
})(globalThis);
