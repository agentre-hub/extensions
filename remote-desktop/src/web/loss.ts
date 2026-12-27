// 连接为什么断，以及隔多久再连。

// 错误码见 README「页面接口」。不在表里的都当作中途断线。
const RETRY = new Map<string | undefined, boolean>([
  ['unreachable', true],
  ['disconnected', true],
  ['busy', true],
  // 下面这些再连也一样；密码错误反复重试还会被 VNC 服务器拉黑。
  ['auth_failed', false],
  ['password_required', false],
  ['unsupported_security', false],
  ['protocol_error', false],
  ['rejected', false],
]);

const FIRST_DELAY_MS = 1000;
const MAX_DELAY_MS = 30_000;
const STABLE_MS = 10_000;

/** 画面为什么断；error 是错误码，中途断线是 lost。 */
export interface Loss { error: string; methods: string[]; retry: boolean }

/** 由关闭事件得出断开的原因。 */
export function describeLoss({ reason }: { reason?: string }): Loss {
  let body: { error?: string; methods?: string[] } = {};
  try {
    body = JSON.parse(reason ?? '');
  } catch {
    // 中途断线没有 reason。
  }
  const retry = RETRY.get(body.error);
  if (!body.error || retry === undefined) return { error: 'lost', methods: [], retry: true };
  return { error: body.error, methods: body.methods ?? [], retry };
}

/** 重连间隔：每次翻倍，30 秒封顶；连上并稳定一阵后从头算。 */
export class Backoff {
  #now: () => number;
  #attempts = 0;
  #connectedAt: number | null = null;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  connected() {
    this.#connectedAt = this.#now();
  }

  reset() {
    this.#attempts = 0;
    this.#connectedAt = null;
  }

  next() {
    if (this.#connectedAt !== null && this.#now() - this.#connectedAt >= STABLE_MS) this.reset();
    this.#connectedAt = null;
    return Math.min(MAX_DELAY_MS, FIRST_DELAY_MS * 2 ** this.#attempts++);
  }
}
