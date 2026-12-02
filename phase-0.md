# Phase 0 验证记录与 ADR 决策

2026-12-01 在 macOS 15.1 arm64、Node.js 22.22.0 / Electron 39.8.10（内置 Node 22.22.1 + SQLite）上验证。

## 1. Gate 验收矩阵（G0–G6）

| Gate | 结论 | 实测依据 |
| --- | --- | --- |
| **G0 UI 基线** (`mastra-code-ui`) | **不直接 Fork（ADR-002 修订）** | 上游提交 `c254853f6c6e52f78b22ca056e733a07e113ebf8` 锁定 `@mastra/core@1.9.0` + `mastracode@0.5.1`（旧版 `Harness` API）并带有本地 OAuth patch；而 `@mastra/acp@0.4.5` 要求 `@mastra/core >=1.34 <2`，无法共存；且上游桌面默认 `sandbox: false`、YOLO 权限与自建订阅 OAuth。按技术设计 §3.3 / §15 策略：**保留 Mastra 核心选型，采用薄且安全的自建 Electron 桌面壳（`sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`）**。 |
| **G1 Harness** | **通过** | 使用 `@mastra/core@1.86.0` 的 `AgentController` + `Agent` + 12 个 Mastra 编排 Tools（§7.2），通过 `runtime/controller-check.mjs` 与 `tests/orchestration.test.mjs` 验证 `list_agents → create_plan` 及完整工具契约。真实官方 API 调用使用 OpenAI / Anthropic 官方接口与 macOS Keychain 密钥。 |
| **G2 ACP** | **通过（契约 + 本机握手）** | 使用 `@mastra/acp@0.4.5` `AcpAgent` 与 `@agentclientprotocol/codex-acp@2.12.1`；本机 Codex 与 Gemini CLI 完成 ACP v1 握手；离线多厂商 ACP 契约测试验证独立 Session、流式事件、协同取消（`CANCELLED`）与未确认强杀（`INTERRUPTED`）。Claude Code 本机未安装，已保持禁用且有明确能力矩阵。 |
| **G3 编排** | **通过** | 已验证 `Planner → 两个并行 Executor（墙钟时间真实重叠）→ Worktree 集成 → 独立 Reviewer（获取真实产物与 Diff）→ 有界 Repair（受 `maxRepairRounds` 限制）→ 人工审批合并`。 |
| **G4 持久化** | **通过** | SQLite 独立业务表（`sa_roles`, `sa_runs`, `sa_tasks`, `sa_task_dependencies`, `sa_attempts`, `sa_events`, `sa_artifacts`, `sa_approvals`, `sa_workspaces`, `sa_usage`）；验证状态机校验、幂等派发、重启将未确认运行态标记为 `INTERRUPTED` 不盲目重放、`events:replay` 增量无重复回放。 |
| **G5 安全** | **通过** | 验证 Electron 沙箱与 IPC sender 校验、ContextPackage/事件/日志脱敏（API Key / Bearer Token）、realpath 符号链接越界拦截、并发上限（3）、委派深度上限（1）、`actionDigest` 审批绑定与过期校验、Git 未提交改动保护且永不自动 `git push`。 |
| **G6 维护与许可证** | **通过** | 核查全部运行依赖：`@mastra/core@1.86.0`、`@mastra/acp@0.4.5`、`@mastra/schema-compat@1.4.1`、`@agentclientprotocol/codex-acp@2.12.1`、`@agentclientprotocol/sdk@2.12.0` 均为 **Apache-2.0**，无 `ee/` 企业许可目录，无需长期 Fork Harness 源码。 |

## 2. T01–T15 验收追踪

| 编号 | 状态 | 验证方式 |
| --- | --- | --- |
| T01 | ✅ 已验（契约） | `tests/orchestration.test.mjs` 双厂商 ACP 独立 Session 与流式输出 |
| T02 | ✅ 已验 | `tests/orchestration.test.mjs` `@职位` 锁定映射、不可用拒绝不静默替换、改名不影响历史任务 |
| T03 | ✅ 已验 | `tests/orchestration.test.mjs` Planner 先行 + 双 Executor 真实时间重叠 |
| T04 | ✅ 已验 | `tests/orchestration.test.mjs` & `tests/task-store.test.mjs` 幂等 `idempotencyKey` + 环依赖拦截 |
| T05 | ✅ 已验 | `tests/orchestration.test.mjs` 独立 Reviewer 审查真实产物 + 失败触发有界修复 + 达上限停止 |
| T06 | ✅ 已验 | `tests/orchestration.test.mjs` 独立 ACP Session + 隔离 `ContextPackage` |
| T07 | ✅ 已验 | `tests/workspace.test.mjs` 独立 Git Worktree + 未提交改动保护 + 冲突检测 + 审批合并（不推送） |
| T08 | ✅ 已验 | `tests/orchestration.test.mjs` 根 Run 取消传播 + 确认取消 `CANCELLED` / 强杀 `INTERRUPTED` |
| T09 | ✅ 已验 | `tests/orchestration.test.mjs` `events:replay` 增量游标回放无重复无丢失 |
| T10 | ✅ 已验 | `tests/task-store.test.mjs` 重启恢复将不确定尝试标为 `INTERRUPTED` 不重放 |
| T11 | ✅ 已验 | `tests/orchestration.test.mjs` & `tests/workspace.test.mjs` 拒绝审批、并发/深度上限、符号链接越界拦截 |
| T12 | ✅ 已验 | `tests/orchestration.test.mjs` 用量不可得时返回 `null`（UI 显示「未知」），无伪造进度条 |
| T13 | ✅ 已验 | `tests/orchestration.test.mjs` 密钥脱敏 + Electron `sandbox: true` / `contextIsolation: true` / 最小 preload |
| T14 | ✅ 已验 | `tests/orchestration.test.mjs` & `npm run audit:licenses`（170 个运行依赖全部通过审计，无 `ee/` 目录，生成 `THIRD_PARTY_NOTICES.md`） |
| T15 | ✅ 已验 | `tests/production-hardening.test.mjs` 实测旧版 v1 SQLite 向前兼容升级无数据丢失；`npm run package:mac` 构建 `dist/mac-arm64/Super Agent.app` 与 `dist/Super Agent-0.1.0-arm64.dmg`（186.0 MB）；`scripts/smoke-packaged-app.mjs` 实测打包版 `.app` 启动、沙箱隔离、文件树、脱敏日志与真实 `codex-acp` ACP v1 握手全部通过；`tests/electron-e2e.test.mjs` 实测真实 Electron 桌面全链路交互零异常 |
