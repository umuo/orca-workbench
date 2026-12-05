import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { redactSecrets } from './policy.mjs';

function sanitizeFilenameSlug(text) {
  const raw = String(text || 'orca-conversation').trim().slice(0, 60);
  const safe = raw.replace(/[\\/:*?"<>|\x00-\x1f]+/g, '-').replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return safe || 'orca-conversation';
}

function formatIsoTime(ts) {
  if (!ts) return '';
  try {
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return String(ts);
    return d.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
  } catch {
    return String(ts);
  }
}

export function formatConversationMarkdown({
  conversation,
  messages = [],
  runs = [],
  deliveries = [],
} = {}) {
  const title = conversation?.title || '未命名对话';
  const lines = [
    `# ${title}`,
    '',
    `- **会话 ID**：\`${conversation?.id || 'unknown'}\``,
    `- **关联项目**：\`${conversation?.project_root || conversation?.projectRoot || '默认工作空间'}\``,
    `- **导出时间**：${formatIsoTime(new Date().toISOString())}`,
    '',
    '## 对话记录',
    '',
  ];

  if (!messages.length) {
    lines.push('_（当前对话暂无消息记录）_', '');
  } else {
    for (const msg of messages) {
      const who = msg.role === 'user' ? '👤 用户' : '🤖 Orca';
      const timeTag = msg.created ? ` _(${formatIsoTime(msg.created)})_` : '';
      lines.push(`### ${who}${timeTag}`, '');
      if (Array.isArray(msg.mentions) && msg.mentions.length) {
        lines.push(`> 指派成员：${msg.mentions.map(m => `@${m.label || m.roleId || m.agentId}`).join(' · ')}`, '');
      }
      lines.push(String(msg.content || '').trim() || '_（空内容）_', '');
      const logCount = Array.isArray(msg.metadata?.workLogEvents) ? msg.metadata.workLogEvents.length : 0;
      if (logCount > 0) {
        lines.push(`> 附带工作流工具过程事件：${logCount} 条`, '');
      }
    }
  }

  if (runs.length) {
    lines.push('## 任务与执行汇总', '');
    for (const run of runs) {
      lines.push(`### Run \`${run.runId}\` (${run.status})`, '');
      if (run.goal) lines.push(`- **目标**：${run.goal}`);
      if (run.usage && (run.usage.totalTokens != null || run.usage.costUsd != null)) {
        const tokText = run.usage.totalTokens != null ? `${run.usage.totalTokens} tokens` : '未知';
        const costText = typeof run.usage.costUsd === 'number' ? `$${run.usage.costUsd.toFixed(4)}` : '未知';
        lines.push(`- **用量统计**：${tokText} / ${costText}`);
      }
      lines.push('');
      if (Array.isArray(run.tasks) && run.tasks.length) {
        lines.push('| 任务 Key | 执行 Agent | 类型 | 状态 | 验收状态 | 目标摘要 |');
        lines.push('| --- | --- | --- | --- | --- | --- |');
        for (const t of run.tasks) {
          const objClean = String(t.objective || '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').slice(0, 80);
          lines.push(`| \`${t.planKey}\` | ${t.agentId} | ${t.kind} | ${t.state} | ${t.acceptanceState || 'pending'} | ${objClean} |`);
        }
        lines.push('');
      }
    }
  }

  if (deliveries.length) {
    lines.push('## 交付与验收记录', '');
    for (const d of deliveries) {
      lines.push(
        `- **轮次 #${d.roundNo || 1}** \`${d.title || d.id}\` · 状态：**${d.acceptanceStatus}**` +
        (d.branch ? ` · 分支：\`${d.branch}\`` : '') +
        (d.commitSha ? ` · 提交：\`${String(d.commitSha).slice(0, 8)}\`` : ''),
      );
      if (d.summary) {
        lines.push(`  - 摘要：${String(d.summary).replace(/\s+/g, ' ').slice(0, 220)}`);
      }
    }
    lines.push('');
  }

  return redactSecrets(lines.join('\n'));
}

export function renderConversationMarkdown(store, conversationId) {
  const convId = typeof conversationId === 'string' ? conversationId.trim() : '';
  if (!convId) throw new Error('无效的会话 ID');

  const convRow = store.db.prepare('SELECT * FROM sa_conversations WHERE id=?').get(convId);
  const messages = store.listMessages(convId);
  const runIds = store.db.prepare('SELECT id FROM sa_runs WHERE conversation=? ORDER BY created ASC').all(convId);
  const runs = [];
  for (const r of runIds) {
    try {
      runs.push(store.getRun(r.id));
    } catch {}
  }
  const deliveries = store.listDeliveriesForConversation(convId);

  const conversation = convRow || {
    id: convId,
    title: messages[0]?.content?.slice(0, 60) || 'Orca 对话导出',
    project_root: '',
  };
  const markdown = formatConversationMarkdown({ conversation, messages, runs, deliveries });
  const suggestedFilename = `${sanitizeFilenameSlug(conversation.title)}.md`;
  return { markdown, suggestedFilename };
}

export async function exportConversationToFile({
  dialog,
  parentWindow = null,
  store,
  conversationId,
}) {
  const { markdown, suggestedFilename } = renderConversationMarkdown(store, conversationId);
  const res = await dialog.showSaveDialog(parentWindow || undefined, {
    title: '导出对话为 Markdown 报告',
    defaultPath: path.join(suggestedFilename),
    filters: [{ name: 'Markdown 文件', extensions: ['md'] }],
  });
  if (res.canceled || !res.filePath) {
    return { ok: false, canceled: true };
  }
  await writeFile(res.filePath, markdown, 'utf8');
  return {
    ok: true,
    canceled: false,
    filePath: res.filePath,
    bytes: Buffer.byteLength(markdown, 'utf8'),
  };
}
