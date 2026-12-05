# 快速开始

## 启动工作台

开发环境需要 macOS、Git 和 Node.js 22.13 或更高版本。仓库根目录和 `runtime/` 各有一份依赖锁文件。首次启动请在仓库根目录执行：

```sh
npm ci
npm ci --prefix runtime
npm start
```

## 连接 Agent

1. 在项目选择器中打开要处理的本地仓库。会话、文件检查和 Git 操作都以选中的项目为上下文。
2. 在设置中检查本地 Agent 的可用状态。内置驱动支持 Codex、Claude Code、Antigravity 和 OpenCode。使用 Antigravity 时，工作台通过 `agy acp` 连接。根据所选驱动完成 CLI 安装和登录。
3. 在输入框的模型选择器中选择可用的 Agent 和模型。使用厂商 API 时，先在设置中配置对应来源与凭据。
4. 新建会话，发送一个可验证的小请求，例如“查看项目的测试入口，告诉我运行哪条命令”。在会话中查看回复和工作记录。

如果终端可以运行 `agy`，桌面端却找不到它，先检查 Orca 的 Agent 检测结果。自定义安装位置可以通过 `SUPER_AGENT_AGY_PATH` 或 `AGY_PATH` 指定可执行文件。仓库或 CLI 位于外置卷时，同时检查 macOS 对 Orca 的外置卷访问权限。

接下来可以[配置双 Agent 协作并验收一次改动](workflows.md)。
