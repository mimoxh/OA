/**
 * CalDAV 服务：手机系统日历用它读写 OA 日程。Next 路由不支持 PROPFIND / REPORT，所以单独监听。
 * 只绑定 127.0.0.1，由网关转发 /caldav 与 /.well-known/caldav；/health 只供本机探活，网关不转发。
 */
import "dotenv/config";
import http from "node:http";
import { handleCaldav, MAX_BODY_BYTES } from "@/lib/calendar/caldav-server";
import { db } from "@/lib/db";

const port = Number(process.env.CALDAV_PORT ?? 1236);

/** 略微超限的也读完再回 413：提前关连接会让网关收不到响应。再大就直接断开 */
const MAX_DISCARD_BYTES = 8 * 1024 * 1024;

/** 读完请求体；超过上限返回 null */
function readBody(req: http.IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    if (Number(req.headers["content-length"]) > MAX_DISCARD_BYTES) return resolve(null);
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= MAX_BODY_BYTES) chunks.push(c);
      else if (size > MAX_DISCARD_BYTES) {
        req.pause();
        resolve(null);
      } else chunks.length = 0;
    });
    req.on("end", () => resolve(size > MAX_BODY_BYTES ? null : Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const headerOf = (req: http.IncomingMessage, name: string) => {
  const v = req.headers[name];
  return Array.isArray(v) ? v.join(", ") : (v ?? null);
};

const server = http.createServer((req, res) => {
  const method = req.method ?? "GET";
  const url = req.url ?? "/";
  if (method === "GET" && url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
    return;
  }
  // 网关把真实来源追加在最后，前面的由客户端自称，不可信
  const remote = headerOf(req, "x-forwarded-for")?.split(",").at(-1)?.trim() || req.socket.remoteAddress || "";
  void handleCaldav(db, { method, url, remote, header: (name) => headerOf(req, name), body: () => readBody(req) })
    .catch((e: unknown) => {
      console.error(`[caldav] ${method} 处理失败：${e instanceof Error ? e.name : "未知错误"}`);
      return { status: 500, headers: undefined, body: undefined };
    })
    .then(({ status, headers, body = "" }) => {
      const data = Buffer.from(body);
      // 没读完的请求体不能留在连接里，否则会被当成下一个请求
      const close: Record<string, string> = req.complete ? {} : { Connection: "close" };
      res.writeHead(status, { ...headers, ...close, ...(status !== 204 && { "Content-Length": String(data.length) }) });
      res.end(method === "HEAD" || status === 204 ? undefined : data);
    });
});
server.requestTimeout = 60_000;
server.listen(port, "127.0.0.1", () => console.log(`[caldav] 监听 127.0.0.1:${port}`));

// 一体包里和协同服务同进程，那边要先保存文档再退出，这里不能直接 process.exit
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    server.close();
    server.closeAllConnections();
  });
}
