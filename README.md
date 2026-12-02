# Super Agent 桌面工作台

依据 [技术设计文档](super-agent-technical-design.md) 实现的本地优先多 Agent 桌面协作工作台（macOS / Node.js 22.13+ / Electron 39）。

核心架构：**Mastra `AgentController` + `@mastra/acp` (`AcpAgent`) + T3 Code 风格 ACP Driver/Registry + 薄确定性业务编排层 + 安全 Electron 三栏桌面壳**。

## 快速启动

```sh
npm ci
npm ci --prefix runtime
npm start
```

## 核心能力

- **私人 AI 管家型主 Agent（双驱动模式：本地 ACP Agent 免 Key / Mastra `AgentController` 官方 API）**：
  - **自然对话 + 按需管团队**：主 Agent 默认像私人 AI 管家一样随时响应沟通、咨询与方案讨论，绝不强行拆解规划，且自身永不直接改写项目文件；遇到工程落地、`/goal` 或 `@` 指派时，再自动调动手下执行 Agent 并行干活与监督验收。
  - **两级联动模型选择器 + ACP 原生能力接入**：底部聊天框采用「先选 ACP / 已配置厂商 → 再联动显示对应模型列表」的紧凑选择器（未配置三方厂商不显示），自动联动显示 ACP 原生参数旋钮（如 `思考深度 reasoning_effort`、`加速 fast-mode`、`协作模式`）、ACP 原生 `/` 斜杠命令，以及本地 `.agents/skills` / `.codex/skills` / `.claude/skills` 技能与 `/goal` 持续自治目标模式。
  - **本地 ACP Agent 模式（免 API Key）**：直接复用本机已登录的 `Antigravity`（`agy acp`）、`Codex`、`Claude Code`、`OpenCode` 或自定义本地 ACP CLI 驱动主协调器，无需配置任何 API Key；官方 API 模式支持 OpenAI、Anthropic、DeepSeek 及自定义 OpenAI Compatible API（密钥按厂商经 macOS Keychain `safeStorage` 加密保存）。
- **T3 Code 风格 ACP 接入与双向权限桥接**：内置 `Codex`、`Claude Code`、`Antigravity`（`agy acp`）、`OpenCode` Driver 以及可持久化的自定义本地 `custom-acp` 注册表；每个子任务在独立子进程与独立 ACP Session 中运行，支持将外部 Agent 的 `session/request_permission` 实时桥接为桌面统一审批卡片。
  - **macOS Finder / Dock 冷启动自动发现**：针对从 Finder / Dock / Spotlight 启动时 `launchd` 默认 `PATH` 与环境变量极简的场景，应用启动时会自动补全用户登录 Shell 的 `PATH`，扫描常用本地目录及已挂载外置卷（如 `/Volumes/*/envs/antigravity-cli/bin`、`/Volumes/*/antigravity-cli/bin`、`/Volumes/*/.antigravity/bin` 等）以自动发现 `agy` 等 CLI，并在代理环境变量未设置时自动继承 macOS 系统偏好设置中的网络代理（`scutil --proxy`）；亦支持通过环境变量 `SUPER_AGENT_AGY_PATH` / `AGY_PATH` 显式指定可执行路径。若外置卷（`/Volumes/*`）上的 CLI 或仓库首次从 Finder 启动触发 macOS「外置宗卷」权限保护，请在系统弹窗点击「允许」或在「系统设置 → 隐私与安全性 → 文件与文件夹 → Super Agent」中开启「外置宗卷」权限。
- **职位配置与 `@` 显式委派**：内置 `@架构师`、`@后端工程师`、`@前端工程师`、`@审查官`，输入框支持 `@` 自动补全与结构化 mention 绑定；指定的职位/Agent 不可用时显式阻断，绝不静默替换。
- **精细打磨的三栏可折叠工作台**：
  - 左侧栏（支持 `⌘B` 或顶栏按钮一键折叠/展开）：对话线程（支持重命名、删除、搜索与缩进子 Agent 状态）、最近工作空间快速切换、`⚙ 设置 (⌘,)`。
  - 中间主区域：多轮对话支持纯 DOM 零 `innerHTML` 安全 Markdown 渲染、**用户消息原位编辑重发 (`✎ 编辑`) 与历史回滚 (`↶ 回滚`)、AI 回复一键分叉新对话 (`⑂ 分叉`)**；纯对话时隐藏执行面板，有委派任务时展示并发 Agent 双视图（`列表 + 详情` / `并行多窗`）与底部固定 Composer。
  - 右侧检查器（默认隐藏，按需通过顶栏按钮或 `⌘\` 展开）：`文件变更`（真实 Git 变更 + 彩色 Unified Diff + Worktree 一键清理）、`文件`（只读工作区文件树与脱敏代码查看器）、`团队`、`事件`（增量 Replay 与用量）。
- **企业级安全、持久化与可观测性**：
  - Electron `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`、原生 macOS 菜单与窗口位置记忆、严格 IPC `senderFrame` 校验、退出优雅清理全部 ACP 子进程组。
  - SQLite（WAL + `busy_timeout`）独立业务表，支持向前兼容的库表升级迁移、崩溃安全恢复（标记 `INTERRUPTED` 不盲目重放）、自动脱敏轮转 JSONL 日志与无 `innerHTML` 渲染。
  - 隔离 Git Worktree、未提交修改保护、冲突检测、允许列表安全测试运行器（`shell: false`）、绑定 `actionDigest` 的人工合并审批（永不自动 `git push`）。

## 自动化验证与生产打包

```sh
# 1. 运行全量自动化测试（单元 + 集成 + T01–T15 契约 + 真实 Electron E2E）
npm test

# 2. 审计全部运行依赖开源许可证并生成 THIRD_PARTY_NOTICES.md
npm run audit:licenses

# 3. 构建 macOS 生产安装包（.app 与 .dmg）
npm run package:mac

# 4. 对打包后的 Super Agent.app 执行真实启动与沙箱冒烟测试
node scripts/smoke-packaged-app.mjs
```

详细 Gate 评审结论、ADR-002 决策与 T01–T15 验收矩阵见 [Phase 0 记录](phase-0.md)；第三方开源许可清单见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
