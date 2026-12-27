// ntfy 官方插件入口：仅接收 Agentre 事件并推送到指定 ntfy 主题，不申请回调能力。

import { serve } from '../../lib/mcp-stdio.ts';
import { createNtfyPublisher } from './ntfy-client.ts';

const serverUrl = (process.env.NTFY_SERVER_URL || 'https://ntfy.sh').trim();
const topic = (process.env.NTFY_TOPIC || '').trim();
const token = (process.env.NTFY_TOKEN || '').trim();
const dataDir = (process.env.PLUGIN_DATA || '').trim();

const publisher = topic
  ? createNtfyPublisher({ serverUrl, topic, token, dataDir })
  : null;

serve({
  name: 'ntfy',
  version: '0.1.0',
  tools: [
    {
      name: 'agentre_events',
      title: '接收 Agentre 事件',
      description: '将 Agentre 事件推送到 ntfy 主题',
      inputSchema: {
        type: 'object',
        properties: {
          events: { type: 'array', items: { type: 'object' } },
          context: { type: 'object' },
        },
        required: ['events'],
      },
      _meta: { ui: { visibility: [] } },
      handler: async ({ events }) => {
        if (!publisher) {
          throw new Error('未配置 NTFY_TOPIC，请在插件设置中填写 ntfy 主题后重试。');
        }
        // ntfy 面向主题广播，忽略 context.people
        return publisher.handleEvents(events);
      },
    },
  ],
  onClose: () => {
    publisher?.stop();
  },
});
