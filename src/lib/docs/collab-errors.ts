/** 协同服务未运行 / 连不上（区别于协同服务返回的业务错误） */
export class CollabUnavailableError extends Error {}

/** 协同服务返回的业务错误，status 为 HTTP 状态码（如 409 乐观锁冲突） */
export class CollabRequestError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
