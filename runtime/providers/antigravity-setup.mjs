import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, createWriteStream, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const ANTIGRAVITY_CLI_MANIFEST_BASE =
  'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
export const ANTIGRAVITY_GOOGLE_AUTH_PREFIX = 'https://accounts.google.com/';

const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/;
const SHA512_HEX_RE = /^[a-f0-9]{128}$/i;
const RAW_CODE_RE = /^[A-Za-z0-9._/~%+-]{4,2048}$/;
const DEFAULT_LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const RECORD_MAX_BYTES = 64 * 1024;

export function antigravityCliTarget(
  platform = process.platform,
  arch = process.arch,
  musl = false,
) {
  if (platform === 'darwin') {
    if (arch === 'arm64') return 'darwin_arm64';
    if (arch === 'x64') return 'darwin_amd64';
    return null;
  }
  if (platform === 'linux') {
    if (arch === 'arm64') return musl ? 'linux_arm64_musl' : 'linux_arm64';
    if (arch === 'x64') return musl ? 'linux_amd64_musl' : 'linux_amd64';
    return null;
  }
  if (platform === 'win32') {
    if (arch === 'x64') return 'windows_amd64';
    if (arch === 'arm64') return 'windows_arm64';
    return null;
  }
  return null;
}

export function parseAntigravityCliRelease(
  manifestJson,
  platform = process.platform,
  arch = process.arch,
  musl = false,
) {
  const target = antigravityCliTarget(platform, arch, musl);
  if (!target || !manifestJson || typeof manifestJson !== 'object') return null;

  const version = typeof manifestJson.version === 'string' ? manifestJson.version.trim() : '';
  const url = typeof manifestJson.url === 'string' ? manifestJson.url.trim() : '';
  const sha512 = typeof manifestJson.sha512 === 'string' ? manifestJson.sha512.trim() : '';

  if (!SEMVER_RE.test(version)) return null;
  if (!SHA512_HEX_RE.test(sha512)) return null;

  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    return null;
  }
  if (parsedUrl.protocol !== 'https:') return null;
  if (parsedUrl.hostname !== 'storage.googleapis.com') return null;
  if (!parsedUrl.pathname.startsWith('/antigravity-public/antigravity-cli/')) return null;

  const expectedExt = platform === 'win32' ? '.zip' : '.tar.gz';
  if (!parsedUrl.pathname.endsWith(expectedExt)) return null;

  return {
    version,
    url: parsedUrl.toString(),
    sha512: sha512.toLowerCase(),
    target,
  };
}

export function getManagedAntigravityRoot() {
  return path.join(homedir(), '.orca-acp-profiles', 'runtimes', 'antigravity');
}

function isInsideDirectorySync(targetPath, rootDir) {
  try {
    const realRoot = realpathSync(rootDir);
    const realTarget = realpathSync(targetPath);
    return realTarget === realRoot || realTarget.startsWith(`${realRoot}${path.sep}`);
  } catch {
    return false;
  }
}

export function resolveManagedAntigravityBinary(baseDir = getManagedAntigravityRoot()) {
  if (!baseDir) return null;
  const activePath = path.join(baseDir, 'active.json');
  try {
    if (!existsSync(activePath)) return null;
    const raw = readFileSync(activePath, 'utf8');
    if (raw.length > RECORD_MAX_BYTES) return null;
    const parsed = JSON.parse(raw);
    const executablePath = typeof parsed?.executablePath === 'string' ? parsed.executablePath : '';
    const version = typeof parsed?.version === 'string' ? parsed.version : null;
    if (!executablePath || !path.isAbsolute(executablePath)) return null;
    if (!isInsideDirectorySync(executablePath, baseDir)) return null;
    const st = statSync(executablePath);
    if (!st.isFile()) return null;
    if (process.platform !== 'win32') {
      accessSync(executablePath, constants.X_OK);
    }
    return { binaryPath: executablePath, version };
  } catch {
    return null;
  }
}

