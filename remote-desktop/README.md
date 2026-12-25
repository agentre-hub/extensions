# 远程桌面

在对话旁边查看并操作一台 VNC 桌面。页面经 WebSocket 连到本应用，本应用再连到设置里的 VNC 服务器。需要 Node.js 20.12 或更高版本，没有第三方依赖。

## 设置 / Settings

| 设置项 | 说明 | Description |
| --- | --- | --- |
| 地址 `VNC_HOST` | VNC 服务器的主机名或 IP，不带协议和端口，默认 `127.0.0.1` | Host name or IP of the VNC server, without scheme or port. Default `127.0.0.1` |
| 端口 `VNC_PORT` | 默认 `5900`；显示编号 `:1` 对应 `5901` | Default `5900`; display `:1` is `5901` |
| 密码 `VNC_PASSWORD` | 只保存在这台设备上，没有密码就留空；VNC 只用前 8 个字符 | Stored only on this device; leave empty if none. VNC uses the first 8 characters |

支持无密码与 VNC 密码验证。VeNCrypt、RA2、Apple 远程桌面等其他方式不支持：请在 VNC 服务器上另外开启 VNC 密码验证。

VNC 本身不加密画面和输入。VNC 服务器在另一台机器上时，请只在可信网络里使用，或先用 SSH 隧道转到本机。

## 安全边界

- 每个请求（页面、静态资源、接口、WebSocket 升级）都要带 Agentre 写入的访问凭据，否则一律 403；没有凭据时应用不启动。
- 只在 `127.0.0.1` 监听。连接目标只来自上面的设置，网址参数、请求头和消息都改不了。
- 密码只在应用里用来回答 VNC 的验证。页面看到的是一台「RFB 3.8、无需验证」的桌面，拿不到密码、验证数据和服务器原本的验证方式列表；不支持时只告知方式名称。
- 从 ClientInit 起，两个方向都原样转发，不解析也不修改。
- 每条连接在应用里最多排几百 KB：一边读得慢，就停读另一边；连续一两分钟不收数据按断开处理。

## 页面接口

- `GET /api/target`：`{ "host": string, "port": number }`，用来显示正在连哪台。
- `WebSocket /ws`：只收发二进制帧，不用子协议；发文本帧会以 1003 关闭。验证完成后才收到第一帧，之后是标准的 RFB 3.8（安全方式只有 1，无需验证）。
- 失败时用关闭码说明原因，`reason` 是 JSON `{ "error": string, "methods"?: string[] }`：

| 关闭码 | `error` | 含义 | 自动重连 |
| --- | --- | --- | --- |
| 4001 | `unreachable` | 连不上：没人监听、域名解析失败、超时 | 可以 |
| 4002 | `auth_failed` | 密码不对 | 不要：多试几次会被 VNC 服务器拉黑 |
| 4003 | `unsupported_security` | 不支持这种验证方式，`methods` 是对方提供的方式名称 | 不要 |
| 4004 | `disconnected` | 对方断开了连接 | 可以 |
| 4005 | `password_required` | 对方要密码，设置里没有填 | 不要 |
| 4006 | `protocol_error` | 对方没有按 VNC 协议回应 | 不要 |
| 4007 | `rejected` | 对方拒绝连接，常见于密码错误次数过多 | 不要 |
| 4008 | `busy` | 同时打开的画面超过 16 个 | 可以 |
| 1001 | 无 | 应用正在停止 | 可以 |
| 1006 | 无 | 中途断线 | 可以 |

`public/` 里的文件原样提供，启动时读入一次；不能加载外部资源，也不能用内联脚本与样式标签。
