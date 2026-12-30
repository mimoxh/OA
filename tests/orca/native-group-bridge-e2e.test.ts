// OA #163 · Bridge 切面：真跑 scripts/orca/oa-orca-bridge.mjs（配对、同步）+ 假 orca 可执行文件，
// 经本机 HTTP 把载荷交给真实的 pair / sync 路由，从载荷一路看到所有者会话列表里的群聊。
// CLI 返回形状取自对真实 orca 1.4.323 的核查：
// - 有群：每个成员 Bot 一条 bot-group-member-* 会话，closed = false、没有 reason，标题是群名；群工作区是同名 folder-workspace；
// - 删群：这些会话仍留在 `orca bot chats --all` 里，closed = true、reason = "ended"，群工作区没了；群里的 Bot 全部移出（空群）也是这样；
// - 单个 Bot 查询失败：退出码 1、{ ok: false, error }；会话宿主不可用时却是退出码 0、ok = true、chats 为空。
import "./setup-db";
import { actorOf, conversationsOf, createUser, enableOrcaAndPms, RealtimeCapture, type V5User } from "./v5-harness";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { issueBridgePairToken } from "@/lib/orca/bridge";
import { POST as pairRoute } from "@/app/api/orca/bridge/pair/route";
import { GET as scriptRoute } from "@/app/api/orca/bridge/script/route";
import { POST as syncRoute } from "@/app/api/orca/bridge/sync/route";
import { BRIDGE_VERSION, buildV3Payload, collectLocalActivity, collectLocalInventory } from "../../scripts/orca/oa-orca-bridge.mjs";
import { FakeOrcaCli, type FakeOrcaRoute } from "./fake-orca-cli";
import { REAL_BOT_IDS, REAL_BOT_NAMES, realShapeCliResults, type RealBotKey } from "./v3-fixture";

const ROOT = path.resolve(__dirname, "../..");
const BRIDGE = path.join(ROOT, "scripts/orca/oa-orca-bridge.mjs");
const EXPECTED_VERSION = "3.7.1";

type Group = { name: string; home: string; bots: RealBotKey[] };
type CliState = { live?: Group[]; deleted?: Group[]; failingBot?: RealBotKey };
type SyncPayload = {
  bridgeVersion: string;
  layer: string;
  complete: Record<string, boolean>;
  groups: { name: string; workspaceKey: string | null; members: { orcaBotId: string; orcaSessionId: string }[] }[];
  sessions: { orcaSessionId: string; state: string; chatKind?: string }[];
};

const DEV: Group = { name: "开发组", home: "dev-home", bots: ["mimo", "docs"] };
const RELEASE: Group = { name: "发布组", home: "release-home", bots: ["docs", "release"] };
const seatId = (g: Group, bot: RealBotKey) => `bot-group-member-${g.home}-${bot}`;

function seatRow(g: Group, bot: RealBotKey, end?: { reason: string }) {
  return { id: seatId(g, bot), title: g.name, lastActivityAt: 1798353459365, lastAsked: null, lastSaid: null, home: false, self: false, closed: !!end, ...(end ?? {}) };
}

