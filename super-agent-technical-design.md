# Super Agent 技术设计文档（TDD）

> 开源优先的多 Agent 桌面协作工作台 · V0.1

| 项目 | 内容 |
| --- | --- |
| 文档日期 | 2026-12-01 |
| 状态 | 技术设计初稿，待 PoC 验证 |
| 产品形态 | Local-first Desktop Agent Workspace |
| 首选 Harness | Mastra AgentController / Mastra Code |
| 首选桌面底座 | mastra-ai/mastra-code-ui |
| 首选 Agent 协议 | ACP（Agent Client Protocol） |
| 首发平台 | macOS（建议，待确认） |
| 主开发语言 | TypeScript |

## 0. 执行摘要

本项目不重新开发通用 Agent Harness，也不从零搭建 Coding Agent 桌面 UI。以 Mastra 及其开源桌面项目为基础，通过标准协议接入 Claude Code、Codex 等独立 Agent，在其上增加产品所需的跨 Agent 协作能力。

**核心架构：Mastra AgentController + Mastra Code UI + Mastra ACP + 薄业务编排层。**

第一阶段只实现一个主 Agent 管理多个执行 Agent 的闭环；架构允许未来将任何具备委派能力的 Agent 组合成更高层 Agent，但不提前实现无限递归、分布式调度或通用工作流平台。

技术选型遵循：直接复用 > 配置 > 插件扩展 > Adapter 封装 > 局部改造 > 必要时自研。若上游提供可用能力，则不得另写同等功能的实现。

本文依据此前产品需求、三栏桌面工作台截图及 Agent 层级循环概念图制定。开源能力依据公开资料核对，未实际安装、编译或跑通联调；所有兼容性结论以锁定版本后的 PoC 为准。

## 1. 产品目标与范围

用户通过一个会话下达目标，主 Agent 自主规划任务、选择其他 Agent、调度执行、监督和验收。用户可以通过 `@职位` 或 `@Agent` 精确指定执行者。

示例：

> @架构师 先做 Plan，确认接口契约后让 @前端工程师 和 @后端工程师 并行执行，最后由 @审查官 审查；发现问题就交给相应 Agent 修复，通过后再合并。

### 1.1 MVP 能力

- 主 Agent：Mastra 驱动、多轮对话、模型选择、工具调用、会话持久化。
- 外部 Agent：至少 Claude Code 与 Codex 两种 ACP 接入；Gemini CLI 作为补充候选。
- 任务模式：Direct、Plan → Execute、Sequential、Parallel、Review & Repair。
- 职位管理：角色、模型、Agent 实例及能力绑定；支持 `@` 明确委派。
- 桌面 UI：任务列表、主会话、子 Agent 卡片、输入框、Inspector、文件/Diff/终端/预览。
- 任务状态：独立于聊天消息持久化；可查询、取消、重试、恢复和人工干预。
- 安全：工作目录隔离、操作审批、预算和并发上限。

### 1.2 暂不实现

自研通用模型 SDK、完整 Harness、ACP/MCP 协议栈、通用低代码 DAG 编辑器、插件市场、远程分布式 Runtime、长期自主运行 Personal Agent、企业多租户。第一版不要求所有 Agent 均可恢复原生 Session，也不保证所有协议都支持实时 steering 或强制沙箱；不支持的能力必须显式降级。

## 2. 架构原则

### 2.1 Agent 的递归组合

沿用参考图中的概念：

```text
Agent          = Loop(Model, Harness, Context)
Super Agent    = Loop(Model, Harness, Context(AgentRefs))
Personal Agent = Loop(Model, Harness, Context(SuperAgentRefs))
```

这里是产品抽象，而不是 Mastra API 定义。每个 Agent 都拥有独立 Loop 和会话。AgentRefs 是可发现、可授权、可委派的资源引用，不意味着复制其他 Agent 全部上下文。Super Agent 是具备委派权限的 Agent，而不是另一套独立 Harness。

### 2.2 智能决策与确定性执行分离

- 模型决定：目标拆分、角色选择、方案比较、是否需要补充任务、验收判断。
- Runtime 执行：依赖校验、并发限制、权限、取消、状态迁移、持久化、幂等、工作目录隔离。
- 外部 Agent 自主管理其内部推理、工具使用与上下文；主 Agent 不接管其原生 Loop。

增加 Agent 层数不天然提高效果；需要基于单 Agent 基线评估质量、成本和耗时。简单任务应直接执行。

## 3. 技术选型与复用边界

### 3.1 ADR 决策表

