import { pathToFileURL } from 'node:url';

function sendAndExit(payload, exitCode) {
  try {
    if (typeof process.send === 'function') {
      process.send(payload, () => process.exit(exitCode));
      setTimeout(() => process.exit(exitCode), 50).unref();
      return;
    }
  } catch {}
  process.exit(exitCode);
}

process.once('message', async msg => {
  try {
    if (!msg || typeof msg.entryPath !== 'string' || typeof msg.commandId !== 'string') {
      throw new Error('Invalid plugin invocation payload');
    }
    const mod = await import(pathToFileURL(msg.entryPath).href);
    let data;
    if (typeof mod.executeCommand === 'function') {
      data = await mod.executeCommand(msg.commandId, msg.context || {});
    } else if (mod.commands && typeof mod.commands[msg.commandId] === 'function') {
      data = await mod.commands[msg.commandId](msg.context || {});
    } else if (typeof mod.default === 'function') {
      data = await mod.default(msg.commandId, msg.context || {});
    } else if (mod.default && typeof mod.default.executeCommand === 'function') {
      data = await mod.default.executeCommand(msg.commandId, msg.context || {});
    } else {
      throw new Error(`插件入口未导出命令处理器（需要 executeCommand 或 commands.${msg.commandId}）`);
    }
    sendAndExit({ type: 'result', data }, 0);
  } catch (err) {
    sendAndExit({ type: 'error', error: err?.message || String(err) }, 1);
  }
});