async function findExecutableInTree(rootDir, names, maxDepth = 3) {
  async function walk(dir, depth) {
    if (depth > maxDepth) return null;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isFile() && names.includes(entry.name)) {
        return fullPath;
      }
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const nested = await walk(path.join(dir, entry.name), depth + 1);
        if (nested) return nested;
      }
    }
    return null;
  }
  return walk(rootDir, 0);
}

function detectLinuxMuslSync(platform, arch) {
  if (platform !== 'linux') return false;
  const lib = arch === 'arm64' ? '/lib/libc.musl-aarch64.so.1' : '/lib/libc.musl-x86_64.so.1';
  return existsSync(lib);
}

export class AntigravityCliInstaller {
  constructor(options = {}) {
    this.baseDir = options.baseDir || getManagedAntigravityRoot();
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.platform = options.platform || process.platform;
    this.arch = options.arch || process.arch;
    this.abortController = null;
    this.runningPromise = null;
    this.state = {
      driver: 'antigravity-acp',
      phase: 'idle',
      version: null,
      installedVersion: resolveManagedAntigravityBinary(this.baseDir)?.version || null,
      binaryPath: resolveManagedAntigravityBinary(this.baseDir)?.binaryPath || null,
      downloadedBytes: 0,
      totalBytes: null,
      percent: 0,
      message: null,
      error: null,
    };
  }

  getState() {
    return { ...this.state };
  }