| ADR | 模块 | 首选 | 状态 / 理由 |
| --- | --- | --- | --- |
| ADR-001 | Harness | Mastra AgentController | 首选；复用 Session、事件、模式、子 Agent 等基础能力 [S1][S2] |
| ADR-002 | 应用底座 | Mastra Code UI | 首选验证；已有 Electron 桌面应用，Apache-2.0 [S3] |
| ADR-003 | 外部 Agent | `@mastra/acp` / `AcpAgent` | 首选；Mastra 官方 ACP 集成 [S4] |
| ADR-004 | 模型 | Mastra model router / provider | 优先复用；不另建统一模型 SDK |
| ADR-005 | 工作流 | Mastra Workflows / durable agents | 优先使用现有持久化执行能力 [S5][S6] |
| ADR-006 | 存储 | 上游 LibSQL/SQLite + 产品业务表 | 本地优先；避免重复保存完整聊天记录 [S3][S7] |
| ADR-007 | 前端 | 上游 Electron + React + Vite | 尽量沿用原有依赖，必要时用 shadcn/ui 补齐 |
| ADR-008 | 聊天 | 上游 Chat UI | 先复用；assistant-ui 仅作为替换候选 [S8] |
| ADR-009 | 工程工具 | 上游终端、文件、Diff、Git 能力 | 若不足，评估 xterm.js、node-pty、Monaco、Git CLI |
| ADR-010 | 任务图 | 列表/树优先，React Flow 可选 | MVP 无需拖拽编排器 |
| ADR-011 | 校验与测试 | Zod、Vitest、Electron E2E 测试工具 | 沿用上游兼容版本；具体版本 PoC 确定 |
| ADR-012 | 备选 Harness | Pi Agent、DeepSeek Harness | 不同时集成；仅在首选无法通过验收时评估 |

### 3.2 Mastra 与 Mastra Code UI 的关系

Mastra 提供 Agent 及运行基础能力；AgentController 是面向持续交互的运行控制接口。Mastra Code 是在该能力之上配置好的 Coding Agent，Mastra Code UI 是桌面应用项目。优先从桌面底座的现有集成方式扩展，而非在同一个应用中重复建立两套 Harness。

Mastra 官方公布 ACP 接入与子 Agent 协作能力，但必须验证 `AcpAgent` 能否在**实际选定版本**的 AgentController / Mastra Code Session 中作为可控的子 Agent 使用，尤其是独立 Session、动态注册、并行、取消、审批、事件和断点恢复。若只支持 `Agent` 层直接委派，应通过薄 Adapter 接入业务编排，而不是修改 Mastra 核心。

注意：Mastra Code UI 的仓库存在 `UPSTREAM_HARNESS_GAPS.md`，记录旧版 Harness 的接口缺口和兼容处理 [S9]。不能假设桌面项目与最新 AgentController API 可直接混用。先锁定上游提交及 lockfile，编译基线，再逐步迁移。Mastra 仓库内部分 `ee/` 目录使用企业许可证，不能将所有源码统一视作 Apache-2.0；需逐包核查 [S10]。

### 3.3 UI 底座采用门槛

Fork 是优先验证路线，不是无条件决策：

1. 原仓库在目标平台可安装依赖、运行开发模式、构建和打包。
2. 原生模块在 Electron 目标 ABI 下可正常工作。
3. 聊天、会话、终端、文件、Diff、Worktree 等主要功能可实际验证。
4. 接入角色系统和子 Agent 事件不需要大规模重写主进程。
5. 许可证及依赖合规；可移除无关 GitHub/Linear/OAuth 集成，不影响核心能力。

若失败，优先抽取其可维护的独立模块；再考虑新建薄 Electron Shell 并复用 shadcn/ui、assistant-ui、Monaco、xterm.js。T3 Code 与 Emdash 作为交互及实现参考，不同时 Fork 多套完整应用。

### 3.4 哪些不要自行开发

| 能力 | 复用来源 | 产品层的职责 |
| --- | --- | --- |
| Agent Loop / 模型调用 | Mastra | 角色指令及产品工具 |
| 单 Agent Session / Memory | Mastra 或外部 Agent | 维护引用、权限、共享信息策略 |
| 流式输出 / 基础审批 | Mastra / ACP / 上游 UI | 统一事件与跨 Agent 审批展示 |
| 子 Agent 运行 | Mastra ACP | 职位映射、路由和任务约束 |
| 工作流与持久化执行 | Mastra Workflows / durable agents | 将产品任务转换成适合的执行方式 |
| UI 基础组件 | 上游 UI / shadcn/ui | 多 Agent 交互、视觉与信息层级 |
| 终端 / 编辑器 / Git | 上游及成熟库 | 将工作空间绑定到具体任务 |

**必须保留产品自主性的能力**：Agent Profile 与职位配置、用户指定 Agent 的语义、任务树及验收状态、跨 Agent 上下文包、全局策略及预算、交付与合并策略、多 Agent UI。实现应保持薄层，不再做一套通用工作流框架。

## 4. 总体系统架构

```mermaid
flowchart TB
    U[用户] --> UI[Desktop Renderer: React]
    UI <-->|Typed IPC / Event Replay| M[Electron Main / Preload]
    M <--> R[Local Agent Service]
    R --> H[Mastra AgentController / Mastra Code]
    H <-->|Custom Tools| O[Product Orchestration Layer]
    O --> W[Mastra Workflow / Durable Execution]
    O --> P[Policy & Context & Task Records]
    W --> G[Agent Gateway: Mastra ACP]
    G --> A[Claude Code]
    G --> B[Codex]
    G --> C[Other ACP Agents]
    P --> DB[(Local DB)]
    H --> DB
    A --> E[Isolated Workspaces]
    B --> E
    C --> E
```

### 4.1 进程与信任边界

