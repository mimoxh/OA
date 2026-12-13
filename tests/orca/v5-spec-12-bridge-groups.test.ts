// OA × Orca v5 #12「采集 Orca 原生群组」· Bridge 脚本切面：
// 真跑单文件 Bridge 脚本（node scripts/orca/oa-orca-bridge.mjs --print-payload inventory），用假的 orca 可执行文件记录参数、返回录好的 JSON。
// CLI 返回形状取自 tests/orca/v3-fixture.ts 的 realShapeCliResults（worktree ps / bot list / bot chats / bot item list / worker-list）；
// 群组形状：真实 `orca bot chats` 里群成员会话的唯一特征是 id 以 bot-group-member- 开头、标题即群名，群工作区是同名 folder-workspace。
// 断言：同步载荷里出现群组信息，且整包不含本地路径、密钥与邮箱。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { REAL_BOT_IDS, REAL_BOT_NAMES, realShapeCliResults } from "./v3-fixture";

const ROOT = path.resolve(__dirname, "../..");
const BRIDGE = path.join(ROOT, "scripts/orca/oa-orca-bridge.mjs");
const INSTALLATION_ID = "v5-bridge-groups-install";
const GROUP_NAME = "开发组";
const GROUP_MEMBERS = [
  { sessionId: "bot-group-member-0", botName: REAL_BOT_NAMES.mimo, orcaBotId: REAL_BOT_IDS.mimo },
  { sessionId: "bot-group-member-1", botName: REAL_BOT_NAMES.docs, orcaBotId: REAL_BOT_IDS.docs },
];
const SECRET_TOKEN = "ghp_1234567890abcdefghij1234567890ab";
const SECRET_KEY = "sk-proj-AbCdEf1234567890XyZ987654321";
const SECRET_EMAIL = "ops.owner@corp-v5.example";

let dir = "";
let botsRoot = "";
let payload: Record<string, unknown> & { sessions: Record<string, unknown>[]; worktrees: Record<string, unknown>[] };
let calls: string[][] = [];