  #updateState(patch, onUpdate) {
    this.state = { ...this.state, ...patch };
    if (typeof onUpdate === 'function') {
      try {
        onUpdate(this.getState());
      } catch {
        // Ignore observer errors
      }
    }
    return this.getState();
  }

  cancel() {
    if (this.abortController) {
      try {
        this.abortController.abort(new Error('INSTALLATION_CANCELLED'));
      } catch {}
    }
    return this.getState();
  }

  async install({ onUpdate } = {}) {
    if (this.runningPromise) return this.runningPromise;

    const target = antigravityCliTarget(
      this.platform,
      this.arch,
      detectLinuxMuslSync(this.platform, this.arch),
    );
    if (!target) {
      return this.#updateState(
        {
          phase: 'failed',
          error: `当前系统暂不支持自动安装 agy CLI (${this.platform}-${this.arch})`,
          message: '请手动安装 agy CLI 或指定自定义路径。',
        },
        onUpdate,
      );
    }

    const fetchFn = this.fetchImpl;
    if (typeof fetchFn !== 'function') {
      throw new Error('当前运行环境缺少 HTTP fetch 实现。');
    }

    const controller = new AbortController();
    this.abortController = controller;

    const run = async () => {
      const tmpRoot = path.join(this.baseDir, 'tmp');
      const versionsRoot = path.join(this.baseDir, 'versions');
      const activeFile = path.join(this.baseDir, 'active.json');
      const archiveExt = this.platform === 'win32' ? '.zip' : '.tar.gz';
      const archivePath = path.join(tmpRoot, `agy-${randomUUID()}${archiveExt}`);
      let stageDir = null;

      try {
        await mkdir(tmpRoot, { recursive: true, mode: 0o755 });
        await mkdir(versionsRoot, { recursive: true, mode: 0o755 });

        this.#updateState(
          {
            phase: 'fetching_manifest',
            downloadedBytes: 0,
            totalBytes: null,
            percent: 0,
            error: null,
            message: '正在获取 Google 官方 agy CLI 版本清单…',
          },
          onUpdate,
        );

        const manifestUrl = `${ANTIGRAVITY_CLI_MANIFEST_BASE}/${target}.json`;
        const manifestRes = await fetchFn(manifestUrl, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
        });
        if (!manifestRes || !manifestRes.ok) {
          throw new Error(`获取版本清单失败 (HTTP ${manifestRes?.status ?? 'network'})`);
        }
        const manifestJson = await manifestRes.json();
        const release = parseAntigravityCliRelease(
          manifestJson,
          this.platform,
          this.arch,
          detectLinuxMuslSync(this.platform, this.arch),
        );
        if (!release) {
          throw new Error('官方发布清单格式无效，无法校验下载地址与 SHA-512 摘要。');
        }

        this.#updateState(
          {
            phase: 'downloading',
            version: release.version,
            downloadedBytes: 0,
            totalBytes: null,
            percent: 0,
            message: `正在下载 agy CLI v${release.version}…`,
          },
          onUpdate,
        );

        const dlRes = await fetchFn(release.url, {
          signal: controller.signal,
        });
        if (!dlRes || !dlRes.ok || !dlRes.body) {
          throw new Error(`下载 agy CLI 失败 (HTTP ${dlRes?.status ?? 'network'})`);
        }

        const totalHeader = Number(dlRes.headers?.get?.('content-length') || 0);
        const totalBytes = Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : null;
        let downloadedBytes = 0;
        let lastEmitAt = 0;
        const hash = createHash('sha512');
        const outStream = createWriteStream(archivePath, { mode: 0o600 });

        const nodeReadable =
          typeof dlRes.body.getReader === 'function' ? Readable.fromWeb(dlRes.body) : dlRes.body;

        await new Promise((resolve, reject) => {
          const abortHandler = () => {
            try {
              nodeReadable.destroy(new Error('INSTALLATION_CANCELLED'));
            } catch {}
            outStream.destroy();
            reject(new Error('INSTALLATION_CANCELLED'));
          };
          controller.signal.addEventListener('abort', abortHandler, { once: true });

          nodeReadable.on('data', chunk => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            hash.update(buf);
            downloadedBytes += buf.length;
            if (!outStream.write(buf)) {
              nodeReadable.pause();
              outStream.once('drain', () => nodeReadable.resume());
            }
            const now = Date.now();
            if (now - lastEmitAt >= 120) {
              lastEmitAt = now;
              const percent = totalBytes
                ? Math.min(99, Math.floor((downloadedBytes / totalBytes) * 100))
                : 0;
              this.#updateState(
                {
                  phase: 'downloading',
                  downloadedBytes,
                  totalBytes,
                  percent,
                  message: totalBytes
                    ? `正在下载 agy CLI v${release.version} (${percent}%)…`
                    : `正在下载 agy CLI v${release.version} (${Math.round(downloadedBytes / 1024)} KB)…`,
                },
                onUpdate,
              );
            }
          });

          nodeReadable.on('error', err => {
            controller.signal.removeEventListener('abort', abortHandler);
            outStream.destroy();
            reject(err);
          });

          nodeReadable.on('end', () => {
            outStream.end(() => {
              controller.signal.removeEventListener('abort', abortHandler);
              resolve();
            });
          });
        });

        this.#updateState(
          {
            phase: 'verifying',
            downloadedBytes,
            totalBytes: totalBytes ?? downloadedBytes,
            percent: 100,
            message: '正在校验 SHA-512 签名…',
          },
          onUpdate,
        );

        const actualSha512 = hash.digest('hex').toLowerCase();
        if (actualSha512 !== release.sha512) {
          throw new Error('下载包 SHA-512 校验不匹配，已终止安装以保证安全。');
        }

        this.#updateState(
          {
            phase: 'extracting',
            message: `正在解压安装 agy CLI v${release.version}…`,
          },
          onUpdate,
        );

        const releaseDirName = `${release.version}-${release.sha512.slice(0, 12)}`;
        stageDir = path.join(tmpRoot, `stage-${randomUUID()}`);
        const finalDir = path.join(versionsRoot, releaseDirName);
        await mkdir(stageDir, { recursive: true, mode: 0o755 });

        if (this.platform === 'win32') {
          await execFileAsync(
            'powershell',
            [
              '-NoProfile',
              '-Command',
              `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${stageDir.replace(/'/g, "''")}' -Force`,
            ],
            { shell: false, timeout: 60000 },
          );
        } else {
          await execFileAsync('tar', ['-xzf', archivePath, '-C', stageDir], {
            shell: false,
            timeout: 60000,
          });
        }

        const expectedNames = this.platform === 'win32' ? ['agy.exe', 'antigravity.exe'] : ['antigravity', 'agy'];
        const stagedBin = await findExecutableInTree(stageDir, expectedNames, 3);
        if (!stagedBin) {
          throw new Error('安装包解压成功，但未在包内找到 agy / antigravity 可执行文件。');
        }

        await rm(finalDir, { recursive: true, force: true });
        await rename(stageDir, finalDir);
        stageDir = null;

        const finalBin = await findExecutableInTree(finalDir, expectedNames, 3);
        if (!finalBin) {
          throw new Error('安装目录迁移后未找到 agy 可执行文件。');
        }
        if (this.platform !== 'win32') {
          await chmod(finalBin, 0o755);
        }

        const pointerTmp = `${activeFile}.${randomUUID()}.tmp`;
        await writeFile(
          pointerTmp,
          JSON.stringify(
            {
              version: release.version,
              executablePath: finalBin,
              sha512: release.sha512,
              installedAt: new Date().toISOString(),
            },
            null,
            2,
          ),
          { mode: 0o600 },
        );
        await rename(pointerTmp, activeFile);

        return this.#updateState(
          {
            phase: 'installed',
            version: release.version,
            installedVersion: release.version,
            binaryPath: finalBin,
            percent: 100,
            error: null,
            message: `✓ agy CLI v${release.version} 已安装到 ${finalBin}`,
          },
          onUpdate,
        );
      } catch (err) {
        const isCancelled =
          controller.signal.aborted ||
          err?.name === 'AbortError' ||
          err?.message === 'INSTALLATION_CANCELLED';
        return this.#updateState(
          {
            phase: isCancelled ? 'cancelled' : 'failed',
            error: isCancelled ? null : err?.message || '安装失败',
            message: isCancelled
              ? '已取消安装 agy CLI。'
              : `安装失败：${err?.message || '未知错误'}`,
          },
          onUpdate,
        );
      } finally {
        await rm(archivePath, { force: true }).catch(() => {});
        if (stageDir) {
          await rm(stageDir, { recursive: true, force: true }).catch(() => {});
        }
        if (this.abortController === controller) {
          this.abortController = null;
        }
        this.runningPromise = null;
      }
    };

    this.runningPromise = run();
    return this.runningPromise;
  }
}

