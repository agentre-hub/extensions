// 经 agrctl 调用 agent 进行异常排查、后台跟随进度、追问与停止。
// 应用使用宿主签发的专用凭据，不得传递 --as，也不打印或记录凭据与消息正文。

import { execFile } from 'node:child_process';

import { RequestError } from './request-error.ts';
import type { Investigation, InvestigationMessage, StateStore, Target } from './store.ts';

const NOT_GRANTED_RE = /not_allowed|not_granted|not\s+allowed|not\s+granted|unauthorized|forbidden|permission\s+denied|未获允许|未授权|未开启|不允许/i;
const BUSY_RE = /\bbusy\b|too\s+many\s+concurrent|并发|同时最多|正忙/i;
const NOT_FOUND_RE = /not_found|not\s+found|no\s+such\s+agent|unknown\s+agent|找不到|不存在/i;
const OFFLINE_RE = /\boffline\b|unreachable|econnrefused|enoent|not\s+running|无法连接|未登录/i;

export interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface RunOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** 执行一次 agrctl；失败也以结果返回，不抛错。 */
export type AgrctlRunner = (args: string[], opts?: RunOptions) => Promise<RunResult>;

/** agrctl 的 JSON 输出；不同命令给出其中的一部分。 */
interface AgrctlReply {
  code?: string;
  /** 会话失败时是说明文字，命令失败时是带 code 的对象。 */
  error?: { code?: string };
  status?: string;
  text?: string;
  session?: string;
  conversationId?: string;
  messages?: (Partial<InvestigationMessage> | null)[];
}

function defaultRunner(args: string[], { signal, timeoutMs = 45_000 }: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      'agrctl',
      args,
      {
        env: process.env,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        signal,
      },
      (err, stdout, stderr) => {
        if (err) {
          const exitCode = typeof err.code === 'number' ? err.code : 1;
          const errMsg = String(stderr || err.message || '').trim();
          resolve({ stdout: String(stdout || ''), stderr: errMsg, exitCode });
          return;
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || ''), exitCode: 0 });
      },
    );
  });
}

function parseJsonSafe(text: string): AgrctlReply | null {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as AgrctlReply | null;
  } catch {
    return null;
  }
}

function classifyAgrctlError(res: RunResult): string {
  const combined = `${res?.stderr || ''}\n${res?.stdout || ''}`;
  const parsed = parseJsonSafe(res?.stderr) || parseJsonSafe(res?.stdout);
  const code = String(parsed?.code || parsed?.error?.code || '').toLowerCase();

  if (code === 'not_allowed' || code === 'not_granted' || code === 'agent_not_allowed' || NOT_GRANTED_RE.test(combined)) {
    return 'not_allowed';
  }
  if (code === 'busy' || BUSY_RE.test(combined)) {
    return 'busy';
  }
  if (code === 'not_found' || NOT_FOUND_RE.test(combined)) {
    return 'not_found';
  }
  if (code === 'offline' || OFFLINE_RE.test(combined)) {
    return 'offline';
  }
  return 'unknown';
}

/** 把 agrctl 退出错误翻译为面向用户的中文说明与下一步指引。 */
export function formatAgrctlError(res: RunResult, agentName = ''): string {
  const kind = classifyAgrctlError(res);
  if (kind === 'not_allowed') {
    return '尚未获得使用 agent 的权限。请在 Agentre「应用 → 状态面板 → 设置」中开启「允许使用 agent」并勾选可用的 agent 后重试。';
  }
  if (kind === 'busy') {
    return '当前有过多排查任务正在运行（最多同时 3 个），请等待现有任务完成或停止后再试。';
  }
  if (kind === 'not_found') {
    const label = agentName ? `「${agentName}」` : '指定的';
    return `找不到${label} agent，或该 agent 未授权给此应用。请核对上方设置中的 agent 名称，并在 Agentre 应用设置中确认已勾选。`;
  }
  if (kind === 'offline') {
    return '无法连接到 Agentre 控制服务，请确认 Agentre 正在运行且已登录账号后重试。';
  }
  return '调用 agent 失败，请检查 Agentre 应用设置中的 agent 授权与运行状态后重试。';
}

