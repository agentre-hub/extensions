// 进程入口：由 app.json 的 run 启动，网页在打包后的同级目录 public 里。

import { fileURLToPath } from 'node:url';

import { createRemoteDesktop, SettingsError } from './app.ts';

try {
  const app = await createRemoteDesktop(process.env, { publicDir: fileURLToPath(new URL('./public', import.meta.url)) });
  const shutdown = () => app.close().then(() => process.exit(0));
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
} catch (err) {
  const { code, message, stack } = err as NodeJS.ErrnoException;
  process.stderr.write(`远程桌面没有启动：${err instanceof SettingsError || code ? message : stack}\n`);
  process.exit(1);
}
