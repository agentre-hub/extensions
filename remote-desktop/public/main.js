// 占位页：走完握手，显示桌面名称与大小，或失败的原因。

const zh = navigator.language.startsWith('zh');
const TEXT = zh
  ? {
    connecting: (at) => `正在连接 ${at}…`,
    connected: (name, w, h) => `已连接：${name}（${w}×${h}）`,
    unreachable: '连不上这台桌面',
    auth_failed: '密码不对',
    unsupported_security: '不支持这种验证方式',
    disconnected: '对方断开了连接',
    password_required: '这台桌面需要密码',
    protocol_error: '对方不是 VNC 服务器',
    rejected: '对方拒绝了连接',
    busy: '打开的画面太多',
    lost: '连接已断开',
  }
  : {
    connecting: (at) => `Connecting to ${at}…`,
    connected: (name, w, h) => `Connected: ${name} (${w}×${h})`,
    unreachable: 'Can’t reach this desktop',
    auth_failed: 'Wrong password',
    unsupported_security: 'Unsupported authentication method',
    disconnected: 'The desktop closed the connection',
    password_required: 'This desktop needs a password',
    protocol_error: 'Not a VNC server',
    rejected: 'The desktop refused the connection',
    busy: 'Too many open screens',
    lost: 'Disconnected',
  };

const status = document.getElementById('status');
document.documentElement.lang = zh ? 'zh-CN' : 'en';
document.title = zh ? '远程桌面' : 'Remote Desktop';

const target = await (await fetch('./api/target')).json();
status.textContent = TEXT.connecting(`${target.host}:${target.port}`);

const url = new URL('./ws', location.href);
url.protocol = url.protocol.replace('http', 'ws');
const ws = new WebSocket(url);
ws.binaryType = 'arraybuffer';

let pending = new Uint8Array(0);
let wake = () => {};
ws.onmessage = ({ data }) => {
  const next = new Uint8Array(pending.length + data.byteLength);
  next.set(pending);
  next.set(new Uint8Array(data), pending.length);
  pending = next;
  wake();
};
ws.onclose = ({ reason }) => {
  const { error = 'lost', methods } = reason ? JSON.parse(reason) : {};
  status.textContent = methods ? `${TEXT[error]}: ${methods.join(', ')}` : TEXT[error];
};

async function read(n) {
  while (pending.length < n) await new Promise((resolve) => { wake = resolve; });
  const bytes = pending.slice(0, n);
  pending = pending.slice(n);
  return new DataView(bytes.buffer);
}

ws.send(await read(12));
await read((await read(1)).getUint8(0));
ws.send(new Uint8Array([1]));
await read(4);
ws.send(new Uint8Array([1]));
const init = await read(24);
const name = new TextDecoder().decode(await read(init.getUint32(20)));
status.textContent = TEXT.connected(name, init.getUint16(0), init.getUint16(2));
