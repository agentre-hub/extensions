# GitHub 插件

通过 GitHub Personal Access Token（个人访问令牌）让 agent 搜索仓库与代码、读取文件、查看与操作 Issue、Pull Request 和通知。

## 配置步骤

1. 在 GitHub 打开 **Settings → Developer settings → Personal access tokens**，创建 Fine-grained token 或 Classic token：
   - 仅查看仓库与代码：授予目标仓库的 `Contents`、`Metadata`、`Issues`、`Pull requests` 只读权限。
   - 需要创建/回复 Issue、评审或合并 PR：授予对应的读写权限；查看通知需要 `notifications` 权限。
2. 在 Agentre 插件设置中将生成的令牌填入 **个人访问令牌（`TOKEN`）**，并勾选要写入的在线设备。令牌仅保存在设备本地，不会同步到服务器。
3. 如使用 GitHub Enterprise Server，可将 **API 地址（`API_BASE`）** 改为对应实例的 REST API 根路径（例如 `https://github.example.com/api/v3`）。
4. 在「授权」页为需要使用的 agent 开启本插件，并按需配置只读与写操作工具的审批权限。

## 提供的工具

- **只读**：`search_repositories`、`get_file`、`search_code`、`list_issues`、`get_issue`、`list_pull_requests`、`get_pull_request`、`list_notifications`
- **写操作**：`create_issue`、`comment_issue`、`update_issue`、`create_pull_request`、`review_pull_request`、`merge_pull_request`
