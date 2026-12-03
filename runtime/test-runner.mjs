import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { allowlistedEnv, redactText } from './policy.mjs';

const execFileAsync = promisify(execFile);

const ALLOWED_RUNNERS = new Map([
  ['npm', new Set(['test', 'run'])],
  ['pnpm', new Set(['test', 'run'])],
  ['yarn', new Set(['test', 'run'])],
  ['node', new Set(['--test'])],
  ['pytest', null],
  ['go', new Set(['test'])],
  ['cargo', new Set(['test'])],
]);

const FORBIDDEN_METACHARS = /[;&|`$<>()\n\r]/;

export function parseSafeTestCommand(commandStr) {
  if (typeof commandStr !== 'string' || !commandStr.trim() || commandStr.length > 240) {
    throw new Error('INVALID_TEST_COMMAND');
  }
  if (FORBIDDEN_METACHARS.test(commandStr)) {
    const err = new Error('Test command contains disallowed shell metacharacters');
    err.code = 'UNSAFE_TEST_COMMAND';
    throw err;
  }
  const parts = commandStr.trim().split(/\s+/);
  const bin = parts[0];
  const args = parts.slice(1);
  if (!ALLOWED_RUNNERS.has(bin)) {
    const err = new Error(`Test runner "${bin}" is not in the allowlist (npm, pnpm, yarn, node, pytest, go, cargo)`);
    err.code = 'UNSAFE_TEST_COMMAND';
    throw err;
  }
  const allowedFirstArgs = ALLOWED_RUNNERS.get(bin);
  if (allowedFirstArgs && (!args[0] || !allowedFirstArgs.has(args[0]))) {
    const err = new Error(`Subcommand "${args[0] || ''}" is not allowed for runner "${bin}"`);
    err.code = 'UNSAFE_TEST_COMMAND';
    throw err;
  }
  if ((bin === 'npm' || bin === 'pnpm' || bin === 'yarn') && args[0] === 'run') {
    if (!args[1] || !/^test(:[\w-]+)?$/i.test(args[1])) {
      const err = new Error('Only test* scripts are permitted with run');
      err.code = 'UNSAFE_TEST_COMMAND';
      throw err;
    }
  }
  return { bin, args, display: [bin, ...args].join(' ') };
}

async function fileExists(p) {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

export async function autoDetectTestCommand(cwd) {
  const pkgPath = path.join(cwd, 'package.json');
  if (await fileExists(pkgPath)) {
    try {
      const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
      const testScript = pkg?.scripts?.test;
      if (typeof testScript === 'string' && testScript.trim() && !testScript.includes('no test specified')) {
        if (await fileExists(path.join(cwd, 'pnpm-lock.yaml'))) return 'pnpm test';
        if (await fileExists(path.join(cwd, 'yarn.lock'))) return 'yarn test';
        return 'npm test';
      }
    } catch {}
  }
  if (await fileExists(path.join(cwd, 'pytest.ini')) || await fileExists(path.join(cwd, 'pyproject.toml'))) {
    return 'pytest';
  }
  if (await fileExists(path.join(cwd, 'go.mod'))) return 'go test ./...';
  if (await fileExists(path.join(cwd, 'Cargo.toml'))) return 'cargo test';
  return null;
}

async function resolveGitMetaBestEffort(cwd) {
  let branch = null;
  let headCommit = null;
  try {
    const bRes = await execFileAsync('git', ['branch', '--show-current'], { cwd, timeout: 3000, shell: false });
    const trimmed = (bRes.stdout ?? '').trim();
    if (trimmed) branch = trimmed;
  } catch {}
  try {
    const hRes = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd, timeout: 3000, shell: false });
    const trimmed = (hRes.stdout ?? '').trim();
    if (trimmed) headCommit = trimmed;
  } catch {}
  return { branch, headCommit };
}

/**
 * Safely run project/worktree tests without shell interpolation,
 * capturing redacted output and optionally recording a `test_output` Artifact.
 */
export async function runWorkspaceTests({
  cwd,
  command = null,
  timeoutMs = 90000,
  store = null,
  runId = null,
  taskId = null,
  workspaceId = null,
  branch = null,
  headCommit = null,
}) {
  if (!cwd) throw new Error('TEST_CWD_REQUIRED');
  const resolvedCommand = command || await autoDetectTestCommand(cwd);
  if (!resolvedCommand) {
    return {
      ok: false,
      skipped: true,
      exitCode: null,
      durationMs: 0,
      command: null,
      output: '未检测到可执行的项目测试脚本（如 package.json scripts.test / pytest / go test / cargo test）。',
    };
  }

  const parsed = parseSafeTestCommand(resolvedCommand);
  const started = Date.now();
  let ok = false;
  let exitCode = 0;
  let stdout = '';
  let stderr = '';
  let artifact = null;
  const activeTest = (store && runId && typeof store.beginTestRun === 'function')
    ? store.beginTestRun({ runId, taskId, command: parsed.display, cwd })
    : null;

  try {
    try {
      const res = await execFileAsync(parsed.bin, parsed.args, {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        shell: false,
        env: allowlistedEnv(process.env, { CI: '1', FORCE_COLOR: '0' }),
      });
      ok = true;
      exitCode = 0;
      stdout = res.stdout ?? '';
      stderr = res.stderr ?? '';
    } catch (err) {
      ok = false;
      exitCode = typeof err?.code === 'number' ? err.code : 1;
      stdout = err?.stdout ?? '';
      stderr = err?.stderr ?? (err?.message || 'Test execution failed');
    }

    const durationMs = Date.now() - started;
    const combined = redactText([stdout.trim(), stderr.trim()].filter(Boolean).join('\n--- stderr ---\n')).slice(-24000);

    if (store && runId) {
      let resolvedWorkspaceId = workspaceId;
      let resolvedBranch = branch;
      let resolvedHeadCommit = headCommit;
      let matchedWs = null;
      try {
        const run = store.getRun(runId);
        const normCwd = path.resolve(cwd);
        matchedWs = [...(run.workspaces || [])].reverse().find(w => w.rootPath && path.resolve(w.rootPath) === normCwd) || null;
        if (matchedWs) {
          if (!resolvedWorkspaceId) resolvedWorkspaceId = matchedWs.id ?? null;
          if (!resolvedBranch) resolvedBranch = matchedWs.branch ?? null;
          if (!resolvedHeadCommit) resolvedHeadCommit = matchedWs.headCommit ?? null;
        }
      } catch {}

      if (!resolvedBranch || !resolvedHeadCommit) {
        const gitMeta = await resolveGitMetaBestEffort(cwd);
        if (!resolvedBranch) resolvedBranch = gitMeta.branch;
        if (!resolvedHeadCommit) resolvedHeadCommit = gitMeta.headCommit;
      }

      const targetTaskId = taskId || matchedWs?.taskId || store.tasks(runId)[0]?.taskId || null;
      if (targetTaskId) {
        artifact = store.recordArtifact({
          runId,
          taskId: targetTaskId,
          kind: 'test_output',
          uri: cwd,
          content: combined || (ok ? 'Tests passed (no output)' : 'Tests failed (no output)'),
          metadata: {
            command: parsed.display,
            ok,
            exitCode,
            durationMs,
            workspaceId: resolvedWorkspaceId ?? null,
            branch: resolvedBranch ?? null,
            headCommit: resolvedHeadCommit ?? null,
          },
        });
      }
    }

    return {
      ok,
      skipped: false,
      exitCode,
      durationMs,
      command: parsed.display,
      output: combined,
      artifact,
    };
  } finally {
    if (activeTest && typeof store?.endTestRun === 'function') {
      store.endTestRun(runId, activeTest.id, {
        ok,
        exitCode,
        artifactId: artifact?.id ?? null,
        command: parsed.display,
      });
    }
  }
}
