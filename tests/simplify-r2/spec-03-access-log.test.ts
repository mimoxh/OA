// OA 简化第二轮 #03「默认关闭的按路由计数访问日志」（.scratch/oa-simplify-r2/issues/03-access-log.md）：
// 生产单端口服务（server/standalone）在 OA_ACCESS_LOG 打开时，把经过网关的请求按 Next 路由表归到路由模式上计数，
// 每天一个 JSON 文件，只有日期和「路由 → 次数」；不记用户、查询参数、请求体、具体 id，静态资源、预取和对不上路由的请求不计。
// 默认关闭：没打开时配置里没有访问日志，网关上什么都不挂。
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { startGateway } from "../../server/desktop/gateway";
import { resolveStandaloneConfig } from "../../server/standalone/env";
import { loadModule, read } from "./support";

type AccessLog = { record(req: http.IncomingMessage): void; flush(): Promise<void>; close(): Promise<void> };
type AccessLogApi = {
  startAccessLog(opts: { dir: string; routesManifest: string; flushIntervalMs?: number }): AccessLog;
  attachAccessLog(server: http.Server, log: AccessLog): void;
};
type AccessLogConfig = { dir: string; routesManifest: string } | null;

const MODULE = "../../server/standalone/access-log";

const workDirs: string[] = [];
const servers: http.Server[] = [];
let upstreamHits = 0;
let manifestFile = "";

function workDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-sr2-access-"));
  workDirs.push(dir);
  return dir;
}

function accessLogOf(env: Record<string, string | undefined>, appDir = "/app"): AccessLogConfig | undefined {
  const cfg = resolveStandaloneConfig({ OA_DATA_DIR: "/srv/oa", ...env }, appDir, "/") as unknown as { accessLog?: AccessLogConfig };
  return cfg.accessLog;
}

/** 与 Next 16 构建产物 routes-manifest.json 同形的路由表 */
function writeManifest(dir: string): string {
  const route = (page: string, regex: string) => ({ page, regex, routeKeys: {}, namedRegex: regex });
  const file = path.join(dir, "routes-manifest.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 3,
      basePath: "",
      staticRoutes: [
        route("/", "^/(?:/)?$"),
        route("/_not-found", "^/_not\\-found(?:/)?$"),
        route("/work", "^/work(?:/)?$"),
        route("/api/orca/bridge/commands/claim", "^/api/orca/bridge/commands/claim(?:/)?$"),
      ],
      dynamicRoutes: [route("/crm/customers/[id]", "^/crm/customers/([^/]+?)(?:/)?$")],
    }),
  );
  return file;
}