| 进程 | 职责 | 禁止事项 |
| --- | --- | --- |
| Renderer | 展示、输入、交互状态 | 禁止直接 Node/fs/shell/凭证访问 |
| Preload | 类型化 IPC 白名单 | 禁止暴露任意 `invoke` 或任意命令 |
| Main | 窗口、系统服务、启动 Runtime、审批入口 | 不执行模型建议的任意 shell |
| Local Agent Service | AgentController、编排、数据库和 Gateway | 不接受未经验证的外部命令 |
| ACP Agent Process | 运行第三方 Agent | 不自动继承全量项目、环境和凭证权限 |
| Preview | 网页预览 | 独立安全配置，不拥有业务 IPC 和本机文件访问 |

MVP 可先沿用上游 main 进程里的 Harness。目标是将运行服务与 Renderer 生命周期分离；独立子进程/守护服务是否必要由 PoC 决定。关闭窗口不应等同于取消任务；整个应用退出是否继续执行，必须由用户明确选择，并验证操作系统及进程生命周期行为。

## 5. 模块结构与接口

以下目录是目标逻辑边界，实施时优先沿用上游仓库布局，不强制重构成 monorepo。

```text
src/
  electron/                 # 沿用上游 Main / Preload
  renderer/                 # 沿用上游 React UI
    features/
      agent-registry/
      roles/
      task-tree/
      agent-activity/
      inspector/
  super-agent/
    profiles/               # 职位、Agent 配置、能力发现
    orchestration/          # 产品任务语义、委派、验收
    context/                # 跨 Agent 上下文包
    policy/                 # 全局权限与预算
    workspace/              # 任务工作空间关联
    adapters/
      mastra/               # AgentController、Workflow 适配
      acp/                  # Mastra ACP 适配；仅补缺口
    persistence/            # 产品表、迁移、状态投影
    events/                 # 统一事件与回放
  shared/                   # 类型、校验 Schema、IPC 契约
  tests/
    contracts/
    integration/
    e2e/
```

### 5.1 Agent Profile 与角色

```ts
// 产品内部契约，不代表第三方 SDK 的真实类型。
type AgentId = string;
type AgentProfile = {
  id: AgentId;
  name: string;
  roleIds: string[];
  kind: 'embedded' | 'external';
  provider: string;
  harness: 'mastra' | 'external' | string;
  model?: string;
  protocol: 'internal' | 'acp' | 'sdk' | 'a2a';
  adapterConfigRef: string;
  instructions: string;
  skillRefs: string[];
  capability: AgentCapabilities;
  policyId: string;
  enabled: boolean;
};
type AgentCapabilities = {
  sessions: boolean;
  resumeSession: boolean;
  cancel: boolean;
  steering: boolean;
  approval: boolean;
  usage: boolean;
  planMode: boolean;
  delegate: boolean;
};
```

能力由实际握手和契约测试决定，不由模型名称推断。角色是业务配置，Profile 是可运行 Agent 的定义，Session 是运行实例，Task 是被委派的工作，四者不可混用。角色变更不应改变历史任务的已锁定执行者。

### 5.2 Gateway 最小接口

```ts
interface AgentAdapter {
  inspect(profileId: string): Promise<AgentCapabilities>;
  openSession(input: OpenSessionInput): Promise<SessionRef>;
  prompt(session: SessionRef, input: TaskInput): AsyncIterable<AgentEvent>;
  cancel(session: SessionRef): Promise<CancelOutcome>;
  close(session: SessionRef): Promise<void>;
  resume?(ref: SessionRef): Promise<SessionRef>;
  steer?(ref: SessionRef, text: string): Promise<void>;
}
```

以上为内部设计示意，未绑定具体上游 API。初期通过 Mastra ACP 实现；仅当必要功能缺失时，使用官方 ACP TypeScript SDK 补齐。避免同一 Agent 进程同时由两个 ACP Client 管理。

## 6. ACP 接入策略

ACP 用于 Client ↔ Agent 通信；MCP 用于工具和数据接入；A2A 用于未来远程 Agent 任务协作。它们不是互相替代的协议。

| 能力 | 实现策略 |
| --- | --- |
| Agent 发现 | 本地配置优先；后续接 ACP Registry |
| 启动与认证 | 仅通过厂商公开支持的 CLI 或 SDK 接入 ACP，认证交由厂商官方渠道。禁止逆向私有接口、模拟网页登录或提取登录凭据。缺少经核实的接入路径时禁用该 Agent。 |
| 初始化 | 版本及 capability 协商 |
| Session | 以外部 Session ID 与内部 Task/Run ID 建立映射 |
| Prompt | 传入 Context Package，按协议接收增量消息 |
| 权限 | 统一审批界面；仅在协议支持时转发具体请求 |
| Cancel | 请求协议取消，等待终态确认；超时标记待核查 |
| Resume | 仅在 Agent 支持且 Session 可恢复时使用；否则重建任务 |
| Event / Usage | 规范化事件；不可用的 Token、上下文、成本显示未知 |

本地 ACP Agent 通常使用 stdio 等协议支持的传输方式；具体命令、参数、认证环境与适配器版本必须以官方文档及锁定版本验证。不得解析普通 CLI 文本假装获得可靠的结构化任务状态。

MVP 目标为 Claude Code 与 Codex 两种；先验证每种 Agent 的创建会话、输出、取消、错误、权限与恢复。Gemini CLI、OpenCode 等后续扩展。

## 7. 多 Agent 编排

### 7.1 工作流程

