# 测试、打包与文档

## 应用验证

在仓库根目录完成[开发环境安装](../guides/getting-started.md)后执行：

```sh
npm test
npm run audit:licenses
npm run package:mac
node scripts/smoke-packaged-app.mjs
```

`npm test` 包含需要真实桌面窗口和本地调试端口的 Electron 测试。部分用例还需要本机具备可检测的 Agent。UI 改动应分别检查浅色和深色主题。许可证审计会更新根目录的 `THIRD_PARTY_NOTICES.md`。打包命令生成 Apple Silicon 版应用与 DMG，随后可通过冒烟测试核对打包产物的启动和 ACP 握手。

## 本地预览文档

文档站使用独立的 Python 环境。在仓库根目录执行以下命令。如果希望把环境放到外置盘，请把第一行的路径改为外置盘上的目录。

```sh
DOCS_ENV=.venv-docs
python3 -m venv "$DOCS_ENV"
source "$DOCS_ENV/bin/activate"
python -m pip install -r requirements-docs.txt
python -m mkdocs serve
```

打开终端输出的本地地址。修改 `docs/` 下的 Markdown 或 `mkdocs.yml` 后，预览会自动刷新。结束预览时按 Ctrl+C。

## 添加页面与构建

1. 使用说明放入 `docs/guides/`，开发与维护说明放入 `docs/development/`，保留历史语境的材料放入 `docs/archive/`。
2. 在根目录 `mkdocs.yml` 的 `nav` 中添加入口。正文用相对路径链接到目标 Markdown 文件。
3. 在已激活的文档环境中执行严格构建：

```sh
python -m mkdocs build --strict
```

生成的静态站位于 `site/`，可交给静态托管服务。
