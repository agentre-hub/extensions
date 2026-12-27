# 卡片与流程图插件（cards）

Agentre 官方界面插件，基于 `simple-intelligent-ui` 显示两种内容：`<card>` 标签画成交互式统计、图表、表单、检查清单与分步卡片；`mermaid` 与 `mmd` 代码块画成流程图、时序图等图示，边写边画，可放大、缩放、查看与复制源码。

## 能力与声明

- **接管内容**：正文标签 `card`（`<card>…</card>`）；代码块 `mermaid`、`mmd`
- **附带文件**：`ui/mermaid.min.js`（真有流程图时才按需请求）
- **技能**：`skills/cards/SKILL.md`（精简速查 + 本地计算说明）与 `skills/cards/reference.md`（完整属性参考），均由构建脚本基于 `src/skill/*.md` 与 `simple-intelligent-ui/prompt` 自动生成，写在 `card` 那一项接管的 `requiredBySkills` 里
- **声明动作**：`message`、`open-link`、`expand`、`draft`、`remote-images`（外部图片点击后才加载）
- **联网域名**：无
- **MCP 服务**：无（纯界面插件，设备离线时同样可用）

## 构建与测试

在仓库根目录运行：

```bash
pnpm install
pnpm build cards   # 生成自包含 ui/index.html（≤ 1 MiB）、ui/mermaid.min.js、skills/cards/{SKILL,reference}.md 与 THIRD_PARTY_LICENSES.txt
pnpm test:ui       # 组件测试与全部官方示例渲染测试
node --test 'cards/test/*.test.ts'   # 清单、技能与协议客户端测试，并核对产物与源码一致

# 在真实 SurfaceFrame 中运行 Playwright 端到端检查：需要本地 agentre 仓库并已安装其 frontend 依赖
pnpm exec playwright install chromium webkit
AGENTRE_REPO=/path/to/agentre pnpm test:e2e
```
