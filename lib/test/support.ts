// 各扩展测试共用的辅助。

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { createInterface } from 'node:readline';

/** 启动产物用的 node；CI 用它在声明支持的最低版本上再跑一遍。 */
export const RUNTIME_NODE = process.env.EXTENSION_NODE || process.execPath;

export async function waitFor(fn: () => unknown, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('等待条件超时');
}

/** 监听本机随机端口，返回访问地址。 */
export async function listenLocal(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('没有取得监听端口');
  return `http://127.0.0.1:${address.port}`;
}

export async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  await exited;
}

export interface RpcReply<T> {
  jsonrpc: string;
  id: number;
  result: T;
  error?: { code: number; message: string };
}

export interface InitializeResult {
  protocolVersion: string;
  capabilities: Record<string, unknown>;
  serverInfo: { name: string; version: string };
  instructions?: string;
}

export interface ToolsList {
  tools: {
    name: string;
    title?: string;
    description: string;
    inputSchema: { type: string; properties: Record<string, unknown>; required?: string[] };
    annotations?: Record<string, boolean>;
    _meta?: { ui?: { visibility?: string[]; resourceUri?: string } };
  }[];
}

export interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string; data?: string; mimeType?: string }[];
  structuredContent?: unknown;
}

/** 启动打包后的 MCP 服务，经 stdio 与它对话。T 是测试预期的结果形状。 */
export function startMcp(serverFile: string, env: NodeJS.ProcessEnv = {}) {
  const child = spawn(RUNTIME_NODE, [serverFile], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { stderr += chunk; });

  const pending = new Map<number, (reply: RpcReply<unknown>) => void>();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const reply = JSON.parse(line) as RpcReply<unknown>;
    pending.get(reply.id)?.(reply);
    pending.delete(reply.id);
  });

  let nextId = 1;
  function request<T>(method: string, params?: object): Promise<RpcReply<T>> {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`MCP 响应超时：${method}\n${stderr}`)), 10_000);
      pending.set(id, (reply) => {
        clearTimeout(timer);
        resolve(reply as RpcReply<T>);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  return {
    child,
    request,
    initialize: () =>
      request<InitializeResult>('initialize', { protocolVersion: '2025-11-25', capabilities: {} }),
    listTools: () => request<ToolsList>('tools/list'),
    callTool: (name: string, args: object) =>
      request<ToolResult>('tools/call', { name, arguments: args }),
    get stderr() { return stderr; },
    stop: () => stopChild(child),
  };
}

/** 取最后一项，没有时测试失败。 */
export function last<T>(list: T[]): T {
  if (list.length === 0) throw new Error('列表为空');
  return list[list.length - 1];
}
