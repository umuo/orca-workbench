// Offline local ACP v1 fixture that performs REAL filesystem/Git edits and REAL diff/file inspection
// (never cheats by matching task names like "repair-").
import { createInterface } from 'node:readline';
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const args = new Map();
for (const arg of process.argv.slice(2)) {
  const eqIdx = arg.indexOf('=');
  if (eqIdx === -1) args.set(arg, '1');
  else args.set(arg.slice(0, eqIdx), arg.slice(eqIdx + 1));
}

const role = args.get('--role') || 'worker'; // 'worker' | 'reviewer'
const vendor = args.get('--vendor') || `git-diff-${role}`;
const traceFile = args.get('--trace-file') || '';

const lines = createInterface({ input: process.stdin });
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const sessionId = `${vendor}-sess-${randomUUID().slice(0, 8)}`;

function recordTrace(entry) {
  if (!traceFile) return;
  try {
    mkdirSync(path.dirname(traceFile), { recursive: true });
    appendFileSync(traceFile, JSON.stringify({ ts: Date.now(), role, cwd: process.cwd(), ...entry }) + '\n', 'utf8');
  } catch {}
}

function emitText(sid, text) {
  send({
    method: 'session/update',
    params: {
      sessionId: sid,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    },
  });
}

function handleWorkerPrompt(rawPrompt) {
  const targetRel = 'src/validator.js';
  const targetAbs = path.join(process.cwd(), targetRel);
  const existed = existsSync(targetAbs);
  const prevContent = existed ? readFileSync(targetAbs, 'utf8') : '';

  mkdirSync(path.dirname(targetAbs), { recursive: true });

  if (!existed) {
    // Round 1: intentionally write an incomplete implementation missing <= 65535 & integer check.
    const buggy = [
      '// Initial port validator implementation',
      'export const MODULE_TAG = "v1-initial";',
      'export function validatePort(port) {',
      '  return typeof port === "number" && port > 0;',
      '}',
      '',
    ].join('\n');
    writeFileSync(targetAbs, buggy, 'utf8');
    recordTrace({ phase: 'initial_write', existed: false, file: targetRel });
    return `已在工作区写入 ${targetRel}（初始实现 validatePort）。`;
  }

  // Rework round: verify we genuinely inherited the prior commit's file (`MODULE_TAG = "v1-initial"`),
  // then fix the real defect pointed out in the review feedback.
  const inheritedPriorCommit = prevContent.includes('v1-initial');
  const feedbackMentionsRange = /65535|Number\.isInteger|上界|整数/.test(rawPrompt);
  if (inheritedPriorCommit && feedbackMentionsRange) {
    const fixed = [
      '// Fixed port validator implementation (preserving v1-initial export)',
      'export const MODULE_TAG = "v1-initial";',
      'export function validatePort(port) {',
      '  return Number.isInteger(port) && port >= 1 && port <= 65535;',
      '}',
      '',
    ].join('\n');
    writeFileSync(targetAbs, fixed, 'utf8');
    recordTrace({ phase: 'rework_fix', inheritedPriorCommit, feedbackMentionsRange, file: targetRel });
    return `已基于前次提交修复 ${targetRel}：补充 Number.isInteger 与 1..65535 端口上界校验。`;
  }

  recordTrace({ phase: 'rework_unexpected', inheritedPriorCommit, feedbackMentionsRange });
  return `工作区检查异常：inheritedPriorCommit=${inheritedPriorCommit}, feedbackMentionsRange=${feedbackMentionsRange}`;
}

function extractDiffSections(rawPrompt) {
  let ctx = null;
  try {
    ctx = JSON.parse(rawPrompt);
  } catch {}

  const artifactRefs = Array.isArray(ctx?.artifactRefs) ? ctx.artifactRefs : [];
  let diffText = '';
  let worktreeFileContent = '';

  for (const art of artifactRefs) {
    if (typeof art?.content === 'string' && art.content.trim()) {
      diffText += `\n${art.content}`;
    }
    if (!worktreeFileContent && typeof art?.uri === 'string' && art.uri.trim()) {
      const p = path.join(art.uri, 'src/validator.js');
      if (existsSync(p)) {
        try {
          worktreeFileContent = readFileSync(p, 'utf8');
        } catch {}
      }
    }
  }

  const addedLines = diffText
    .split(/\r?\n/)
    .filter(line => line.startsWith('+') && !line.startsWith('+++'));
  return { addedText: addedLines.join('\n'), worktreeFileContent };
}

function handleReviewerPrompt(rawPrompt) {
  // Purely inspect real diff / real file content — NEVER look at task names like "repair-".
  const { addedText, worktreeFileContent } = extractDiffSections(rawPrompt);
  const inspected = worktreeFileContent || addedText;
  const hasModuleTag = inspected.includes('v1-initial');
  const hasValidatePort = inspected.includes('validatePort');
  const hasUpperBound = /<=\s*65535/.test(inspected);
  const hasIntegerCheck = /Number\.isInteger/.test(inspected);

  recordTrace({
    phase: 'review_inspect',
    hasReviewFormatInstruction: rawPrompt.includes('独立只读审查结论格式'),
    hasWorktreeFile: Boolean(worktreeFileContent),
    hasAddedDiff: Boolean(addedText),
    hasModuleTag,
    hasValidatePort,
    hasUpperBound,
    hasIntegerCheck,
  });

  if (!hasValidatePort) {
    return 'REVIEW_FAILED: 未在真实 Diff 或工作区产物中找到 src/validator.js 的 validatePort 实现，需补充实现后复审。';
  }
  if (!hasUpperBound || !hasIntegerCheck) {
    return 'REVIEW_FAILED: 检查 src/validator.js 实际代码发现缺少 Number.isInteger 整数校验与 <= 65535 端口上界校验，请修复后重新审查。';
  }
  if (!hasModuleTag) {
    return 'REVIEW_FAILED: 返工产物丢失了前次提交的 MODULE_TAG="v1-initial" 导出，请保留原有导出后复审。';
  }
  return 'REVIEW_PASSED: 已核对 src/validator.js 真实产物与 Diff，确认继承了前次导出并补齐 Number.isInteger 与 1..65535 上界校验，无需修改。';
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
        agentInfo: { name: vendor, version: '1.0.0' },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }
  if (method === 'session/new') {
    send({ id, result: { sessionId } });
    return;
  }
  if (method === 'session/set_mode' || method === 'session/set_config_option' || method === 'session/cancel') {
    send({ id, result: {} });
    return;
  }
  if (method === 'session/prompt') {
    const rawPrompt = String(params?.prompt?.[0]?.text ?? '');
    const sid = params?.sessionId || sessionId;
    const out = role === 'reviewer' ? handleReviewerPrompt(rawPrompt) : handleWorkerPrompt(rawPrompt);
    emitText(sid, out);
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
