/** 要连同 HTTP 状态码一起返回给页面的失败。 */
export class RequestError extends Error {
  statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.statusCode = statusCode;
  }
}
