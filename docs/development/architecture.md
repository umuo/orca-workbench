# 代码结构

一次桌面操作通常从 `ui/` 发起，经 `preload.cjs` 暴露的接口到达 Electron 主进程，再由主进程调用运行时并把结果或事件返回界面。

| 要修改的功能 | 先看的位置 |
| --- | --- |
| 窗口、服务初始化、IPC 注册 | `desktop.mjs`、`preload.cjs`、`runtime/ipc/` |
| 对话、输入框、侧栏和面板 | `ui/index.html`、`ui/app.js`、`ui/sidebar-model.js` 和各面板脚本 |
| 队列、运行中引导、权限 | `runtime/turn-queue.mjs`、`runtime/permission-policy.mjs` |
| Duo 与独立验收 | `runtime/duo-workflow.mjs`、`runtime/duo-session-pool.mjs`、`runtime/workspace.mjs` |
| 本地 CLI 与模型 | `runtime/providers/`、`runtime/model-settings.mjs` |
| 任务、交付与用量持久化 | `runtime/task-store.mjs`、SQLite |
| 项目工具 | `runtime/pr-workbench.mjs`、`runtime/terminal.mjs`、`runtime/scheduler.mjs` |
| 插件注册与内置看板 | `runtime/plugins/`、`plugins/task-board/` |

渲染层使用本地经典脚本，通过 preload 访问桌面能力。新增面板时保留已有控件 ID，遵循 CSP、沙箱和 IPC 校验约束。通用组件优先复用已有依赖，例如 Tom Select、highlight.js、xterm.js 和 diff2html。完整约定在仓库根目录的 `AGENTS.md`。
