// 极简 MCP stdio 服务端实现（零依赖，换行分隔 JSON-RPC 2.0）。

export const PROTOCOL_VERSION = '2025-11-25';

const SUPPORTED_VERSIONS = new Set([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);

function negotiateVersion(requested) {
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

function formatToolResult(value) {
  if (value && typeof value === 'object' && Array.isArray(value.content)) {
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

function formatResourceContents(uri, mimeType, value) {
  if (value && typeof value === 'object' && Array.isArray(value.contents)) {
    return { contents: value.contents };
  }
  if (typeof value === 'string') {
    const item = { uri, text: value };
    if (mimeType) item.mimeType = mimeType;
    return { contents: [item] };
  }
  if (value && typeof value === 'object') {
    const item = { uri, ...value };
    if (!item.mimeType && mimeType) item.mimeType = mimeType;
    return { contents: [item] };
  }
  const item = { uri, text: '' };
  if (mimeType) item.mimeType = mimeType;
  return { contents: [item] };
}

function serializeToolDef(tool) {
  const def = {
    name: tool.name,
    description: tool.description || '',
    inputSchema: tool.inputSchema || { type: 'object', properties: {} },
  };
  if (tool.title !== undefined) def.title = tool.title;
  if (tool.annotations !== undefined) def.annotations = tool.annotations;
  if (tool._meta !== undefined) def._meta = tool._meta;
  return def;
}

function serializeResourceDef(res) {
  const def = {
    uri: res.uri,
    name: res.name || res.uri,
  };
  if (res.description !== undefined) def.description = res.description;
  if (res.mimeType !== undefined) def.mimeType = res.mimeType;
  if (res._meta !== undefined) def._meta = res._meta;
  return def;
}

/**
 * 启动基于 stdio 的 MCP 服务。
 * @param {object} opts
 * @param {string} opts.name
 * @param {string} opts.version
 * @param {string} [opts.instructions]
 * @param {Array<object>} [opts.tools]
 * @param {Array<object>} [opts.resources]
 * @param {import('node:stream').Readable} [opts.input]
 * @param {import('node:stream').Writable} [opts.output]
 * @param {() => void} [opts.onClose]
 */
export function serve(opts) {
  const {
    name,
    version,
    instructions,
    tools = [],
    resources = [],
    input = process.stdin,
    output = process.stdout,
    onClose,
  } = opts || {};

  const toolMap = new Map(tools.map((t) => [t.name, t]));
  const resourceMap = new Map(resources.map((r) => [r.uri, r]));

  let closed = false;
  let buffer = '';

  function sendRaw(obj) {
    if (closed || output.destroyed || output.writableEnded) return;
    output.write(JSON.stringify(obj) + '\n');
  }

  function sendResult(id, result) {
    sendRaw({ jsonrpc: '2.0', id, result });
  }

  function sendError(id, code, message) {
    sendRaw({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
  }

  async function handleMessage(msg) {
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
        const capabilities = {};
        if (tools.length > 0) capabilities.tools = {};
        if (resources.length > 0) capabilities.resources = {};
        const result = {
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
          const text =
            err && typeof err.message === 'string' && err.message.trim()
              ? err.message.trim()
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
        if (!res) {
          sendError(id, -32002, `未找到资源：${String(uri || '')}`);
          return;
        }
        try {
          const content = await res.read(uri);
          sendResult(id, formatResourceContents(uri, res.mimeType, content));
        } catch (err) {
          const text =
            err && typeof err.message === 'string' && err.message.trim()
              ? err.message.trim()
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

  function onData(chunk) {
    buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let newlineIndex;
    while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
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

  function cleanup() {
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
