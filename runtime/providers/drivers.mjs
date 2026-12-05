import { access, readdir, rm, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { allowlistedEnv } from '../policy.mjs';
import {
  hasAntigravityCredentials,
  readCodexAccountLabel,
  resolveManagedAntigravityBinary,
} from './antigravity-setup.mjs';

const execFileAsync = promisify(execFile);
const EXTRA_DIR_CACHE_TTL_MS = 30000;
let cachedLoginShellDirs = null;
let cachedExtVolDirs = null;
let cachedExtVolDirsAt = 0;
let cachedNvmDirs = null;
let cachedNvmDirsAt = 0;
let pathHydratedOnce = false;

export function resetPathDiscoveryCache() {
  cachedLoginShellDirs = null;
  cachedExtVolDirs = null;
  cachedExtVolDirsAt = 0;
  cachedNvmDirs = null;
  cachedNvmDirsAt = 0;
  pathHydratedOnce = false;
}

export const DEFAULT_CAPABILITIES = Object.freeze({
  sessions: false,
  resumeSession: false,
  cancel: false,
  steering: false,
  approval: false,
  usage: false,
  planMode: false,
  delegate: false,
});

export const customAcpConfigSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{1,39}$/, 'ID 需以小写字母开头，仅含小写字母、数字、-、_'),
  name: z.string().trim().min(1).max(64),
  vendor: z.string().trim().min(1).max(48).default('Custom'),
  command: z.string().trim().min(1).max(512),
  args: z.array(z.string().max(256)).max(24).default([]),
  defaultMode: z.enum(['read-only', 'workspace-write']).default('read-only'),
  enabled: z.boolean().default(true),
  description: z.string().trim().max(240).optional().default(''),
});

