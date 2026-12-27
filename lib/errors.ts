/** 捕获到的错误上可能带有的信息；抛出方不受控，每一项都可能缺失。 */
export interface ErrorInfo {
  name?: string;
  message?: string;
  code?: string | number;
  /** HTTP 状态码 */
  status?: number;
  /** 对方要求的重试等待时间 */
  retryAfterMs?: number;
  /** 重试也不会成功 */
  permanent?: boolean;
}

/** 读取捕获到的错误；不是对象时各项为空。 */
export function errorInfo(err: unknown): ErrorInfo {
  return err !== null && typeof err === 'object' ? err : {};
}

/** 带 HTTP 状态的请求失败。 */
export class HttpError extends Error {
  status?: number;
  retryAfterMs?: number;
  permanent?: boolean;

  constructor(message: string, info: Pick<ErrorInfo, 'status' | 'retryAfterMs' | 'permanent'> = {}) {
    super(message);
    Object.assign(this, info);
  }
}
