# Orca · 多 Agent 协作工作台

Orca 是本地运行的 macOS 桌面应用。你可以在项目中直接与编码 Agent 工作，也可以让一个 Agent 实现需求、另一个 Agent 独立验收，随后在工作台查看测试、差异和合并审批。

## 从源码启动

在 macOS 上使用 Node.js 22.13 或更高版本，在仓库根目录执行：

```sh
npm ci
npm ci --prefix runtime
npm start
```

## 文档

- [文档首页](docs/index.md)
- [连接本地 Agent](docs/guides/getting-started.md)
- [选择执行模式与验收改动](docs/guides/workflows.md)
- [项目工具、定时任务与用量分析](docs/guides/project-tools.md)
- [开发、测试、打包与预览 MkDocs](docs/development/contributing.md)

贡献前请阅读 [开发约定](AGENTS.md)。运行依赖的许可证见 [第三方许可清单](THIRD_PARTY_NOTICES.md)。
