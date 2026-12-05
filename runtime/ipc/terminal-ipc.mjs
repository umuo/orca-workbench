import { discoverProjectScripts } from '../terminal.mjs';

export function registerTerminalIpc({
  handle,
  terminalManager,
  getActiveProjectRoot,
}) {
  handle('terminal:list', () => terminalManager.listSessions());
  handle('terminal:scripts', () => discoverProjectScripts(getActiveProjectRoot()));
  handle('terminal:create', (opts = {}) => {
    const payload = opts && typeof opts === 'object' ? opts : {};
    return terminalManager.createSession({
      cwd: payload.cwd || getActiveProjectRoot(),
      title: payload.title || '',
      cols: payload.cols,
      rows: payload.rows,
      initialCommand: payload.initialCommand || '',
    });
  });
  handle('terminal:write', ({ sessionId, data } = {}) => terminalManager.write(sessionId, data));
  handle('terminal:resize', ({ sessionId, cols, rows } = {}) => terminalManager.resize(sessionId, cols, rows));
  handle('terminal:kill', sessionId => terminalManager.kill(sessionId));
  handle('terminal:scrollback', sessionId => terminalManager.getScrollback(sessionId));
  handle('terminal:tail', ({ sessionId, maxChars } = {}) => terminalManager.getTailOutput(sessionId, maxChars));
}
