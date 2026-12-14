# Agentre 官方插件与应用（extensions）

本仓库是 Agentre 的官方扩展来源，集中维护官方插件（遵循 Agent Plugins 1.0 + `com.agentrehub` 扩展字段）、官方程序应用，以及供桌面端、agentred 和控制台读取的索引文件 `index.json` 与 `catalog.json`。

## 添加为市场来源

Agentre 内置本仓库为官方来源。如需手动添加（用于开发、镜像或自建分支）：

- 在「插件 → 市场 → 来源」中添加本仓库的 Git 地址（含 `index.json`）；
- 或直接添加 `catalog.json` 的 HTTPS Raw 地址（以 `.json` 结尾的索引）。

## 开发与测试

本仓库的插件与应用除个别构建产物外均遵循零外部运行时依赖、ESM 与 Node.js 内置测试运行器（`node --test`）：

```bash
# 运行状态面板与校验脚本的单元测试（清除当前宿主可能注入的 agrctl 环境变量）
env -u AGENTRE_CTL_ENDPOINT -u AGENTRE_CTL_TOKEN node --test status-panel scripts

# 修改根 lib/ 公共模块后同步到各插件目录
node lib/sync.mjs

# 根据 index.json 重新生成市场目录 catalog.json
node scripts/build-catalog.mjs

# 校验 index.json、全部清单、符号链接、lib 副本与 catalog.json 新鲜度
node scripts/check.mjs
```

## 目录结构

```text
.
├── index.json            # 市场入口索引（声明全部插件与应用的 id 和相对路径）
├── catalog.json          # 由 scripts/build-catalog.mjs 生成的扁平目录摘要（供 HTTPS 索引读取）
├── lib/                  # 跨插件复用的公共模块（sync.mjs 负责同步到各插件目录）
├── scripts/              # 目录生成与仓库一致性校验脚本及测试
├── telegram/             # 官方插件：Telegram
├── feishu/               # 官方插件：飞书
├── ntfy/                 # 官方插件：ntfy
├── github/               # 官方插件：GitHub
├── linear/               # 官方插件：Linear
├── browser/              # 官方插件：本机浏览器
├── database/             # 官方插件：数据库查询
└── status-panel/         # 官方应用：状态面板
```

## 收录清单

### 插件（Plugins）

- `telegram`：在 Telegram 私聊中接收 Agentre 会话通知、直接回复 agent、按钮审批与开启新会话。
- `feishu`：通过飞书长连接接收通知、交互卡片一键审批、回复会话与开启新会话（固定在单台设备运行）。
- `ntfy`：将 Agentre 会话完成、等待审批、失败与应用停止事件推送到 ntfy 主题。
- `github`：使用个人访问令牌查询与管理 GitHub 仓库、代码、Issue、Pull Request 与通知。
- `linear`：连接 Linear 官方远程 MCP 服务（支持 OAuth 登录），查看与管理任务、项目与周期。
- `browser`：经 Chrome 144+ 远程调试授权查看与操作本机正在使用的标签页。
- `database`：在只读事务中查询 PostgreSQL 与 MySQL 数据库，并在可排序表格页面中分析结果。

### 应用（Apps）

- `status-panel`：定时巡检网址可用性、展示 24 小时历史趋势，支持经 `agrctl` 请 agent 协助排查，并对分享访客自动提供只读视图。
