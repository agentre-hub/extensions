// Telegram 官方插件入口：提供隐藏的 agentre_events 工具并启动长轮询接收私聊与按钮回调。

import { serve } from '../../lib/mcp-stdio.ts';
import { createTelegramRuntime } from './telegram-client.ts';

const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const apiBase = (process.env.TELEGRAM_API_BASE || '').trim() || undefined;
const dataDir = (process.env.PLUGIN_DATA || '').trim();

const runtime = token
  ? createTelegramRuntime({ token, apiBase, dataDir })
  : null;

if (runtime) {
  runtime.startPolling();
}

serve({
  name: 'telegram',
  version: '0.1.0',
  tools: [
    {
      name: 'agentre_events',
      title: '接收 Agentre 事件',
      description: '向已绑定的 Telegram 私聊推送通知与审批按钮',
      inputSchema: {
        type: 'object',
        properties: {
          events: { type: 'array', items: { type: 'object' } },
          context: { type: 'object' },
        },
        required: ['events'],
      },
      _meta: { ui: { visibility: [] } },
      handler: async ({ events, context }) => {
        if (!runtime) {
          throw new Error('未配置 TELEGRAM_BOT_TOKEN，请在插件设置中填写机器人令牌后重试。');
        }
        return runtime.handleEvents(events, context);
      },
    },
  ],
  onClose: () => {
    runtime?.stop();
  },
});
