import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { serve } from '../mcp-stdio.ts';
import type { ServeOptions } from '../mcp-stdio.ts';
import type { InitializeResult, RpcReply, ToolResult, ToolsList } from './support.ts';

interface ResourcesList {
  resources: { uri: string; name: string; _meta?: object }[];
}

interface ResourceContents {
  contents: { uri: string; text: string; mimeType?: string }[];
}

function createHarness(options: ServeOptions) {
  const input = new PassThrough();
  const output = new PassThrough();
  const responses: RpcReply<unknown>[] = [];
  let buf = '';

  output.setEncoding('utf8');
  output.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) responses.push(JSON.parse(line));
    }
  });

  const handle = serve({ ...options, input, output });

  async function send<T>(msg: { jsonrpc: string; id: number; method: string; params?: object }): Promise<RpcReply<T>> {
    const before = responses.length;
    input.write(JSON.stringify(msg) + '\n');
    const deadline = Date.now() + 2000;
    while (responses.length <= before) {
      if (Date.now() > deadline) {
        throw new Error(`等待响应超时: ${JSON.stringify(msg)}`);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    return responses[before] as RpcReply<T>;
  }

  /** 发一条通知，返回这段时间里多收到的回包数。 */
  async function notify(method: string): Promise<number> {
    const before = responses.length;
    input.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
    await new Promise((r) => setTimeout(r, 20));
    return responses.length - before;
  }

  return { input, output, responses, send, notify, close: () => handle.close() };
}

test('initialize 协商最新与旧版协议，ping 和通知按规范响应', async () => {
  const h = createHarness({
    name: 'demo',
    version: '0.1.0',
    instructions: '测试说明',
    tools: [
      {
        name: 'echo',
        title: '回显',
        description: '返回输入',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
        annotations: { readOnlyHint: true },
        _meta: { ui: { visibility: ['model'] } },
        handler: async (args) => args.text,
      },
    ],
    resources: [
      {
        uri: 'demo://info',
        name: '信息',
        mimeType: 'text/plain',
        _meta: { custom: true },
        read: async () => 'hello resource',
      },
    ],
  });

  try {
    const initNew = await h.send<InitializeResult>({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    });
    assert.equal(initNew.result.protocolVersion, '2025-11-25');
    assert.deepEqual(initNew.result.serverInfo, { name: 'demo', version: '0.1.0' });
    assert.equal(initNew.result.instructions, '测试说明');
    assert.ok(initNew.result.capabilities.tools);
    assert.ok(initNew.result.capabilities.resources);

    // 兼容旧协议版本
    const initOld = await h.send<InitializeResult>({
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {} },
    });
    assert.equal(initOld.result.protocolVersion, '2024-11-05');

    // notifications/initialized 不回包
    assert.equal(await h.notify('notifications/initialized'), 0);

    // ping
    const ping = await h.send({ jsonrpc: '2.0', id: 3, method: 'ping' });
    assert.deepEqual(ping.result, {});
  } finally {
    h.close();
  }
});

test('tools/list 与 tools/call 正常执行、保留 _meta、错误转为 isError', async () => {
  const h = createHarness({
    name: 'demo',
    version: '0.1.0',
    tools: [
      {
        name: 'agentre_events',
        description: '接收事件',
        inputSchema: { type: 'object', properties: { events: { type: 'array' } } },
        _meta: { ui: { visibility: [] } },
        handler: async ({ events }) => ({ received: Array.isArray(events) ? events.length : -1 }),
      },
      {
        name: 'fail_tool',
        description: '必定失败',
        inputSchema: { type: 'object' },
        handler: async () => {
          throw new Error('缺少配置，请在插件设置中补全后重试');
        },
      },
    ],
  });

  try {
    const list = await h.send<ToolsList>({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(list.result.tools.length, 2);
    assert.deepEqual(list.result.tools[0]._meta, { ui: { visibility: [] } });

    const ok = await h.send<ToolResult>({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'agentre_events', arguments: { events: [{ id: '1' }] } },
    });
    assert.equal(ok.result.isError, undefined);
    assert.equal(JSON.parse(ok.result.content[0].text).received, 1);

    const errRes = await h.send<ToolResult>({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'fail_tool', arguments: {} },
    });
    assert.equal(errRes.error, undefined);
    assert.equal(errRes.result.isError, true);
    assert.match(errRes.result.content[0].text, /缺少配置/);

    const unknownTool = await h.send<ToolResult>({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'no_such_tool', arguments: {} },
    });
    assert.equal(unknownTool.error?.code, -32602);
  } finally {
    h.close();
  }
});

test('resources/list、resources/read 与未知方法/坏 JSON 报错', async () => {
  const h = createHarness({
    name: 'demo',
    version: '0.1.0',
    resources: [
      {
        uri: 'demo://doc',
        name: '文档',
        mimeType: 'text/markdown',
        _meta: { ui: { csp: [] } },
        read: async () => '# 标题',
      },
    ],
  });

  try {
    const list = await h.send<ResourcesList>({ jsonrpc: '2.0', id: 1, method: 'resources/list' });
    assert.equal(list.result.resources.length, 1);
    assert.equal(list.result.resources[0].uri, 'demo://doc');
    assert.deepEqual(list.result.resources[0]._meta, { ui: { csp: [] } });

    const read = await h.send<ResourceContents>({
      jsonrpc: '2.0',
      id: 2,
      method: 'resources/read',
      params: { uri: 'demo://doc' },
    });
    assert.equal(read.result.contents[0].text, '# 标题');
    assert.equal(read.result.contents[0].mimeType, 'text/markdown');

    const missing = await h.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'resources/read',
      params: { uri: 'demo://missing' },
    });
    assert.equal(missing.error?.code, -32002);

    const badMethod = await h.send({ jsonrpc: '2.0', id: 4, method: 'unknown/method' });
    assert.equal(badMethod.error?.code, -32601);

    const before = h.responses.length;
    h.input.write('{not valid json\n');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h.responses.length, before + 1);
    assert.equal(h.responses[before].error?.code, -32700);
  } finally {
    h.close();
  }
});