function cliRoutes(botsRoot: string, state: CliState): FakeOrcaRoute[] {
  const shapes = realShapeCliResults({ installationId: "native-group-e2e", botsRoot, joinPath: path.join });
  const homes = (state.live ?? []).map((g) => ({ worktreeId: `folder:${g.home}`, worktreeInstanceId: g.home, workspaceKind: "folder-workspace", displayName: g.name, path: path.join(botsRoot, g.home), agents: [] }));
  const chats = (Object.keys(REAL_BOT_NAMES) as RealBotKey[]).map((bot): FakeOrcaRoute => {
    const name = REAL_BOT_NAMES[bot];
    if (bot === state.failingBot) return { prefix: "bot chats", bot: name, error: { code: "runtime_unavailable", message: "Orca runtime did not answer in time" } };
    const seats = [
      ...(state.live ?? []).filter((g) => g.bots.includes(bot)).map((g) => seatRow(g, bot)),
      ...(state.deleted ?? []).filter((g) => g.bots.includes(bot)).map((g) => seatRow(g, bot, { reason: "ended" })),
    ];
    return { prefix: "bot chats", bot: name, result: { bot: name, chats: [...shapes.botChats(name).chats, ...seats] } };
  });
  return [
    { prefix: "worktree ps", result: { ...shapes.worktreePs, worktrees: [...shapes.worktreePs.worktrees, ...homes], truncated: false } },
    { prefix: "worktree list", result: { worktrees: [] } },
    { prefix: "project setups", result: { setups: [] } },
    { prefix: "repo list", result: { repos: [] } },
    { prefix: "agent installed", result: { agents: [] } },
    { prefix: "bot list", result: shapes.botList },
    ...chats,
    { prefix: "bot item list", result: { items: [] } },
    { prefix: "bot tools", result: { own: [], inherited: [] } },
    { prefix: "automations list", result: { automations: [] } },
    { prefix: "orchestration run-list", result: { runs: [] } },
    { prefix: "orchestration worker-list", result: { workers: [] } },
    { prefix: "account list", result: {} },
    { prefix: "ports", result: { ports: [] } },
    { prefix: "environment list", result: { environments: [] } },
  ];
}

/** 本机 HTTP → 真实路由处理器，并记下 Bridge 实际发来的同步载荷 */
class LocalOa {
  readonly payloads: SyncPayload[] = [];
  private constructor(private readonly server: Server) {}

  static async start(): Promise<LocalOa> {
    const routes: Record<string, (req: NextRequest) => Promise<Response>> = { "/api/orca/bridge/pair": pairRoute, "/api/orca/bridge/sync": syncRoute };
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks).toString("utf8");
      const url = req.url ?? "";
      if (url.endsWith("/sync")) oa.payloads.push(JSON.parse(body) as SyncPayload);
      const headers = { "content-type": "application/json", authorization: req.headers.authorization ?? "" };
      const answer = routes[url] ? await routes[url](new NextRequest(`http://127.0.0.1${url}`, { method: "POST", headers, body })) : new Response("{}", { status: 404 });
      res.writeHead(answer.status, { "Content-Type": "application/json" }).end(await answer.text());
    });
    const oa = new LocalOa(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return oa;
  }

  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

let dir = "";
let rt: RealtimeCapture;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-native-groups-"));
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
});

