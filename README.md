# Agentre 官方插件与应用（extensions）

本仓库是 Agentre 的官方扩展来源，集中维护官方插件（遵循 Agent Plugins 1.0 + `com.agentrehub` 扩展字段）、官方程序应用，以及供桌面端、agentred 和控制台读取的索引文件 `index.json` 与 `catalog.json`。

## 添加为市场来源

Agentre 内置本仓库为官方来源。如需手动添加（用于开发、镜像或自建分支）：

- 在「插件 → 市场 → 来源」中添加本仓库的 Git 地址（含 `index.json`）；
- 或直接添加 `catalog.json` 的 HTTPS Raw 地址（以 `.json` 结尾的索引）。

## 开发与测试

源码与测试是 TypeScript，用 Vite 打包。安装后由用户设备上的 `node` 直接运行产物，不安装依赖也不构建，所以**产物要和源码一起提交**，CI 会重新构建并核对两者一致。

开发需要 Node.js 22.18 或更高版本（直接运行 `.ts`）和 pnpm；产物支持 Node.js 20（远程桌面从 20.12 起），飞书插件要求 22。

```bash
pnpm install                 # 依赖统一装在仓库根目录
pnpm build                   # 重新构建全部产物；pnpm build ntfy cards 只构建这几个
pnpm typecheck
pnpm test                    # 单元测试，其中端到端用例启动的是打包后的产物
pnpm test:ui                 # 卡片界面的组件测试
pnpm catalog                 # 改了任何清单、图标或界面产物后，重新生成 catalog.json
pnpm check                   # 校验 index.json、全部清单、符号链接、清单指向的文件与 catalog.json
```

只跑一个扩展的测试：`node --test 'ntfy/test/*.test.ts'`。在 Agentre 会话里运行时，先用 `env -u AGENTRE_CTL_ENDPOINT -u AGENTRE_CTL_TOKEN` 去掉宿主注入的 agrctl 环境变量。

Agentre 按 `plugin.json` 的 `version` 是否变化判断插件有没有更新：要让已安装的用户收到修复，必须改版本号；不改版本号的改动只影响之后新安装的用户。应用安装后没有更新检查。

## 目录结构

```text
.
├── index.json            # 市场入口索引（声明全部插件与应用的 id 和相对路径）
├── catalog.json          # 由 scripts/build-catalog.ts 生成的扁平目录摘要（供 HTTPS 索引读取）
├── lib/                  # 跨扩展复用的公共模块，构建时打进各扩展的产物
├── scripts/              # 构建、目录生成与仓库校验脚本及测试
├── telegram/             # 官方插件：Telegram
├── feishu/               # 官方插件：飞书
├── ntfy/                 # 官方插件：ntfy
├── github/               # 官方插件：GitHub
├── linear/               # 官方插件：Linear
├── browser/              # 官方插件：本机浏览器
├── database/             # 官方插件：数据库查询
├── cards/                # 官方界面插件：卡片与流程图
├── status-panel/         # 官方应用：状态面板
└── remote-desktop/       # 官方应用：远程桌面
```

带本地程序的扩展里，`src/server.ts` 是入口，`dist/server.mjs` 是产物，`mcp.json` 或 `app.json` 指向产物；`linear` 只有清单，没有代码。`remote-desktop` 的服务端入口是 `src/server/main.ts`，另有打包到 `dist/public/` 的网页，见它的 [README](remote-desktop/README.md#开发)。新增这类扩展时，把目录名加进 `scripts/build.ts` 的 `SERVERS`。

## 界面插件

插件可以在 `plugin.json` 的 `extensions.com.agentrehub.ui` 中声明界面部分，由桌面端与控制台共用：

- `api`：界面接口版本（当前为 `1`）。`entry`：入口网页（`.html`，最大 1 MiB）。`assets`：附带文件列表（单个最大 10 MiB，合计最大 20 MiB），路径均相对于插件目录，不允许越出插件目录。
- `claims`：接管的内容。`placement` 为 `tag` 时，名称只能以小写字母开头，仅含小写字母、数字与连字符，最长 32 个字符，且不能是标准网页标签名；为 `fence` 时按语言名匹配，不分大小写。至少声明一项；不认识的位置会被忽略，不影响安装。每一项可以带 `requiredBySkills`：教 agent 写这项内容的技能名称，必须对应 `skills/<名称>/SKILL.md`；这项内容不由本插件显示时，这些技能不提供给 agent。
- `actions`：需要的动作，可选 `message`、`open-link`、`call`、`expand`、`draft`、`remote-images`（显示任意 HTTPS 网站的图片）；声明 `call` 的插件必须提供 MCP 服务。
- `domains`：允许访问的网站（裸主机名或不含路径的 `https://` origin）。

只有界面、没有 MCP 服务与技能的插件同样合法。`pnpm check` 会按上述规则校验；`pnpm catalog` 会把规范化后的界面清单（含接管内容与动作）写入目录条目的 `manifest.ui`。

## 收录清单

### 插件（Plugins）

- `telegram`：在 Telegram 私聊中接收 Agentre 会话通知、直接回复 agent、按钮审批与开启新会话。
- `feishu`：通过飞书长连接接收通知、交互卡片一键审批、回复会话与开启新会话（固定在单台设备运行）。
- `ntfy`：将 Agentre 会话完成、等待审批、失败与应用停止事件推送到 ntfy 主题。
- `github`：使用个人访问令牌查询与管理 GitHub 仓库、代码、Issue、Pull Request 与通知。
- `linear`：连接 Linear 官方远程 MCP 服务（支持 OAuth 登录），查看与管理任务、项目与周期。
- `browser`：经 Chrome 144+ 远程调试授权查看与操作本机正在使用的标签页。
- `database`：在只读事务中查询 PostgreSQL 与 MySQL 数据库，并在可排序表格页面中分析结果。
- `cards`：把对话正文中的 `<card>` 标签显示成可交互的卡片（当场计算、表单、图表、多图查看与答复定格），把 `mermaid` 与 `mmd` 代码块画成流程图、时序图等图示（纯界面插件，设备离线时同样可用）。

### 应用（Apps）

- `status-panel`：定时巡检网址可用性、展示 24 小时历史趋势，支持经 `agrctl` 请 agent 协助排查，并对分享访客自动提供只读视图。
- `remote-desktop`：在对话旁边查看并操作一台 VNC 桌面，支持无密码与 VNC 密码验证；只接受经 Agentre 打开的请求，不能分享。