export async function isExecutableFile(file) {
  if (!file || typeof file !== 'string') return false;
  try {
    await access(file, constants.X_OK);
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

async function resolveMacLoginShellPath() {
  if (process.platform !== 'darwin') return [];
  if (cachedLoginShellDirs !== null) return cachedLoginShellDirs;
  try {
    const shell = process.env.SHELL && path.isAbsolute(process.env.SHELL) ? process.env.SHELL : '/bin/zsh';
    const { stdout } = await execFileAsync(shell, ['-lc', 'printf "__SA_PATH__%s__SA_END__" "$PATH"'], {
      timeout: 3000,
      maxBuffer: 256 * 1024,
      shell: false,
    });
    const match = String(stdout ?? '').match(/__SA_PATH__([\s\S]*?)__SA_END__/);
    if (match?.[1]) {
      cachedLoginShellDirs = [...new Set(match[1].split(path.delimiter).filter(path.isAbsolute))];
      return cachedLoginShellDirs;
    }
  } catch {}
  cachedLoginShellDirs = [];
  return cachedLoginShellDirs;
}

async function discoverExternalVolumeBinDirs() {
  if (process.platform !== 'darwin') return [];
  if (cachedExtVolDirs !== null && Date.now() - cachedExtVolDirsAt < EXTRA_DIR_CACHE_TTL_MS) {
    return cachedExtVolDirs;
  }
  try {
    const entries = await readdir('/Volumes');
    const candidates = [];
    for (const vol of entries) {
      if (!vol || vol.startsWith('.') || vol === 'Macintosh HD') continue;
      const volRoot = path.join('/Volumes', vol);
      candidates.push(
        path.join(volRoot, 'envs', 'antigravity-cli', 'bin'),
        path.join(volRoot, 'antigravity-cli', 'bin'),
        path.join(volRoot, '.antigravity', 'bin'),
        path.join(volRoot, '.local', 'bin'),
      );
    }
    const checked = await Promise.allSettled(
      candidates.map(async dir => ((await stat(dir)).isDirectory() ? dir : null)),
    );
    cachedExtVolDirs = checked
      .filter(r => r.status === 'fulfilled' && Boolean(r.value))
      .map(r => r.value);
    cachedExtVolDirsAt = Date.now();
    return cachedExtVolDirs;
  } catch {
    cachedExtVolDirs = [];
    cachedExtVolDirsAt = Date.now();
    return [];
  }
}

async function discoverNvmBinDirs(home) {
  if (cachedNvmDirs !== null && Date.now() - cachedNvmDirsAt < EXTRA_DIR_CACHE_TTL_MS) {
    return cachedNvmDirs;
  }
  try {
    const nvmDir = path.join(home, '.nvm', 'versions', 'node');
    const versions = (await readdir(nvmDir)).sort().reverse();
    cachedNvmDirs = versions[0] ? [path.join(nvmDir, versions[0], 'bin')] : [];
  } catch {
    cachedNvmDirs = [];
  }
  cachedNvmDirsAt = Date.now();
  return cachedNvmDirs;
}

async function getCandidatePathDirs(envPath = process.env.PATH ?? '') {
  const dirs = new Set(envPath.split(path.delimiter).filter(path.isAbsolute));
  if (process.platform === 'darwin') {
    const home = homedir();
    const [loginDirs, extVolDirs, nvmDirs] = await Promise.all([
      resolveMacLoginShellPath(),
      discoverExternalVolumeBinDirs(),
      discoverNvmBinDirs(home),
    ]);
    for (const d of loginDirs) dirs.add(d);

    for (const extra of [
      path.join(home, '.local', 'bin'),
      path.join(home, '.antigravity', 'bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      path.join(home, '.npm-global', 'bin'),
    ]) {
      dirs.add(extra);
    }
    for (const d of nvmDirs) dirs.add(d);
    for (const d of extVolDirs) dirs.add(d);
  }
  return [...dirs];
}

function buildProxyUrl(scheme, host, portStr) {
  const cleanHost = String(host || '').trim();
  const port = Number.parseInt(String(portStr || '').trim(), 10);
  if (!cleanHost || !Number.isFinite(port) || port <= 0 || port > 65535) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(cleanHost)) return `${cleanHost}:${port}`;
  const formattedHost = cleanHost.includes(':') && !cleanHost.startsWith('[') ? `[${cleanHost}]` : cleanHost;
  return `${scheme}://${formattedHost}:${port}`;
}

/**
 * Parse `scutil --proxy` output into explicit HTTP/HTTPS/SOCKS proxy URLs and NO_PROXY list.
 */
export function parseMacScutilProxy(output) {
  const scalars = {};
  const exceptions = [];
  let inExceptions = false;

  for (const line of String(output ?? '').split(/\r?\n/)) {
    if (inExceptions) {
      if (/^\s*\}/.test(line)) {
        inExceptions = false;
        continue;
      }
      const item = line.match(/^\s*\d+\s*:\s*(.+)$/);
      if (item?.[1]) exceptions.push(item[1].trim());
      continue;
    }
    if (/^\s*ExceptionsList\s*:\s*<array>\s*\{/.test(line)) {
      inExceptions = true;
      continue;
    }
    if (/^\s*[A-Za-z0-9_]+\s*:\s*<[^>]+>\s*\{/.test(line)) continue;
    const kv = line.match(/^\s*([A-Za-z0-9_]+)\s*:\s*(.+)$/);
    if (kv) scalars[kv[1]] = kv[2].trim();
  }

  const httpProxy = scalars.HTTPEnable === '1'
    ? buildProxyUrl('http', scalars.HTTPProxy, scalars.HTTPPort)
    : null;
  const httpsProxy = scalars.HTTPSEnable === '1'
    ? buildProxyUrl('http', scalars.HTTPSProxy, scalars.HTTPSPort)
    : null;
  const socksProxy = scalars.SOCKSEnable === '1'
    ? buildProxyUrl('socks5', scalars.SOCKSProxy, scalars.SOCKSPort)
    : null;
  const noProxy = (exceptions.length > 0 || scalars.ExcludeSimpleHostnames === '1')
    ? [...new Set([...exceptions, 'localhost', '127.0.0.1'].filter(Boolean))].join(',')
    : null;

  return { httpProxy, httpsProxy, socksProxy, noProxy };
}

/**
 * Hydrate HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NO_PROXY from macOS System Preferences when launched via Finder/Dock.
 */
export async function hydrateMacGuiProxy() {
  const empty = { proxyHydrated: false, httpProxy: null, httpsProxy: null, allProxy: null, noProxy: null };
  if (process.platform !== 'darwin') return empty;
  const existingKeys = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy'];
  if (existingKeys.some(key => Boolean(String(process.env[key] || '').trim()))) {
    return empty;
  }
  try {
    const { stdout } = await execFileAsync('/usr/sbin/scutil', ['--proxy'], {
      timeout: 2000,
      maxBuffer: 64 * 1024,
      shell: false,
    });
    const parsed = parseMacScutilProxy(stdout);
    if (parsed.httpProxy) process.env.HTTP_PROXY = parsed.httpProxy;
    if (parsed.httpsProxy) process.env.HTTPS_PROXY = parsed.httpsProxy;
    let allProxy = null;
    if (!parsed.httpProxy && !parsed.httpsProxy && parsed.socksProxy) {
      allProxy = parsed.socksProxy;
      process.env.ALL_PROXY = allProxy;
    }
    const proxyHydrated = Boolean(parsed.httpProxy || parsed.httpsProxy || allProxy);
    if (proxyHydrated && parsed.noProxy && !process.env.NO_PROXY && !process.env.no_proxy) {
      process.env.NO_PROXY = parsed.noProxy;
    }
    return {
      proxyHydrated,
      httpProxy: parsed.httpProxy,
      httpsProxy: parsed.httpsProxy,
      allProxy,
      noProxy: parsed.noProxy,
    };
  } catch {
    return empty;
  }
}

export async function hydrateMacGuiPath() {
  const initialPath = process.env.PATH ?? '';
  if (process.platform !== 'darwin') {
    return { initialPath, hydratedPath: initialPath, addedDirs: [] };
  }
  const candidates = await getCandidatePathDirs(initialPath);
  const existingSet = new Set(initialPath.split(path.delimiter).filter(Boolean));
  const addedDirs = candidates.filter(dir => !existingSet.has(dir));
  if (addedDirs.length > 0 || !pathHydratedOnce) {
    process.env.PATH = [...new Set([...existingSet, ...candidates])].join(path.delimiter);
    pathHydratedOnce = true;
  }
  return { initialPath, hydratedPath: process.env.PATH ?? '', addedDirs };
}

function mergeDirIntoPath(basePath, dir) {
  const parts = String(basePath || '').split(path.delimiter).filter(Boolean);
  if (dir && !parts.includes(dir)) parts.unshift(dir);
  return parts.join(path.delimiter);
}

export async function findBinaryInPath(binaryName, envPath = process.env.PATH ?? '') {
  if (!binaryName) return null;
  if (path.isAbsolute(binaryName)) {
    return (await isExecutableFile(binaryName)) ? binaryName : null;
  }
  const dirs = await getCandidatePathDirs(envPath);
  for (const dir of dirs) {
    const candidate = path.join(dir, binaryName);
    if (await isExecutableFile(candidate)) return candidate;
  }
  return null;
}

const rawRepoRoot = fileURLToPath(new URL('../..', import.meta.url));
const repoRoot = rawRepoRoot.includes('app.asar')
  ? rawRepoRoot.replace(/app\.asar(?=[\\/]|$)/, 'app.asar.unpacked')
  : rawRepoRoot;

export function resolveUnpackedPath(p) {
  if (typeof p !== 'string') return p;
  return p.includes('app.asar') && !p.includes('app.asar.unpacked')
    ? p.replace(/app\.asar(?=[\\/]|$)/, 'app.asar.unpacked')
    : p;
}

async function resolveCodexAdapterEntry() {
  const directJs = path.join(repoRoot, 'node_modules', '@agentclientprotocol', 'codex-acp', 'dist', 'index.js');
  if (await isExecutableFile(directJs)) return directJs;
  const binLink = path.join(repoRoot, 'node_modules', '.bin', 'codex-acp');
  if (await isExecutableFile(binLink)) return binLink;
  return null;
}

/**
 * T3 Code–inspired Provider Drivers:
 * Each driver declares its driverKind, metadata, detection logic, and RuntimeMode → launch config mapping.
 */
function shellQuoteArg(value) {
  return `'${String(value ?? '').replace(/'/g, `'\\''`)}'`;
}

export function resolveProfileDir(driverKind, instanceId, profileIsolation = 'isolated') {
  if (profileIsolation !== 'isolated') return null;
  const safeId = String(instanceId || 'default').replace(/[^a-zA-Z0-9_-]/g, '-');
  if (driverKind === 'antigravity-acp') {
    return path.join(homedir(), '.orca-acp-profiles', 'antigravity', safeId);
  }
  if (driverKind === 'codex-acp') {
    return path.join(homedir(), '.codex-profiles', safeId);
  }
  if (driverKind === 'claude-acp') {
    return path.join(homedir(), '.claude-profiles', safeId);
  }
  if (driverKind === 'opencode-acp') {
    return path.join(homedir(), '.opencode-profiles', safeId);
  }
  return null;
}

export function buildAgentLoginSpec(profile) {
  if (!profile) return null;
  const driverKind = profile.driverKind || 'custom-acp';
  const profileDir = profile.profileDir || null;
  let command = null;
  let args = [];
  let env = {};
  const ensureDirs = [];

  if (driverKind === 'antigravity-acp') {
    command = profile.binary || 'agy';
    if (profileDir) {
      args = ['acp', '--gemini-dir', profileDir, '--app-data-dir', 'antigravity-acp', '--login'];
      env = {
        GEMINI_HOME: profileDir,
        AGY_ACP_FORCE_FILE_STORAGE: '1',
        SSH_CONNECTION: process.env.SSH_CONNECTION || '127.0.0.1 0 127.0.0.1 0',
        AGY_CLI_DISABLE_AUTO_UPDATE: '1',
      };
      ensureDirs.push(profileDir, path.join(profileDir, 'antigravity-acp'));
    } else {
      args = ['acp', '--login'];
    }
  } else if (driverKind === 'codex-acp') {
    command = profile.binary || 'codex';
    args = ['login'];
    if (profileDir) {
      env = { CODEX_HOME: profileDir };
      ensureDirs.push(profileDir);
    }
  } else if (driverKind === 'claude-acp') {
    command = profile.binary || 'claude';
    args = ['login'];
    if (profileDir) {
      env = { CLAUDE_CONFIG_DIR: profileDir };
      ensureDirs.push(profileDir);
    }
  } else if (driverKind === 'opencode-acp') {
    command = profile.binary || 'opencode';
    args = ['auth', 'login'];
    if (profileDir) {
      const cfgDir = path.join(profileDir, 'config');
      const dataDir = path.join(profileDir, 'data');
      env = { XDG_CONFIG_HOME: cfgDir, XDG_DATA_HOME: dataDir };
      ensureDirs.push(cfgDir, dataDir);
    }
  } else if (
    driverKind === 'custom-acp' &&
    profile.binary &&
    Array.isArray(profile.args) &&
    profile.args.includes('acp') &&
    /(?:^|\/)agy$/.test(String(profile.binary))
  ) {
    command = profile.binary;
    args = [...profile.args, '--login'];
  } else {
    return null;
  }

  const isInAppOAuth =
    driverKind === 'antigravity-acp' ||
    (driverKind === 'custom-acp' && /(?:^|\/)(?:agy|antigravity)$/.test(String(command)));
  const envPrefix = Object.entries(env)
    .map(([k, v]) => `${k}=${shellQuoteArg(v)}`)
    .join(' ');
  const cmdStr = [shellQuoteArg(command), ...args.map(shellQuoteArg)].join(' ');
  const displayCommand = envPrefix ? `${envPrefix} ${cmdStr}` : cmdStr;
  return {
    mode: isInAppOAuth ? 'in_app_oauth' : 'cli_command',
    command,
    args,
    env,
    ensureDirs,
    displayCommand,
    shellCommand: displayCommand,
  };
}

export async function signOutAgentProfile(profile) {
  if (!profile || profile.profileIsolation !== 'isolated' || !profile.profileDir) {
    throw new Error('仅独立登录目录模式支持自动退出登录，避免误删本机默认 CLI 凭据。');
  }
  const driverKind = profile.driverKind || 'custom-acp';
  const profileDir = profile.profileDir;
  const targets = [];

  if (driverKind === 'antigravity-acp') {
    targets.push(
      path.join(profileDir, 'antigravity-acp', 'acp_token.json'),
      path.join(profileDir, 'antigravity-acp', 'antigravity-oauth-token'),
      path.join(profileDir, 'antigravity-acp', 'cache', 'acp-auth-state.json'),
    );
  } else if (driverKind === 'codex-acp') {
    targets.push(path.join(profileDir, 'auth.json'));
  } else if (driverKind === 'claude-acp') {
    targets.push(
      path.join(profileDir, '.credentials.json'),
      path.join(profileDir, 'credentials.json'),
    );
  } else if (driverKind === 'opencode-acp') {
    targets.push(path.join(profileDir, 'data', 'opencode', 'auth.json'));
  } else {
    throw new Error('当前驱动暂不支持自动清理登录凭据。');
  }

  await Promise.all(targets.map(file => rm(file, { force: true })));
  return { signedOut: true, clearedPaths: targets };
}

export const BUILT_IN_DRIVERS = Object.freeze([
  {
    driverKind: 'codex-acp',
    id: 'codex',
    name: 'Codex',
    vendor: 'OpenAI',
    async detect(instanceOpts = {}) {
      const profileDir = instanceOpts?.profileDir || null;
      const authStatus = profileDir
        ? (existsSync(path.join(profileDir, 'auth.json')) ? 'signed_in' : 'signed_out')
        : 'unknown';
      const detectedAccountLabel = profileDir && authStatus === 'signed_in'
        ? readCodexAccountLabel(profileDir)
        : null;
      const binary = await findBinaryInPath('codex');
      const adapterBin = await resolveCodexAdapterEntry();
      const hasAdapter = binary && Boolean(adapterBin);
      if (!hasAdapter) {
        return {
          binary,
          command: null,
          args: [],
          environment: profileDir ? { CODEX_HOME: profileDir } : {},
          authStatus,
          detectedAccountLabel,
          nativeAcp: false,
          canExecute: false,
          enabled: false,
          capabilities: { ...DEFAULT_CAPABILITIES },
        };
      }
      const isJsEntry = adapterBin.endsWith('.js');
      const authReady = !profileDir || authStatus === 'signed_in';
      return {
        binary,
        command: isJsEntry ? process.execPath : adapterBin,
        args: isJsEntry ? [adapterBin] : [],
        environment: allowlistedEnv(process.env, {
          CODEX_PATH: binary,
          INITIAL_AGENT_MODE: 'read-only',
          MODEL_PROVIDER: 'openai',
          NO_BROWSER: '1',
          ...(profileDir ? { CODEX_HOME: profileDir } : {}),
          ...(isJsEntry ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        }),
        authStatus,
        detectedAccountLabel,
        nativeAcp: true,
        canExecute: authReady,
        enabled: true,
        capabilities: {
          ...DEFAULT_CAPABILITIES,
          sessions: true,
          cancel: true,
          approval: true,
          planMode: true,
        },
      };
    },
    buildLaunchEnv(profile, { mode }) {
      const profileDir = profile.profileDir || profile.environment?.CODEX_HOME || null;
      return allowlistedEnv(profile.environment ?? process.env, {
        CODEX_PATH: profile.environment?.CODEX_PATH ?? profile.binary ?? '',
        INITIAL_AGENT_MODE: mode === 'workspace-write' ? 'workspace-write' : 'read-only',
        MODEL_PROVIDER: profile.environment?.MODEL_PROVIDER ?? 'openai',
        NO_BROWSER: '1',
        ...(profileDir ? { CODEX_HOME: profileDir } : {}),
        ...(profile.command === process.execPath ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      });
    },
  },
  {
    driverKind: 'claude-acp',
    id: 'claude',
    name: 'Claude Code',
    vendor: 'Anthropic',
    async detect(instanceOpts = {}) {
      const profileDir = instanceOpts?.profileDir || null;
      const authStatus = profileDir
        ? ((existsSync(path.join(profileDir, '.credentials.json')) || existsSync(path.join(profileDir, 'credentials.json')))
            ? 'signed_in'
            : 'signed_out')
        : 'unknown';
      const binary = await findBinaryInPath('claude');
      const localAdapter = path.join(repoRoot, 'node_modules', '.bin', 'claude-code-acp');
      const globalAdapter = await findBinaryInPath('claude-code-acp');
      const adapterBin = (await isExecutableFile(localAdapter)) ? localAdapter : globalAdapter;
      if (!binary || !adapterBin) {
        return {
          binary,
          command: null,
          args: [],
          environment: profileDir ? { CLAUDE_CONFIG_DIR: profileDir } : {},
          authStatus,
          nativeAcp: false,
          canExecute: false,
          enabled: false,
          capabilities: { ...DEFAULT_CAPABILITIES },
        };
      }
      const authReady = !profileDir || authStatus === 'signed_in';
      return {
        binary,
        command: adapterBin,
        args: [],
        environment: allowlistedEnv(process.env, {
          NO_BROWSER: '1',
          ...(profileDir ? { CLAUDE_CONFIG_DIR: profileDir } : {}),
        }),
        authStatus,
        nativeAcp: true,
        canExecute: authReady,
        enabled: true,
        capabilities: {
          ...DEFAULT_CAPABILITIES,
          sessions: true,
          cancel: true,
          approval: true,
          planMode: true,
        },
      };
    },
    buildLaunchEnv(profile) {
      const profileDir = profile.profileDir || profile.environment?.CLAUDE_CONFIG_DIR || null;
      return allowlistedEnv(profile.environment ?? process.env, {
        NO_BROWSER: '1',
        ...(profileDir ? { CLAUDE_CONFIG_DIR: profileDir } : {}),
      });
    },
  },
  {
    driverKind: 'antigravity-acp',
    id: 'antigravity',
    name: 'Antigravity',
    vendor: 'Google',
    async detect(instanceOpts = {}) {
      const profileDir = instanceOpts?.profileDir || null;
      const authStatus = profileDir
        ? (hasAntigravityCredentials(profileDir) ? 'signed_in' : 'signed_out')
        : 'unknown';
      const args = profileDir
        ? ['acp', '--gemini-dir', profileDir, '--app-data-dir', 'antigravity-acp']
        : ['acp'];
      const isolatedEnv = profileDir
        ? {
            GEMINI_HOME: profileDir,
            AGY_ACP_FORCE_FILE_STORAGE: '1',
            SSH_CONNECTION: process.env.SSH_CONNECTION || '127.0.0.1 0 127.0.0.1 0',
          }
        : {};
      const override = process.env.SUPER_AGENT_AGY_PATH || process.env.AGY_PATH || '';
      const managed = resolveManagedAntigravityBinary();
      const pathBinary = await findBinaryInPath('agy');
      let binary = null;
      let binarySource = null;
      let managedVersion = null;
      if (override && (await isExecutableFile(override))) {
        binary = override;
        binarySource = 'env';
      } else if (managed?.binaryPath) {
        binary = managed.binaryPath;
        binarySource = 'managed';
        managedVersion = managed.version || null;
      } else if (pathBinary) {
        binary = pathBinary;
        binarySource = 'path';
      }
      if (!binary) {
        return {
          binary: null,
          binarySource: null,
          managedVersion: null,
          command: null,
          args: profileDir ? args : [],
          environment: isolatedEnv,
          authStatus,
          nativeAcp: false,
          canExecute: false,
          enabled: false,
          capabilities: { ...DEFAULT_CAPABILITIES },
        };
      }
      const mergedPath = mergeDirIntoPath(process.env.PATH ?? '', path.dirname(binary));
      const authReady = !profileDir || authStatus === 'signed_in';
      return {
        binary,
        binarySource,
        managedVersion,
        command: binary,
        args,
        environment: allowlistedEnv(process.env, {
          PATH: mergedPath,
          AGY_CLI_DISABLE_AUTO_UPDATE: '1',
          ...isolatedEnv,
        }),
        authStatus,
        nativeAcp: true,
        canExecute: authReady,
        enabled: true,
        capabilities: {
          ...DEFAULT_CAPABILITIES,
          sessions: true,
          resumeSession: true,
          cancel: true,
          approval: true,
          planMode: true,
        },
      };
    },
    buildLaunchEnv(profile) {
      const mergedSource = { ...process.env, ...(profile.environment ?? {}) };
      const basePath = mergedSource.PATH || '';
      const binDir = profile.binary ? path.dirname(profile.binary) : '';
      const profileDir = profile.profileDir || profile.environment?.GEMINI_HOME || null;
      return allowlistedEnv(mergedSource, {
        ...(binDir ? { PATH: mergeDirIntoPath(basePath, binDir) } : {}),
        ...(profileDir
          ? {
              GEMINI_HOME: profileDir,
              AGY_ACP_FORCE_FILE_STORAGE: '1',
              SSH_CONNECTION: mergedSource.SSH_CONNECTION || '127.0.0.1 0 127.0.0.1 0',
            }
          : {}),
        AGY_CLI_DISABLE_AUTO_UPDATE: '1',
      });
    },
  },
  {
    driverKind: 'opencode-acp',
    id: 'opencode',
    name: 'OpenCode',
    vendor: 'OpenCode',
    async detect(instanceOpts = {}) {
      const profileDir = instanceOpts?.profileDir || null;
      const authStatus = profileDir
        ? (existsSync(path.join(profileDir, 'data', 'opencode', 'auth.json')) ? 'signed_in' : 'signed_out')
        : 'unknown';
      const xdgEnv = profileDir
        ? {
            XDG_CONFIG_HOME: path.join(profileDir, 'config'),
            XDG_DATA_HOME: path.join(profileDir, 'data'),
          }
        : {};
      const binary = await findBinaryInPath('opencode');
      if (!binary) {
        return {
          binary: null,
          command: null,
          args: [],
          environment: xdgEnv,
          authStatus,
          nativeAcp: false,
          canExecute: false,
          enabled: false,
          capabilities: { ...DEFAULT_CAPABILITIES },
        };
      }
      const authReady = !profileDir || authStatus === 'signed_in';
      return {
        binary,
        command: binary,
        args: ['acp'],
        environment: allowlistedEnv(process.env, xdgEnv),
        authStatus,
        nativeAcp: true,
        canExecute: authReady,
        enabled: true,
        capabilities: {
          ...DEFAULT_CAPABILITIES,
          sessions: true,
          cancel: true,
          approval: true,
        },
      };
    },
    buildLaunchEnv(profile) {
      const profileDir = profile.profileDir || null;
      const xdgEnv = profileDir
        ? {
            XDG_CONFIG_HOME: path.join(profileDir, 'config'),
            XDG_DATA_HOME: path.join(profileDir, 'data'),
          }
        : {};
      return allowlistedEnv(profile.environment ?? process.env, xdgEnv);
    },
  },
]);

export const CUSTOM_ACP_DRIVER = Object.freeze({
  driverKind: 'custom-acp',
  configSchema: customAcpConfigSchema,
  async resolveInstance(rawConfig) {
    const cfg = customAcpConfigSchema.parse(rawConfig);
    const resolvedBin = await findBinaryInPath(cfg.command);
    const executable = Boolean(resolvedBin);
    return {
      id: cfg.id,
      name: cfg.name,
      vendor: cfg.vendor,
      description: cfg.description,
      driverKind: 'custom-acp',
      kind: 'external',
      provider: cfg.vendor.toLowerCase(),
      harness: 'external',
      protocol: 'acp',
      binary: resolvedBin,
      command: resolvedBin || cfg.command,
      args: cfg.args,
      defaultMode: cfg.defaultMode,
      environment: allowlistedEnv(process.env),
      nativeAcp: executable,
      canExecute: executable && cfg.enabled,
      enabled: cfg.enabled,
      isCustom: true,
      capabilities: {
        ...DEFAULT_CAPABILITIES,
        sessions: executable,
        cancel: executable,
        approval: executable,
      },
    };
  },
  buildLaunchEnv(profile) {
    return allowlistedEnv(profile.environment ?? process.env);
  },
});

export function getDriverByKind(driverKind) {
  if (driverKind === 'custom-acp') return CUSTOM_ACP_DRIVER;
  return BUILT_IN_DRIVERS.find(d => d.driverKind === driverKind) ?? CUSTOM_ACP_DRIVER;
}