```mermaid
flowchart TD
    A[用户指令与 @Agent] --> B[主 Agent 解析目标]
    B --> C{需要委派?}
    C -->|否| D[主 Agent 直接执行]
    C -->|是| E[生成结构化任务计划]
    E --> F[校验依赖、权限、预算与工作空间]
    F --> G[Planner 生成计划与接口契约]
    G --> H{需要用户批准?}
    H -->|是| I[等待审批]
    H -->|否| J[派发执行任务]
    I -->|批准| J
    I -->|拒绝| X[停止或修改方案]
    J --> K[前端 Agent]
    J --> L[后端 Agent]
    K --> M[集成候选结果]
    L --> M
    M --> N[独立审查与测试]
    N --> O{通过?}
    O -->|否且预算允许| P[创建修复任务]
    P --> M
    O -->|通过| Q[审批后合并与交付]
    O -->|否且达到上限| X
    D --> Q
```

### 7.2 编排工具（产品 API）

通过 Mastra 自定义 Tool 暴露。若外部 Agent 担任主 Agent，再考虑将同一工具接口包装成 MCP Server。MVP 不维护两套业务实现。

| Tool | 行为 |
| --- | --- |
| `list_agents` | 返回授权范围内可用 Agent、职位与能力 |
| `create_plan` | 创建或修订结构化计划及任务依赖 |
| `dispatch_task` | 提交单任务，返回 taskId，不默认阻塞至结束 |
| `dispatch_parallel` | 校验后提交多个独立任务 |
| `get_task_status` | 查询任务状态、最近活动和阻塞原因 |
| `get_task_result` | 返回结构化摘要及 Artifact 引用 |
| `await_tasks` | 通过持久化等待/事件通知唤醒主 Agent，避免轮询模型 |
| `send_message` | 支持时 steering，否则记录为下一轮指令 |
| `request_review` | 创建独立验收任务 |
| `request_merge` | 生成合并计划并执行审批后的操作 |
| `cancel_task` | 发起取消，等待确认 |
| `retry_task` | 创建独立 attempt；检查幂等与副作用 |

主 Agent 的计划是建议，业务层必须校验角色指定、依赖、资源、预算、权限、版本和用户审批，不能将未经校验的模型输出直接变成系统操作。

### 7.3 使用 Mastra Workflow，而不是重写调度框架

优先用已验证的 Mastra Workflow / durable agent 原语执行顺序、并行、分支、暂停/恢复。业务 Task Graph 记录目标及依赖，不直接等价于 Mastra Workflow 内部状态。

PoC 必须确认动态生成的任务图、运行时追加任务、等待外部 ACP 事件和重启恢复是否有合适的公开接口。若现有 Workflow 仅适用于预定义步骤，则采用固定的通用执行模板（派发、等待、验收），由薄业务协调层以任务状态驱动后续动作；不 Fork 工作流内核，不为假设中的未来需求引入 Temporal 等服务。

一个任务的实际执行所有权只能归一个机制：Mastra Workflow 或受控的协调器，禁止两者独立重复启动同一 attempt。

### 7.4 调度约束

- 依赖必须存在、属于合法 Run、无环；不允许修改已运行节点的不可变输入快照。
- 初始全局并发建议 3；同一个外部 Session 默认同时只执行一个 Prompt。
- MVP 最大委派深度 1（主 Agent 深度为 0）；后续可配置，但需祖先链检查和预算继承。
- 每任务初始最多 2 次自动重试；仅对可重试故障生效；业务失败走独立修复任务。
- 用户明确指定的 Agent 不得静默替换；不可用时提示用户选择或等待。
- 根 Run 必须保留全局预算及取消令牌；取消根任务时向全部活动子任务传播。
- 资源冲突、预算不明、权限不足时阻塞或请求用户，而不是跳过约束。

## 8. 任务状态与数据模型

### 8.1 状态机

```mermaid
stateDiagram-v2
    [*] --> CREATED
    CREATED --> BLOCKED
    CREATED --> READY
    BLOCKED --> READY
    READY --> RUNNING
    RUNNING --> WAITING_APPROVAL
    WAITING_APPROVAL --> RUNNING
    RUNNING --> WAITING_AGENT
    WAITING_AGENT --> RUNNING
    RUNNING --> SUCCEEDED
    RUNNING --> FAILED
    RUNNING --> INTERRUPTED
    RUNNING --> CANCEL_REQUESTED
    WAITING_AGENT --> CANCEL_REQUESTED
    WAITING_APPROVAL --> CANCEL_REQUESTED
    CANCEL_REQUESTED --> CANCELLED
    CANCEL_REQUESTED --> INTERRUPTED
    INTERRUPTED --> READY: reconcile / resume
    FAILED --> READY: new attempt
    READY --> CANCELLED
    BLOCKED --> CANCELLED
```

状态迁移必须由程序校验。上图仅展示主要转换；CREATED 及所有非终态均允许合法取消。取消请求不代表执行已停止；必须确认子进程退出或协议终态。验收状态独立为 `pending | passed | failed | skipped`，执行成功不等同于交付验收成功。

### 8.2 实体与关系

