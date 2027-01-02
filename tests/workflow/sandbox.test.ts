// WF-V2-301：代码与 SQL 节点的子进程沙箱。真实启动子进程；打包部分在仓库外的目录里跑产物
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import Database from "better-sqlite3";
import * as esbuild from "esbuild";
import { SandboxError, runInChild, runningChildren, type SandboxErrorCode, type SandboxLimits } from "@/lib/workflow/sandbox/child";
import { SANDBOX_ENTRIES, SANDBOX_EXTERNAL, copyQuickjsWasm } from "../../scripts/sandbox-bundle.mjs";
import { waitUntil } from "../wait";

const ROOT = path.resolve(__dirname, "../..");
const SECRETS = { DATABASE_URL: "file:./secret-db-url", AUTH_SECRET: "secret-auth-value", MY_API_KEY: "secret-api-key" };
const LIMITS: SandboxLimits = { timeoutMs: 15_000, maxOutputBytes: 256 * 1024, memoryMb: 64 };
let dir = "";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const js = (code: string, input: unknown = null, limits: Partial<SandboxLimits> = {}) => runInChild("workflow-js", { code, input }, { ...LIMITS, ...limits });
const sql = (query: string, payload: object = {}, limits: Partial<SandboxLimits> = {}) => runInChild("workflow-sql", { kind: "memory", tables: [], sql: query, params: [], maxRows: 100, ...payload }, { ...LIMITS, ...limits });
/** 用一段脚本代替真正的入口 */
function script(name: string, body: string) {
  const file = path.join(dir, `${name}.mjs`);
  writeFileSync(file, body);
  return (limits: Partial<SandboxLimits> = {}, payload: unknown = {}) => runInChild(file, payload, { ...LIMITS, ...limits });
}
async function fails(p: Promise<unknown>, code: SandboxErrorCode, message?: RegExp) {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof SandboxError, String(e));
    assert.equal(e.code, code, `${e.message}\n${e.detail ?? ""}`);
    if (message) assert.match(e.message, message);
    return true;
  });
}

