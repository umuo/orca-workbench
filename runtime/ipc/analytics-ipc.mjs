import { buildAnalyticsReport } from '../analytics.mjs';
import {
  exportConversationToFile,
  renderConversationMarkdown,
} from '../export-markdown.mjs';

export function registerAnalyticsIpc({
  handle,
  store,
  appSettings,
  getActiveProjectRoot,
  dialog,
  getMainWindow,
}) {
  handle('analytics:summary', (opts = {}) => {
    const safe = opts && typeof opts === 'object' ? opts : {};
    const days = Number(safe.days) || 14;
    const scope = safe.scope === 'all' ? 'all' : 'project';
    const projectRoot = scope === 'all'
      ? null
      : (typeof safe.projectRoot === 'string' && safe.projectRoot.trim()
          ? safe.projectRoot.trim()
          : (getActiveProjectRoot?.() || null));
    const currentSettings = typeof appSettings?.get === 'function' ? appSettings.get() : (appSettings?.current || {});
    return buildAnalyticsReport({
      store,
      appSettings: currentSettings,
      days,
      projectRoot,
    });
  });

  handle('export:conversation_markdown', async (opts = {}) => {
    const safe = opts && typeof opts === 'object' ? opts : {};
    const conversationId = typeof safe.conversationId === 'string' ? safe.conversationId.trim() : '';
    if (!conversationId) {
      throw new Error('请先选择一个需要导出的对话');
    }
    if (safe.saveDialog === false) {
      const rendered = renderConversationMarkdown(store, conversationId);
      return { ok: true, ...rendered };
    }
    return exportConversationToFile({
      dialog,
      parentWindow: getMainWindow?.() || null,
      store,
      conversationId,
    });
  });
}
