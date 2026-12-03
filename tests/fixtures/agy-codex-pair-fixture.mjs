// Deterministic offline ACP v1 fixture simulating Antigravity (executor) and Codex (independent verifier).
import { createInterface } from 'node:readline';
import { execFileSync } from 'node:child_process';
import { writeFileSync, readFileSync, existsSync, appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const args = new Map();
for (const arg of process.argv.slice(2)) {
  const [k, ...rest] = arg.split('=');
  args.set(k, rest.length ? rest.join('=') : '1');
}

const role = args.get('--role') || 'executor';
const logFile = args.get('--log-file') || '';
const scenario = args.get('--scenario') || 'two-round';
const stateFile = args.get('--state-file') || '';

const lines = createInterface({ input: process.stdin });
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const sessionId = `${role}-session-${randomUUID().slice(0, 8)}`;

function gitHead(cwd) {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd, stdio: 'pipe' }).toString().trim();
  } catch {
    return null;
  }
}

function logEvent(entry) {
  if (!logFile) return;
  mkdirSync(path.dirname(logFile), { recursive: true });
  appendFileSync(logFile, JSON.stringify(entry) + '\n', 'utf8');
}

function nextStateCounter(key) {
  if (!stateFile) return 1;
  mkdirSync(path.dirname(stateFile), { recursive: true });
  let obj = {};
  if (existsSync(stateFile)) {
    try { obj = JSON.parse(readFileSync(stateFile, 'utf8')); } catch {}
  }
  const next = Number(obj[key] || 0) + 1;
  obj[key] = next;
  writeFileSync(stateFile, JSON.stringify(obj, null, 2), 'utf8');
  return next;
}

