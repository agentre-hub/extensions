// 极简 MCP stdio 服务端实现（零依赖，换行分隔 JSON-RPC 2.0）。

import type { Readable, Writable } from 'node:stream';

import { errorInfo } from './errors.ts';

export const PROTOCOL_VERSION = '2025-11-25';

const SUPPORTED_VERSIONS = new Set([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);

export type ToolArgs = Record<string, unknown>;

export interface Tool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: object;
  annotations?: object;
  _meta?: object;
  /** 参数来自宿主，未按 inputSchema 校验。 */
  handler(args: ToolArgs): unknown;
}

export interface Resource {
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
  _meta?: object;
  read(uri: string): unknown;
}

export interface ServeOptions {
  name: string;
  version: string;
  instructions?: string;
  tools?: Tool[];
  resources?: Resource[];
  input?: Readable;
  output?: Writable;
  onClose?: () => void;
}

interface RequestMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: { protocolVersion?: unknown; name?: unknown; arguments?: ToolArgs; uri?: unknown };
}

function negotiateVersion(requested: unknown): string {
  if (typeof requested !== 'string' || !requested) {
    return PROTOCOL_VERSION;
  }
  if (SUPPORTED_VERSIONS.has(requested)) {
    return requested;
  }
  // 接受任意早于当前版本的标准日期格式协议号，以兼容旧宿主。
  if (/^\d{4}-\d{2}-\d{2}$/.test(requested) && requested <= PROTOCOL_VERSION) {
    return requested;
  }
  return PROTOCOL_VERSION;
}

