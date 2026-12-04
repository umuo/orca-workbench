# AGENTS.md — Orca Workbench 开发约定

本文件约束在本仓库工作的 AI Agent（以及人类贡献者）。改动前请先读完。

## 1. 优先使用现成库，不要手搓框架

- **先查后写**：实现通用能力前，先查看 `package.json` / `node_modules` 是否已有可用依赖；没有的话，优先引入成熟、维护活跃的开源库，**不要自己从零实现**。
- 典型场景必须使用库（不得手写）：
  - 代码语法高亮 → `highlight.js`（已接入：`@highlightjs/cdn-assets`）
  - 带搜索 / 可筛选的下拉选择 → `tom-select`（已接入）
  - 其他通用组件（日期处理、虚拟列表、拖拽排序、Diff 渲染、Markdown 扩展语法等）同理：先找库。
- 允许手写的只有：**业务逻辑**、**很薄的胶水层**（把库接入现有代码），以及纯样式 CSS。
- 自写逻辑若超过约 100 行且属于"通用能力"，应停下来先找库，并在 PR / 回复里说明为什么没有合适的库。

### 引入新依赖的要求

1. 许可证必须在允许范围内：**禁止** GPL / AGPL / SSPL / BSL / Elastic / 专有许可（见 `scripts/audit-licenses.mjs`）。MIT、BSD、Apache-2.0、ISC 可用。
2. 渲染进程会用到的库放在 `dependencies`（不是 `devDependencies`），打包时才会进入 app。
3. 安装后执行 `npm run audit:licenses`，更新 `THIRD_PARTY_NOTICES.md`。
4. 优先选择提供**预构建浏览器产物**（UMD / IIFE / 全局变量）的包，渲染进程是经典 `<script defer>` 加载，没有打包器。

## 2. 渲染进程（`ui/`）安全约束

- CSP 为 `script-src 'self'; style-src 'self'; connect-src 'none'`：
  - **禁止使用 CDN**，第三方脚本 / 样式只能从本地加载，例如 `../node_modules/<pkg>/dist/...`。
  - 禁止内联 `<script>`、内联事件属性（`onclick="..."`）和 `data:` 图片 URL。
- **我们自己的代码不得给 `innerHTML` / `outerHTML` / `insertAdjacentHTML` 赋值**，一律用 `textContent`、`createElement`、`replaceChildren`。
  - 如果库只能输出 HTML 字符串（如 highlight.js），必须在 `DOMParser` 生成的惰性文档中解析，再**白名单重建**节点（参考 `ui/markdown.js` 里的 `highlightCodeInto`）。
  - 库要求的模板函数（如 Tom Select 的 `render`）只能返回静态字符串，或使用库提供的 `escape()` 处理动态内容。
- Electron 安全配置（`sandbox`、`contextIsolation`、`nodeIntegration: false`）不得放宽。

## 3. UI 约定

- 视觉风格参考 Claude Code Desktop / Codex Desktop：中性配色、细边框、大圆角输入框、线条 SVG 图标。
- 颜色、圆角、宽度等使用 `ui/style.css` 顶部的 CSS 变量（`--bg-*`、`--text-*`、`--border*`、`--brand` 等），并同时考虑浅色 / 深色主题（`:root[data-theme="dark"]`）。
- 图标使用内联 SVG（`<svg class="ico" viewBox="0 0 16 16">`，描边风格），不要再用 `◧ ⚙ ⎇` 这类字符当图标。
- **不要随意改动或删除元素 `id` 和关键 class**：`ui/app.js`、`tests/electron-e2e.test.mjs`、`scripts/verify-*.mjs` 依赖它们。例如需要换成自定义控件时，保留原生 `<select>` 作为数据源（参考模型选择器）。
- 文本默认中文。

## 4. 验证

- 单元 / 集成测试：`node --test tests/*.test.mjs`（`tests/electron-e2e.test.mjs` 需要启动真实 Electron 和本地调试端口）。
- UI 改动后，应启动应用（`npm start`）或通过 CDP 截图，人工核对浅色 / 深色两种主题。
- 已知：`electron-e2e` 中 "security sandbox, settings persistence…" 用例依赖本机可检测到的执行 Agent，在没有本地 Agent 的环境中会失败，这与 UI 改动无关。
