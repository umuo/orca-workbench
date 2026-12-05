import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { formatUserError } from '../errors.mjs';
import { parseRoleExport, ROLE_CAPABILITIES, ROLE_IMPORT_MAX_BYTES } from '../roles.mjs';

export function registerRolesIpc({
  handle,
  store,
  listAgents,
  dialog,
  app,
  getMainWindow,
  isE2E = false,
}) {
  handle('roles:list', () => store.listRoles());
  handle('roles:save', role => store.saveRole(role));
  handle('roles:create', role => store.createRole(role));
  handle('roles:delete', id => store.deleteRole(id));
  handle('roles:reset', id => store.resetRole(id));
  handle('roles:meta', () => ({ capabilities: ROLE_CAPABILITIES }));

  // ----- Role templates: export / import (file contents never round-trip through the renderer) -----
  let pendingRoleImport = null; // { token, doc, fileName, expires }
  const roleImportError = err => {
    if (err?.code === 'INVALID_ROLE_IMPORT') return new Error(`导入失败：${err.reason || '职位模板格式不正确'}`);
    if (err?.roleName) return new Error(`导入失败：职位「${err.roleName}」${formatUserError(err)}`);
    return err;
  };

  handle('roles:export', async ids => {
    const doc = store.exportRoles(Array.isArray(ids) ? ids.filter(id => typeof id === 'string') : null);
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const defaultName = doc.roles.length === 1 ? `orca-role-${doc.roles[0].id}.json` : `orca-roles-${stamp}.json`;
    let filePath = isE2E ? String(process.env.SUPER_AGENT_E2E_ROLE_EXPORT_PATH || '').trim() : '';
    if (!filePath) {
      const result = await dialog.showSaveDialog(getMainWindow?.(), {
        title: '导出职位模板',
        defaultPath: path.join(app.getPath('downloads'), defaultName),
        filters: [{ name: '职位模板', extensions: ['json'] }],
      });
      if (result.canceled || !result.filePath) return { canceled: true };
      filePath = result.filePath;
    }
    await writeFile(filePath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
    return { canceled: false, filePath, count: doc.roles.length };
  });

  handle('roles:import-pick', async () => {
    let filePath = isE2E ? String(process.env.SUPER_AGENT_E2E_ROLE_IMPORT_PATH || '').trim() : '';
    if (!filePath) {
      const result = await dialog.showOpenDialog(getMainWindow?.(), {
        title: '导入职位模板',
        properties: ['openFile'],
        filters: [{ name: '职位模板', extensions: ['json'] }],
      });
      if (result.canceled || !result.filePaths?.length) return { canceled: true };
      filePath = result.filePaths[0];
    }
    if (statSync(filePath).size > ROLE_IMPORT_MAX_BYTES) throw new Error('导入失败：文件超过 1MB 上限');
    const raw = await readFile(filePath, 'utf8');
    let preview;
    try {
      preview = store.importRoles(raw, { overwrite: false, dryRun: true });
    } catch (err) {
      throw roleImportError(err);
    }
    let replaceable = [];
    let overwriteError = null;
    if (preview.skipped.length) {
      try {
        replaceable = store.importRoles(raw, { overwrite: true, dryRun: true }).replaced;
      } catch (err) {
        overwriteError = roleImportError(err).message.replace(/^导入失败：/, '');
      }
    }
    const agentIds = new Set((await listAgents()).map(a => a.id));
    const nameOf = id => preview.roles.find(r => r.id === id)?.name || id;
    const token = randomUUID();
    pendingRoleImport = { token, doc: parseRoleExport(raw), fileName: path.basename(filePath), expires: Date.now() + 10 * 60_000 };
    return {
      canceled: false,
      token,
      fileName: pendingRoleImport.fileName,
      total: preview.total,
      created: preview.created.map(nameOf),
      revived: preview.revived.map(nameOf),
      skipped: preview.skipped.map(nameOf),
      replaceable: replaceable.map(nameOf),
      overwriteError,
      unknownAgents: preview.roles
        .filter(r => !agentIds.has(r.profileId))
        .map(r => ({ name: r.name, profileId: r.profileId, existing: preview.skipped.includes(r.id) })),
    };
  });

  handle('roles:import-apply', (token, opts) => {
    if (!pendingRoleImport || pendingRoleImport.token !== token || pendingRoleImport.expires < Date.now()) {
      pendingRoleImport = null;
      throw new Error('导入已失效，请重新选择文件。');
    }
    const { doc } = pendingRoleImport;
    pendingRoleImport = null;
    try {
      const summary = store.importRoles(doc, { overwrite: opts?.overwrite === true });
      return {
        roles: store.listRoles(),
        created: summary.created.length,
        revived: summary.revived.length,
        replaced: summary.replaced.length,
        replacedIds: summary.replaced,
        skipped: summary.skipped.length,
      };
    } catch (err) {
      throw roleImportError(err);
    }
  });
}