after(async () => {
  await rt.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

describe("#163 Bridge 脚本 → OA：真跑脚本，假 orca", () => {
  let oa: LocalOa;
  let cli: FakeOrcaCli;
  let owner: V5User;

  /** 跑一次脚本，返回它这次上传的载荷 */
  async function bridge(state: CliState, args: string[]): Promise<SyncPayload> {
    cli.setRoutes(cliRoutes(path.join(dir, "bots"), state));
    const sent = oa.payloads.length;
    await promisify(execFile)(process.execPath, [BRIDGE, ...args, "--orca", cli.bin, "--config", path.join(dir, "bridge.json")], { cwd: ROOT, env: { ...process.env, ...cli.env }, timeout: 120_000 });
    assert.equal(oa.payloads.length, sent + 1, "脚本应恰好上传一次");
    return oa.payloads[sent];
  }

  /** 所有者会话列表里的 Orca 群聊：群名 → 是否失效；同名出现两个时直接失败 */
  async function groupsInOa(): Promise<Record<string, boolean | undefined>> {
    const res = await conversationsOf(owner);
    assert.equal(res.status, 200, res.text);
    const groups = res.body.conversations.filter((c) => !!c.orcaGroup);
    assert.equal(new Set(groups.map((c) => c.name)).size, groups.length, `群聊重复：${groups.map((c) => c.name).join("、")}`);
    return Object.fromEntries(groups.map((c) => [c.name, c.orcaGroup?.stale]));
  }

  before(async () => {
    oa = await LocalOa.start();
    cli = new FakeOrcaCli(dir);
    owner = await createUser("脚本所有者");
  });

  after(async () => {
    await oa.close();
  });

  it("有群：配对后的首次盘点带两个群、完整性标记为 true；OA 里两个群聊都在同步", async () => {
    const { code } = await issueBridgePairToken(db, await actorOf(owner), { nodeName: "脚本节点" });
    const payload = await bridge({ live: [DEV, RELEASE] }, ["--pair", "--url", oa.url, "--code", code]);
    assert.equal(payload.layer, "inventory");
    assert.equal(payload.bridgeVersion, EXPECTED_VERSION);
    assert.equal(BRIDGE_VERSION, EXPECTED_VERSION);
    assert.equal((await scriptRoute()).headers.get("X-Bridge-Version"), EXPECTED_VERSION, "下载接口报告的版本跟着变");
    assert.equal(payload.complete.groups, true);
    assert.equal(payload.complete.sessions, true);
    assert.deepEqual(
      payload.groups.map((g) => ({ name: g.name, bots: g.members.map((m) => m.orcaBotId).sort() })).sort((a, b) => a.name.localeCompare(b.name)),
      [RELEASE, DEV].map((g) => ({ name: g.name, bots: g.bots.map((b) => REAL_BOT_IDS[b]).sort() })).sort((a, b) => a.name.localeCompare(b.name)),
    );
    assert.deepEqual(await groupsInOa(), { [DEV.name]: false, [RELEASE.name]: false });
  });

  it("删 1 个群：groups 只剩另一个（关闭的席位仍作为会话上传，但不再算群组），OA 里被删的标为已失效", async () => {
    const payload = await bridge({ live: [DEV], deleted: [RELEASE] }, ["--sync", "--full"]);
    assert.deepEqual(payload.groups.map((g) => g.name), [DEV.name]);
    assert.equal(payload.complete.groups, true);
    assert.equal(payload.complete.sessions, true);
    const closed = payload.sessions.filter((s) => RELEASE.bots.some((b) => s.orcaSessionId === seatId(RELEASE, b)));
    assert.deepEqual(closed.map((s) => s.state), ["closed", "closed"]);
    assert.deepEqual(await groupsInOa(), { [DEV.name]: false, [RELEASE.name]: true });
  });

  it("单个 Bot 采集失败：完整性标记为 false，OA 不让任何群聊失效；其余 Bot 照常上报", async () => {
    const payload = await bridge({ live: [DEV], deleted: [RELEASE], failingBot: "mimo" }, ["--sync", "--full"]);
    assert.equal(payload.complete.groups, false);
    assert.equal(payload.complete.sessions, false);
    assert.deepEqual(payload.groups.map((g) => g.members.map((m) => m.orcaBotId)), [[REAL_BOT_IDS.docs]]);
    assert.deepEqual(await groupsInOa(), { [DEV.name]: false, [RELEASE.name]: true });

    const allGone = await bridge({ deleted: [DEV, RELEASE], failingBot: "release" }, ["--sync", "--full"]);
    assert.deepEqual([allGone.groups, allGone.complete.groups], [[], false]);
    assert.deepEqual(await groupsInOa(), { [DEV.name]: false, [RELEASE.name]: true });
  });

  it("删光全部群：groups 为空、完整性标记为 true，OA 里全部标为已失效", async () => {
    const payload = await bridge({ deleted: [DEV, RELEASE] }, ["--sync", "--full"]);
    assert.deepEqual(payload.groups, []);
    assert.equal(payload.complete.groups, true);
    assert.equal(payload.complete.sessions, true);
    assert.deepEqual(await groupsInOa(), { [DEV.name]: true, [RELEASE.name]: true });
  });
});

describe("#163 完整性标记何时为 false（进程内，假 CLI 应答）", () => {
  type CliAnswer = { ok: boolean; result?: Record<string, unknown>; error?: string };

  function runOrca(routes: FakeOrcaRoute[]) {
    return async (args: string[]): Promise<CliAnswer> => {
      const joined = args.join(" ");
      const bot = args.includes("--bot") ? args[args.indexOf("--bot") + 1] : undefined;
      const hit = routes.find((r) => joined.startsWith(r.prefix) && (r.bot === undefined || r.bot === bot));
      return hit?.error ? { ok: false, error: hit.error.message } : { ok: true, result: (hit?.result ?? {}) as Record<string, unknown> };
    };
  }

  /** 在「有一个群」的基础上改几条应答，返回载荷里的 groups 与两个标记 */
  async function flags(override: (routes: FakeOrcaRoute[]) => FakeOrcaRoute[]) {
    const routes = override(cliRoutes(path.join(dir, "bots"), { live: [DEV] }));
    const collected = await collectLocalInventory({ runOrca: runOrca(routes), botsRoot: path.join(dir, "bots") });
    const payload = buildV3Payload("inventory", collected) as unknown as SyncPayload;
    return { groups: payload.complete.groups, sessions: payload.complete.sessions, count: payload.groups.length };
  }

  const replace = (prefix: string, next: Partial<FakeOrcaRoute>, bot?: string) => (routes: FakeOrcaRoute[]) =>
    routes.map((r) => (r.prefix === prefix && (bot === undefined || r.bot === bot) ? { prefix, bot: r.bot, ...next } : r));

  it("对照：什么都没失败时两个标记都是 true", async () => {
    assert.deepEqual(await flags((r) => r), { groups: true, sessions: true, count: 1 });
  });

  const failure = { error: { code: "runtime_unavailable", message: "timeout" } };
  const incomplete: [string, (routes: FakeOrcaRoute[]) => FakeOrcaRoute[]][] = [
    ["Bot 清单取不到", replace("bot list", failure)],
    ["某个 Bot 的应答里没有 chats", replace("bot chats", { result: {} }, REAL_BOT_NAMES.release)],
    ["会话宿主不可用：每个 Bot 都答 ok，却一条会话都没有", replace("bot chats", { result: { chats: [] } })],
    ["worktree ps 失败：认不出群工作区，群组的键会变", replace("worktree ps", failure)],
    ["worktree ps 被截断", replace("worktree ps", { result: { worktrees: [], totalCount: 900, truncated: true } })],
    ["席位标为关闭，但原因是 Orca 核实不了", replace("bot chats", { result: { chats: [seatRow(DEV, "mimo", { reason: "unverifiable" })] } }, REAL_BOT_NAMES.mimo)],
  ];
  for (const [name, override] of incomplete) {
    it(name, async () => {
      const got = await flags(override);
      assert.deepEqual([got.groups, got.sessions], [false, false]);
    });
  }

  it("群组多到超过单次上报上限：groups 不完整，sessions 仍完整", async () => {
    const many = Array.from({ length: 201 }, (_, i): Group => ({ name: `群${i}`, home: `many-${i}`, bots: ["mimo"] }));
    const got = await flags(() => cliRoutes(path.join(dir, "bots"), { live: many }));
    assert.deepEqual(got, { groups: false, sessions: true, count: 200 });
  });

  it("本机没有任何 Bot：没有群组也是完整的", async () => {
    assert.deepEqual(await flags(replace("bot list", { result: { bots: [] } })), { groups: true, sessions: true, count: 0 });
  });

  it("activity 层同样不把关闭的席位当群组，也不带完整性标记", async () => {
    const collected = await collectLocalActivity({ runOrca: runOrca(cliRoutes(path.join(dir, "bots"), { live: [DEV], deleted: [RELEASE] })) });
    const payload = buildV3Payload("activity", collected) as unknown as SyncPayload;
    assert.deepEqual(payload.groups.map((g) => g.name), [DEV.name]);
    assert.equal("complete" in payload, false);
  });
});