| 实体 | 关键字段 / 关系 |
| --- | --- |
| Project | id、rootPath、repoIdentity、policyId |
| AgentProfile | id、provider、adapterConfigRef、capabilities、policyId |
| Role | id、name、description、profileId |
| Conversation | id、projectId、controllerSessionRef |
| Run | id、conversationId、goal、status、budget、rootTaskId |
| Task | id、runId、parentId、agentId、objective、state、acceptanceState、contextRef、workspaceId、version |
| TaskDependency | taskId、dependsOnTaskId；唯一组合键 |
| Attempt | id、taskId、attemptNo、executorRunRef、sessionRef、state、idempotencyKey、startedAt、endedAt |
| Event | id、runId、taskId、attemptId、seq、kind、payload、createdAt |
| Artifact | id、taskId、attemptId、kind、uri、sha256、metadata |
| Approval | id、taskId、attemptId、actionDigest、decision、expiresAt |
| Workspace | id、projectId、rootPath、branch、baseCommit、ownerTaskId |
| Usage | runId、taskId、attemptId、tokens、cost、source、isEstimate |

业务表与 Mastra 内部表使用独立命名空间及迁移，不直接改写上游内部数据结构。数据库可以同文件或分文件；PoC 比较锁竞争、事务边界、备份和迁移便利性后确定。

### 8.3 一致性与恢复

状态更新、attempt 创建和关键事件应在事务中提交；对外调用前记录执行意图，调用后记录外部引用。以唯一幂等键与任务版本避免重复领取。不能将外部 shell/Git/网络调用描述为天然 exactly-once；异常退出后先检查实际副作用，无法确认时标记 `INTERRUPTED` 并请求人工决策。

重启流程：读取非终态任务 → 检查实际 Agent 进程/Session 与工作空间 → 能恢复则恢复 → 不可恢复则保留产物并按策略新建 attempt → 更新 UI。恢复历史消息不等于恢复未完成的外部 Agent 操作。

## 9. Context Management

### 9.1 分层

| Context | 内容 |
| --- | --- |
| User / Global | 用户明确提供的偏好、全局约束 |
| Project | 项目目标、代码规范、架构约定 |
| Agent | 角色指令、技能、私有 Session |
| Task | 本次目标、依赖产物、验收条件 |
| Runtime | 任务状态、预算、错误、审批、工作空间 |

单 Agent 内部历史、Memory 与压缩由 Mastra 或外部原生 Harness 负责。跨 Agent 共享通过 Context Package 进行，避免整个会话复制和逐层摘要失真。

### 9.2 Context Package（业务契约）

```ts
type ContextPackage = {
  version: number;
  taskId: string;
  objective: string;
  projectId: string;
  instructions: string[];
  constraints: string[];
  artifactRefs: string[];
  fileRefs: Array<{ path: string; revision?: string }>;
  acceptanceCriteria: string[];
  allowedTools: string[];
  policyId: string;
  budgetRef: string;
};
```

传递前进行权限过滤、来源校验与大小限制；凭证不得进入 Context Package。相关文件尽量以路径、版本、摘要和可授权的检索工具提供。审查者获得验收标准、原始 Diff 和测试证据，不仅依赖执行 Agent 的自述。

## 10. 工作空间、并行与交付

Git 工程任务以同一 base commit 创建独立 Worktree；前后端先约定接口契约。Worktree 解决文件冲突隔离，不是安全沙箱。普通非 Git 项目采用独立任务输出目录或只读共享输入，未建立可靠隔离前不得自动并行写入同一目录。

推荐流程：

1. 读取用户当前 Git 状态并保护未提交修改。
2. Planner 生成结构化 plan 和 interface contract。
3. 为每个写任务分配独立 Workspace 与分支。
4. 并行执行，产出 Commit/Diff/测试结果。
5. 在专用集成分支进行候选合并，检测冲突。
6. 独立 Reviewer 执行审查与测试；失败创建受限修复任务。
7. 最终合并到目标分支前按策略审批；默认不自动 push。
8. 清理工作空间前确认产物已保存；保留失败和冲突现场。

Workspace 服务应基于上游 Git Worktree 管理能力扩展。路径安全检查须考虑符号链接、真实路径和跨项目访问。所有操作记录 source/target commit 与结果，避免覆盖用户或其他 Agent 的修改。

## 11. 桌面 UI 技术设计

### 11.1 交互布局

参考用户提供的三栏工作台，以及 Codex Desktop、Antigravity Desktop 的常见交互形态。以聊天为主，不照搬其他产品的品牌资产。先复用 Mastra Code UI 的现有工作台布局与能力，再做外观调整。

```text
┌───────────────────────────────────────────────────────────┐
│ Window / Task Title                      View controls   │
├──────────────┬───────────────────────────┬───────────────┤
│ 新任务        │ 主 Agent 会话              │ Inspector     │
│ 搜索          │ 用户消息 / Agent 回复       │ Agent / Model │
│ 职位          │ Plan / 子 Agent 活动卡      │ Workspace     │
│ 团队          │ 审批 / 任务结果 / Artifact  │ Context/Usage │
│ 插件          │                           │ Task / Diff   │
│ 历史任务       │ @Agent 输入框 / 模式 / 发送 │               │
└──────────────┴───────────────────────────┴───────────────┘
```

### 11.2 组件映射

