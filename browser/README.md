# 本机浏览器插件

通过 Chrome 144+ 自带的远程调试授权机制，让 agent 查看和操作当前正在运行的 Chrome 标签页。插件固定运行在桌面端所在设备上，整个进程生命周期内仅保持一条浏览器调试连接，减少重复授权弹窗。

## 配置步骤

1. 确保本机安装并运行 **Chrome 144 或更高版本**。
2. 在 Chrome 地址栏打开 `chrome://inspect/#remote-debugging`，开启远程调试开关。开启后 Chrome 会在默认用户数据目录下生成 `DevToolsActivePort` 文件。
3. 如使用自定义配置目录（非默认 Chrome 用户数据目录），可在插件设置中填写 **Chrome 用户数据目录（`CHROME_USER_DATA`）**；使用默认配置时留空即可。
4. 首次调用工具连接 Chrome 时，Chrome 会弹出远程调试授权确认框，点击 **允许** 即可建立连接；若不慎拒绝，可在重新调用工具时再次确认。
5. 在「授权」页为需要的 agent 开启本插件，并按需配置只读与操作类工具的审批档位。

## 安全边界

- 所有页面操作均需显式传入目标标签页 `target_id`，新开标签页在后台打开，不会干扰或切换其他标签页。
- 仅允许访问 `http://`、`https://` 与 `about:blank`，禁止打开 `file:`、`javascript:`、`chrome:` 等地址。
- 不启用 `Network` 域，不读取 Cookie、本地存储或已保存密码。
- 返回的网页文字均附带不可信内容提示并限制在 100 KB 以内；截图统一输出 JPEG 且上限 2 MB。
- 所有 CDP 请求均带 15 秒超时保护，遇到页面弹窗时自动关闭以避免阻塞。

## 提供的工具

- **只读**：`list_tabs`、`snapshot`、`screenshot`、`console_messages`
- **操作**：`open_tab`、`close_tab`、`navigate`、`click`、`type_text`、`press_key`、`evaluate`
