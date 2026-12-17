/**
 * 可选的按路由计数访问日志（默认关闭，OA_ACCESS_LOG 打开，见 docs/NAS_DEPLOY.md）。
 * 把经过网关的请求按 Next 路由表归到路由模式（如 /crm/customers/[id]）上计数，每天一个 JSON 文件，只有日期和「路由 → 次数」；
 * 不记录方法、状态、用户、Cookie、请求头、查询参数、请求体和具体 id。WebSocket 升级不触发 request 事件，因此不计。
 */
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { formatDate } from "@/lib/format";

export type AccessLog = {
  record(req: http.IncomingMessage): void;
  flush(): Promise<void>;
  close(): Promise<void>;
};

type ManifestRoute = { page: string; regex: string };
type RoutesManifest = { staticRoutes: ManifestRoute[]; dynamicRoutes: ManifestRoute[] };
type Counts = Record<string, number>;

const FLUSH_INTERVAL_MS = 60_000;

/** 同步写：一分钟一次的小文件；收到退出信号时，进程退出前一定已经落盘 */
function mergeIntoFile(dir: string, date: string, counts: Counts): void {
  const file = path.join(dir, `route-counts-${date}.json`);
  fs.mkdirSync(dir, { recursive: true });
  const routes: Counts = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as { routes: Counts }).routes : {};
  for (const [route, n] of Object.entries(counts)) routes[route] = (routes[route] ?? 0) + n;
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ date, routes }, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

export function startAccessLog(opts: { dir: string; routesManifest: string; flushIntervalMs?: number }): AccessLog {
  const manifest = JSON.parse(fs.readFileSync(opts.routesManifest, "utf8")) as RoutesManifest;
  const routes = [...manifest.staticRoutes, ...manifest.dynamicRoutes]
    // 不计内部页面（/_not-found 等）和浏览器自动取的文件（/favicon.ico、/manifest.webmanifest）
    .filter((r) => !/^\/_|\.\w+$/.test(r.page))
    .map((r) => ({ page: r.page, regex: new RegExp(r.regex) }));
  /** 尚未落盘的计数，按请求当天分开；写失败的留到下次再写 */
  const pending = new Map<string, Counts>();

  const flush = async () => {
    for (const [date, counts] of pending) {
      try {
        mergeIntoFile(opts.dir, date, counts);
        pending.delete(date);
      } catch (e) {
        console.error(`[oa] 访问日志写入失败（${opts.dir}），下次再试：`, e);
      }
    }
  };
  const timer = setInterval(flush, opts.flushIntervalMs ?? FLUSH_INTERVAL_MS);
  timer.unref();

  return {
    record(req) {
      if (req.headers["next-router-prefetch"] !== undefined) return;
      const pathname = (req.url ?? "/").split("?", 1)[0];
      const route = routes.find((r) => r.regex.test(pathname));
      if (!route) return;
      const date = formatDate(new Date());
      const counts = pending.get(date) ?? {};
      counts[route.page] = (counts[route.page] ?? 0) + 1;
      pending.set(date, counts);
    },
    flush,
    async close() {
      clearInterval(timer);
      await flush();
    },
  };
}

/** 挂到对外网关上：只多一个监听，不改转发 */
export function attachAccessLog(server: http.Server, log: AccessLog): void {
  server.on("request", (req) => log.record(req));
}
