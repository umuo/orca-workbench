import { appendFile, mkdir, readFile, rename, stat, rm } from 'node:fs/promises';
import path from 'node:path';
import { redactSecrets } from './policy.mjs';

export class StructuredLogger {
  constructor(filePath = null, options = {}) {
    this.filePath = filePath;
    this.maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
    this.maxBackups = options.maxBackups ?? 3;
    this.ring = [];
    this.ringLimit = options.ringLimit ?? 300;
    this.writeQueue = Promise.resolve();
  }

  setFile(filePath) {
    this.filePath = filePath;
  }

  log(level, category, message, context = {}) {
    const entry = redactSecrets({
      timestamp: new Date().toISOString(),
      level,
      category,
      message: String(message ?? ''),
      ...context,
    });
    this.ring.push(entry);
    if (this.ring.length > this.ringLimit) {
      this.ring.splice(0, this.ring.length - this.ringLimit);
    }
    if (this.filePath) {
      const line = JSON.stringify(entry) + '\n';
      this.writeQueue = this.writeQueue
        .then(() => this.#writeLine(line))
        .catch(() => {});
    }
    return entry;
  }

  info(category, message, context) { return this.log('info', category, message, context); }
  warn(category, message, context) { return this.log('warn', category, message, context); }
  error(category, message, context) { return this.log('error', category, message, context); }

  async #writeLine(line) {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const info = await stat(this.filePath);
      if (info.size >= this.maxBytes) {
        await this.#rotate();
      }
    } catch {}
    await appendFile(this.filePath, line, { mode: 0o600 });
  }

  async #rotate() {
    for (let i = this.maxBackups; i >= 1; i--) {
      const src = i === 1 ? this.filePath : `${this.filePath}.${i - 1}`;
      const dst = `${this.filePath}.${i}`;
      try {
        if (i === this.maxBackups) await rm(dst, { force: true });
        await rename(src, dst);
      } catch {}
    }
  }

  async flush() {
    await this.writeQueue;
  }

  async readRecent(limit = 100) {
    await this.flush();
    const safeLimit = Math.min(Math.max(1, Number(limit) || 100), 500);
    if (!this.filePath) {
      return this.ring.slice(-safeLimit);
    }
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const lines = raw.trim().split('\n').filter(Boolean);
      return lines.slice(-safeLimit).map(line => {
        try { return JSON.parse(line); }
        catch { return { timestamp: '', level: 'info', category: 'raw', message: line }; }
      });
    } catch {
      return this.ring.slice(-safeLimit);
    }
  }
}

export const logger = new StructuredLogger();