function formatToolResult(value: unknown): object {
  if (value && typeof value === 'object' && 'content' in value && Array.isArray(value.content)) {
    return value;
  }
  if (typeof value === 'string') {
    return { content: [{ type: 'text', text: value }] };
  }
  if (value === undefined || value === null) {
    return { content: [{ type: 'text', text: '' }] };
  }
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

interface ResourceItem {
  uri: string;
  text?: string;
  mimeType?: string;
}

function formatResourceContents(uri: string, mimeType: string | undefined, value: unknown): object {
  if (value && typeof value === 'object' && 'contents' in value && Array.isArray(value.contents)) {
    return { contents: value.contents };
  }
  if (typeof value === 'string') {
    const item: ResourceItem = { uri, text: value };
    if (mimeType) item.mimeType = mimeType;
    return { contents: [item] };
  }
  if (value && typeof value === 'object') {
    const item: ResourceItem = { uri, ...value };
    if (!item.mimeType && mimeType) item.mimeType = mimeType;
    return { contents: [item] };
  }
  const item: ResourceItem = { uri, text: '' };
  if (mimeType) item.mimeType = mimeType;
  return { contents: [item] };
}

function serializeToolDef(tool: Tool): object {
  const def: Partial<Tool> = {
    name: tool.name,
    description: tool.description || '',
    inputSchema: tool.inputSchema || { type: 'object', properties: {} },
  };
  if (tool.title !== undefined) def.title = tool.title;
  if (tool.annotations !== undefined) def.annotations = tool.annotations;
  if (tool._meta !== undefined) def._meta = tool._meta;
  return def;
}

function serializeResourceDef(res: Resource): object {
  const def: Partial<Resource> = {
    uri: res.uri,
    name: res.name || res.uri,
  };
  if (res.description !== undefined) def.description = res.description;
  if (res.mimeType !== undefined) def.mimeType = res.mimeType;
  if (res._meta !== undefined) def._meta = res._meta;
  return def;
}

/** 启动基于 stdio 的 MCP 服务。 */
export function serve(opts: ServeOptions): { close(): void } {
  const {
    name,
    version,
    instructions,
    tools = [],
    resources = [],
    input = process.stdin,
    output = process.stdout,
    onClose,
  } = opts;

  const toolMap = new Map(tools.map((t) => [t.name, t]));
  const resourceMap = new Map(resources.map((r) => [r.uri, r]));

  let closed = false;
  let buffer = '';

  function sendRaw(obj: object): void {
    if (closed || output.destroyed || output.writableEnded) return;
    output.write(JSON.stringify(obj) + '\n');
  }

  function sendResult(id: unknown, result: object): void {
    sendRaw({ jsonrpc: '2.0', id, result });
  }

  function sendError(id: unknown, code: number, message: string): void {
    sendRaw({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
  }

  async function handleMessage(msg: RequestMessage | null): Promise<void> {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
      if (msg && msg.id !== undefined) {
        sendError(msg.id, -32600, '无效的 JSON-RPC 请求');
      }
      return;
    }

    const { id, method, params } = msg;
    const isNotification = id === undefined;

    if (typeof method !== 'string') {
      if (!isNotification) {
        sendError(id, -32600, '缺少 method 字段');
      }
      return;
    }

    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return;
    }

    if (isNotification) {
      return;
    }

    switch (method) {
      case 'initialize': {
        const capabilities: { tools?: object; resources?: object } = {};
        if (tools.length > 0) capabilities.tools = {};
        if (resources.length > 0) capabilities.resources = {};
        const result: { instructions?: string; [key: string]: unknown } = {
          protocolVersion: negotiateVersion(params?.protocolVersion),
          capabilities,
          serverInfo: { name: name || 'agentre-plugin', version: version || '0.1.0' },
        };
        if (instructions) result.instructions = instructions;
        sendResult(id, result);
        return;
      }

      case 'ping': {
        sendResult(id, {});
        return;
      }

      case 'tools/list': {
        sendResult(id, { tools: tools.map(serializeToolDef) });
        return;
      }

      case 'tools/call': {
        const toolName = params?.name;
        const tool = typeof toolName === 'string' ? toolMap.get(toolName) : undefined;
        if (!tool) {
          sendError(id, -32602, `未知工具：${String(toolName || '')}`);
          return;
        }
        try {
          const res = await tool.handler(params?.arguments || {});
          sendResult(id, formatToolResult(res));
        } catch (err) {
          const { message } = errorInfo(err);
          const text =
            typeof message === 'string' && message.trim()
              ? message.trim()
              : '工具执行失败，请检查插件配置与日志后重试';
          sendResult(id, {
            isError: true,
            content: [{ type: 'text', text }],
          });
        }
        return;
      }

      case 'resources/list': {
        sendResult(id, { resources: resources.map(serializeResourceDef) });
        return;
      }

      case 'resources/read': {
        const uri = params?.uri;
        const res = typeof uri === 'string' ? resourceMap.get(uri) : undefined;
        if (typeof uri !== 'string' || !res) {
          sendError(id, -32002, `未找到资源：${String(uri || '')}`);
          return;
        }
        try {
          const content = await res.read(uri);
          sendResult(id, formatResourceContents(uri, res.mimeType, content));
        } catch (err) {
          const { message } = errorInfo(err);
          const text =
            typeof message === 'string' && message.trim()
              ? message.trim()
              : '读取资源失败，请稍后重试';
          sendError(id, -32603, text);
        }
        return;
      }

      default: {
        sendError(id, -32601, `不支持的方法：${method}`);
      }
    }
  }

  function onData(chunk: string | Buffer): void {
    buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let newlineIndex;
    while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (!line) continue;
      let parsed: RequestMessage | null;
      try {
        parsed = JSON.parse(line) as RequestMessage | null;
      } catch {
        sendError(null, -32700, 'JSON 解析失败');
        continue;
      }
      Promise.resolve(handleMessage(parsed)).catch(() => {
        if (parsed && parsed.id !== undefined) {
          sendError(parsed.id, -32603, '内部错误');
        }
      });
    }
  }

  function cleanup(): void {
    if (closed) return;
    closed = true;
    input.off('data', onData);
    input.off('end', cleanup);
    input.off('close', cleanup);
    if (typeof onClose === 'function') {
      try {
        onClose();
      } catch {
        // 关闭清理失败不再抛出
      }
    }
  }

  input.on('data', onData);
  input.on('end', cleanup);
  input.on('close', cleanup);
  if (typeof input.resume === 'function') {
    input.resume();
  }

  return {
    close: cleanup,
  };
}
