/* eslint-disable @typescript-eslint/no-explicit-any -- 断言接口返回的任意 JSON */
// 配对脚本端到端：在模拟的 HERMES_DATA 目录上真实执行 `curl ... | bash`（Linux 直接用 bash；Windows 通过 WSL），
// 另外直接运行内置的 python / node 处理程序，校验两者合并 .env / config.yaml 的行为一致。
import "./setup-db";
import assert from "node:assert/strict";
import { spawn as spawnAsync, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { db } from "@/lib/db";
import { createHermesProfile, createHermesProfileSchema, createProvider, createProviderSchema } from "@/lib/ai/admin";
import { loadAiViewer } from "@/lib/ai/visibility";
import { resetRateLimits } from "@/lib/ai/rate-limit";
import { decryptApiKey } from "@/lib/ai/secret";
import { issueMcpCredential } from "@/lib/ai/mcp";
import {
  createHermesPairTokenSchema,
  getHermesPairTokenStatus,
  handleHermesPairPlanPost,
  handleHermesPairScriptGet,
  handleHermesPairSyncPost,
  HERMES_PAIR_PLAN_PATH,
  HERMES_PAIR_SCRIPT_BASE_PATH,
  HERMES_PAIR_SYNC_PATH,
  issueHermesPairToken,
} from "@/lib/ai/hermes-pair";
import { buildHermesPairScript } from "@/lib/ai/hermes-pair-script";

type Run = { code: number; stdout: string; stderr: string };

const ids: Record<string, string> = {};
const secrets: string[] = [];
const captured: { path: string; body: string }[] = [];
let server: http.Server;

const UNRELATED = {
  openai: "sk-UNRELATED-openai-SECRET-0001",
  dbPassword: "dbpass-UNRELATED-0002",
  anthropic: "ant-UNRELATED-SECRET-0003",
  github: "ghp_UNRELATED_SECRET_0004",
  writer: "tg-UNRELATED-SECRET-0005",
};
const KEYS = { default: "hermes_default_KEY_aaaaaaaaaaaaaaaa1111", research: "hermes_research_KEY_bbbbbbbbbbbbbbbb2222" };

const viewer = async (key: string) => (await loadAiViewer(db, ids[key]))!;
const tokenOf = (command: string) => /\/api\/ai\/hermes\/pair\/(hpair_[A-Za-z0-9_-]+)/.exec(command)![1];

async function issue(providerKey: string, extra: Record<string, unknown> = {}) {
  const r = await issueHermesPairToken(db, await viewer("admin"), createHermesPairTokenSchema.parse({ providerId: ids[providerKey], ...extra }));
  const token = tokenOf(r.command);
  secrets.push(token);
  return { ...r, token };
}

// ---- bash 运行环境：Linux 原生 bash，或 Windows 上的 WSL ----
type Shell = { kind: "native" | "wsl"; host: string; run: (scriptPosixPath: string) => Promise<Run>; sh: (cmd: string) => Run; mkdtemp: () => { posix: string; local: string } };

function spawn(cmd: string, args: string[], input?: string): Run {
  const r = spawnSync(cmd, args, { encoding: "utf8", input, timeout: 120_000, windowsHide: true, env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" } });
  return { code: r.status ?? -1, stdout: r.stdout ?? "", stderr: (r.stderr ?? "") + (r.error ? String(r.error) : "") };
}

// 脚本会回调本进程内的 HTTP 服务，必须异步等待子进程，不能阻塞事件循环
function spawnLater(cmd: string, args: string[]): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawnAsync(cmd, args, { windowsHide: true, env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" } });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    const timer = setTimeout(() => child.kill(), 120_000);
    child.on("error", (e) => (stderr += String(e)));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

function detectShell(): Shell | null {
  if (process.env.OA_SKIP_PAIR_SCRIPT_E2E) return null;
  if (process.platform !== "win32") {
    const probe = spawn("bash", ["-c", "command -v curl >/dev/null && command -v python3 >/dev/null && echo ok"]);
    if (probe.stdout.trim() !== "ok") return null;
    return {
      kind: "native",
      host: "127.0.0.1",
      run: (p) => spawnLater("bash", [p]),
      sh: (c) => spawn("bash", ["-c", c]),
      mkdtemp: () => {
        const d = fs.mkdtempSync(path.join(os.tmpdir(), "oa-pair-e2e-"));
        return { posix: d, local: d };
      },
    };
  }
  const probe = spawn("wsl", ["-e", "bash", "-c", "command -v curl >/dev/null && command -v python3 >/dev/null && ip route show default"]);
  const host = /default via (\d+\.\d+\.\d+\.\d+)/.exec(probe.stdout)?.[1];
  if (probe.code !== 0 || !host) return null;
  return {
    kind: "wsl",
    host,
    run: (p) => spawnLater("wsl", ["-e", "bash", p]),
    sh: (c) => spawn("wsl", ["-e", "bash", "-c", c]),
    mkdtemp: () => {
      const posix = spawn("wsl", ["-e", "mktemp", "-d", "/tmp/oa-pair-e2e.XXXXXX"]).stdout.trim();
      const local = spawn("wsl", ["-e", "wslpath", "-w", posix]).stdout.trim();
      assert.ok(posix.startsWith("/tmp/") && local, "WSL 临时目录创建失败");
      return { posix, local };
    },
  };
}

function detectPython(): string | null {
  for (const bin of ["python3", "python"]) {
    const r = spawn(bin, ["-c", "import sys; print(1 if sys.version_info >= (3, 6) else 0)"]);
    if (r.code === 0 && r.stdout.trim() === "1") return bin;
  }
  return null;
}

const shell = detectShell();
const python = detectPython();

// ---- 把真实的处理函数挂到一个 HTTP 服务上，供脚本里的 curl 访问 ----
async function startServer(host: string) {
  server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const url = `${process.env.OA_PUBLIC_BASE_URL}${req.url}`;
    const headers: Record<string, string> = {};
    for (const h of ["content-type", "authorization", "accept"]) if (typeof req.headers[h] === "string") headers[h] = req.headers[h] as string;
    const request = new Request(url, { method: req.method, headers, body: req.method === "GET" ? undefined : body });
    const p = new URL(url).pathname;
    let response: Response;
    if (req.method === "POST" && p === HERMES_PAIR_PLAN_PATH) {
      captured.push({ path: p, body: body.toString("utf8") });
      response = await handleHermesPairPlanPost(request, db);
    } else if (req.method === "POST" && p === HERMES_PAIR_SYNC_PATH) {
      captured.push({ path: p, body: body.toString("utf8") });
      response = await handleHermesPairSyncPost(request, db);
    } else if (req.method === "GET" && p.startsWith(HERMES_PAIR_SCRIPT_BASE_PATH + "/")) {
      response = await handleHermesPairScriptGet(request, decodeURIComponent(p.slice(HERMES_PAIR_SCRIPT_BASE_PATH.length + 1)), db);
    } else {
      response = new Response("not found", { status: 404 });
    }
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(0, shell?.kind === "wsl" ? "0.0.0.0" : "127.0.0.1", resolve));
  process.env.OA_PUBLIC_BASE_URL = `http://${host}:${(server.address() as AddressInfo).port}`;
}

before(async () => {
  const adminRole = await db.role.create({ data: { key: "admin", name: "admin", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
  ids.admin = (await db.user.create({ data: { email: "admin@pair-e2e.test", name: "admin", passwordHash: "x", roleId: adminRole.id } })).id;
  const admin = await viewer("admin");
  const hermes = (name: string) => createProvider(db, admin, createProviderSchema.parse({ name, kind: "HERMES", scope: "SYSTEM", baseUrl: "http://127.0.0.1:8642" }));
  ids.sys = (await hermes("NAS Hermes")).id;
  ids.nodeConn = (await hermes("node 处理程序")).id;
  ids.pyConn = (await hermes("python 处理程序")).id;
  // research 在 OA 中已存在：有独立地址与启用中的 MCP 密钥（同步时都不能被覆盖）
  ids.research = (await createHermesProfile(db, admin, createHermesProfileSchema.parse({ providerId: ids.sys, name: "research", baseUrlOverride: "http://10.0.0.5:8650" }))).id;
  const cred = await issueMcpCredential(db, admin, ids.research);
  ids.researchMcpKey = cred.token;
  secrets.push(cred.token, ...Object.values(UNRELATED), ...Object.values(KEYS));
  await startServer(shell?.host ?? "127.0.0.1");
});

after(async () => {
  await new Promise((r) => server?.close(r));
  await db.$disconnect();
});

beforeEach(() => resetRateLimits());

// ---- 模拟的 Hermes 数据目录 ----
const DEFAULT_ENV = [
  "# Hermes 主配置",
  `OPENAI_API_KEY=${UNRELATED.openai}`,
  `DATABASE_PASSWORD="${UNRELATED.dbPassword}"`,
  "API_SERVER_ENABLED=true",
  "API_SERVER_HOST=0.0.0.0",
  `export API_SERVER_KEY="${KEYS.default}"`,
  "",
].join("\n");
const DEFAULT_CONFIG = [
  "# Hermes 配置",
  "model:",
  "  default: gpt-x",
  "mcp_servers:",
  "  github:",
  '    url: "https://gh.example/mcp"',
  "    headers:",
  `      Authorization: "Bearer ${UNRELATED.github}"`,
  "",
  "  # 其他 MCP 服务写在这里",
  "terminal:",
  "  backend: local",
  "",
].join("\n");

function mockHermes(local: string, researchMcpKey: string) {
  const w = (rel: string, content: string) => {
    const p = path.join(local, ...rel.split("/"));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };
  w(".env", DEFAULT_ENV);
  w("config.yaml", DEFAULT_CONFIG);
  w("profiles/research/.env", `ANTHROPIC_API_KEY=${UNRELATED.anthropic}\nAPI_SERVER_KEY=${KEYS.research}\nOA_MCP_KEY=${researchMcpKey}\n`);
  w("profiles/research/config.yaml", `mcp_servers:\n  oa:\n    url: "http://old.example/api/ai/mcp"\n    headers:\n      Authorization: "Bearer \${OA_MCP_KEY}"\n`);
  w("profiles/writer/.env", `TELEGRAM_TOKEN=${UNRELATED.writer}\nAPI_SERVER_MODEL_NAME=writer-v2\n`);
  w("profiles/coder/config.yaml", "mcp_servers: {}\n");
  w("profiles/Bad Name/.env", "API_SERVER_KEY=should-not-upload-0000\n");
  w("profiles/hermes/.env", "API_SERVER_KEY=should-not-upload-0001\n");
}

/** 目录快照：相对路径 → 内容 */
function snapshot(local: string) {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), r);
      else out[r] = fs.readFileSync(path.join(dir, e.name), "utf8");
    }
  };
  walk(local, "");
  return out;
}

const envValue = (content: string, key: string) => new RegExp(`^(?:export\\s+)?${key}=(.*)$`, "m").exec(content)?.[1]?.replace(/^"|"$/g, "") ?? null;

function assertNoLeak(run: Run, extra: string[] = []) {
  const all = run.stdout + run.stderr;
  for (const s of [...secrets, ...extra].filter(Boolean)) assert.ok(!all.includes(s), `输出泄露了明文：••••${s.slice(-4)}`);
}

describe("配对脚本端到端：真实执行 curl | bash（模拟 HERMES_DATA：default + 多个 profile）", { skip: shell ? false : "没有可用的 bash + curl + python3（Windows 需安装 WSL）" }, () => {
  let root: { posix: string; local: string };
  let first: Awaited<ReturnType<typeof issue>>;
  let afterFirst: Record<string, string> = {};
  const generated: string[] = [];

  const run = (command: string, env: Record<string, string> = {}): Promise<Run> => {
    const lines = [
      "set -o pipefail",
      `export HOME=${root.posix}/home PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
      "unset HERMES_HOME",
      "export PYTHONUTF8='1' PYTHONIOENCODING='utf-8'",
      ...Object.entries(env).map(([k, v]) => `export ${k}='${v}'`),
      `cd ${root.posix}/home`,
      command,
    ];
    fs.writeFileSync(path.join(root.local, "home", "run.sh"), lines.join("\n") + "\n");
    return shell!.run(`${root.posix}/home/run.sh`);
  };
  const data = (rel = "") => path.join(root.local, "data", ...rel.split("/").filter(Boolean));
  const dataSnapshot = () => snapshot(data());

  before(() => {
    root = shell!.mkdtemp();
    fs.mkdirSync(path.join(root.local, "home"), { recursive: true });
    mockHermes(data(), ids.researchMcpKey);
    const chmod = shell!.sh(`chmod 640 '${root.posix}/data/.env' && chmod 600 '${root.posix}/data/profiles/writer/.env'`);
    assert.equal(chmod.code, 0, chmod.stderr);
  });

  after(() => {
    if (!root) return;
    if (shell!.kind === "wsl") shell!.sh(`rm -rf '${root.posix}'`);
    else fs.rmSync(root.local, { recursive: true, force: true });
  });

  it("--help 可用；GET 下发的脚本语法正确", async () => {
    first = await issue("sys");
    const help = await run(`${first.command} -s -- --help`);
    assert.equal(help.code, 0, help.stderr);
    assert.match(help.stdout, /--dry-run/);
    assert.match(help.stdout, /--hermes-dir/);
    const syntax = await run(`curl -fsSL '${process.env.OA_PUBLIC_BASE_URL}${HERMES_PAIR_SCRIPT_BASE_PATH}/${first.token}' -o script.sh && bash -n script.sh`);
    assert.equal(syntax.code, 0, syntax.stderr);
    assertNoLeak(help);
  });

  it("--dry-run（$HERMES_HOME 自动探测）：只预览，不改文件、不上传 Key、不写库、不消耗令牌", async () => {
    const before = dataSnapshot();
    const profilesBefore = await db.aiHermesProfile.count();
    captured.length = 0;
    const r = await run(first.dryRunCommand, { HERMES_HOME: `${root.posix}/data` });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /环境变量 HERMES_HOME/);
    assert.match(r.stdout, /DRY-RUN/);
    assert.match(r.stdout, /扫描到 4 个 profile/);
    assert.match(r.stdout, /writer：缺少 API_SERVER_KEY → 将自动生成/);
    assert.match(r.stdout, /research：OA 中已存在，将更新；OA 已有启用中的 MCP 密钥，保持不变/);
    assert.match(r.stdout, /coder：OA 中不存在，将新增；将生成 API_SERVER_KEY 并写入 \.env；OA 将签发新的 OA_MCP_KEY/);
    assert.match(r.stdout, /profiles\/Bad Name（名称不符合规则/);
    assert.match(r.stdout, /profiles\/hermes（保留名称）/);
    assert.match(r.stdout, /配对令牌未消耗/);
    assert.deepEqual(dataSnapshot(), before, "dry-run 不改动任何文件");
    assert.equal(await db.aiHermesProfile.count(), profilesBefore, "dry-run 不写库");
    assert.equal((await getHermesPairTokenStatus(db, await viewer("admin"), first.tokenId)).status, "pending");
    assert.deepEqual(captured.map((c) => c.path), [HERMES_PAIR_PLAN_PATH], "dry-run 只调用 plan 接口");
    const plan = JSON.parse(captured[0].body);
    assert.deepEqual(Object.keys(plan.profiles[0]).sort(), ["hasApiKey", "hasLocalMcpKey", "name", "willGenerateKey"], "plan 只上传名称与布尔标记");
    for (const s of [...Object.values(KEYS), ...Object.values(UNRELATED)]) assert.ok(!captured[0].body.includes(s));
    assertNoLeak(r);
  });

  it("正式同步（--hermes-dir）：读取 / 生成 Key、只上传 API_SERVER_*；OA upsert 并签发 MCP；本地备份后合并 .env / config.yaml", async () => {
    const before = dataSnapshot();
    captured.length = 0;
    const r = await run(`${first.command} -s -- --hermes-dir ${root.posix}/data`);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /Hermes 目录：.*（命令行参数）/);
    assert.match(r.stdout, /OA 同步成功/);
    assert.match(r.stdout, /汇总：新增 2 个、更新 2 个 profile；MCP 新配置 3 个、保留已有 1 个/);
    assert.match(r.stdout, /本次修改了 \.env \/ config\.yaml，需重启 Hermes/);

    // 上传内容：只有允许的字段，没有任何无关变量
    assert.deepEqual(captured.map((c) => c.path), [HERMES_PAIR_SYNC_PATH]);
    const body = JSON.parse(captured[0].body);
    assert.deepEqual(Object.keys(body).sort(), ["hermesDir", "profiles", "syncMcp"]);
    assert.deepEqual(body.profiles.map((p: any) => p.name), ["default", "coder", "research", "writer"]);
    for (const p of body.profiles) assert.deepEqual(Object.keys(p).sort(), ["apiKey", "apiKeyGenerated", "hasLocalMcpKey", "modelName", "name"]);
    for (const s of Object.values(UNRELATED)) assert.ok(!captured[0].body.includes(s), "不上传无关变量");
    assert.ok(!/OPENAI_API_KEY|DATABASE_PASSWORD|TELEGRAM_TOKEN|should-not-upload/.test(captured[0].body));
    const sent = Object.fromEntries(body.profiles.map((p: any) => [p.name, p]));
    assert.equal(sent.default.apiKey, KEYS.default, "去掉 export 前缀与引号读取已有 Key");
    assert.equal(sent.research.apiKey, KEYS.research);
    assert.equal(sent.research.hasLocalMcpKey, true);
    assert.equal(sent.writer.modelName, "writer-v2");
    for (const n of ["writer", "coder"]) {
      assert.equal(sent[n].apiKeyGenerated, true);
      assert.match(sent[n].apiKey, /^hermes_[A-Za-z0-9_-]{43}$/);
      generated.push(sent[n].apiKey);
    }

    // OA 数据库
    const profiles = await db.aiHermesProfile.findMany({ where: { providerId: ids.sys }, include: { mcpCredential: true } });
    const byName = Object.fromEntries(profiles.map((p) => [p.name, p]));
    assert.deepEqual(Object.keys(byName).sort(), ["coder", "default", "research", "writer"]);
    assert.equal(decryptApiKey(byName.default.apiKeyEncrypted!), KEYS.default);
    assert.equal(decryptApiKey(byName.writer.apiKeyEncrypted!), sent.writer.apiKey);
    assert.equal(byName.writer.modelName, "writer-v2");
    assert.equal(byName.research.baseUrlOverride, "http://10.0.0.5:8650", "已有 baseUrlOverride 保持不变");
    const st = await getHermesPairTokenStatus(db, await viewer("admin"), first.tokenId);
    assert.equal(st.status, "consumed");
    assert.deepEqual(st.summary!.mcpKeptExisting, ["research"]);

    // 本地文件
    const now = dataSnapshot();
    afterFirst = now;
    const mcpKeys: Record<string, string> = {};
    for (const [n, dir] of [["default", ""], ["writer", "profiles/writer/"], ["coder", "profiles/coder/"]] as const) {
      const env = now[`${dir}.env`];
      mcpKeys[n] = envValue(env, "OA_MCP_KEY")!;
      assert.match(mcpKeys[n], /^oamcp_/, `${n} 写入了 OA_MCP_KEY`);
      generated.push(mcpKeys[n]);
    }
    for (const p of profiles.filter((x) => x.name !== "research")) {
      assert.ok(p.mcpCredential?.enabled, `${p.name} 已签发 MCP 密钥`);
    }
    assert.equal(now[".env"], DEFAULT_ENV + `OA_MCP_KEY=${mcpKeys.default}\n`, "default .env 只追加 OA_MCP_KEY，其余逐字节保留");
    assert.equal(now["profiles/writer/.env"], `TELEGRAM_TOKEN=${UNRELATED.writer}\nAPI_SERVER_MODEL_NAME=writer-v2\nAPI_SERVER_KEY=${sent.writer.apiKey}\nOA_MCP_KEY=${mcpKeys.writer}\n`);
    assert.equal(now["profiles/coder/.env"], `API_SERVER_KEY=${sent.coder.apiKey}\nOA_MCP_KEY=${mcpKeys.coder}\n`);
    assert.equal(now["profiles/research/.env"], before["profiles/research/.env"], "已有 MCP 密钥的 profile 不改 .env");
    assert.equal(now["profiles/research/config.yaml"], before["profiles/research/config.yaml"], "已有 MCP 密钥的 profile 不改 config.yaml");

    const mcpUrl = `${process.env.OA_PUBLIC_BASE_URL}/api/ai/mcp`;
    const oaBlock = (indent: string) =>
      [`${indent}oa:`, `${indent}  url: "${mcpUrl}"`, `${indent}  headers:`, `${indent}    Authorization: "Bearer \${OA_MCP_KEY}"`, `${indent}  timeout: 60`, `${indent}  connect_timeout: 30`].join("\n");
    assert.equal(now["config.yaml"], DEFAULT_CONFIG.replace(`Bearer ${UNRELATED.github}"\n`, `Bearer ${UNRELATED.github}"\n${oaBlock("  ")}\n`), "oa 追加在 github 之后，其余内容与注释保留");
    assert.equal((now["config.yaml"].match(/^mcp_servers:/gm) ?? []).length, 1, "不产生重复的顶层 mcp_servers");
    assert.equal(now["profiles/coder/config.yaml"], `mcp_servers:\n${oaBlock("  ")}\n`);
    assert.equal(now["profiles/writer/config.yaml"], `mcp_servers:\n${oaBlock("  ")}\n`, "缺少 config.yaml 时新建");

    // 备份：原内容逐字节保存；新建的文件没有备份
    const baks = Object.keys(now).filter((k) => k.includes(".oa-bak-")).sort();
    assert.equal(baks.length, 4, baks.join(", "));
    const bakOf = (f: string) => baks.find((b) => b.startsWith(`${f}.oa-bak-`));
    assert.equal(now[bakOf(".env")!], DEFAULT_ENV);
    assert.equal(now[bakOf("config.yaml")!], DEFAULT_CONFIG);
    assert.equal(now[bakOf("profiles/writer/.env")!], before["profiles/writer/.env"]);
    assert.equal(now[bakOf("profiles/coder/config.yaml")!], "mcp_servers: {}\n");
    assert.ok(!Object.keys(now).some((k) => k.includes(".oa-tmp-")), "没有残留临时文件");

    // 权限：修改的文件保留原权限，新建的 .env 为 600
    const modes = shell!.sh(
      `cd '${root.posix}/data' && python3 -c "import os,sys; print('\\n'.join('%o %s' % (os.stat(f).st_mode & 0o777, f) for f in sys.argv[1:]))" .env profiles/writer/.env profiles/coder/.env .env.oa-bak-*`,
    );
    assert.equal(modes.code, 0, modes.stderr);
    assert.match(modes.stdout, /^640 \.env$/m);
    assert.match(modes.stdout, /^600 profiles\/writer\/\.env$/m);
    assert.match(modes.stdout, /^600 profiles\/coder\/\.env$/m);
    assert.match(modes.stdout, /^640 \.env\.oa-bak-/m);

    // 有 PyYAML 时再用真正的 YAML 解析器校验一遍
    const yamlCheck = shell!.sh(
      `cd '${root.posix}/data' && python3 -c "import yaml,json,sys; print(json.dumps([yaml.safe_load(open(f)) for f in sys.argv[1:]]))" config.yaml profiles/coder/config.yaml profiles/writer/config.yaml`,
    );
    if (yamlCheck.code === 0) {
      const [def, coder] = JSON.parse(yamlCheck.stdout);
      assert.deepEqual(Object.keys(def.mcp_servers), ["github", "oa"]);
      assert.deepEqual(def.mcp_servers.oa, { url: mcpUrl, headers: { Authorization: "Bearer ${OA_MCP_KEY}" }, timeout: 60, connect_timeout: 30 });
      assert.equal(def.terminal.backend, "local");
      assert.equal(def.model.default, "gpt-x");
      assert.equal(coder.mcp_servers.oa.url, mcpUrl);
    }

    assertNoLeak(r, generated);
  });

  it("已用过的令牌重放：脚本报错退出，本地文件不变", async () => {
    const r = await run(first.command);
    assert.notEqual(r.code, 0);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /错误：配对令牌已使用（一次性有效），请在 OA 中重新生成/);
    assert.deepEqual(dataSnapshot(), afterFirst);
    assertNoLeak(r, generated);
  });

  it("重新生成令牌再次同步（幂等）：不新签 MCP、不新增 profile、不产生新的备份或改动", async () => {
    const creds = await db.aiMcpCredential.findMany({ select: { id: true, tokenHash: true }, orderBy: { id: "asc" } });
    const count = await db.aiHermesProfile.count({ where: { providerId: ids.sys } });
    const again = await issue("sys", { revokePrevious: true });
    const r = await run(`${again.command} -s -- --hermes-dir ${root.posix}/data`);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /汇总：新增 0 个、更新 4 个 profile；MCP 新配置 0 个、保留已有 4 个/);
    assert.deepEqual(dataSnapshot(), afterFirst, "再次执行不改动任何文件");
    assert.match(r.stdout, /本次没有修改任何本地文件，无需重启 Hermes/);
    assert.deepEqual(await db.aiMcpCredential.findMany({ select: { id: true, tokenHash: true }, orderBy: { id: "asc" } }), creds);
    assert.equal(await db.aiHermesProfile.count({ where: { providerId: ids.sys } }), count);
    assertNoLeak(r, generated);
  });

  it("--no-generate-keys --no-mcp：新 profile 只登记名称，不生成 Key、不写任何文件", async () => {
    fs.mkdirSync(data("profiles/extra"), { recursive: true });
    fs.writeFileSync(data("profiles/extra/.env"), `OPENAI_API_KEY=${UNRELATED.openai}\n`);
    const before = dataSnapshot();
    const t = await issue("sys");
    const r = await run(`${t.command} -s -- --hermes-dir ${root.posix}/data --no-generate-keys --no-mcp`);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /已关闭：自动补全 API_SERVER_KEY/);
    assert.match(r.stdout, /已关闭：MCP 配置/);
    assert.match(r.stdout, /extra：未配置 API_SERVER_KEY（已关闭自动生成）/);
    assert.deepEqual(dataSnapshot(), before);
    const extra = await db.aiHermesProfile.findFirstOrThrow({ where: { providerId: ids.sys, name: "extra" }, include: { mcpCredential: true } });
    assert.equal(extra.apiKeyEncrypted, null);
    assert.equal(extra.mcpCredential, null);
    assertNoLeak(r, generated);
  });

  it("无法写入时在提交 OA 之前失败，令牌不消耗", async () => {
    fs.mkdirSync(data("profiles/locked"), { recursive: true });
    if (shell!.sh("id -u").stdout.trim() === "0") return; // root 不受目录权限限制
    const lock = shell!.sh(`chmod 555 '${root.posix}/data/profiles/locked'`);
    assert.equal(lock.code, 0);
    try {
      const t = await issue("sys");
      const r = await run(`${t.command} -s -- --hermes-dir ${root.posix}/data`);
      assert.notEqual(r.code, 0);
      assert.match(r.stderr, /locked：目录不可写/);
      assert.match(r.stderr, /配对令牌未消耗/);
      assert.equal((await getHermesPairTokenStatus(db, await viewer("admin"), t.tokenId)).status, "pending");
    } finally {
      shell!.sh(`chmod 755 '${root.posix}/data/profiles/locked'`);
      fs.rmSync(data("profiles/locked"), { recursive: true, force: true });
    }
  });
});

// ---- 直接运行内置处理程序（不经过 bash），校验 python 与 node 两种实现 ----
function extractWorkers() {
  const script = buildHermesPairScript({ syncUrl: "http://x/sync", planUrl: "http://x/plan", token: "t", connectionName: "c", autoGenerateKeys: true, syncMcp: true });
  const between = (start: string, end: string) => {
    const i = script.indexOf(start) + start.length;
    return script.slice(i, script.indexOf(end, i));
  };
  return { py: between("<<'OA_PY_EOF'\n", "\nOA_PY_EOF"), js: between("<<'OA_JS_EOF'\n", "\nOA_JS_EOF") };
}

const MERGE_CASES: { name: string; input: string; expect?: string; error?: RegExp }[] = (() => {
  const block = (i: string, url = "http://oa.test/api/ai/mcp") =>
    `${i}oa:\n${i}  url: "${url}"\n${i}  headers:\n${i}    Authorization: "Bearer \${OA_MCP_KEY}"\n${i}  timeout: 60\n${i}  connect_timeout: 30\n`;
  return [
    { name: "空文件", input: "", expect: `mcp_servers:\n${block("  ")}` },
    { name: "没有 mcp_servers：空一行追加到末尾", input: "model: x\n\n\n", expect: `model: x\n\nmcp_servers:\n${block("  ")}` },
    { name: "追加到已有服务之后", input: "mcp_servers:\n  gh:\n    url: a\nz: 1\n", expect: `mcp_servers:\n  gh:\n    url: a\n${block("  ")}z: 1\n` },
    {
      name: "替换已有的 oa，其他服务与后续顶层键保留",
      input: `mcp_servers:\n  oa:\n    url: "http://old"\n    headers:\n      Authorization: x\n  gh:\n    url: a\nz: 1\n`,
      expect: `mcp_servers:\n${block("  ")}  gh:\n    url: a\nz: 1\n`,
    },
    { name: "4 空格缩进", input: "mcp_servers:\n    gh:\n        url: a\n", expect: `mcp_servers:\n    gh:\n        url: a\n${block("    ")}` },
    { name: "CRLF 换行保持", input: "a: 1\r\nmcp_servers:\r\n  gh:\r\n    url: a\r\n", expect: `a: 1\r\nmcp_servers:\r\n  gh:\r\n    url: a\r\n${block("  ").replace(/\n/g, "\r\n")}` },
    { name: "mcp_servers: {}", input: "mcp_servers: {}\nx: 1\n", expect: `mcp_servers:\n${block("  ")}x: 1\n` },
    { name: "空的 mcp_servers:（带注释）", input: "mcp_servers:   # 待配置\nx: 1\n", expect: `mcp_servers:   # 待配置\n${block("  ")}x: 1\n` },
    { name: "行内写法拒绝", input: "mcp_servers: {gh: {url: a}}\n", error: /行内写法/ },
    { name: "列表写法拒绝", input: "mcp_servers:\n  - name: gh\n", error: /不是键值映射/ },
  ];
})();

function workerHarness(kind: "py" | "js", workerPath: string, casesPath: string) {
  if (kind === "js") {
    return [
      `import { mergeMcpYaml } from ${JSON.stringify("file://" + workerPath.replace(/\\/g, "/").replace(/^([A-Za-z]):/, "/$1:"))};`,
      `import fs from "node:fs";`,
      `const cases = JSON.parse(fs.readFileSync(${JSON.stringify(casesPath)}, "utf8"));`,
      `const out = cases.map((c) => { try { const once = mergeMcpYaml(c.input, "oa", "http://oa.test/api/ai/mcp", "OA_MCP_KEY"); return { ok: once, twice: mergeMcpYaml(once, "oa", "http://oa.test/api/ai/mcp", "OA_MCP_KEY") }; } catch (e) { return { error: e.message }; } });`,
      `process.stdout.write(JSON.stringify(out));`,
    ].join("\n");
  }
  return [
    "import importlib.util, json, sys",
    `spec = importlib.util.spec_from_file_location("w", ${JSON.stringify(workerPath)})`,
    "w = importlib.util.module_from_spec(spec); spec.loader.exec_module(w)",
    `cases = json.load(open(${JSON.stringify(casesPath)}, encoding="utf-8"))`,
    "out = []",
    "for c in cases:",
    "    try:",
    '        once = w.merge_mcp_yaml(c["input"], "oa", "http://oa.test/api/ai/mcp", "OA_MCP_KEY")',
    '        out.append({"ok": once, "twice": w.merge_mcp_yaml(once, "oa", "http://oa.test/api/ai/mcp", "OA_MCP_KEY")})',
    "    except w.MergeError as e:",
    '        out.append({"error": str(e)})',
    'sys.stdout.buffer.write(json.dumps(out, ensure_ascii=False).encode("utf-8"))',
  ].join("\n");
}

describe("内置处理程序：python 与 node 实现", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oa-pair-worker-"));
  const workers = extractWorkers();
  const workerFile = { py: path.join(tmp, "worker.py"), js: path.join(tmp, "worker.mjs") };
  fs.writeFileSync(workerFile.py, workers.py);
  fs.writeFileSync(workerFile.js, workers.js);
  const runtimes = [
    { kind: "js" as const, bin: process.execPath, conn: "nodeConn" },
    ...(python ? [{ kind: "py" as const, bin: python, conn: "pyConn" }] : []),
  ];

  after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  for (const rt of runtimes) {
    it(`${rt.kind === "py" ? "python" : "node"}：config.yaml 合并规则（不依赖 PyYAML，结果幂等）`, () => {
      const casesPath = path.join(tmp, "cases.json");
      fs.writeFileSync(casesPath, JSON.stringify(MERGE_CASES.map((c) => ({ input: c.input }))));
      const harness = path.join(tmp, `harness-${rt.kind}.${rt.kind === "py" ? "py" : "mjs"}`);
      fs.writeFileSync(harness, workerHarness(rt.kind, workerFile[rt.kind], casesPath));
      const r = spawn(rt.bin, [harness]);
      assert.equal(r.code, 0, r.stderr);
      const out = JSON.parse(r.stdout);
      MERGE_CASES.forEach((c, i) => {
        if (c.error) assert.match(out[i].error ?? "", c.error, c.name);
        else {
          assert.equal(out[i].ok, c.expect, c.name);
          assert.equal(out[i].twice, out[i].ok, `${c.name}：再次合并不变`);
        }
      });
    });

    it(`${rt.kind === "py" ? "python" : "node"}：scan → OA 同步 → apply（容器环境变量兜底、引号 / export 写法、只上传 API_SERVER_*）`, async () => {
      const dir = path.join(tmp, `data-${rt.kind}`);
      const work = path.join(tmp, `work-${rt.kind}`);
      fs.mkdirSync(work, { recursive: true });
      mockHermes(dir, "oamcp_not_in_oa_0000");
      // default 的 Key 不在 .env 中，而在容器环境变量里（1Panel 常见写法）
      fs.writeFileSync(path.join(dir, ".env"), DEFAULT_ENV.replace(/^export API_SERVER_KEY=.*\n/m, ""));
      const containerEnv = path.join(work, "container.env");
      fs.writeFileSync(containerEnv, `API_SERVER_KEY=${KEYS.default}\n`);
      const w = workerFile[rt.kind];

      const scan = spawn(rt.bin, [w, "scan", dir, "1", "1", "0", work, containerEnv]);
      assert.equal(scan.code, 0, scan.stderr);
      assert.match(scan.stdout, /default：读取现有 API_SERVER_KEY（••••1111），来自容器环境变量/);
      const payload = fs.readFileSync(path.join(work, "payload.json"), "utf8");
      for (const s of Object.values(UNRELATED)) assert.ok(!payload.includes(s));
      const sent = JSON.parse(payload);
      assert.equal(sent.profiles.find((p: any) => p.name === "default").apiKey, KEYS.default);
      assert.equal(sent.profiles.find((p: any) => p.name === "research").hasLocalMcpKey, true);

      const t = await issue(rt.conn);
      const res = await handleHermesPairSyncPost(
        new Request(`${process.env.OA_PUBLIC_BASE_URL}${HERMES_PAIR_SYNC_PATH}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${t.token}` }, body: payload }),
        db,
      );
      assert.equal(res.status, 200);
      fs.writeFileSync(path.join(work, "resp.json"), await res.text());

      const apply = spawn(rt.bin, [w, "apply", work]);
      assert.equal(apply.code, 0, apply.stderr);
      assert.ok(fs.existsSync(path.join(work, "files-changed")), "有文件改动时留下标记，供 bash 提示重启");
      const snap = snapshot(dir);
      const mcpKeys = ["", "profiles/research/", "profiles/writer/", "profiles/coder/"].map((d) => envValue(snap[`${d}.env`], "OA_MCP_KEY")!);
      mcpKeys.forEach((k) => assert.match(k ?? "", /^oamcp_/));
      assert.notEqual(mcpKeys[1], "oamcp_not_in_oa_0000", "OA 中没有该 profile 的密钥时签发新的并覆盖本地旧值");
      assert.equal(envValue(snap[".env"], "API_SERVER_KEY"), null, "容器环境变量提供的 Key 不写回 .env");
      assert.equal((snap["config.yaml"].match(/^mcp_servers:/gm) ?? []).length, 1);
      assert.ok(snap["config.yaml"].includes(`Bearer ${UNRELATED.github}`));
      assert.ok(snap["profiles/research/config.yaml"].includes(`url: "${process.env.OA_PUBLIC_BASE_URL}/api/ai/mcp"`), "旧的 oa 地址被替换");
      assert.ok(!snap["profiles/research/config.yaml"].includes("old.example"));
      for (const out of [scan, apply]) {
        const all = out.stdout + out.stderr;
        for (const s of [...secrets, ...mcpKeys, envValue(snap["profiles/writer/.env"], "API_SERVER_KEY")!]) assert.ok(!all.includes(s), `输出泄露了明文：••••${s.slice(-4)}`);
      }
    });
  }
});