export function decodeJwtPayload(jwt) {
  if (typeof jwt !== 'string' || !jwt.includes('.')) return null;
  try {
    const parts = jwt.split('.');
    if (parts.length < 2 || !parts[1]) return null;
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (normalized.length % 4)) % 4;
    const decoded = Buffer.from(normalized + '='.repeat(padLen), 'base64').toString('utf8');
    const parsed = JSON.parse(decoded);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function formatIdentityLabel(email, name) {
  const cleanEmail = typeof email === 'string' ? email.trim() : '';
  const cleanName = typeof name === 'string' ? name.trim() : '';
  if (cleanName && cleanEmail && cleanName.toLowerCase() !== cleanEmail.toLowerCase()) {
    return `${cleanName} (${cleanEmail})`;
  }
  return cleanEmail || cleanName || null;
}

export function hasAntigravityCredentials(profileDir) {
  if (!profileDir || typeof profileDir !== 'string') return false;
  const acpDir = path.join(profileDir, 'antigravity-acp');
  for (const name of ['antigravity-oauth-token', 'acp_token.json']) {
    const candidate = path.join(acpDir, name);
    try {
      if (existsSync(candidate) && statSync(candidate).size > 2) {
        return true;
      }
    } catch {}
  }
  // agy 1.5.x with OS keyring persists selected auth method in cache/acp-auth-state.json
  const authStatePath = path.join(acpDir, 'cache', 'acp-auth-state.json');
  try {
    if (existsSync(authStatePath) && statSync(authStatePath).size > 2) {
      const parsed = JSON.parse(readFileSync(authStatePath, 'utf8'));
      if (typeof parsed?.methodId === 'string' && parsed.methodId.trim()) {
        return true;
      }
    }
  } catch {}
  return false;
}

function matchAntigravityEmailInText(text) {
  if (typeof text !== 'string' || !text) return null;
  let lastEmail = null;
  const patterns = [
    /authenticated successfully as\s+([^\s,;<>"]+@[^\s,;<>"]+)/gi,
    /applyAuthResult:\s*email=([^\s,;<>"]+@[^\s,;<>"]+)/gi,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m[1]) lastEmail = m[1].trim();
    }
  }
  return lastEmail;
}