/** 起一个网关（上游是只回 200 的假 Next），挂上访问日志 */
async function gatewayWith(api: AccessLogApi, log: AccessLog): Promise<number> {
  const upstream = http.createServer((_req, res) => {
    upstreamHits += 1;
    res.writeHead(200, { "Content-Type": "text/plain", Connection: "close" });
    res.end("ok");
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const nextPort = (upstream.address() as AddressInfo).port;
  const gateway = await startGateway({ port: 0, host: "127.0.0.1", nextPort, collabPort: nextPort, rtPort: nextPort, caldavPort: nextPort, enableControl: false });
  servers.push(upstream, gateway);
  api.attachAccessLog(gateway, log);
  return (gateway.address() as AddressInfo).port;
}

async function send(port: number, pathAndQuery: string, init: RequestInit = {}): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${port}${pathAndQuery}`, init);
  assert.equal(res.status, 200, pathAndQuery);
  await res.text();
}

/** 读出目录里所有按天的计数文件，合计各路由的次数；每个文件只能有 date 和 routes 两个字段 */
function countsIn(dir: string): Record<string, number> {
  const total: Record<string, number> = {};
  for (const name of fs.readdirSync(dir)) {
    const m = /^route-counts-(\d{4}-\d{2}-\d{2})\.json$/.exec(name);
    assert.ok(m, `访问日志目录里不该有 ${name}`);
    const body = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as { date: string; routes: Record<string, number> };
    assert.deepEqual(Object.keys(body).sort(), ["date", "routes"]);
    assert.equal(body.date, m[1]);
    for (const [route, n] of Object.entries(body.routes)) total[route] = (total[route] ?? 0) + n;
  }
  return total;
}

function rawText(dir: string): string {
  return fs
    .readdirSync(dir)
    .map((f) => fs.readFileSync(path.join(dir, f), "utf8"))
    .join("\n");
}

before(() => {
  manifestFile = writeManifest(workDir());
});

after(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
    await once(server, "close");
  }
  for (const dir of workDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe("#03 默认关闭的按路由计数访问日志", () => {
  it("默认关闭：没设 OA_ACCESS_LOG，或设成空、0、false，配置里的访问日志为 null", () => {
    for (const value of [undefined, "", "0", "false"]) assert.strictEqual(accessLogOf({ OA_ACCESS_LOG: value }), null, String(value));
  });

  it("OA_ACCESS_LOG=1 / true 打开：默认写到数据目录下的 access-log，OA_ACCESS_LOG_DIR 可以改；路由表用生产包里的 routes-manifest.json", () => {
    const routesManifest = path.join("/app", ".next-docker", "routes-manifest.json");
    // 目录按运行平台解析成绝对路径（Windows 上带盘符）
    assert.deepEqual(accessLogOf({ OA_ACCESS_LOG: "1" }), { dir: path.resolve("/srv/oa/access-log"), routesManifest });
    assert.deepEqual(accessLogOf({ OA_ACCESS_LOG: "true", OA_ACCESS_LOG_DIR: "/var/log/oa" }), { dir: path.resolve("/var/log/oa"), routesManifest });
  });

  it("同一路由的不同 id 合成一条，只记路由和次数；查询参数、id、Cookie 都不落盘；静态资源、预取和对不上路由的请求不计；请求照常转发", async () => {
    const api = await loadModule<AccessLogApi>(MODULE, ["startAccessLog", "attachAccessLog"]);
    const dir = path.join(workDir(), "access-log");
    const log = api.startAccessLog({ dir, routesManifest: manifestFile, flushIntervalMs: 60_000 });
    const port = await gatewayWith(api, log);
    const hitsBefore = upstreamHits;
    await send(port, "/crm/customers/cm123abc?tab=orders&token=s3cret", { headers: { Cookie: "oa_session=c00kie" } });
    await send(port, "/crm/customers/cm999xyz");
    await send(port, "/work");
    await send(port, "/api/orca/bridge/commands/claim", { method: "POST", body: "{}" });
    await send(port, "/_next/static/chunks/main.js");
    await send(port, "/no/such/page");
    await send(port, "/work", { headers: { "Next-Router-Prefetch": "1" } });
    assert.equal(upstreamHits - hitsBefore, 7, "访问日志不影响转发");
    await log.close();
    assert.deepEqual(countsIn(dir), { "/crm/customers/[id]": 2, "/work": 1, "/api/orca/bridge/commands/claim": 1 });
    const raw = rawText(dir);
    for (const leak of ["cm123abc", "cm999xyz", "s3cret", "token", "c00kie", "oa_session", "_next", "no/such"]) assert.ok(!raw.includes(leak), leak);
  });

  it("重启后接着累计到同一天的文件里", async () => {
    const api = await loadModule<AccessLogApi>(MODULE, ["startAccessLog", "attachAccessLog"]);
    const dir = path.join(workDir(), "access-log");
    for (let round = 0; round < 2; round++) {
      const log = api.startAccessLog({ dir, routesManifest: manifestFile, flushIntervalMs: 60_000 });
      const port = await gatewayWith(api, log);
      await send(port, "/work");
      await log.close();
    }
    assert.deepEqual(countsIn(dir), { "/work": 2 });
  });

  it("部署文档写明怎么打开、文件写在哪里", () => {
    for (const doc of ["deploy/.env.example", "docs/NAS_DEPLOY.md"]) {
      const text = read(doc);
      assert.ok(text.includes("OA_ACCESS_LOG") && text.includes("OA_ACCESS_LOG_DIR"), doc);
    }
  });
});
