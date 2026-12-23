# 对话卡片插件（cards）

Agentre 官方界面插件，接管对话正文中的 `<card>` 标签，基于 `simple-intelligent-ui` 渲染交互式统计、图表、表单、检查清单与分步卡片。

## 能力与声明

- **接管内容**：正文标签 `card`（`<card>…</card>`）
- **声明动作**：`message`、`open-link`、`expand`、`draft`、`text`
- **联网域名**：无
- **MCP 服务**：无（纯界面插件，设备离线时同样可用）

## 构建与测试

```bash
cd cards
pnpm install
pnpm run build     # 生成自包含 ui/index.html（≤ 1 MiB）与 THIRD_PARTY_LICENSES.txt
pnpm test          # 运行节点单测、组件协议测试与全部官方示例渲染测试
pnpm run typecheck # TypeScript 类型检查

# 在真实 SurfaceFrame 中运行 Playwright 端到端检查（需提供本地 agentre 仓库路径，且已安装其 frontend 与 e2e 依赖）
AGENTRE_REPO=/path/to/agentre pnpm run test:e2e
```
