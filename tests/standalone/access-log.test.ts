// 按路由计数访问日志的内部测试：跨天、写失败重试、定时写入、坏的路由表。对外约定见 tests/simplify-r2/spec-03-access-log.test.ts。
import assert from "node:assert/strict";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it, mock } from "node:test";
import { startAccessLog, type AccessLog } from "../../server/standalone/access-log";
import { resolveStandaloneConfig } from "../../server/standalone/env";

const dirs: string[] = [];

function setup(opts: { flushIntervalMs?: number } = {}): { dir: string; log: AccessLog } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oa-access-log-"));
  dirs.push(root);
  const routesManifest = path.join(root, "routes-manifest.json");
  const route = (page: string, regex: string) => ({ page, regex });
  fs.writeFileSync(
    routesManifest,
    JSON.stringify({
      staticRoutes: [route("/_not-found", "^/_not\\-found(?:/)?$"), route("/favicon.ico", "^/favicon\\.ico(?:/)?$"), route("/docs/new", "^/docs/new(?:/)?$"), route("/work", "^/work(?:/)?$")],
      dynamicRoutes: [route("/docs/[id]", "^/docs/([^/]+?)(?:/)?$")],
    }),
  );
  const dir = path.join(root, "access-log");
  return { dir, log: startAccessLog({ dir, routesManifest, ...opts }) };
}

const hit = (log: AccessLog, url: string, headers: http.IncomingHttpHeaders = {}) => log.record({ url, headers } as http.IncomingMessage);
const routesOf = (dir: string, date: string) => (JSON.parse(fs.readFileSync(path.join(dir, `route-counts-${date}.json`), "utf8")) as { routes: Record<string, number> }).routes;

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("按路由计数的访问日志", () => {
  it("只有 1 / true / on / yes（不分大小写）才打开", () => {
    const on = (value: string) => resolveStandaloneConfig({ OA_ACCESS_LOG: value }, "/app", "/").accessLog !== null;
    for (const value of ["1", "true", "TRUE", "on", "Yes", " 1 "]) assert.equal(on(value), true, value);
    for (const value of ["", "0", "false", "off", "no", "2", "enabled"]) assert.equal(on(value), false, value);
  });

  it("静态路由先于动态路由；内部页面、图标文件、预取、对不上的地址不计，也就不会产生文件", async () => {
    mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 16, 9) });
    const { dir, log } = setup();
    hit(log, "/_not-found");
    hit(log, "/favicon.ico");
    hit(log, "/nope");
    hit(log, "http://evil.example/work");
    hit(log, "/work", { "next-router-prefetch": "1" });
    await log.flush();
    assert.equal(fs.existsSync(dir), false);
    hit(log, "/docs/new");
    hit(log, "/docs/abc/");
    await log.close();
    assert.deepEqual(routesOf(dir, "2026-12-16"), { "/docs/new": 1, "/docs/[id]": 1 });
  });

  it("跨过本地零点：零点前后的请求各算各的日期", async () => {
    mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 31, 23, 59, 59) });
    const { dir, log } = setup();
    hit(log, "/work");
    mock.timers.tick(2_000);
    hit(log, "/work");
    hit(log, "/work");
    await log.close();
    assert.deepEqual(fs.readdirSync(dir).sort(), ["route-counts-2026-12-31.json", "route-counts-2027-01-01.json"], "没有留下临时文件");
    assert.deepEqual(routesOf(dir, "2026-12-31"), { "/work": 1 });
    assert.deepEqual(routesOf(dir, "2027-01-01"), { "/work": 2 });
  });

  it("到间隔自动写入，重复写入不会重复累计；close 之后不再写", async () => {
    mock.timers.enable({ apis: ["Date", "setInterval"], now: new Date(2026, 11, 16, 9) });
    const { dir, log } = setup({ flushIntervalMs: 1_000 });
    hit(log, "/work");
    assert.equal(fs.existsSync(dir), false);
    mock.timers.tick(1_000);
    assert.deepEqual(routesOf(dir, "2026-12-16"), { "/work": 1 });
    mock.timers.tick(5_000);
    assert.deepEqual(routesOf(dir, "2026-12-16"), { "/work": 1 });
    await log.close();
    hit(log, "/work");
    mock.timers.tick(5_000);
    assert.deepEqual(routesOf(dir, "2026-12-16"), { "/work": 1 });
  });

  it("写失败只打日志、不抛错，计数留到下次写入；已有文件读不懂时不覆盖它", async () => {
    mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 16, 9) });
    const errors = mock.method(console, "error", () => {});
    const { dir, log } = setup();
    fs.writeFileSync(dir, "占住目录名的文件");
    hit(log, "/work");
    await log.flush();
    assert.equal(errors.mock.callCount(), 1);

    fs.rmSync(dir);
    fs.mkdirSync(dir);
    const file = path.join(dir, "route-counts-2026-12-16.json");
    fs.writeFileSync(file, "{坏");
    await log.flush();
    assert.equal(errors.mock.callCount(), 2);
    assert.equal(fs.readFileSync(file, "utf8"), "{坏");

    fs.rmSync(file);
    hit(log, "/work");
    await log.close();
    assert.deepEqual(routesOf(dir, "2026-12-16"), { "/work": 2 });
    assert.equal(errors.mock.callCount(), 2);
  });
});
