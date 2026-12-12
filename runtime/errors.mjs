import { redactText } from './policy.mjs';

/**
 * Classifies internal/network/provider/policy errors into concise, actionable Chinese
 * user-facing messages while stripping Electron IPC prefixes and redacting any secrets.
 */
export function formatUserError(error) {
  const code = error?.code || '';
  const raw = redactText(String(error?.message || error || '未知错误'))
    .replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '')
    .trim();

  if (code === 'MENTION_AGENT_UNAVAILABLE' || raw.includes('禁止静默替换')) return raw;
  if (raw.includes('SUPERVISOR_MODEL_REQUIRED')) return '请先在「⚙ 设置 → 模型与提供方」选择或填写主 Agent 模型 ID。';
  if (raw.includes('SUPERVISOR_KEY_REQUIRED')) return '请先在「⚙ 设置 → 模型与提供方」录入当前提供方的 API Key。';
  if (raw.includes('KEY_ENTRY_CANCELLED')) return '已取消 API Key 录入。';
  if (raw.includes('KEYCHAIN_UNAVAILABLE')) return '当前系统钥匙串不可用，请检查 macOS 钥匙串访问权限。';
  if (raw.includes('INSECURE_BASE_URL')) return 'Base URL 仅允许 https://，或本机环回 http://localhost / http://127.0.0.1。';
  if (raw.includes('INVALID_BASE_URL')) return 'Base URL 格式无效，请填写完整地址（例如 https://api.example.com/v1）。';
  if (code === 'CONCURRENCY_LIMIT' || raw.includes('Concurrency limit')) return '已达到并发子任务上限，请等待现有任务完成或在「⚙ 设置 → 编排与策略」调高并发数。';
  if (code === 'DELEGATION_DEPTH_EXCEEDED') return '超出最大委派深度限制。';
  if (code === 'BUDGET_TASKS_EXCEEDED') return '超出单次 Run 允许的最大任务数上限。';
  if (code === 'REPAIR_LIMIT_REACHED') return '已达到最大自动修复轮次上限，请人工介入核查。';
  if (code === 'DIRTY_WORKTREE_PROTECTED') return `主工作区存在未提交改动，已自动保护并阻断合并：${raw}`;
  if (code === 'MERGE_CONFLICT_UNRESOLVED') return `集成分支存在未解决的合并冲突，请先在右侧「文件变更」核查冲突文件。`;
  if (code === 'APPROVAL_DIGEST_MISMATCH') return '操作参数已变更，原审批摘要失效，请重新发起审批。';
  if (code === 'APPROVAL_EXPIRED') return '审批单已过期，请重新发起审批。';
  if (code === 'PATH_OUT_OF_BOUNDS') return '拦截到越权路径访问（路径超出当前工作空间边界）。';
  if (code === 'UNSAFE_TEST_COMMAND') return `拦截到不安全的测试命令：${raw}`;
  if (code === 'EXECUTOR_UNAVAILABLE') return `所选执行 Agent 当前不可用，请检查「⚙ 设置 → 本地 Agent」。`;
  if (code === 'PLUGIN_NOT_FOUND') return raw || '未找到指定插件。';
  if (code === 'PLUGIN_DISABLED') return raw || '该插件当前处于禁用状态，请先在「⚙ 设置 → 插件」启用。';
  if (code === 'PLUGIN_INCOMPATIBLE') return raw || '插件版本与当前宿主不兼容，无法启用。';
  if (code === 'PLUGIN_DUPLICATE') return raw || '存在重复插件 ID，该副本已被忽略。';
  if (code === 'PLUGIN_COMMAND_NOT_FOUND') return raw || '插件未注册该命令或入口未授权。';
  if (code === 'PLUGIN_CAPABILITY_DENIED') return raw || '插件未申请执行该操作所需的权限能力。';
  if (code === 'PLUGIN_TIMEOUT') return raw;
  if (code === 'PLUGIN_CRASHED') return raw;
  if (code === 'PLUGIN_INVALID_RESULT') return raw || '插件返回的结果格式无效。';
  if (code === 'ACP_SUPERVISOR_UNAVAILABLE') return raw;
  if (code === 'ACP_SUPERVISOR_INVALID_RESPONSE') return raw;
  if ([
    'ORCHESTRATION_GOAL_REQUIRED',
    'ORCHESTRATION_NO_EXECUTORS',
    'ORCHESTRATION_PLAN_REQUIRED',
    'ORCHESTRATION_PLAN_INVALID',
    'PLAN_MODE_WRITE_FORBIDDEN',
    'TASK_QUESTION_EMPTY_ANSWER',
    'TASK_QUESTION_ANSWER_TOO_LONG',
    'TASK_QUESTION_NOT_FOUND',
    'TASK_QUESTION_NOT_ORCHESTRATION',
    'TASK_QUESTION_CONVERSATION_MISMATCH',
    'TASK_QUESTION_ASSOCIATION_MISMATCH',
    'TASK_QUESTION_ALREADY_ANSWERED',
    'TASK_QUESTION_EXPIRED',
    'TASK_QUESTION_DELIVERY_FAILED',
  ].includes(code)) {
    return raw;
  }
  if (code === 'INVALID_ROLE_ID') return '职位 ID 需以小写字母开头，仅含小写字母/数字/-/_，最长 40 位。';
  if (code === 'INVALID_ROLE_NAME') return '职位名称不能为空，且不能包含空格或 @。';
  if (code === 'INVALID_PROFILE_ID') return '请为职位选择绑定的执行 Agent。';
  if (code === 'INVALID_ROLE_CONFIG') return '职位配置格式无效。';
  if (code === 'ROLE_ID_TAKEN') return '该职位 ID 已存在，请换一个。';
  if (code === 'ROLE_NAME_TAKEN') return '已有同名职位，职位名称用于 @ 指派，需保持唯一。';
  if (code === 'ROLE_NOT_FOUND') return '职位不存在或已删除。';
  if (code === 'ROLE_NOT_BUILTIN') return '仅内置职位支持恢复默认。';
  if (raw.includes('ACP_AUTH_UNAVAILABLE')) return '所选本地 ACP CLI 账号未授权或额度不可用，请检查对应官方 CLI 登录态。';
  if (code === 'ACP_EXTERNAL_VOLUME_TIMEOUT' || raw.includes('ACP_EXTERNAL_VOLUME_TIMEOUT')) {
    return '启动位于外置磁盘（/Volumes/*）的本地 ACP CLI 超时：请在 macOS 系统弹窗中点击「允许」，或前往「系统设置 → 隐私与安全性 → 文件与文件夹 → Orca」开启「外置宗卷」权限后重试。';
  }

  if (/\b401\b|unauthorized|invalid.*api.?key|authentication/i.test(raw)) {
    return '模型 API 鉴权失败（401），请检查 API Key 是否正确或已过期。';
  }
  if (/\b402\b|insufficient.?balance|quota|billing/i.test(raw)) {
    return '模型账户余额不足或额度已用尽（402/Quota），请检查厂商控制台。';
  }
  if (/\b429\b|rate.?limit|too many requests/i.test(raw)) {
    return '触发模型接口限流（429），请稍后重试。';
  }
  if (/AbortError|timed?\s*out/i.test(raw)) {
    return '请求超时，请检查网络连接或在「⚙ 设置」中适当调大超时时间。';
  }
  if (/ENOTFOUND|ECONNREFUSED|fetch failed|network/i.test(raw)) {
    return '无法连接到模型端点，请检查网络、代理或 Base URL 配置。';
  }

  return raw.slice(0, 320);
}