| 界面 | 优先复用 | 需新增/修改 |
| --- | --- | --- |
| Desktop Shell | Mastra Code UI / Electron | 产品菜单、窗口控制、Runtime 连接状态 |
| Sidebar | 上游导航；shadcn Sidebar 补充 | 职位、团队及根任务历史 |
| Chat | 上游聊天组件 | 多 Agent 消息归属、任务与审批聚合 |
| Composer | 上游输入框、Popover/Command | @Agent/@Role、结构化 mention payload |
| Tool/Trace | 上游工具渲染；shadcn AI Elements | 跨 Agent 活动、错误、任务关联 |
| Agent Cards | 优先评估上游 Agent dashboard | 子任务状态、折叠 transcript、取消/重试 |
| Inspector | 上游面板和基础组件 | 能力、上下文、成本、依赖、任务详情 |
| Files/Diff/Terminal | 上游编辑器、Git、终端 | Workspace 绑定与权限约束 |
| Plan/Task graph | 列表/树组件；React Flow 可选 | 任务依赖视图及关键路径 |
| Settings | 上游设置 | Agent Profile、认证、策略、预算 |

具体组件名称与路径以所选提交的源码清单为准，不根据旧 README 假定 API 存在。assistant-ui 仅在原聊天层确实不适合时引入，并替换而非叠加第二套 Chat Runtime。shadcn AI Elements 是可组合的 UI patterns，并非完整 Agent Runtime [S11]。

### 11.3 UI 状态与事件

UI 不直接成为任务状态的事实来源。服务端持久化事件和 Task 状态；Renderer 维护可重建投影。任务树必须支持当前状态、等待原因、最近活动、Agent 名称及运行环境。无真实进度百分比时，显示活动及阶段而非编造进度。

`@职位` 选择后，在消息中提交稳定 `roleId/agentId` 与文本范围；不要仅依赖 Prompt 中的显示名称匹配。提交时保存已解析的绑定，后续重命名不会改变历史任务语义。

### 11.4 视觉规范（建议）

- 延续参考图的浅色低对比边界、清晰三栏结构、紧凑信息密度及可折叠右侧面板。
- 基础组件使用统一 design tokens；复用上游颜色、字体、间距体系后再调整。
- 支持深色模式、键盘导航、合理的焦点管理、长消息虚拟化或分段渲染。
- 不显示隐藏推理内容；仅展示可用的工作摘要、工具事件、计划和实际产物。

## 12. IPC 与事件契约

以下是建议的应用内部消息名称，不代表 Electron 或 Mastra 的现有 API。所有输入使用 schema 验证，并从可信会话关联 Project/Run，不允许 Renderer 传入任意路径或命令执行。

| IPC 请求 | 参数概要 | 返回 |
| --- | --- | --- |
| `agent:list` | projectId | profiles、capabilities |
| `agent:save` | profile config | profileId |
| `run:start` | conversationId、text、mentions、clientRequestId | runId |
| `run:message` | runId、text、mentions | messageId |
| `run:cancel` | runId | accepted / reason |
| `task:retry` | taskId、expectedVersion | attemptId |
| `approval:resolve` | approvalId、decision、actionDigest | outcome |
| `workspace:inspect` | workspaceId | safe metadata、diff summary |
| `events:replay` | runId、afterSeq、limit | events、cursor |

```ts
type RuntimeEvent = {
  schemaVersion: 1;
  eventId: string;
  runId: string;
  taskId?: string;
  attemptId?: string;
  agentId?: string;
  seq: number;
  type: string;
  timestamp: string;
  payload: unknown;
};
```

事件分类：`message.delta`、`tool.started/finished`、`task.created/updated`、`approval.requested/resolved`、`artifact.created`、`usage.updated`、`run.completed/failed`。事件 schema 与上游事件间通过 Adapter 转换。客户端按 seq 回放、去重；增量文本可合并持久化，关键状态及审批事件不可丢弃。避免把原始凭证、全量环境变量或无授权文件内容写入日志。

## 13. 安全、权限与预算

### 13.1 安全策略

- Electron 启用 contextIsolation，关闭 renderer nodeIntegration，采用最小 preload API；检查 IPC sender 与参数。
- 本地服务仅经受控 IPC 或认证的 loopback 接入，不默认绑定外网。
- 工作空间路径必须经过真实路径校验；网页预览独立隔离。
- 供应商认证遵守其授权和服务条款，不假设个人订阅可在任意第三方产品中复用。
- 凭证优先系统安全存储；审计上游 `auth.json` 等持久化方式并迁移/加固，不将密钥保存在日志或普通任务表中。
- 工具/Agent/插件安装须确认来源、版本和权限；不自动运行未知包。
- 外部内容、文件、Agent 回复与 MCP 返回均按不可信数据处理，不允许其自行修改权限策略或触发未授权副作用。

### 13.2 权限继承

有效权限 = 用户授予权限 ∩ 项目策略 ∩ 父任务权限 ∩ Agent 能力与执行环境限制。

Plan 模式默认只读，不能依赖 Prompt 告知 Agent 不要写文件；优先使用实际只读工具、原生权限或外部沙箱。若某 ACP Agent 不支持可靠的权限限制，就不能承诺强隔离；只能使用适当的外部沙箱，或禁用该类自动任务。

审批绑定具体操作、参数摘要及有效期；修改命令或目标需要重新批准。禁止用主 Agent 的自我批准替代用户批准。Git push、敏感文件、外部数据发送等高风险操作默认要求授权。

### 13.3 预算与并发

