// 飞书官方插件入口：提供隐藏的 agentre_events 工具并维护飞书长连接。

import { errorInfo } from '../../lib/errors.ts';
import { serve } from '../../lib/mcp-stdio.ts';
import { createFeishuRuntime } from './feishu-client.ts';

const appId = (process.env.FEISHU_APP_ID || '').trim();
const appSecret = (process.env.FEISHU_APP_SECRET || '').trim();
const apiBase = (process.env.FEISHU_API_BASE || '').trim() || undefined;
const dataDir = (process.env.PLUGIN_DATA || '').trim();

let runtime: ReturnType<typeof createFeishuRuntime> | null = null;
let startupError = '';

if (appId && appSecret) {
  try {
    runtime = createFeishuRuntime({ appId, appSecret, apiBase, dataDir });
    runtime.start();
  } catch (err) {
    startupError = errorInfo(err).message || '初始化飞书插件失败';
    process.stderr.write(`[feishu] ERROR: ${startupError}\n`);
  }
}

serve({
  name: 'feishu',
  version: '0.1.0',
  tools: [
    {
      name: 'agentre_events',
      title: '接收 Agentre 事件',
      description: '向已绑定的飞书单聊推送通知与交互审批卡片',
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
        if (startupError) {
          throw new Error(startupError);
        }
        if (!runtime) {
          throw new Error('未配置 FEISHU_APP_ID 或 FEISHU_APP_SECRET，请在插件设置中补全后重试。');
        }
        return runtime.handleEvents(events, context);
      },
    },
  ],
  onClose: () => {
    runtime?.stop();
  },
});