/** 假 orca：记录 argv，按前缀返回录好的 JSON（Orca CLI --json 外壳 { ok, result, _meta }） */
const FAKE_ORCA = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.V5_FAKE_ORCA_LOG, JSON.stringify(args) + "\\n");
const table = JSON.parse(fs.readFileSync(process.env.V5_FAKE_ORCA_TABLE, "utf8"));
const joined = args.join(" ");
const bot = args.includes("--bot") ? args[args.indexOf("--bot") + 1] : null;
const idArg = args.find((a) => a.startsWith("--id="));
const route = table.routes.find((r) => joined.startsWith(r.prefix) && (r.bot === undefined || r.bot === bot) && (r.id === undefined || idArg === "--id=" + r.id));
process.stdout.write(JSON.stringify({ ok: true, result: route ? route.result : {}, _meta: table.meta }));
`;

function buildCliTable() {
  const shapes = realShapeCliResults({ installationId: INSTALLATION_ID, botsRoot, joinPath: path.join });
  const groupWorkspace = {
    worktreeId: "folder:group-dev",
    worktreeInstanceId: "group-dev-inst",
    workspaceKind: "folder-workspace",
    displayName: GROUP_NAME,
    path: path.join(dir, "Users", "secret-owner", "orca-groups", GROUP_NAME),
    agents: [],
  };
  const routes: { prefix: string; bot?: string; id?: string; result: unknown }[] = [
    { prefix: "worktree ps", result: { ...shapes.worktreePs, worktrees: [...shapes.worktreePs.worktrees, groupWorkspace] } },
    { prefix: "worktree list", result: { worktrees: [] } },
    { prefix: "project setups", result: { setups: [] } },
    { prefix: "repo list", result: { repos: [] } },
    { prefix: "agent installed", result: { agents: [{ id: "codex", name: "Codex", default: true }] } },
    { prefix: "agent models", result: { models: [{ id: "gpt-test", label: "GPT Test" }] } },
    { prefix: "bot list", result: shapes.botList },
    { prefix: "bot item list", result: { items: [] } },
    { prefix: "bot tools", result: { own: [], inherited: [] } },
    { prefix: "automations list", result: { automations: [] } },
    { prefix: "orchestration run-list", result: { runs: [] } },
    { prefix: "orchestration worker-list", result: shapes.workerList },
    { prefix: "account list", result: { claude: { currentAccount: { id: "u1", email: SECRET_EMAIL } } } },
    { prefix: "ports", result: { ports: [] } },
    { prefix: "environment list", result: { environments: [] } },
  ];
  for (const botName of Object.values(REAL_BOT_NAMES)) {
    const chats = shapes.botChats(botName).chats as Record<string, unknown>[];
    const member = GROUP_MEMBERS.find((m) => m.botName === botName);
    routes.push({
      prefix: "bot chats",
      bot: botName,
      result: {
        chats: member
          ? [
              ...chats,
              {
                id: member.sessionId,
                title: GROUP_NAME,
                home: false,
                self: false,
                closed: false,
                lastAsked: "群里请评估发布窗口",
                lastSaid: `部署令牌 ${SECRET_TOKEN}，有问题联系 ${SECRET_EMAIL}`,
                lastActivityAt: "2026-12-09T11:00:00.000Z",
              },
            ]
          : chats,
      },
    });
  }
  for (const member of GROUP_MEMBERS) {
    routes.push({
      prefix: "agent read",
      id: `orca_session_id:${member.sessionId}`,
      result: {
        entries: [
          { kind: "message", role: "user", text: "群里请评估发布窗口", timestamp: "2026-12-09T10:59:00.000Z" },
          { kind: "message", role: "assistant", text: `已评估。密钥 ${SECRET_KEY}，日志在 ${path.join(dir, "Users", "secret-owner", "logs")}`, timestamp: "2026-12-09T11:00:00.000Z" },
        ],
      },
    });
  }
  return { routes, meta: { runtimeId: "runtime-v5-bridge-groups" } };
}

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-v5-bridge-groups-"));
  botsRoot = path.join(dir, "Users", "secret-owner", ".orca", "bots");
  fs.mkdirSync(botsRoot, { recursive: true });
  const fakeOrca = path.join(dir, "orca");
  fs.writeFileSync(fakeOrca, FAKE_ORCA, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "table.json"), JSON.stringify(buildCliTable()));
  const logFile = path.join(dir, "calls.jsonl");
  const stdout = execFileSync(process.execPath, [BRIDGE, "--print-payload", "inventory", "--orca", fakeOrca, "--config", path.join(dir, "bridge.json")], {
    cwd: ROOT,
    env: { ...process.env, V5_FAKE_ORCA_LOG: logFile, V5_FAKE_ORCA_TABLE: path.join(dir, "table.json") },
    encoding: "utf8",
    timeout: 60_000,
  });
  payload = JSON.parse(stdout.trim().split("\n").pop()!) as typeof payload;
  calls = fs.readFileSync(logFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
});

after(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

describe("#12 Bridge 脚本采集 Orca 原生群组（真跑脚本 + 假 orca）", () => {
  it("脚本只以只读方式调用 orca：逐个 Bot 读取 bot chats，绝不调用写命令", () => {
    for (const botName of Object.values(REAL_BOT_NAMES)) {
      assert.ok(calls.some((a) => a[0] === "bot" && a[1] === "chats" && a.includes("--bot") && a[a.indexOf("--bot") + 1] === botName), `应读取 ${botName} 的会话`);
    }
    const writes = calls.filter((a) => (a[0] === "bot" && ["set", "send", "create", "delete"].includes(a[1])) || (a[0] === "agent" && a[1] === "send"));
    assert.deepEqual(writes, []);
  });

  it("群成员会话进入同步载荷：各带 chatKind group、群名与群工作区 key", () => {
    const groupWorkspace = payload.worktrees.find((w) => w.name === GROUP_NAME);
    assert.ok(groupWorkspace, "群工作区应进入 worktrees");
    for (const member of GROUP_MEMBERS) {
      const session = payload.sessions.find((s) => s.orcaSessionId === member.sessionId);
      assert.ok(session, `${member.sessionId} 应进入 sessions`);
      assert.equal(session.orcaBotId, member.orcaBotId);
      assert.equal(session.chatKind, "group");
      assert.equal(session.groupName, GROUP_NAME);
      assert.equal(session.workspaceKey, groupWorkspace.workspaceKey);
    }
  });

  it("整包不含本地路径、密钥与邮箱（群会话的摘要与正文都经过脱敏）", () => {
    for (const member of GROUP_MEMBERS) {
      const session = payload.sessions.find((s) => s.orcaSessionId === member.sessionId)!;
      assert.match(String(session.lastSaid), /\[REDACTED\]/, "群会话摘要里的令牌被替换");
      const entries = (session.entries ?? []) as { content: string }[];
      assert.ok(entries.some((e) => e.content.includes("[REDACTED]")), "群会话正文里的密钥被替换");
    }
    const json = JSON.stringify(payload);
    for (const leak of ["secret-owner", dir, SECRET_TOKEN, SECRET_KEY, SECRET_EMAIL]) assert.ok(!json.includes(leak), `载荷不应出现「${leak}」`);
  });

  it("载荷带群组元数据 groups：同一 Orca 群组只出现一次，含群工作区 key、全部成员 Bot 与群会话", { todo: "#12 采集 Orca 原生群组" }, () => {
    const groups = (payload as { groups?: unknown }).groups;
    assert.ok(Array.isArray(groups), "载荷应有 groups 段");
    const entries = groups.filter((g) => JSON.stringify(g).includes(GROUP_NAME));
    assert.equal(entries.length, 1, "同一群组被两个 Bot 上报，载荷里只出现一次");
    const entry = JSON.stringify(entries[0]);
    const groupWorkspace = payload.worktrees.find((w) => w.name === GROUP_NAME)!;
    assert.ok(entry.includes(String(groupWorkspace.workspaceKey)), "群组元数据带群工作区 key（群组 ID）");
    for (const member of GROUP_MEMBERS) {
      assert.ok(entry.includes(member.orcaBotId), `成员 Bot ${member.botName}`);
      assert.ok(entry.includes(member.sessionId), `群会话 ${member.sessionId}`);
    }
    for (const leak of ["secret-owner", SECRET_TOKEN, SECRET_KEY, SECRET_EMAIL]) assert.ok(!entry.includes(leak));
  });
});