按 Run 汇总模型/执行任务的用量与成本。供应商未提供真实费用时显示估算或未知。硬并发、时间、任务数量与委派深度上限必须由 Runtime 执行；Token/金额上限在有可靠计量和可取消能力时尽量强制，否则提供保守预留和明确告警，不能保证严格费用封顶。

## 14. 可观测性与质量评估

记录关联 ID：`runId → taskId → attemptId → sessionRef`。日志包含错误分类、运行阶段、等待原因、耗时、重试与调用计量；敏感内容默认脱敏。复用 Mastra 的可观测性能力，避免新建全量 telemetry 平台。

| 评估维度 | 方法 |
| --- | --- |
| 质量 | 固定任务集、独立审查与可重复测试 |
| 并行收益 | 同一任务集比较串行与并行墙钟时间 |
| 成本 | 比较模型用量、协调额外成本；未知值独立列出 |
| 稳定性 | 网络中断、进程崩溃、重复事件、取消竞态注入 |
| 上下文效率 | 统计下发上下文大小、漏传契约及重复读取 |
| 开源复用 | 记录新增业务代码与上游改动，统计维护负担 |

MVP 性能目标建议：本地常规操作 p95 ≤ 200ms；Runtime 收到事件至 UI 可见 p95 ≤ 500ms；内部派发 p95 ≤ 500ms（不含第三方进程启动与模型响应）。实际目标在 PoC 机器和负载基线确定后调整，不作为已测数据。

## 15. PoC 与开发里程碑

### Phase 0 — 开源基线与选型 Gate

在独立分支或临时目录中完成，不先修改上游核心：

```bash
# 来自 Mastra Code UI README 的基线运行方式；实际依赖版本以 lockfile 为准。
git clone https://github.com/mastra-ai/mastra-code-ui.git
cd mastra-code-ui
pnpm install --frozen-lockfile
pnpm dev
# 完成基线验证后运行：
pnpm build
```

执行前核查 Node/pnpm 版本要求、依赖及安装脚本；打包使用项目实际脚本。记录 upstream commit、lockfile、OS、CPU、Node、Electron、Mastra 包版本及许可证。检查 `UPSTREAM_HARNESS_GAPS.md`、issue、roadmap；测试 AgentController 兼容方式。

| Gate | 必须验证 | 通过标准 |
| --- | --- | --- |
| G0 UI 基线 | 开发、构建、打包、聊天/文件/终端 | 目标平台可运行，无阻断性错误 |
| G1 Harness | Session、模式、自定义工具、事件 | 通过公开接口注册并调用业务 Tool |
| G2 ACP | Claude Code 与 Codex | 各自新建会话、执行、流事件、取消；权限/恢复能力有明确矩阵 |
| G3 编排 | Planner → 两个并行 Executor → Reviewer | 实际并行且依赖正确，角色映射正确 |
| G4 持久化 | 中断 UI、Agent 或 Runtime | 可恢复任务状态；不可恢复操作不盲目重放 |
| G5 安全 | 跨目录访问、越权、审批、凭证 | 未授权操作被阻止；不支持的外部约束有显式降级 |
| G6 维护 | 锁版本、许可证、上游兼容 | 允许合法分发，无必须长期 Fork Harness 的缺口 |

如果 G1–G4 未通过，先尝试 Mastra Agent / Workflow 的其他公开集成路径；若仍需重写通用 Harness，则比较 Pi 或 DeepSeek Harness 的最小替代 PoC。若仅 G0 失败，保留 Mastra 技术选型，替换 UI 底座。

### Phase 1 — 最小垂直闭环（P0）

- Fork/复用通过 Gate 的桌面底座；保留上游远程仓库和同步策略。
- 创建 Agent Profile、职位及 `@Agent` 输入语义。
- 主 Agent 通过一个真实 ACP 子 Agent 完成任务。
- 实时子任务活动、状态及结果展示，支持停止和错误处理。

### Phase 2 — 多 Agent 协作（P0）

- 增加第二种外部 Agent；计划、依赖、并行、验收、修复。
- Task/Attempt/Event 持久化、跨 Agent Context Package。
- 任务树、独立会话、Inspector、审批及预算限制。

### Phase 3 — 工程交付与发布（P0）

- Worktree 隔离、Diff、集成、测试、合并审批。
- 恢复、异常场景、权限边界、性能与打包测试。
- 完成许可证及第三方 notices、用户设置及升级迁移。

### Phase 4 — 扩展（P1/P2）

更多 ACP Agent、递归委派、团队、其他 Harness Provider、长期项目记忆、A2A 远程 Agent、自动化与 Personal Agent。每项必须基于真实使用场景和 MVP 评估，不提前过度设计。

## 16. 测试与发布验收清单