/** 基于 5 分钟分桶历史与最近一次探测结果构造默认排查提示词。 */
export function buildDefaultPrompt(
  target: Pick<Target, 'name' | 'url' | 'lastState' | 'lastCheck' | 'history'>,
): string {
  const buckets = Array.isArray(target.history) ? target.history : [];
  let totalUp = 0;
  let totalDown = 0;
  for (const b of buckets) {
    totalUp += Number(b?.up || 0);
    totalDown += Number(b?.down || 0);
  }
  const totalChecks = totalUp + totalDown;
  const availability = totalChecks > 0
    ? `${((totalUp / totalChecks) * 100).toFixed(totalDown === 0 ? 0 : 1)}%`
    : '暂无数据';

  const recentBuckets = buckets.slice(-10).map((b) => {
    const time = new Date(b.at).toISOString();
    return `- ${time} 正常 ${b.up} 次，异常 ${b.down} 次，平均耗时 ${b.latencyMs}ms`;
  });

  const lines = [
    `请帮我排查监控目标「${target.name}」的当前状态：`,
    `- 地址：${target.url}`,
    `- 当前状态：${target.lastState === 'down' ? '访问异常' : (target.lastState === 'up' ? '运行正常' : '未知')}`,
    `- 近 24 小时统计：可用率 ${availability}（正常 ${totalUp} 次，异常 ${totalDown} 次，共 ${buckets.length} 个 5 分钟桶）`,
  ];
  if (target.lastCheck) {
    lines.push(
      `- 最近一次探测：HTTP ${target.lastCheck.status || '-'}，耗时 ${target.lastCheck.latencyMs}ms${target.lastCheck.error ? `，错误：${target.lastCheck.error}` : ''}`,
    );
  }
  if (recentBuckets.length > 0) {
    lines.push('- 最近 5 分钟分桶记录：', ...recentBuckets);
  }
  // 结果原样显示在面板的纯文本区域里，所以不要 Markdown。
  lines.push('请分析可能的原因并给出排查或恢复建议。用纯文本回答，先说结论，再列建议，300 字以内，不要用 Markdown 标题、表格或代码块。');
  return lines.join('\n');
}

function extractMessages(rawStdout: string): InvestigationMessage[] {
  const parsed = parseJsonSafe(rawStdout);
  const list = Array.isArray(parsed?.messages) ? parsed.messages : [];
  return list
    .filter((m): m is InvestigationMessage => m !== null && typeof m.text === 'string' && m.text.trim() !== '')
    .map((m) => ({
      role: m.role === 'user' ? 'user' : 'assistant',
      text: m.text,
    }));
}

function latestAssistantText(messages: InvestigationMessage[], fallback = ''): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant' && messages[i].text.trim()) {
      return messages[i].text;
    }
  }
  return fallback;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 创建 agent 排查控制器。 */
