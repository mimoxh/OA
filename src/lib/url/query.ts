/** 请求的查询参数：只切出 ? 之后的部分交给 URLSearchParams，不把整个地址交给 URL 解析器（请求地址不含 #）；测试里的普通 Request 没有 nextUrl 时也能用 */
export function requestSearchParams(req: Request): URLSearchParams {
  const q = req.url.indexOf("?");
  return new URLSearchParams(q === -1 ? "" : req.url.slice(q + 1));
}