const saved: Record<string, string | undefined> = {};
before(() => {
  // realpath：Windows 的临时目录可能是 8.3 短路径
  dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "oa-sandbox-")));
  for (const [k, v] of Object.entries(SECRETS)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
after(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("子进程执行器", () => {
  it("环境变量只有系统必需的几项，读不到数据库地址与密钥，也不继承 NODE_OPTIONS", async () => {
    process.env.NODE_OPTIONS = "--no-deprecation";
    try {
      const env = (await script("env", "process.stdout.write(JSON.stringify({ ok: true, value: { env: process.env, argv: process.execArgv } }))")()) as { env: Record<string, string> };
      const set = Object.entries(env.env).filter(([, v]) => v !== "");
      assert.deepEqual(set.map(([k]) => k.toUpperCase()).filter((k) => !["SYSTEMROOT", "SYSTEMDRIVE", "WINDIR"].includes(k)), []);
      assert.ok(!JSON.stringify(env).includes("secret-"));
    } finally {
      delete process.env.NODE_OPTIONS;
    }
  });

  it("不经过 shell：参数与路径里的特殊字符原样传递", async () => {
    const odd = path.join(dir, "a b & echo $HOME;");
    mkdirSync(odd);
    const file = path.join(odd, "echo.mjs");
    writeFileSync(file, 'let s = ""; for await (const c of process.stdin) s += c; process.stdout.write(JSON.stringify({ ok: true, value: JSON.parse(s).payload }))');
    const payload = { text: '"; rm -rf / & $(whoami) `id` 中文\n' };
    assert.deepEqual(await runInChild(file, payload, LIMITS), payload);
  });

  it("死循环到时强制结束，不留进程", async () => {
    const run = script("spin", "while (true) {}")({ timeoutMs: 800 });
    await waitUntil(() => runningChildren().length === 1, "启动 1 个子进程");
    const [pid] = runningChildren();
    await fails(run, "timeout");
    assert.equal(alive(pid), false);
    assert.deepEqual(runningChildren(), []);
  });

  it("输出超限立即结束，不等到超时", async () => {
    await fails(script("flood", 'const s = "x".repeat(65536); const go = () => { while (process.stdout.write(s)); process.stdout.once("drain", go); }; go();')({ maxOutputBytes: 100_000 }), "output_limit");
    assert.deepEqual(runningChildren(), []);
  });

  it("输出不是约定的 JSON、崩溃、内存耗尽各有分类", async () => {
    await fails(script("text", 'process.stdout.write("hello")')(), "invalid_output");
    await fails(script("empty", "")(), "invalid_output");
    await fails(script("shape", 'process.stdout.write("[1]")')(), "invalid_output");
    await fails(script("throw", 'throw new Error("boom")')(), "crashed");
    await fails(script("exit", 'process.stdout.write(JSON.stringify({ ok: true, value: 1 }), () => process.exit(3))')(), "crashed");
    await fails(script("heap", "const a = []; while (true) a.push(new Array(1e5).fill(a.length + 0.5));")({ memoryMb: 32 }), "memory");
    await assert.rejects(runInChild("no-such-entry" as never, {}, LIMITS), /入口/);
  });

  it("最多同时两个，其余排队；排队时间计入超时，超时的不会再启动", async () => {
    const spin = script("spin2", "while (true) {}");
    const first = [spin({ timeoutMs: 2_500 }), spin({ timeoutMs: 2_500 })].map((p) => fails(p, "timeout"));
    const queued = fails(spin({ timeoutMs: 400 }), "timeout", /排队/);
    const last = js("return 1 + 1;");
    await waitUntil(() => runningChildren().length === 2, "启动 2 个子进程");
    await queued;
    assert.equal(runningChildren().length, 2, "排队的到点就结束，不等前面的");
    await Promise.all(first);
    assert.equal(await last, 2, "空出位置后继续");
    assert.deepEqual(runningChildren(), []);
  });

  it("可以中途取消，排队中的也一样", async () => {
    const spin = script("spin3", "while (true) {}");
    const c = new AbortController();
    const runs = [1, 2, 3].map(() => fails(spin({ signal: c.signal }), "aborted"));
    await waitUntil(() => runningChildren().length === 2, "启动 2 个子进程");
    c.abort();
    await Promise.all(runs);
    assert.deepEqual(runningChildren(), []);
    await fails(spin({ signal: c.signal }), "aborted");
  });

  it("执行期间父进程的事件循环不卡顿", async () => {
    const h = monitorEventLoopDelay({ resolution: 10 });
    const run = fails(js("while (true) {}", null, { timeoutMs: 1_500 }), "timeout");
    await waitUntil(() => runningChildren().length === 1, "启动 1 个子进程");
    h.enable();
    await run;
    h.disable();
    assert.ok(h.max / 1e6 < 300, `最长停顿 ${Math.round(h.max / 1e6)} ms`);
  });
});

describe("workflow-js 入口", () => {
  it("用 input 计算并返回 JSON", async () => {
    assert.deepEqual(await js("const total = input.rows.reduce((s, r) => s + r.n, 0); return { total, names: input.rows.map((r) => r.name) };", { rows: [{ n: 1, name: "甲" }, { n: 2, name: "乙" }] }), { total: 3, names: ["甲", "乙"] });
    assert.equal(await js("return undefined;"), null);
  });

  it("没有文件、网络、进程、模块与 WebAssembly", async () => {
    const names = ["process", "require", "module", "global", "Buffer", "fetch", "XMLHttpRequest", "WebSocket", "WebAssembly", "setTimeout", "Deno", "std", "os"];
    assert.deepEqual(await js(`return [${names.map((n) => `typeof ${n}`).join(", ")}];`), names.map(() => "undefined"));
    assert.equal(await js("return (function () {}).constructor('return typeof process')();"), "undefined");
    await fails(js('import fs from "node:fs"; return 1;'), "failed");
    await fails(js('return import("node:fs");'), "failed");
  });

  it("脚本报错、语法错误与无法序列化的返回值都说明原因", async () => {
    await fails(js("null.x;"), "failed", /TypeError/);
    await fails(js("return ("), "failed", /SyntaxError/);
    await fails(js("const a = {}; a.a = a; return a;"), "failed");
    await fails(js("const f = () => f(); f();"), "failed", /太深|stack/);
    await fails(js("return JSON.parse('['.repeat(1e5));"), "failed", /太深|stack/);
  });

  it("死循环与吃内存", async () => {
    await fails(js("while (true) {}", null, { timeoutMs: 1_200 }), "timeout");
    await fails(js("try { while (true) {} } catch { while (true) {} }", null, { timeoutMs: 1_200 }), "timeout");
    await fails(js("const a = []; while (true) a.push({ n: a.length });", null, { memoryMb: 16 }), "memory");
    await fails(js("return 'x'.repeat(2e6);"), "output_limit");
  });
});

describe("workflow-sql 入口", () => {
  const orders = { tables: [{ name: "orders", columns: ["id", "amount", "note"], rows: [[1, 10.5, "甲"], [2, 20, null], [3, 5, "乙"]] }] };

  it("在内存库里查询传入的表，超过行数时截断", async () => {
    assert.deepEqual(await sql("SELECT count(*) AS n, sum(amount) AS total FROM orders WHERE amount > ?", { ...orders, params: [6] }), { columns: ["n", "total"], rows: [{ n: 2, total: 30.5 }], truncated: false });
    const cut = (await sql("SELECT id FROM orders ORDER BY id", { ...orders, maxRows: 2 })) as { rows: unknown[]; truncated: boolean };
    assert.deepEqual([cut.rows, cut.truncated], [[{ id: 1 }, { id: 2 }], true]);
  });

  it("只能执行一条只读查询，也不能挂载别的文件", async () => {
    const target = path.join(dir, "attach.db").replaceAll("\\", "/");
    for (const bad of ["DELETE FROM orders", "SELECT 1; SELECT 2", `ATTACH '${target}' AS x`, "PRAGMA query_only = OFF", `VACUUM INTO '${target}'`, "WITH a AS (SELECT 1) INSERT INTO orders SELECT 9, 9, 'x'", "/* SELECT */ DROP TABLE orders", ""]) {
      await fails(sql(bad, orders), "failed");
    }
    await fails(sql("SELECT nope FROM orders", orders), "failed", /nope/);
  });

  it("查不完的查询按时结束", async () => {
    await fails(sql("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c", {}, { timeoutMs: 1_200 }), "timeout");
    await fails(sql("SELECT length(group_concat(hex(zeroblob(100000)))) FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 5000) SELECT x FROM c)", {}, { memoryMb: 32 }), "memory");
  });

  it("外部 SQLite 只读打开；PostgreSQL 与 MySQL 连不上时说明原因", async () => {
    const file = path.join(dir, "ext.db");
    const ext = new Database(file);
    ext.exec("CREATE TABLE t (a INTEGER); INSERT INTO t VALUES (7)");
    ext.close();
    const query = (q: string, f = file) => runInChild("workflow-sql", { kind: "sqlite", file: f, sql: q, params: [], maxRows: 10 }, LIMITS);
    assert.deepEqual(await query("SELECT a FROM t"), { columns: ["a"], rows: [{ a: 7 }], truncated: false });
    await fails(query("INSERT INTO t VALUES (8) RETURNING a"), "failed");
    await fails(query("SELECT 1", path.join(dir, "missing.db")), "failed");
    for (const kind of ["postgres", "mysql"]) {
      const connection = { host: "127.0.0.1", port: 1, user: "u", password: "secret-pw", database: "d", ssl: false };
      await assert.rejects(runInChild("workflow-sql", { kind, connection, sql: "SELECT 1", params: [], maxRows: 10 }, LIMITS), (e: SandboxError) => e.code === "failed" && /ECONNREFUSED|连接/.test(e.message) && !e.message.includes("secret-pw"));
    }
  });
});

describe("打包产物", () => {
  let out = "";
  before(async () => {
    out = path.join(dir, "bundle");
    writeFileSync(
      path.join(dir, "cli.ts"),
      `import { runInChild, runningChildren, stopSandbox } from "@/lib/workflow/sandbox/child";
       const limits = { timeoutMs: 60_000, maxOutputBytes: 65536, memoryMb: 64 };
       const [mode] = process.argv.slice(2);
       if (mode === "run") {
         const js = await runInChild("workflow-js", { code: "return input.a * 2;", input: { a: 21 } }, limits);
         const sql = await runInChild("workflow-sql", { kind: "memory", tables: [{ name: "t", columns: ["a"], rows: [[1], [2]] }], sql: "SELECT sum(a) AS s FROM t", params: [], maxRows: 10 }, limits);
         // 端口 1 没有服务：能走到连接这一步，说明驱动已正确打进包里
         const connection = { host: "127.0.0.1", port: 1, user: "u", password: "p", database: "d", ssl: false };
         const refused = await Promise.all(["postgres", "mysql"].map((kind) => runInChild("workflow-sql", { kind, connection, sql: "SELECT 1", params: [], maxRows: 1 }, limits).catch((e) => /ECONNREFUSED/.test(e.message) || e.message)));
         console.log(JSON.stringify({ js, sql, refused }));
       } else {
         for (let i = 0; i < 3; i++) void runInChild("workflow-js", { code: "while (true) {}", input: null }, limits).finally(() => console.log("settled"));
         const t = setInterval(() => { if (runningChildren().length === 2) { clearInterval(t); console.log(JSON.stringify(runningChildren())); if (mode !== "kill") process.stdin.once("data", () => (mode === "exit" ? process.exit(0) : stopSandbox())); } }, 20);
       }`,
    );
    await esbuild.build({
      absWorkingDir: ROOT,
      entryPoints: { ...SANDBOX_ENTRIES, cli: path.join(dir, "cli.ts") },
      outdir: out,
      outExtension: { ".js": ".mjs" },
      chunkNames: "oa-chunks/[name]-[hash]",
      bundle: true,
      splitting: true,
      format: "esm",
      platform: "node",
      target: "node22",
      tsconfig: "tsconfig.json",
      external: SANDBOX_EXTERNAL,
      minify: true,
      logLevel: "error",
      banner: { js: 'import { createRequire as __oaCreateRequire } from "node:module"; const require = __oaCreateRequire(import.meta.url);' },
    });
    copyQuickjsWasm(ROOT, out);
    // 与两个打包脚本一样，只随包带上 better-sqlite3 自身，不带它的依赖
    const from = realpathSync(path.join(ROOT, "node_modules/better-sqlite3"));
    for (const part of ["lib", "prebuilds", "build/Release/better_sqlite3.node", "package.json"]) {
      if (existsSync(path.join(from, part))) cpSync(path.join(from, part), path.join(out, "node_modules/better-sqlite3", part), { recursive: true });
    }
  });

  const start = (mode: string) => spawn(process.execPath, [path.join(out, "cli.mjs"), mode], { cwd: os.tmpdir(), stdio: ["pipe", "pipe", "inherit"] });
  /** 没有输出就退出时直接报错，否则会一直等下去 */
  const firstLine = async (p: ReturnType<typeof start>): Promise<string> => {
    for await (const line of createInterface({ input: p.stdout! })) return line;
    throw new Error("进程没有输出就退出了，原因见上面的错误输出");
  };

  it("在仓库外运行 JS 与内存 SQL", async () => {
    assert.deepEqual(JSON.parse(await firstLine(start("run"))), { js: 42, sql: { columns: ["s"], rows: [{ s: 3 }], truncated: false }, refused: [true, true] });
  });

  it("服务退出时结束全部子进程，排队的不再启动，被打断的不返回结果", async () => {
    const parent = start("stop");
    const lines: string[] = [];
    const rl = createInterface({ input: parent.stdout! }).on("line", (l) => lines.push(l));
    await waitUntil(() => lines.length > 0, "启动 2 个子进程");
    const pids = JSON.parse(lines[0]) as number[];
    parent.stdin!.end("x");
    // 没有别的事可做，父进程自己结束；若又启动了排队的那个，它会一直不退出
    await Promise.all([once(parent, "exit"), once(rl, "close")]);
    assert.equal(parent.exitCode, 0);
    assert.ok(!pids.some(alive));
    assert.equal(lines.length, 1);
  });

  for (const [mode, how] of [["exit", "正常退出"], ["kill", "被强制结束"]] as const) {
    it(`父进程${how}后没有孤儿进程`, async () => {
      const parent = start(mode);
      const pids = JSON.parse(await firstLine(parent)) as number[];
      assert.equal(pids.length, 2);
      assert.ok(pids.every(alive));
      if (mode === "exit") parent.stdin!.write("x");
      else parent.kill("SIGKILL");
      await once(parent, "exit");
      await waitUntil(() => !pids.some(alive), "子进程退出");
    });
  }
});
