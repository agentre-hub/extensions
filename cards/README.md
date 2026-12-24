# 卡片与流程图插件（cards）

Agentre 官方界面插件，基于 `simple-intelligent-ui` 显示两种内容：`<card>` 标签画成交互式统计、图表、表单、检查清单与分步卡片；`mermaid` 与 `mmd` 代码块画成流程图、时序图等图示，边写边画，可放大、缩放、查看与复制源码。

## 能力与声明

- **接管内容**：正文标签 `card`（`<card>…</card>`）；代码块 `mermaid`、`mmd`
- **附带文件**：`ui/mermaid.min.js`（真有流程图时才按需请求）
- **技能**：`skills/cards/SKILL.md`（精简速查 + 本地计算说明）与 `skills/cards/reference.md`（完整属性参考），均由构建脚本基于 `src/skill/*.md` 与 `simple-intelligent-ui/prompt` 自动生成，声明为依赖界面 `requiredBySkills: ["cards"]`
- **声明动作**：`message`、`open-link`、`expand`、`draft`、`remote-images`（外部图片点击后才加载）
- **联网域名**：无
- **MCP 服务**：无（纯界面插件，设备离线时同样可用）

## 构建与测试

```bash
cd cards
pnpm install
pnpm run build     # 生成自包含 ui/index.html（≤ 1 MiB）、ui/mermaid.min.js、skills/cards/{SKILL,reference}.md 与 THIRD_PARTY_LICENSES.txt
pnpm test          # 运行节点单测、技能校验、组件协议测试与全部官方示例渲染测试
pnpm run typecheck # TypeScript 类型检查

# 在真实 SurfaceFrame 中运行 Playwright 端到端检查（需提供本地 agentre 仓库路径，且已安装其 frontend 与 e2e 依赖）
AGENTRE_REPO=/path/to/agentre pnpm run test:e2e
```