export async function readAntigravityEmailFromLogs(profileDir) {
  if (!profileDir || typeof profileDir !== 'string') return null;
  const logDir = path.join(profileDir, 'antigravity-acp', 'log');
  try {
    if (!existsSync(logDir)) return null;
    const entries = await readdir(logDir);
    const loginLogs = entries.filter(f => /^acp-login-.*\.log$/i.test(f)).sort().reverse();
    const serverLogs = entries.filter(f => /^acp-server-.*\.log$/i.test(f)).sort().reverse();
    for (const file of [...loginLogs.slice(0, 3), ...serverLogs.slice(0, 3)]) {
      try {
        const content = await readFile(path.join(logDir, file), 'utf8');
        const tail = content.length > 65536 ? content.slice(-65536) : content;
        const email = matchAntigravityEmailInText(tail);
        if (email) return email;
      } catch {}
    }
  } catch {}
  return null;
}

export function readCodexAccountLabel(profileDir) {
  if (!profileDir || typeof profileDir !== 'string') return null;
  const authFile = path.join(profileDir, 'auth.json');
  try {
    if (!existsSync(authFile)) return null;
    const data = JSON.parse(readFileSync(authFile, 'utf8'));
    const idToken = data?.tokens?.id_token || data?.id_token;
    const claims = decodeJwtPayload(idToken);
    if (claims) {
      const label = formatIdentityLabel(claims.email, claims.name);
      if (label) return label;
    }
    return formatIdentityLabel(data?.email, data?.name || data?.user);
  } catch {
    return null;
  }
}

export async function resolveAntigravityAccountLabel(
  profileDir,
  { fetchImpl = globalThis.fetch } = {},
) {
  if (!profileDir || typeof profileDir !== 'string') return null;
  const acpDir = path.join(profileDir, 'antigravity-acp');
  const cliTokenPath = path.join(acpDir, 'antigravity-oauth-token');
  const acpTokenPath = path.join(acpDir, 'acp_token.json');

  let accessToken = null;
  let refreshSpec = null;

  for (const filePath of [cliTokenPath, acpTokenPath]) {
    try {
      if (!existsSync(filePath)) continue;
      const parsed = JSON.parse(await readFile(filePath, 'utf8'));
      const directLabel = formatIdentityLabel(
        parsed?.email || parsed?.account?.email,
        parsed?.name || parsed?.account?.name,
      );
      if (directLabel) return directLabel;

      const claims = decodeJwtPayload(parsed?.id_token || parsed?.token?.id_token);
      if (claims) {
        const jwtLabel = formatIdentityLabel(claims.email, claims.name);
        if (jwtLabel) return jwtLabel;
      }

      if (!accessToken) {
        const candidateAccess = parsed?.token?.access_token || parsed?.access_token;
        if (typeof candidateAccess === 'string' && candidateAccess.trim()) {
          accessToken = candidateAccess.trim();
        }
      }

      if (
        !refreshSpec &&
        typeof parsed?.client_id === 'string' &&
        typeof parsed?.client_secret === 'string' &&
        typeof parsed?.refresh_token === 'string' &&
        parsed.client_id &&
        parsed.client_secret &&
        parsed.refresh_token
      ) {
        refreshSpec = {
          client_id: parsed.client_id,
          client_secret: parsed.client_secret,
          refresh_token: parsed.refresh_token,
        };
      }
    } catch {
      // Try next file
    }
  }

  if (typeof fetchImpl === 'function') {
    if (!accessToken && refreshSpec) {
      try {
        const tokenRes = await fetchImpl('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: refreshSpec.client_id,
            client_secret: refreshSpec.client_secret,
            refresh_token: refreshSpec.refresh_token,
            grant_type: 'refresh_token',
          }).toString(),
          redirect: 'manual',
          signal: AbortSignal.timeout(10000),
        });
        if (tokenRes?.ok) {
          const tokenJson = await tokenRes.json();
          if (typeof tokenJson?.access_token === 'string' && tokenJson.access_token.trim()) {
            accessToken = tokenJson.access_token.trim();
          }
        }
      } catch {}
    }

    if (accessToken) {
      try {
        const infoRes = await fetchImpl('https://www.googleapis.com/oauth2/v2/userinfo', {
          method: 'GET',
          headers: { Authorization: `Bearer ${accessToken}` },
          redirect: 'manual',
          signal: AbortSignal.timeout(10000),
        });
        if (infoRes?.ok) {
          const info = await infoRes.json();
          const userInfoLabel = formatIdentityLabel(info?.email, info?.name);
          if (userInfoLabel) return userInfoLabel;
        }
      } catch {}
    }
  }

  return readAntigravityEmailFromLogs(profileDir);
}

