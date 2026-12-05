(function attachWorkLog(root) {
  function inferItemKind(rawKind, label, locations) {
    const k = String(rawKind || '').toLowerCase();
    const text = String(label || '').trim();
    if (k === 'read' || k === 'search' || k === 'think' || k === 'fetch') return 'read';
    if (k === 'edit' || k === 'write' || k === 'delete' || k === 'move') return 'edit';
    if (k === 'execute' || k === 'command') return 'command';
    if (/^(?:修改文件|写入|删除|创建|edit|write|patch)/i.test(text)) return 'edit';
    if (/^(?:读取|查看|搜索|list|read|search|cat|ls|find)/i.test(text)) return 'read';
    if (/^(?:运行命令|运行|执行|run|exec|bash|python|node|npm)/i.test(text)) return 'command';
    if (Array.isArray(locations) && locations.length > 0) return 'edit';
    return 'other';
  }

  function cleanLabelPrefix(label) {
    return String(label || '')
      .replace(/^(?:运行命令|修改文件|读取查看)：/, '')
      .trim();
  }

  function formatDurationLabel(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const sec = ms / 1000;
    if (sec < 1) return '<1s';
    if (sec < 60) return `${Math.round(sec)}s`;
    const mins = Math.floor(sec / 60);
    const rem = Math.round(sec % 60);
    return `${mins}m ${String(rem).padStart(2, '0')}s`;
  }

  function parseEventMs(raw) {
    if (typeof raw?.ts === 'number' && Number.isFinite(raw.ts)) return raw.ts;
    if (typeof raw?.created === 'string' && raw.created) {
      const norm = raw.created.includes('T') ? raw.created : `${raw.created.replace(' ', 'T')}Z`;
      const parsed = Date.parse(norm);
      if (Number.isFinite(parsed)) return parsed;
    }
    return null;
  }

  function buildWorkLogEntries(rawEvents = []) {
    if (!Array.isArray(rawEvents) || !rawEvents.length) return [];
    const entries = [];
    const toolIndexById = new Map();

    for (let i = 0; i < rawEvents.length; i++) {
      const evt = rawEvents[i];
      if (!evt || typeof evt !== 'object') continue;
      const ms = parseEventMs(evt);
      const p = evt.payload && typeof evt.payload === 'object' ? evt.payload : evt;
      const evtType = evt.type || evt.kind;

      if (evtType === 'tool.started' || (evt.kind === 'tool' && evt.phase === 'started')) {
        const callId = p.toolCallId || evt.toolCallId || `${evt.taskId || 'direct'}:${p.toolName || evt.toolName || i}`;
        const label = String(p.toolName || evt.toolName || 'tool').trim();
        const locs = Array.isArray(p.locations) ? p.locations : (Array.isArray(evt.locations) ? evt.locations : []);
        const kind = inferItemKind(p.kind || p.toolKind || evt.toolKind, label, locs);
        const entry = {
          id: `tool:${callId}:${entries.length}`,
          callId,
          kind,
          label: cleanLabelPrefix(label) || '执行工具',
          status: 'running',
          files: locs.slice(),
          startedAtMs: ms,
          endedAtMs: null,
          durationMs: null,
          detail: null,
        };
        toolIndexById.set(callId, entries.length);
        entries.push(entry);
        continue;
      }

      if (evtType === 'tool.finished' || (evt.kind === 'tool' && (evt.phase === 'finished' || evt.phase === 'failed'))) {
        const callId = p.toolCallId || evt.toolCallId || `${evt.taskId || 'direct'}:${p.toolName || evt.toolName || ''}`;
        const label = String(p.toolName || evt.toolName || 'tool').trim();
        const locs = Array.isArray(p.locations) ? p.locations : (Array.isArray(evt.locations) ? evt.locations : []);
        const failed = evt.phase === 'failed' || p.phase === 'failed';
        const idx = toolIndexById.get(callId);
        if (idx !== undefined && entries[idx]) {
          const prev = entries[idx];
          prev.status = failed ? 'failed' : 'done';
          if (label) prev.label = cleanLabelPrefix(label);
          if (locs.length) prev.files = locs.slice();
          if (ms !== null) {
            prev.endedAtMs = ms;
            if (prev.startedAtMs !== null && ms >= prev.startedAtMs) {
              prev.durationMs = ms - prev.startedAtMs;
            }
          }
        } else {
          entries.push({
            id: `tool:${callId}:${entries.length}`,
            callId,
            kind: inferItemKind(p.kind || p.toolKind || evt.toolKind, label, locs),
            label: cleanLabelPrefix(label) || '执行工具',
            status: failed ? 'failed' : 'done',
            files: locs.slice(),
            startedAtMs: ms,
            endedAtMs: ms,
            durationMs: null,
            detail: null,
          });
        }
        continue;
      }

      const permState = evt.status || evt.phase;
      if (evtType === 'permission.auto_approved' || (evt.kind === 'permission' && permState === 'auto_approved')) {
        const rawName = String(p.toolName || evt.toolName || '自动放行操作').trim();
        const cat = p.category || evt.category || inferItemKind(null, rawName, []);
        entries.push({
          id: `perm:${entries.length}`,
          kind: 'approval',
          actionKind: cat,
          label: cleanLabelPrefix(rawName),
          status: 'auto_approved',
          files: [],
          startedAtMs: ms,
          endedAtMs: ms,
          durationMs: null,
          detail: p.reason || evt.reason || '按当前权限模式自动放行',
        });
        continue;
      }

      if (evtType === 'permission.denied' || (evt.kind === 'permission' && permState === 'denied')) {
        const rawName = String(p.toolName || evt.toolName || '已拒绝操作').trim();
        entries.push({
          id: `perm:${entries.length}`,
          kind: 'approval',
          actionKind: p.category || evt.category || 'other',
          label: cleanLabelPrefix(rawName),
          status: 'denied',
          files: [],
          startedAtMs: ms,
          endedAtMs: ms,
          durationMs: null,
          detail: p.reason || evt.reason || '操作被权限策略阻止',
        });
        continue;
      }

      if (evtType === 'approval.resolved' || (evt.kind === 'permission' && (permState === 'approved' || permState === 'rejected'))) {
        const approved = p.decision === 'approved' || permState === 'approved';
        const rawName = String(p.toolName || p.title || evt.toolName || '审批操作').trim();
        entries.push({
          id: `approval:${p.approvalId || entries.length}`,
          kind: 'approval',
          actionKind: 'approval',
          label: cleanLabelPrefix(rawName),
          status: approved ? 'approved' : 'denied',
          files: [],
          startedAtMs: ms,
          endedAtMs: ms,
          durationMs: null,
          detail: p.grantSession ? '已批准（本会话允许同类操作）' : (approved ? '已人工批准' : '已人工拒绝'),
        });
      }
    }

    return entries;
  }

  function summarizeWorkLog(entries = [], { isRunning = false, startedAtMs = null, endedAtMs = null } = {}) {
    const editedFiles = new Set();
    let commandCount = 0;
    let editEntryCount = 0;
    let readCount = 0;
    let autoApprovedCount = 0;
    let approvedCount = 0;
    let deniedCount = 0;
    let minMs = Number.isFinite(startedAtMs) ? startedAtMs : null;
    let maxMs = Number.isFinite(endedAtMs) ? endedAtMs : null;

    for (const entry of entries) {
      if (entry.startedAtMs !== null && (minMs === null || entry.startedAtMs < minMs)) minMs = entry.startedAtMs;
      const endCandidate = entry.endedAtMs ?? entry.startedAtMs;
      if (endCandidate !== null && (maxMs === null || endCandidate > maxMs)) maxMs = endCandidate;

      if (entry.kind === 'approval') {
        if (entry.status === 'auto_approved') autoApprovedCount += 1;
        else if (entry.status === 'approved') approvedCount += 1;
        else if (entry.status === 'denied') deniedCount += 1;
        if (entry.actionKind === 'edit') {
          editEntryCount += 1;
        }
        continue;
      }

      if (entry.kind === 'command') commandCount += 1;
      else if (entry.kind === 'read') readCount += 1;
      else if (entry.kind === 'edit') {
        editEntryCount += 1;
        for (const f of entry.files || []) {
          if (typeof f === 'string' && f.trim()) editedFiles.add(f.trim());
        }
        if (!(entry.files && entry.files.length) && entry.label) {
          editedFiles.add(entry.label);
        }
      }
    }

    const effectiveEndMs = isRunning ? (maxMs && maxMs > Date.now() ? maxMs : Date.now()) : maxMs;
    const elapsedMs = minMs !== null && effectiveEndMs !== null && effectiveEndMs >= minMs
      ? effectiveEndMs - minMs
      : 0;
    const elapsedLabel = formatDurationLabel(elapsedMs);

    const editedCount = editedFiles.size || editEntryCount;
    const activeEntry = [...entries].reverse().find(e => e.status === 'running') || null;
    let headline;

    if (isRunning) {
      if (activeEntry?.label) {
        const prefix = activeEntry.kind === 'edit' ? '正在修改' : activeEntry.kind === 'read' ? '正在查看' : '正在运行';
        headline = `${prefix} ${activeEntry.label}`;
      } else {
        headline = '正在执行分析与工具调用…';
      }
    } else {
      const parts = [];
      if (commandCount > 0) parts.push(`运行了 ${commandCount} 条命令`);
      if (editedCount > 0) parts.push(`修改了 ${editedCount} 个文件`);
      if (parts.length === 0 && readCount > 0) parts.push(`查看了 ${readCount} 项上下文`);
      if (parts.length === 0 && autoApprovedCount + approvedCount + deniedCount > 0) {
        parts.push(`处理了 ${autoApprovedCount + approvedCount + deniedCount} 项权限检查`);
      }
      if (parts.length === 0) {
        parts.push(entries.length > 0 ? `完成了 ${entries.length} 项操作` : '已完成本轮处理');
      }
      headline = parts.join('，');
    }

    if (elapsedLabel) {
      headline = `${headline} · ${isRunning ? '' : '耗时 '}${elapsedLabel}`;
    }

    return {
      headline,
      elapsedLabel,
      elapsedMs,
      isRunning: Boolean(isRunning),
      counts: {
        commands: commandCount,
        editedFiles: editedCount,
        reads: readCount,
        autoApproved: autoApprovedCount,
        approved: approvedCount,
        denied: deniedCount,
      },
      entries,
    };
  }

  function groupWorkLogEntries(entries = []) {
    if (!Array.isArray(entries) || !entries.length) return [];
    const grouped = [];
    let i = 0;
    while (i < entries.length) {
      const cur = entries[i];
      if (cur && cur.kind === 'read' && cur.status === 'done') {
        let j = i + 1;
        while (j < entries.length && entries[j] && entries[j].kind === 'read' && entries[j].status === 'done') {
          j += 1;
        }
        const run = entries.slice(i, j);
        if (run.length >= 2) {
          const filesSet = new Set();
          let durationMs = 0;
          let hasDuration = false;
          for (const item of run) {
            for (const f of item.files || []) {
              if (typeof f === 'string' && f.trim()) filesSet.add(f.trim());
            }
            if (typeof item.durationMs === 'number' && Number.isFinite(item.durationMs)) {
              durationMs += item.durationMs;
              hasDuration = true;
            }
          }
          grouped.push({
            id: `read-group:${cur.id || i}:${run.length}`,
            kind: 'read_group',
            status: 'done',
            count: run.length,
            items: run,
            files: [...filesSet],
            durationMs: hasDuration ? durationMs : null,
            label: `探查了 ${run.length} 项上下文`,
          });
          i = j;
          continue;
        }
      }
      grouped.push(cur);
      i += 1;
    }
    return grouped;
  }

  function renderWorkLogSingleRow(entry, badgeMap) {
    const row = document.createElement('div');
    row.className = `worklog-row is-${entry.status || 'done'}`;

    const badge = document.createElement('span');
    badge.className = `worklog-badge status-${entry.status || 'done'}`;
    if (entry.kind === 'approval') {
      badge.textContent = entry.status === 'auto_approved'
        ? '已自动放行'
        : entry.status === 'approved'
          ? '已批准'
          : '已拒绝';
    } else if (entry.status === 'running') {
      badge.textContent = '执行中';
    } else if (entry.status === 'failed') {
      badge.textContent = '失败';
    } else {
      badge.textContent = badgeMap[entry.kind] || '操作';
    }

    const label = document.createElement('span');
    label.className = 'worklog-row-label';
    label.textContent = entry.label || '操作';

    row.append(badge, label);
    if (Array.isArray(entry.files) && entry.files.length > 0) {
      const filesEl = document.createElement('span');
      filesEl.className = 'worklog-row-files';
      filesEl.textContent = entry.files.slice(0, 2).join(', ');
      row.append(filesEl);
    }
    const dur = formatDurationLabel(entry.durationMs);
    if (dur) {
      const durEl = document.createElement('span');
      durEl.className = 'worklog-row-dur';
      durEl.textContent = dur;
      row.append(durEl);
    }
    return row;
  }

  function renderWorkLogNode(events, { isRunning = false, key = '', openStateMap = null } = {}) {
    if (typeof document === 'undefined' || !Array.isArray(events) || !events.length) return null;
    const rawEntries = buildWorkLogEntries(events);
    if (!rawEntries.length) return null;
    const summary = summarizeWorkLog(rawEntries, { isRunning });
    const displayEntries = groupWorkLogEntries(rawEntries);

    const details = document.createElement('details');
    details.className = 'worklog-group' + (isRunning ? ' is-running' : '');
    const stateKey = key ? String(key) : '';
    if (stateKey && openStateMap?.has?.(stateKey)) {
      details.open = Boolean(openStateMap.get(stateKey));
    } else {
      details.open = false;
    }
    if (stateKey && openStateMap?.set) {
      details.addEventListener('toggle', () => {
        openStateMap.set(stateKey, details.open);
      });
    }

    const sumEl = document.createElement('summary');
    sumEl.className = 'worklog-summary';
    const indicator = document.createElement('span');
    indicator.className = 'worklog-indicator' + (isRunning ? ' spinning' : '');
    indicator.setAttribute('aria-hidden', 'true');
    indicator.textContent = isRunning ? '◌' : '▸';
    const titleEl = document.createElement('span');
    titleEl.className = 'worklog-headline';
    titleEl.textContent = summary.headline;
    sumEl.append(indicator, titleEl);

    const listEl = document.createElement('div');
    listEl.className = 'worklog-list';
    const badgeMap = {
      command: '命令',
      edit: '文件',
      read: '读取',
      other: '工具',
    };

    for (const entry of displayEntries) {
      if (entry.kind === 'read_group') {
        const probeDetails = document.createElement('details');
        probeDetails.className = 'worklog-probe-group';
        const probeSummary = document.createElement('summary');
        probeSummary.className = 'worklog-probe-summary';
        const probeBadge = document.createElement('span');
        probeBadge.className = 'worklog-badge status-done';
        probeBadge.textContent = `只读 ×${entry.count}`;
        const probeText = document.createElement('span');
        probeText.className = 'worklog-row-label';
        probeText.textContent = entry.label;
        probeSummary.append(probeBadge, probeText);
        const probeDur = formatDurationLabel(entry.durationMs);
        if (probeDur) {
          const dEl = document.createElement('span');
          dEl.className = 'worklog-row-dur';
          dEl.textContent = probeDur;
          probeSummary.append(dEl);
        }
        const probeItems = document.createElement('div');
        probeItems.className = 'worklog-probe-items';
        for (const sub of entry.items) {
          probeItems.append(renderWorkLogSingleRow(sub, badgeMap));
        }
        probeDetails.append(probeSummary, probeItems);
        listEl.append(probeDetails);
        continue;
      }
      listEl.append(renderWorkLogSingleRow(entry, badgeMap));
    }

    details.append(sumEl, listEl);
    return details;
  }

  root.OrcaWorkLog = Object.freeze({
    buildWorkLogEntries,
    summarizeWorkLog,
    groupWorkLogEntries,
    renderWorkLogNode,
    formatDurationLabel,
  });
})(globalThis);