- [ ] T01：用户选择两个不同厂商 Agent，建立独立真实 Session，并收到流式输出。
- [ ] T02：`@架构师` 映射到指定 Profile；无法使用时不静默换人。
- [ ] T03：Planner 完成前两个执行任务不启动；完成后两个执行任务时间区间真实重叠。
- [ ] T04：重复 dispatch 请求不产生重复 attempt；循环依赖在运行前被拒绝。
- [ ] T05：独立 Reviewer 获得真实产物与验收标准；审查失败触发有限修复流程。
- [ ] T06：每个子 Agent 拥有独立 Session；不默认复制无关聊天历史。
- [ ] T07：并行代码任务使用独立 Worktree；用户未提交修改不被覆盖；冲突可见。
- [ ] T08：取消根 Run 向活动子任务传播；未确认停止的 Agent 不显示已取消。
- [ ] T09：重载 Renderer 可回放事件；无消息重复和任务状态丢失。
- [ ] T10：Runtime 崩溃或外部 Agent 中断后，可恢复状态；不盲目重复有副作用的操作。
- [ ] T11：拒绝审批、预算/并发上限、委派深度、越权路径均正确阻止。
- [ ] T12：Token 或成本不可得时显示未知；没有伪造的进度百分比。
- [ ] T13：无凭证泄露至日志、普通 IPC、Prompt 或任务数据；预览无特权 IPC。
- [ ] T14：上游核心源码不需长期修改；关键依赖版本和许可证已登记。
- [ ] T15：目标平台完成生产构建和安装；应用升级不会破坏历史任务与 Session 引用。

### 最小演示场景（统一端到端测试）

用户：让 Claude Code 做 Plan；Codex 修改后端，另一个已配置 Agent 修改前端，两者并行；审查官执行代码审查和测试，失败时修复，最后审批合并。

验收证据：任务依赖图、真实 ACP 会话与事件、执行时间区间、独立 Worktree 与 Commit、测试输出、Review 结论、最终合并记录、用量与错误日志。至少一轮包含模拟失败及恢复；不以 UI 演示代替真实执行测试。

## 17. 风险、待决策项与变更管理

| 项目 | 风险 / 待确认 | 处理方式 |
| --- | --- | --- |
| 上游兼容 | Code UI 可能依赖旧 Harness API | 锁定版本、契约测试，避免直接升级核心依赖 |
| ACP 差异 | Cancel、resume、steer、approval、usage 支持不一致 | 逐 Agent 建立实测能力矩阵 |
| 动态工作流 | 运行时新增任务不一定有原生图编辑接口 | 使用固定执行模板 + 薄业务协调层 |
| 权限 | ACP 不天然限制 Agent 本机文件/网络权限 | 原生限制及沙箱；不具备时禁用高风险自动执行 |
| 桌面维护 | Fork 成本与上游更新可能增加 | 仅修改产品层，优先向上游提交通用修复 |
| 许可证 | Mastra 企业目录、供应商认证及依赖条款 | 分发前逐包审计，不默认可商用或可代用订阅 |
| 性能 | 多 Agent 不保证更快、更准确 | 单 Agent 基线和端到端测试 |
| 产品决策 | macOS 优先、并发 3、自动重试 2、UI 风格 | 本文建议值，后续由产品确认 |

每次更换 Harness、工作流执行器或 UI 底座，需要记录 ADR：原因、备选项、PoC 证据、成本、迁移方案、回滚方案。首选方案不因新框架出现而频繁变更。

## 18. 上游资料与来源

以下公开资料于文档编写时核对；仓库当前状态可能变化，开发时以实际锁定提交及对应版本文档为准。

| 编号 | 来源 |
| --- | --- |
| S1 | [Mastra AgentController](https://mastra.ai/docs/harness/agent-controller) |
| S2 | [Mastra Code](https://code.mastra.ai/) |
| S3 | [Mastra Code UI 源码与 README](https://github.com/mastra-ai/mastra-code-ui) |
| S4 | [Mastra 官方 ACP 支持说明](https://mastra.ai/blog/introducing-agent-client-protocol) |
| S5 | [Mastra Workflows](https://mastra.ai/docs/workflows/overview) |
| S6 | [Mastra Durable Agents](https://mastra.ai/docs/harness/durable-agents) |
| S7 | [Mastra Storage](https://mastra.ai/docs/storage) |
| S8 | [assistant-ui 的 Mastra 集成文档](https://www.assistant-ui.com/docs/integrations/frameworks/mastra/overview) |
| S9 | [Mastra Code UI: Upstream Harness Gaps](https://github.com/mastra-ai/mastra-code-ui/blob/main/UPSTREAM_HARNESS_GAPS.md) |
| S10 | [Mastra 仓库许可证](https://github.com/mastra-ai/mastra/blob/main/LICENSE.md)、[仓库说明](https://github.com/mastra-ai/mastra) |
| S11 | [shadcn/ui AI Elements](https://ui.shadcn.com/docs/ai-elements) |
| S12 | [Mastra Human-in-the-loop](https://mastra.ai/docs/agents/human-in-the-loop) |
| S13 | [Mastra MCP](https://mastra.ai/docs/connections/mcp) |
| S14 | [Mastra Agent Tools](https://mastra.ai/docs/agents/tools) |

补充参考候选（沿用前期调研，尚未进行本轮实际集成核查）：[ACP 官方站点](https://agentclientprotocol.com/)、[ACP TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk)、[Pi](https://github.com/earendil-works/pi)、[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)、[T3 Code](https://github.com/pingdotgg/t3code)、[Emdash](https://github.com/generalaction/emdash)、[React Flow](https://reactflow.dev/)、[Monaco](https://microsoft.github.io/monaco-editor/)、[xterm.js](https://xtermjs.org/)。

---

**最终实施原则：不重新造 Agent Loop，不重复造通用 Runtime，不从零造桌面 UI。先证明 Mastra + ACP + 开源桌面底座能形成真实闭环，再只补产品真正需要的多 Agent 协作能力。**