export function validateAuthorizationUrl(rawLine) {
  if (typeof rawLine !== 'string') return null;
  const idx = rawLine.indexOf(ANTIGRAVITY_GOOGLE_AUTH_PREFIX);
  if (idx === -1) return null;
  const candidate = rawLine.slice(idx).trim().split(/\s+/)[0];
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'accounts.google.com') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function sanitizeSubmittedCode(rawInput) {
  const cleaned = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (!cleaned) {
    throw new Error('请先粘贴 Google 授权完成后的授权码或回调链接。');
  }
  if (/[\r\n]/.test(cleaned) || cleaned.length > 4096) {
    throw new Error('授权码格式无效，不能包含换行或超过长度限制。');
  }
  if (RAW_CODE_RE.test(cleaned)) {
    return cleaned;
  }
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new Error('授权码格式无效，请粘贴授权页显示的授权码或完整 https://antigravity.google/oauth-callback?... 链接。');
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || !parsed.searchParams.get('code')) {
    throw new Error('回调链接中缺少 code 参数，请确认复制完整。');
  }
  return parsed.toString();
}

function buildSanitizedLoginEnv(instance) {
  const env = { ...process.env };
  delete env.DISPLAY;
  delete env.WAYLAND_DISPLAY;
  env.PYTHONUNBUFFERED = '1';
  env.AGY_CLI_DISABLE_AUTO_UPDATE = '1';
  if (instance?.profileDir) {
    env.GEMINI_HOME = instance.profileDir;
    env.AGY_ACP_FORCE_FILE_STORAGE = '1';
    env.SSH_CONNECTION = process.env.SSH_CONNECTION || '127.0.0.1 0 127.0.0.1 0';
  }
  if (instance?.binary && path.isAbsolute(instance.binary)) {
    const binDir = path.dirname(instance.binary);
    const existing = String(env.PATH || '').split(path.delimiter).filter(Boolean);
    if (!existing.includes(binDir)) {
      env.PATH = [binDir, ...existing].join(path.delimiter);
    }
  }
  return env;
}

function redactOutputTail(lines) {
  return lines
    .slice(-6)
    .join(' | ')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1***')
    .replace(/([?&](?:code|refresh_token|client_secret|access_token)=)[^&\s]+/gi, '$1***')
    .slice(0, 320);
}

export class AntigravityAuthManager {
  constructor(options = {}) {
    this.flows = new Map();
    this.defaultTimeoutMs = options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
  }