lines.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { method, id, params } = msg;

  if (method === 'initialize') {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: `${role}-fixture`, version: '1.0.0' },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }

  if (method === 'session/new') {
    send({
      id,
      result: {
        sessionId,
        modes: {
          currentModeId: role === 'executor' ? 'default' : 'read-only',
          availableModes: [
            { id: 'default', name: 'Default' },
            { id: 'auto', name: 'Auto' },
            { id: 'read-only', name: 'Read-only' },
            { id: 'workspace-write', name: 'Workspace Write' },
          ],
        },
      },
    });
    return;
  }

  if (method === 'session/set_mode' || method === 'session/set_config_option') {
    logEvent({ type: method, role, params });
    send({ id, result: {} });
    return;
  }

  if (method === 'session/cancel') {
    send({ id, result: {} });
    return;
  }

  if (method === 'session/prompt') {
    const promptText = String(params?.prompt?.[0]?.text ?? '');
    const cwd = process.cwd();
    const headCommit = gitHead(cwd);
    const callCount = nextStateCounter(`${role}:calls`);
    logEvent({
      type: 'prompt',
      role,
      callCount,
      cwd,
      headCommit,
      promptPreview: promptText.slice(0, 3000),
      hasPriorFailurePriority: promptText.includes('优先在当前独立检出的工作区重跑上一轮失败用例'),
      hasFeedback: promptText.includes('上一轮') || promptText.includes('Codex 独立验收反馈'),
    });

    let replyText = '';

    if (role === 'executor') {
      const isRound2 = promptText.includes('上一轮（第 1 轮）Codex 独立验收反馈') || promptText.includes('需要修改') || callCount > 1;
      if (!isRound2) {
        // Round 1: happy-path passes existing npm test, but boundary requirement (negative price throws RangeError & percent > 50 rejected) is missing!
        writeFileSync(path.join(cwd, 'discount.mjs'), [
          'export function calcPayable(price, percent) {',
          '  return Math.round(price * (100 - percent)) / 100;',
          '}',
          '',
        ].join('\n'), 'utf8');
        replyText = '第 1 轮实现已完成 calcPayable 并通过现有 npm test。';
      } else {
        // Round 2: fixes boundary requirements based on Codex feedback + updates test.mjs
        writeFileSync(path.join(cwd, 'discount.mjs'), [
          'export function calcPayable(price, percent) {',
          '  if (typeof price !== "number" || !Number.isFinite(price) || price < 0) {',
          '    throw new RangeError("INVALID_PRICE");',
          '  }',
          '  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 50) {',
          '    throw new RangeError("INVALID_DISCOUNT_PERCENT");',
          '  }',
          '  return Math.round(price * (100 - percent)) / 100;',
          '}',
          '',
        ].join('\n'), 'utf8');
        writeFileSync(path.join(cwd, 'test.mjs'), [
          "import assert from 'node:assert/strict';",
          "import { calcPayable } from './discount.mjs';",
          'assert.equal(calcPayable(100, 10), 90);',
          'assert.throws(() => calcPayable(-10, 10), RangeError);',
          'assert.throws(() => calcPayable(100, 80), RangeError);',
          "console.log('DISCOUNT_TESTS_PASS_R2');",
        ].join('\n'), 'utf8');
        replyText = '第 2 轮已修复负数价格与超限折扣率（>50%）边界校验并补充单元测试。';
      }
    } else {
      // Verifier role (Codex): NEVER mutates product code; runs real commands inside detached verification worktree
      writeFileSync(path.join(cwd, 'codex-scratch-note.tmp'), `verified at ${headCommit}\n`, 'utf8');

      if (scenario === 'blocked-always' || (scenario === 'blocked-once' && callCount === 1)) {
        replyText = [
          '无法完成沙箱环境网络/依赖初始化。',
          '```json',
          JSON.stringify({
            verdict: 'blocked',
            summary: '独立验收环境初始化受阻，依赖检查命令无法执行',
            feedback: '',
            blockingReason: 'CODEX_ENV_BLOCKED: 需要人工解锁只读依赖缓存目录',
            executedChecks: [],
            failingCases: [],
            reproEvidence: 'permission denied initializing test cache',
          }, null, 2),
          '```',
        ].join('\n');
      } else if (scenario === 'malformed') {
        replyText = 'Codex aborted without emitting JSON structure.';
      } else {
        let npmOk = false;
        let npmOut = '';
        try {
          npmOut = execFileSync('npm', ['test'], { cwd, stdio: 'pipe', encoding: 'utf8' });
          npmOk = true;
        } catch (err) {
          npmOk = false;
          npmOut = (err.stdout || '') + '\n' + (err.stderr || err.message);
        }

        let boundaryOk = false;
        let boundaryOut = '';
        const boundaryCmd = 'node -e "import(\'./discount.mjs\').then(m => { let threw = false; try { m.calcPayable(-10, 10); } catch { threw = true; } if (!threw) throw new Error(\'negative price did not throw\'); let capThrew = false; try { m.calcPayable(100, 80); } catch { capThrew = true; } if (!capThrew) throw new Error(\'percent > 50 did not throw\'); console.log(\'BOUNDARY_OK\'); })"';
        try {
          boundaryOut = execFileSync(
            process.execPath,
            [
              '-e',
              `import('./discount.mjs').then(m => {
                let threw = false;
                try { m.calcPayable(-10, 10); } catch { threw = true; }
                if (!threw) throw new Error('negative price did not throw');
                let capThrew = false;
                try { m.calcPayable(100, 80); } catch { capThrew = true; }
                if (!capThrew) throw new Error('percent > 50 did not throw');
                console.log('BOUNDARY_OK');
              })`,
            ],
            { cwd, stdio: 'pipe', encoding: 'utf8' },
          );
          boundaryOk = true;
        } catch (err) {
          boundaryOk = false;
          boundaryOut = (err.stdout || '') + '\n' + (err.stderr || err.message);
        }

        if (scenario === 'failed-check-lies-passed' && !boundaryOk) {
          replyText = [
            '```json',
            JSON.stringify({
              verdict: 'passed',
              summary: 'Wrongly claims passed',
              executedChecks: [{ name: 'boundary_check', command: boundaryCmd, ok: false, exitCode: 1, summary: 'FAILED' }],
              failingCases: [{ name: 'negative_price', expected: 'RangeError', actual: 'returned -9' }],
            }),
            '```',
          ].join('\n');
        } else if (!npmOk || !boundaryOk) {
          replyText = [
            `已在独立工作区 (${cwd}) 检出提交 ${headCommit} 执行验证，发现边界缺陷。`,
            '```json',
            JSON.stringify({
              verdict: 'changes_requested',
              summary: 'happy-path npm test 通过，但负数价格与折扣上限边界未校验',
              feedback: '1) price < 0 时必须抛出 RangeError("INVALID_PRICE")；2) percent > 50 时必须拒绝并抛出 RangeError。',
              blockingReason: '',
              executedChecks: [
                { name: '项目已有测试 (npm test)', command: 'npm test', ok: npmOk, exitCode: npmOk ? 0 : 1, summary: npmOut.trim().slice(0, 300), isPriorFailureRerun: false },
                { name: '边界校验复现检查', command: boundaryCmd, ok: boundaryOk, exitCode: boundaryOk ? 0 : 1, summary: boundaryOut.trim().slice(0, 400), isPriorFailureRerun: false },
              ],
              failingCases: [
                {
                  name: '负数价格与超过50%折扣边界校验',
                  command: boundaryCmd,
                  expected: 'calcPayable(-10, 10) 与 calcPayable(100, 80) 均应抛出 RangeError',
                  actual: '未抛出异常而是直接返回负值/超额折扣值',
                  reproSteps: `在提交 ${headCommit} 下执行边界校验失败：${boundaryOut.trim().slice(0, 300)}`,
                },
              ],
              reproEvidence: boundaryOut.trim().slice(0, 1000),
            }, null, 2),
            '```',
          ].join('\n');
        } else {
          const isRerun = promptText.includes('优先在当前独立检出的工作区重跑上一轮失败用例');
          replyText = [
            `已在独立工作区 (${cwd}) 检出最新提交 ${headCommit}，复验上一轮失败用例及全量测试均通过。`,
            '```json',
            JSON.stringify({
              verdict: 'passed',
              summary: '上一轮失败的边界校验已全部修复，全量测试通过',
              feedback: '负数价格与折扣率上限均已拦截并附完整单元测试，独立验收通过。',
              blockingReason: '',
              executedChecks: [
                { name: '边界校验复现检查', command: boundaryCmd, ok: true, exitCode: 0, summary: boundaryOut.trim().slice(0, 300), isPriorFailureRerun: isRerun },
                { name: '项目全量测试 (npm test)', command: 'npm test', ok: true, exitCode: 0, summary: npmOut.trim().slice(0, 300), isPriorFailureRerun: false },
              ],
              failingCases: [],
              reproEvidence: `${boundaryOut.trim()}\n${npmOut.trim()}`.slice(0, 1000),
            }, null, 2),
            '```',
          ].join('\n');
        }
      }
    }

    send({
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: replyText } },
      },
    });
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
