# 流程图插件（diagram）

Agentre 官方界面插件，接管对话正文中的 `mermaid` 与 `mmd` 代码块，使用 `simple-intelligent-ui` 的流程图组件边写边画、点击放大，并可缩放、查看与复制源码。

## 能力与声明

- **接管内容**：代码块 `mermaid`、`mmd`
- **声明动作**：`expand`、`text`
- **联网域名**：无
- **MCP 服务与技能**：无（纯界面插件，设备离线时同样可用）

## 构建与测试

```bash
cd diagram
pnpm install
pnpm run build     # 生成自包含 ui/index.html（≤ 1 MiB）、附带文件 ui/mermaid.js 与 THIRD_PARTY_LICENSES.txt
pnpm test          # 运行节点单测与页面组件测试
pnpm run typecheck # TypeScript 类型检查

# 在真实 SurfaceFrame 中运行 Playwright 端到端检查（需提供本地 agentre 仓库路径，且已安装其 frontend 与 e2e 依赖）
AGENTRE_REPO=/path/to/agentre pnpm run test:e2e
```