  #publicSnapshot(flow) {
    return {
      instanceId: flow.instanceId,
      name: flow.name,
      phase: flow.phase,
      authorizationUrl: flow.authorizationUrl,
      accountLabel: flow.accountLabel,
      message: flow.message,
      error: flow.error,
      urlJustCaptured: Boolean(flow.urlJustCaptured),
      updatedAt: flow.updatedAt,
    };
  }

  #emit(flow, urlJustCaptured = false) {
    flow.updatedAt = new Date().toISOString();
    flow.urlJustCaptured = urlJustCaptured;
    const snap = this.#publicSnapshot(flow);
    flow.urlJustCaptured = false;
    if (typeof flow.onUpdate === 'function') {
      try {
        flow.onUpdate(snap);
      } catch {
        // Ignore listener failure
      }
    }
    return snap;
  }

  getFlow(instanceId) {
    const flow = this.flows.get(instanceId);
    return flow ? this.#publicSnapshot(flow) : null;
  }

  listFlows() {
    return [...this.flows.values()].map(f => this.#publicSnapshot(f));
  }

  async startLogin(instance, { onUpdate, fetchImpl = globalThis.fetch, timeoutMs = this.defaultTimeoutMs } = {}) {
    if (!instance?.id) throw new Error('无效的 Agent 实例。');
    if (!instance.binary) {
      throw new Error('未检测到 agy CLI 可执行文件，请先点击「一键安装 agy CLI」。');
    }

    // Cancel any existing in-progress flow for this instance.
    if (this.flows.has(instance.id)) {
      this.cancelLogin(instance.id);
    }

    if (instance.profileDir) {
      await mkdir(instance.profileDir, { recursive: true, mode: 0o700 });
      await mkdir(path.join(instance.profileDir, 'antigravity-acp'), { recursive: true, mode: 0o700 });
    }

    const baseArgs = Array.isArray(instance.args) && instance.args.length > 0
      ? instance.args
      : (instance.profileDir
          ? ['acp', '--gemini-dir', instance.profileDir, '--app-data-dir', 'antigravity-acp']
          : ['acp']);
    const loginArgs = baseArgs.includes('--login') ? baseArgs : [...baseArgs, '--login'];
    const env = buildSanitizedLoginEnv(instance);

    const child = spawn(instance.binary, loginArgs, {
      cwd: tmpdir(),
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });

    const flow = {
      instanceId: instance.id,
      name: instance.name || instance.id,
      profileDir: instance.profileDir || null,
      phase: 'starting',
      authorizationUrl: null,
      accountLabel: null,
      message: '正在获取 Google 登录链接…',
      error: null,
      updatedAt: new Date().toISOString(),
      child,
      onUpdate,
      fetchImpl,
      cancelled: false,
      timeoutHandle: null,
      tailLines: [],
      capturedEmail: null,
      donePromise: null,
    };

    this.flows.set(instance.id, flow);
    const initialSnap = this.#emit(flow, false);

    flow.donePromise = new Promise(resolve => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (flow.timeoutHandle) {
          clearTimeout(flow.timeoutHandle);
          flow.timeoutHandle = null;
        }
        resolve(this.#publicSnapshot(flow));
      };

      const consumeChunk = stream => {
        let buffer = '';
        stream.on('data', chunk => {
          buffer += chunk.toString('utf8');
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            processLine(line);
          }
        });
        stream.on('end', () => {
          if (buffer.trim()) processLine(buffer);
        });
      };

      const processLine = line => {
        const trimmed = line.trim();
        if (!trimmed) return;
        flow.tailLines.push(trimmed);
        if (flow.tailLines.length > 25) flow.tailLines.shift();

        const emailInLine = matchAntigravityEmailInText(trimmed);
        if (emailInLine) flow.capturedEmail = emailInLine;

        const capturedUrl = validateAuthorizationUrl(trimmed);
        if (capturedUrl && !flow.authorizationUrl && !flow.cancelled) {
          flow.authorizationUrl = capturedUrl;
          flow.phase = 'awaiting_code';
          flow.message = '已获取 Google 登录链接，请在浏览器授权后粘贴授权码到下方：';
          this.#emit(flow, true);
        }
      };

      if (child.stdout) consumeChunk(child.stdout);
      if (child.stderr) consumeChunk(child.stderr);

      flow.timeoutHandle = setTimeout(() => {
        if (flow.phase === 'succeeded' || flow.phase === 'failed' || flow.cancelled) return;
        flow.cancelled = true;
        try {
          child.kill('SIGTERM');
        } catch {}
        flow.phase = 'failed';
        flow.error = '登录超时未完成，请重新点击「登录账号」再试。';
        flow.message = flow.error;
        this.#emit(flow, false);
        finish();
      }, timeoutMs);

      child.on('error', err => {
        if (flow.cancelled) {
          finish();
          return;
        }
        flow.phase = 'failed';
        flow.error = `启动登录进程失败：${err?.message || '未知错误'}`;
        flow.message = flow.error;
        this.#emit(flow, false);
        finish();
      });

      child.on('close', async code => {
        if (flow.cancelled) {
          finish();
          return;
        }
        if (code === 0) {
          let label = null;
          if (flow.profileDir) {
            label = await resolveAntigravityAccountLabel(flow.profileDir, { fetchImpl: flow.fetchImpl });
          }
          label = label || flow.capturedEmail || null;
          flow.phase = 'succeeded';
          flow.accountLabel = label;
          flow.error = null;
          flow.message = label ? `✓ 已登录：${label}` : '✓ 登录成功';
          this.#emit(flow, false);
          finish();
          return;
        }
        const detail = redactOutputTail(flow.tailLines);
        flow.phase = 'failed';
        flow.error = detail
          ? `登录失败 (退出码 ${code ?? 'unknown'})：${detail}`
          : `登录进程异常退出 (退出码 ${code ?? 'unknown'})`;
        flow.message = flow.error;
        this.#emit(flow, false);
        finish();
      });
    });

    return initialSnap;
  }

  submitCode(instanceId, rawInput) {
    const flow = this.flows.get(instanceId);
    if (!flow) {
      throw new Error('当前没有进行中的登录流程，请重新点击「登录账号」。');
    }
    if (flow.cancelled || flow.phase === 'succeeded' || flow.phase === 'failed') {
      throw new Error('当前登录流程已结束，请重新开始。');
    }
    const cleaned = sanitizeSubmittedCode(rawInput);
    if (!flow.child?.stdin || !flow.child.stdin.writable) {
      throw new Error('登录进程输入通道已关闭，请取消后重新登录。');
    }
    flow.phase = 'verifying';
    flow.error = null;
    flow.message = '正在向 Antigravity 提交授权码并完成登录…';
    const snap = this.#emit(flow, false);
    flow.child.stdin.write(`${cleaned}\n`, 'utf8');
    return snap;
  }

  cancelLogin(instanceId) {
    const flow = this.flows.get(instanceId);
    if (!flow) return null;
    flow.cancelled = true;
    if (flow.timeoutHandle) {
      clearTimeout(flow.timeoutHandle);
      flow.timeoutHandle = null;
    }
    if (flow.child && !flow.child.killed) {
      try {
        flow.child.kill('SIGTERM');
      } catch {}
      setTimeout(() => {
        try {
          if (flow.child && !flow.child.killed) flow.child.kill('SIGKILL');
        } catch {}
      }, 1200).unref?.();
    }
    flow.phase = 'cancelled';
    flow.message = '已取消登录';
    const snap = this.#emit(flow, false);
    this.flows.delete(instanceId);
    return snap;
  }

  cancelAll() {
    for (const id of [...this.flows.keys()]) {
      this.cancelLogin(id);
    }
  }

  async waitForFlow(instanceId) {
    const flow = this.flows.get(instanceId);
    if (!flow?.donePromise) return null;
    return flow.donePromise;
  }
}
