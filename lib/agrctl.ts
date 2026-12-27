// agrctl 命令行调用封装：使用 execFile（不经由 shell）执行绑定、发送、审批与查询。

import { execFile } from 'node:child_process';

import type { PendingRequest } from './events.ts';

const ALREADY_HANDLED_RE = /already|handled|resolved|expired|not\s+found|已处理|已过期|不存在/i;
const NOT_BOUND_RE = /not_bound|not\s+bound|未绑定/i;
const AGENT_NOT_ALLOWED_RE = /agent_not_allowed|agent\s+not\s+allowed|未授权.*agent/i;
const NOT_ALLOWED_RE = /not_allowed|not\s+allowed|cannot\s+call|不允许|未开启/i;
const BUSY_RE = /\bbusy\b|too\s+many\s+concurrent|并发|同时最多/i;
const OFFLINE_RE = /\boffline\b|unreachable|not\s+running|离线|无法连接/i;

const KNOWN_CODES = new Set([
  'not_bound',
  'not_allowed',
  'agent_not_allowed',
  'busy',
  'offline',
  'already_handled',
]);

function extractJsonCode(text: string): string {
  const trimmed = String(text || '').trim();
  if (!trimmed || !trimmed.startsWith('{')) return '';
  try {
    const parsed = JSON.parse(trimmed) as { code?: unknown; error?: { code?: unknown } } | null;
    const raw = typeof parsed?.code === 'string'
      ? parsed.code
      : (typeof parsed?.error?.code === 'string' ? parsed.error.code : '');
    return raw.trim().toLowerCase();
  } catch {
    return '';
  }
}

function classifyErrorCode(exitCode: number, stderr: string, stdout: string): string {
  if (exitCode === 3) return 'not_bound';
  const jsonCode = extractJsonCode(stderr) || extractJsonCode(stdout);
  if (jsonCode && KNOWN_CODES.has(jsonCode)) return jsonCode;
  if (jsonCode === 'expired' || jsonCode === 'not_found') return 'already_handled';

  const text = String(stderr || '');
  if (NOT_BOUND_RE.test(text)) return 'not_bound';
  if (AGENT_NOT_ALLOWED_RE.test(text)) return 'agent_not_allowed';
  if (NOT_ALLOWED_RE.test(text)) return 'not_allowed';
  if (BUSY_RE.test(text)) return 'busy';
  if (OFFLINE_RE.test(text)) return 'offline';
  if (ALREADY_HANDLED_RE.test(text)) return 'already_handled';
  return 'unknown';
}

export class AgrctlError extends Error {
  exitCode: number;
  stderr: string;
  code: string;
  notBound: boolean;
  alreadyHandled: boolean;

  constructor(
    message: string,
    { exitCode = 1, stderr = '', stdout = '', code }: {
      exitCode?: number;
      stderr?: string;
      stdout?: string;
      code?: string;
    } = {},
  ) {
    super(message);
    this.name = 'AgrctlError';
    this.exitCode = exitCode;
    this.stderr = stderr;
    this.code = code || classifyErrorCode(exitCode, stderr, stdout);
    // 退出码 3 或 not_bound 表示该外部身份尚未绑定或已被解除绑定
    this.notBound = this.code === 'not_bound';
    this.alreadyHandled = this.code === 'already_handled';
  }
}

/** agrctl 的 JSON 输出；不同命令给出其中的一部分，不是 JSON 时原文放在 raw。 */
export interface AgrctlReply {
  conversationId?: string;
  state?: string;
  status?: string;
  ok?: boolean;
  stopped?: boolean;
  running?: boolean;
  droppedSteers?: number;
  raw?: string;
}

function parseMaybeJson(stdout: string): AgrctlReply {
  const trimmed = (stdout || '').trim();
  if (!trimmed) return {};
  try {
    return JSON.parse(trimmed) as AgrctlReply;
  } catch {
    return { raw: trimmed };
  }
}

export interface AnswerParams {
  session: string;
  requestId: string;
  as: string;
  allow?: boolean;
  deny?: boolean;
  text?: string;
}

export type Agrctl = ReturnType<typeof createAgrctl>;

/** 创建 agrctl 调用客户端。 */
export function createAgrctl(opts: { bin?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}) {
  const bin = opts.bin || 'agrctl';
  const timeoutMs = opts.timeoutMs ?? 30000;

  function run(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(
        bin,
        args,
        {
          env: opts.env || process.env,
          timeout: timeoutMs,
          maxBuffer: 4 * 1024 * 1024,
        },
        (err, stdout, stderr) => {
          if (err) {
            const exitCode = typeof err.code === 'number' ? err.code : 1;
            const errText = String(stderr || '').trim();
            const outText = String(stdout || '').trim();
            const msg = errText || err.message || 'agrctl 执行失败';
            reject(new AgrctlError(msg, { exitCode, stderr: errText, stdout: outText }));
            return;
          }
          resolve(String(stdout || ''));
        },
      );
    });
  }

  return {
    /** 兑换 6 位绑定验证码。 */
    async bind({ code, as, name }: { code: string; as: string; name: string }) {
      const stdout = await run(['bind', '--code', String(code), '--as', String(as), '--name', String(name || as)]);
      return parseMaybeJson(stdout);
    },

    /** 使用指定 agent 开启新会话。 */
    async sendNew({ agent, as, text, wait = false }: {
      agent: string;
      as: string;
      text: string;
      wait?: boolean;
    }): Promise<AgrctlReply> {
      const args = ['send', '--agent', String(agent), '--as', String(as), '-o', 'json'];
      if (wait) args.push('--wait');
      args.push('--', String(text));
      const stdout = await run(args);
      const parsed = parseMaybeJson(stdout);
      if (parsed.conversationId) return parsed;
      if (parsed.raw) return { conversationId: parsed.raw };
      return parsed;
    },

    /** 向已有会话发送消息。 */
    async sendSession({ session, as, text, steer = false }: {
      session: string;
      as: string;
      text: string;
      steer?: boolean;
    }) {
      const args = ['send', '--session', String(session), '--as', String(as)];
      if (steer) args.push('--steer');
      args.push('-o', 'json', '--', String(text));
      const stdout = await run(args);
      return parseMaybeJson(stdout);
    },

    /** 查询会话当前等待中的审批或提问。 */
    async pending({ session, as }: { session: string; as?: string }): Promise<AgrctlReply | PendingRequest[]> {
      const args = ['pending', '--session', String(session)];
      if (as) args.push('--as', String(as));
      args.push('-o', 'json');
      const stdout = await run(args);
      return parseMaybeJson(stdout);
    },

    /** 回答等待中的审批或提问（专用身份一律按单次允许）。 */
    async answer({ session, requestId, as, allow = false, deny = false, text }: AnswerParams) {
      const args = ['answer', String(session), String(requestId)];
      if (allow) {
        args.push('--allow');
      } else if (deny) {
        args.push('--deny');
      } else if (text !== undefined) {
        args.push('--text', String(text));
      } else {
        throw new Error('answer 需要指定 allow、deny 或 text');
      }
      args.push('--as', String(as));
      const stdout = await run(args);
      return parseMaybeJson(stdout);
    },

    /** 停止正在运行的回合（专用身份仅允许停止本插件发起的会话）。 */
    async stop({ session, as }: { session: string; as: string }) {
      const args = ['stop', String(session), '--as', String(as), '-o', 'json'];
      const stdout = await run(args);
      return parseMaybeJson(stdout);
    },
  };
}