export function createAgentController(opts: {
  store: StateStore;
  runner?: AgrctlRunner;
  waitingPollMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
}) {
  const store = opts.store;
  const runner = opts.runner || defaultRunner;
  const waitingPollMs = opts.waitingPollMs ?? 5_000;
  const initialBackoffMs = opts.initialBackoffMs ?? 5_000;
  const maxBackoffMs = opts.maxBackoffMs ?? 60_000;

  const activeLoops = new Map<string, AbortController>();
  const startingTargets = new Set<string>();
  let disposed = false;

  function cancelLoop(targetId: string): void {
    const ctrl = activeLoops.get(targetId);
    if (ctrl) {
      ctrl.abort();
      activeLoops.delete(targetId);
    }
  }

  async function safeUpdate(targetId: string, patch: Partial<Investigation>, signal?: AbortSignal) {
    if (disposed || signal?.aborted) return null;
    if (!store.getTarget(targetId)) return null;
    return store.updateInvestigation(targetId, patch);
  }

  async function fetchMessages(conversationId: string, signal?: AbortSignal) {
    if (disposed || signal?.aborted) return null;
    const res = await runner(['messages', conversationId, '--last', '20', '-o', 'json'], {
      signal,
      timeoutMs: 15_000,
    });
    if (res.exitCode !== 0) return null;
    return extractMessages(res.stdout);
  }

  function startFollowLoop(targetId: string, conversationId: string): void {
    if (disposed || !conversationId) return;
    cancelLoop(targetId);
    const controller = new AbortController();
    activeLoops.set(targetId, controller);

    void (async () => {
      let backoffMs = initialBackoffMs;
      try {
        while (!controller.signal.aborted && !disposed) {
          const target = store.getTarget(targetId);
          if (!target || target.investigation?.conversationId !== conversationId) return;

          const waitRes = await runner(['wait', conversationId, '--timeout', '30s', '-o', 'json'], {
            signal: controller.signal,
            timeoutMs: 40_000,
          });
          if (controller.signal.aborted || disposed) return;

          const parsed = parseJsonSafe(waitRes.stdout);
          const status = parsed?.status || '';

          if (waitRes.exitCode === 5 || status === 'running') {
            backoffMs = initialBackoffMs;
            const partial = await fetchMessages(conversationId, controller.signal);
            if (partial && !controller.signal.aborted && !disposed) {
              await safeUpdate(targetId, {
                status: 'running',
                lastError: '',
                messages: partial,
                lastResult: latestAssistantText(partial, target.investigation?.lastResult || ''),
              }, controller.signal);
            }
            continue;
          }

          if (waitRes.exitCode === 4 || status === 'waiting') {
            backoffMs = initialBackoffMs;
            const messages = (await fetchMessages(conversationId, controller.signal)) || target.investigation?.messages || [];
            await safeUpdate(targetId, {
              status: 'waiting',
              lastError: 'agent 正在等待你的确认或输入，请在 Agentre 对话列表中打开该会话处理后继续。',
              lastResult: latestAssistantText(messages, parsed?.text || target.investigation?.lastResult || ''),
              messages,
            }, controller.signal);
            // waiting 状态下 agrctl wait 会立即返回，间隔轮询直到用户在 Agentre 中处理完成
            await sleepAbortable(waitingPollMs, controller.signal);
            continue;
          }

          if (waitRes.exitCode === 0 || status === 'idle') {
            const messages = (await fetchMessages(conversationId, controller.signal)) || target.investigation?.messages || [];
            await safeUpdate(targetId, {
              status: 'idle',
              lastError: '',
              lastResult: latestAssistantText(messages, parsed?.text || target.investigation?.lastResult || ''),
              messages,
            }, controller.signal);
            return;
          }

          if (status === 'stopped') {
            const messages = (await fetchMessages(conversationId, controller.signal)) || target.investigation?.messages || [];
            await safeUpdate(targetId, {
              status: 'stopped',
              lastError: '',
              lastResult: latestAssistantText(messages, parsed?.text || target.investigation?.lastResult || ''),
              messages,
            }, controller.signal);
            return;
          }

          if (status === 'failed') {
            const messages = (await fetchMessages(conversationId, controller.signal)) || target.investigation?.messages || [];
            await safeUpdate(targetId, {
              status: 'failed',
              lastError: parsed?.error ? `排查执行失败：${parsed.error}` : formatAgrctlError(waitRes, target.investigation?.agentName || ''),
              lastResult: latestAssistantText(messages, parsed?.text || target.investigation?.lastResult || ''),
              messages,
            }, controller.signal);
            return;
          }

          const errKind = classifyAgrctlError(waitRes);
          if (errKind === 'not_found' || errKind === 'not_allowed') {
            await safeUpdate(targetId, {
              status: 'failed',
              lastError: formatAgrctlError(waitRes, target.investigation?.agentName || ''),
            }, controller.signal);
            return;
          }

          // 临时性失败（如 offline / 连接抖动）：指数退避重试，避免误判为排查失败
          await sleepAbortable(backoffMs, controller.signal);
          backoffMs = Math.min(maxBackoffMs, backoffMs * 2);
        }
      } catch {
        // 取消或进程关闭时静默退出
      } finally {
        if (activeLoops.get(targetId) === controller) {
          activeLoops.delete(targetId);
        }
      }
    })();
  }

  return {
    resume() {
      if (disposed) return;
      for (const target of store.getState().targets) {
        const inv = target.investigation;
        if (inv && inv.conversationId && (inv.status === 'running' || inv.status === 'waiting')) {
          startFollowLoop(target.id, inv.conversationId);
        }
      }
    },

    cancel(targetId: string) {
      cancelLoop(targetId);
    },

    async investigate(targetId: string, { agentName, prompt }: { agentName?: unknown; prompt?: unknown } = {}) {
      const target = store.getTarget(targetId);
      if (!target) {
        throw new RequestError('找不到对应的监控目标', 404);
      }
      // 在 await 之前同步占位，防止同一目标并发或重复发起排查
      if (
        startingTargets.has(targetId)
        || target.investigation?.status === 'running'
        || target.investigation?.status === 'waiting'
      ) {
        throw new RequestError('该目标当前已有正在进行的排查会话，请等待完成或先停止后再试。', 409);
      }
      const chosenAgent = String(agentName || store.getState().settings.agentName || '').trim();
      if (!chosenAgent) {
        throw new RequestError('请先在上方填写要使用的 agent 名称并保存，再发起排查。', 400);
      }

      startingTargets.add(targetId);
      try {
        const text = String(prompt || '').trim() || buildDefaultPrompt(target);
        const res = await runner(['send', '--agent', chosenAgent, '-o', 'json', '--', text], {
          timeoutMs: 30_000,
        });
        if (disposed) return null;
        if (res.exitCode !== 0) {
          const message = formatAgrctlError(res, chosenAgent);
          await safeUpdate(targetId, {
            agentName: chosenAgent,
            status: 'failed',
            lastError: message,
          });
          throw new RequestError(message, 400);
        }

        const parsed: AgrctlReply = parseJsonSafe(res.stdout) || {};
        const conversationId = String(parsed.session || parsed.conversationId || '').trim();
        if (!conversationId) {
          const message = 'agent 未返回有效的会话标识，请检查 Agentre 状态后重试。';
          await safeUpdate(targetId, {
            agentName: chosenAgent,
            status: 'failed',
            lastError: message,
          });
          throw new RequestError(message, 502);
        }

        const inv = await safeUpdate(targetId, {
          conversationId,
          agentName: chosenAgent,
          status: 'running',
          lastError: '',
          lastResult: '',
          messages: [{ role: 'user', text }],
        });
        if (inv) {
          startFollowLoop(targetId, conversationId);
        }
        return inv;
      } finally {
        startingTargets.delete(targetId);
      }
    },

    async followUp(targetId: string, { text }: { text?: unknown } = {}) {
      const target = store.getTarget(targetId);
      if (!target) {
        throw new RequestError('找不到对应的监控目标', 404);
      }
      const conversationId = target.investigation?.conversationId;
      if (!conversationId) {
        throw new RequestError('该目标尚未发起排查会话，请先点击「让 agent 排查」。', 400);
      }
      const cleanText = String(text || '').trim();
      if (!cleanText) {
        throw new RequestError('请输入追问内容', 400);
      }
      const res = await runner(['send', '--session', conversationId, '-o', 'json', '--', cleanText], {
        timeoutMs: 30_000,
      });
      if (disposed) return null;
      if (res.exitCode !== 0) {
        // 追问失败仅返回错误，不覆盖已有排查状态与结论
        const message = formatAgrctlError(res, target.investigation?.agentName || '');
        throw new RequestError(message, 400);
      }
      const prevMessages = Array.isArray(target.investigation?.messages) ? target.investigation.messages : [];
      const inv = await safeUpdate(targetId, {
        status: 'running',
        lastError: '',
        messages: [...prevMessages, { role: 'user', text: cleanText }],
      });
      if (inv) {
        startFollowLoop(targetId, conversationId);
      }
      return inv;
    },

    async stop(targetId: string) {
      const target = store.getTarget(targetId);
      if (!target) {
        throw new RequestError('找不到对应的监控目标', 404);
      }
      const conversationId = target.investigation?.conversationId;
      if (!conversationId) {
        throw new RequestError('当前没有可停止的排查会话', 400);
      }
      const following = activeLoops.has(targetId);
      cancelLoop(targetId);
      const res = await runner(['stop', conversationId, '-o', 'json'], { timeoutMs: 15_000 });
      if (disposed) return null;
      if (res.exitCode !== 0) {
        // 没停成，会话还在跑：接着跟随，否则状态再也不会更新。
        if (following) startFollowLoop(targetId, conversationId);
        const message = formatAgrctlError(res, target.investigation?.agentName || '');
        throw new RequestError(message, 400);
      }
      const messages = (await fetchMessages(conversationId)) || target.investigation?.messages || [];
      return safeUpdate(targetId, {
        status: 'stopped',
        lastError: '',
        lastResult: latestAssistantText(messages, target.investigation?.lastResult || ''),
        messages,
      });
    },

    dispose() {
      disposed = true;
      for (const ctrl of activeLoops.values()) {
        ctrl.abort();
      }
      activeLoops.clear();
    },
  };
}
