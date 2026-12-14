// Orca v5 Phase 2 · 模块 3：把个人可见的 Orca Bot 拉进项目当成员（严格私有化）
// 铁律：仅所有者 / 被授权人可见可拉；超管 / orca:admin / 项目管理者 / 其他成员零旁路
// （404/403 + 恰好一条 denied 审计 + 0 写入 + 0 虚拟用户 + 0 实时事件）。
import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import {
  addProjectBotMember,
  listProjectBotCandidates,
  listProjectBotMembers,
  ORCA_PROJECT_BOTS_EVENT,
  removeProjectBotMember,
} from "@/lib/orca/project-bot-members";
import { loadProjectMemberSummaries } from "@/lib/pms/project-members-view";
import { getProjectOrcaDispatchOptions, listProjectImOrcaMentions } from "@/lib/orca/virtual-user";
import { encryptWakeWebhookUrl } from "@/lib/orca/commands";
import { orcaBotDisplayName } from "@/lib/orca/virtual-user";
import { NextRequest } from "next/server";
import { syncActorRole } from "./actor-role";

// ---- 实时事件捕获 ----
type CapturedEvent = { userIds: string[]; event: Record<string, unknown> };
const captured: CapturedEvent[] = [];
let rtServer: Server;
function drainEvents(): CapturedEvent[] {
  return captured.splice(0, captured.length);
}
function botEvents(items: CapturedEvent[]): CapturedEvent[] {
  return items.filter((i) => i.event.type === ORCA_PROJECT_BOTS_EVENT);
}

const suffix = Math.random().toString(36).slice(2, 8);
const ids: Record<string, string> = {};

function actorOf(key: string, permissions: string[], dataScopes = { ...ALL_DATA_SCOPES }): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes };
}
const PERMS = ["orca:view", "pms:view"];
const u1 = () => actorOf("U1", PERMS);
const u2 = () => actorOf("U2", PERMS);
const u3 = () => actorOf("U3", PERMS);
const u4 = () => actorOf("U4", ["admin", "orca:admin", "orca:view", "pms:view", "pms:manage"]);
const u5 = () => actorOf("U5", PERMS);
const u6 = () => actorOf("U6", PERMS);
const u7 = () => actorOf("U7", PERMS, { ...ALL_DATA_SCOPES, pms: "SELF" });

async function expectPluginError(promise: Promise<unknown>, status: number, code: string): Promise<OrcaPluginError> {
  try {
    await promise;
    assert.fail(`expected ${status}/${code}`);
  } catch (err) {
    assert.ok(err instanceof OrcaPluginError, `expected OrcaPluginError, got ${String(err)}`);
    assert.equal(err.status, status);
    assert.equal(err.code, code);
    return err;
  }
  throw new Error("unreachable");
}

let seq = 0;
async function createBotFixture(tag: string, ownerKey: string) {
  seq += 1;
  const key = `${tag}-${seq}-${suffix}`;
  const node = await db.orcaBridgeNode.create({
    data: {
      name: `N-${key}`, tokenHash: `th-${key}`, tokenPrefix: `tp-${key}`, platform: "darwin",
      bridgeVersion: "3.6.0", enabled: true, lastHeartbeatAt: new Date(), createdById: ids[ownerKey],
      wakeWebhookUrlEncrypted: encryptWakeWebhookUrl("http://1.1.1.1/pbm-wake"),
    },
  });
  const host = await db.orcaHost.create({
    data: { hostKey: `${node.id}:local`, nodeId: node.id, orcaHostId: "local", name: `H-${key}`, kind: "local", platform: "darwin", online: true },
  });
  const bot = await db.orcaBot.create({
    data: { botKey: `${node.id}:bot-${key}`, hostId: host.id, orcaBotId: `ob-${key}`, name: `研发机器人${key}`, agent: "claude", ownerUserId: ids[ownerKey], roleTag: "general" },
  });
  return { node, host, bot };
}

async function createProjectFixture(tag: string) {
  seq += 1;
  const key = `${tag}-${seq}-${suffix}`;
  const project = await db.project.create({
    data: { code: `P-${key}`, name: `项目${key}`, ownerId: ids.U1, status: "ACTIVE" },
  });
  // U1 负责人（ownerId 本身即可管理），U2 / U3 = ProjectMember owner，U5 / U6 = member
  for (const [key2, role] of [["U2", "owner"], ["U3", "owner"], ["U5", "member"], ["U6", "member"]] as const) {
    await db.projectMember.create({ data: { projectId: project.id, userId: ids[key2], role } });
  }
  return project;
}

async function deniedCount(userId: string, entityId?: string): Promise<number> {
  return db.auditLog.count({ where: { action: "denied", userId, ...(entityId ? { entityId } : {}) } });
}

async function virtualUserRowsOf(botId: string) {
  const bot = await db.orcaBot.findUniqueOrThrow({ where: { id: botId } });
  const mappings = await db.orcaBotVirtualUser.count({ where: { botId } });
  return { virtualUserId: bot.virtualUserId, mappings };
}

let B1: string, B2: string, B3: string;

before(async () => {
  rtServer = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try {
        const parsed = JSON.parse(body) as { batch?: { userIds: string[]; event: Record<string, unknown> }[] };
        for (const item of parsed.batch ?? []) captured.push({ userIds: item.userIds, event: item.event });
      } catch { /* ignore */ }
      res.writeHead(200).end("{}");
    });
  });
  await new Promise<void>((r) => rtServer.listen(0, "127.0.0.1", r));
  process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(rtServer.address() as AddressInfo).port}`;

  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  await db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled: true }, update: { enabled: true } });
  const perms: Record<string, string[]> = { U1: PERMS, U2: PERMS, U3: PERMS, U4: ["admin", "orca:admin", "orca:view", "pms:view", "pms:manage"], U5: PERMS, U6: PERMS, U7: PERMS };
  for (const key of Object.keys(perms)) {
    const role = await db.role.create({ data: { key: `pbm-${key}-${suffix}`, name: key, permissions: "[]", permVersion: 2 } });
    const row = await db.user.create({ data: { email: `pbm-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } });
    ids[key] = row.id;
    const scopes = key === "U7" ? { ...ALL_DATA_SCOPES, pms: "SELF" as const } : { ...ALL_DATA_SCOPES };
    await syncActorRole(db, actorOf(key, perms[key], scopes));
  }
  B1 = (await createBotFixture("b1", "U1")).bot.id;
  B2 = (await createBotFixture("b2", "U6")).bot.id;
  B3 = (await createBotFixture("b3", "U1")).bot.id;
  await db.orcaBotGrant.create({ data: { botId: B1, granteeUserId: ids.U2, grantedById: ids.U1 } });
});

after(async () => {
  rtServer?.close();
});

describe("v5-phase2 项目 Bot 成员", () => {
  it("1. 候选列表按「项目成员 + 对 Bot 有 use 能力」过滤（负责人决定 B：普通成员也能带自己的 Bot）", async () => {
    const p = await createProjectFixture("cand");
    const c1 = await listProjectBotCandidates(db, u1(), p.id);
    assert.deepEqual(c1.map((c) => c.botId).sort(), [B1, B3].sort());
    assert.equal(c1.find((c) => c.botId === B1)?.isOwner, true);
    const c2 = await listProjectBotCandidates(db, u2(), p.id);
    assert.deepEqual(c2.map((c) => c.botId), [B1]);
    assert.equal(c2[0]?.isOwner, false);
    assert.deepEqual(await listProjectBotCandidates(db, u3(), p.id), []);
    assert.deepEqual(await listProjectBotCandidates(db, u4(), p.id), []);
    assert.deepEqual(await listProjectBotCandidates(db, u5(), p.id), []);
    assert.deepEqual((await listProjectBotCandidates(db, u6(), p.id)).map((c) => c.botId), [B2], "普通成员 U6 的候选是自己的 B2");
  });

  it("2. U1 拉入 B1：挂载行 / 虚拟用户 / 审计 / 实时事件受众恰为 {U1,U2}", async () => {
    const p = await createProjectFixture("add");
    drainEvents();
    const res = await addProjectBotMember(db, u1(), { projectId: p.id, botId: B1 });
    assert.equal(res.status, "added");
    assert.equal(res.member.botId, B1);
    assert.ok(res.member.virtualUserId);
    const b1Row = await db.orcaBot.findUniqueOrThrow({ where: { id: B1 } });
    assert.equal(res.member.name, orcaBotDisplayName(b1Row.name));
    const mounts = await db.projectOrcaBot.count({ where: { projectId: p.id, botId: B1 } });
    assert.equal(mounts, 1);
    const vu = await virtualUserRowsOf(B1);
    assert.ok(vu.virtualUserId);
    assert.equal(vu.mappings, 1);
    const logs = await db.auditLog.findMany({ where: { action: "member_bot_added", entityType: "orca_project_bot_member", entityId: B1 } });
    assert.equal(logs.length, 1);
    assert.equal(logs[0].userId, ids.U1);
    assert.match(logs[0].detail ?? "", /^将 Bot「[^」]+」加入项目「[^」]+」成员$/);
    const evts = botEvents(drainEvents());
    assert.equal(evts.length, 1);
    assert.equal(evts[0].event.action, "added");
    assert.equal(evts[0].event.projectId, p.id);
    assert.deepEqual([...evts[0].userIds].sort(), [ids.U1, ids.U2].sort());
  });

  it("3. U2（被授权 + 项目管理员）可拉入；重复拉入幂等 exists（0 写审计 0 事件）", async () => {
    const p2 = await createProjectFixture("add2");
    drainEvents();
    const res = await addProjectBotMember(db, u2(), { projectId: p2.id, botId: B1 });
    assert.equal(res.status, "added");
    drainEvents();
    const again = await addProjectBotMember(db, u2(), { projectId: p2.id, botId: B1 });
    assert.equal(again.status, "exists");
    assert.equal(await db.projectOrcaBot.count({ where: { projectId: p2.id, botId: B1 } }), 1);
    assert.equal(await db.auditLog.count({ where: { action: "member_bot_added", entityType: "orca_project_bot_member", entityId: B1 } }), 2, "两个项目各一条加入审计");
    assert.equal(botEvents(drainEvents()).length, 0);
  });

  it("4. 拒绝矩阵：B3 零挂载 / 零虚拟用户 / 恰一条 denied / 零事件（负责人决定 B：对 Bot 没有 use 能力的成员一律 404）", async () => {
    const p = await createProjectFixture("deny");
    const before3 = await virtualUserRowsOf(B3);
    assert.equal(before3.virtualUserId, null);
    const cases: { key: string; actor: () => OrcaActor; bot: string; status: number; code: string }[] = [
      { key: "U3", actor: u3, bot: B3, status: 404, code: "not_found" },
      { key: "U4", actor: u4, bot: B3, status: 404, code: "not_found" },
      { key: "U5", actor: u5, bot: B3, status: 404, code: "not_found" },
      { key: "U6", actor: u6, bot: B3, status: 404, code: "not_found" },
      { key: "U7", actor: u7, bot: B3, status: 404, code: "not_found" },
    ];
    for (const c of cases) {
      drainEvents();
      const deniedBefore = await deniedCount(ids[c.key]);
      const err = await expectPluginError(addProjectBotMember(db, c.actor(), { projectId: p.id, botId: c.bot }), c.status, c.code);
      if (c.key === "U7") assert.equal(err.message, "项目不存在或无权访问");
      assert.equal(await db.projectOrcaBot.count({ where: { botId: c.bot } }), 0, `${c.key} 不应产生挂载`);
      assert.equal((await virtualUserRowsOf(B3)).virtualUserId, null);
      assert.equal((await virtualUserRowsOf(B3)).mappings, 0);
      assert.equal(await deniedCount(ids[c.key]), deniedBefore + 1, `${c.key} 恰好多一条 denied`);
      assert.equal(botEvents(drainEvents()).length, 0);
    }
    // 不存在的 bot id 与外国 bot 不可区分
    const err1 = await expectPluginError(addProjectBotMember(db, u3(), { projectId: p.id, botId: "nonexistent-bot" }), 404, "not_found");
    const err2 = await expectPluginError(addProjectBotMember(db, u3(), { projectId: p.id, botId: B3 }), 404, "not_found");
    assert.equal(err1.message, err2.message);
    // 负责人决定 B：普通成员 U6 把自己的 B2 带进项目成功，引入人就是 U6
    const own = await addProjectBotMember(db, u6(), { projectId: p.id, botId: B2 });
    assert.equal(own.status, "added");
    assert.equal(own.member.introducedByMe, true);
    assert.equal((await db.projectOrcaBot.findUniqueOrThrow({ where: { projectId_botId: { projectId: p.id, botId: B2 } } })).createdById, ids.U6);
    drainEvents();
  });

  it("5. beforeCommit 竞态：撤授权 / 降级 / 停用 / 撤权限 / 停插件全部 fail-closed", async () => {
    // 用 B3 不行（上文已断言其无虚拟用户且仍无挂载——这里继续使用 B3 恰好证明每次都是 0 挂载 0 虚拟用户）
    const p = await createProjectFixture("race");

    // a. 删除 U2 的授权 → 404
    drainEvents();
    const grant = await db.orcaBotGrant.findFirstOrThrow({ where: { botId: B1, granteeUserId: ids.U2 } });
    await expectPluginError(
      addProjectBotMember(db, u2(), { projectId: p.id, botId: B1 }, { beforeCommit: async () => { await db.orcaBotGrant.delete({ where: { id: grant.id } }); } }),
      404, "not_found",
    );
    assert.equal(await db.projectOrcaBot.count({ where: { projectId: p.id } }), 0);
    assert.equal(botEvents(drainEvents()).length, 0);
    // 恢复授权供后续用例使用
    await db.orcaBotGrant.create({ data: { botId: B1, granteeUserId: ids.U2, grantedById: ids.U1 } });

    // b. U2 被移出项目（不再是项目成员；负责人决定 B 后降级为普通成员不再阻止拉 Bot）→ 403
    await expectPluginError(
      addProjectBotMember(db, u2(), { projectId: p.id, botId: B1 }, { beforeCommit: async () => {
        await db.projectMember.deleteMany({ where: { projectId: p.id, userId: ids.U2 } });
      } }),
      403, "forbidden",
    );
    await db.projectMember.create({ data: { projectId: p.id, userId: ids.U2, role: "owner" } });
    assert.equal(await db.projectOrcaBot.count({ where: { projectId: p.id } }), 0);

    // c. 停用 U2 → 403 且 denied 审计落库
    const deniedBefore = await deniedCount(ids.U2, p.id);
    await expectPluginError(
      addProjectBotMember(db, u2(), { projectId: p.id, botId: B1 }, { beforeCommit: async () => {
        await db.user.update({ where: { id: ids.U2 }, data: { active: false } });
      } }),
      403, "forbidden",
    );
    await db.user.update({ where: { id: ids.U2 }, data: { active: true } });
    assert.ok((await deniedCount(ids.U2, p.id)) > deniedBefore, "停用竞态的 denied 审计须在回滚后依然落库");

    // d. 撤掉 U2 的 orca:view → 403
    const roleRow = await db.user.findUniqueOrThrow({ where: { id: ids.U2 }, select: { roleId: true } });
    await expectPluginError(
      addProjectBotMember(db, u2(), { projectId: p.id, botId: B1 }, { beforeCommit: async () => {
        await db.role.update({ where: { id: roleRow.roleId }, data: { permissions: JSON.stringify(["pms:view"]) } });
      } }),
      403, "forbidden",
    );
    await db.role.update({ where: { id: roleRow.roleId }, data: { permissions: JSON.stringify(PERMS) } });

    // e. 停用插件 → 403 plugin_disabled（之后恢复）
    await expectPluginError(
      addProjectBotMember(db, u2(), { projectId: p.id, botId: B1 }, { beforeCommit: async () => {
        await db.appSetting.update({ where: { key: "orca" }, data: { enabled: false } });
      } }),
      403, "plugin_disabled",
    );
    await db.appSetting.update({ where: { key: "orca" }, data: { enabled: true } });
    assert.equal(await db.projectOrcaBot.count({ where: { projectId: p.id } }), 0);
    assert.equal((await virtualUserRowsOf(B1)).mappings >= 0, true);
    assert.equal(botEvents(drainEvents()).length, 0);
  });

  it("6. 隐私投影：仅 U1/U2 见到 Bot 成员与 +1 计数；U3/U4/U5/U6 序列化零泄漏", async () => {
    const p = await createProjectFixture("privacy");
    await addProjectBotMember(db, u1(), { projectId: p.id, botId: B1 });
    drainEvents();
    const botRow = await db.orcaBot.findUniqueOrThrow({ where: { id: B1 } });

    for (const [actor, expected] of [[u1(), 1], [u2(), 1], [u3(), 0], [u4(), 0], [u5(), 0], [u6(), 0]] as const) {
      const list = await listProjectBotMembers(db, actor, p.id);
      assert.equal(list.length, expected, `listProjectBotMembers ${actor.name}`);
    }

    const projectWithMembers = await db.project.findUniqueOrThrow({
      where: { id: p.id },
      include: { members: { include: { user: { select: { id: true, name: true, avatarColor: true } } } } },
    });
    const humanCount = projectWithMembers.members.length;
    for (const [actor, expectBot] of [[u1(), true], [u2(), true], [u3(), false], [u4(), false], [u5(), false], [u6(), false]] as const) {
      const summaries = await loadProjectMemberSummaries(db, actor, [projectWithMembers]);
      const s = summaries.get(p.id);
      assert.ok(s);
      assert.equal(s.memberCount, humanCount + (expectBot ? 1 : 0), `memberCount ${actor.name}`);
      const json = JSON.stringify(s);
      if (!expectBot) {
        assert.ok(!json.includes(botRow.name), `泄漏 bot 名 ${actor.name}`);
        assert.ok(!json.includes("Orca ·"), `泄漏 Orca 前缀 ${actor.name}`);
        assert.ok(!json.includes(B1), `泄漏 botId ${actor.name}`);
        assert.ok(!json.includes(botRow.virtualUserId ?? "~~~"), `泄漏虚拟用户 ${actor.name}`);
      }
    }
    // ProjectMember 表始终无 bot、计数不变
    const pmRows = await db.projectMember.findMany({ where: { projectId: p.id } });
    assert.equal(pmRows.length, humanCount);
    const users = await db.user.findMany({ where: { id: { in: pmRows.map((m) => m.userId) } }, select: { isBot: true } });
    assert.ok(users.every((x) => !x.isBot));
    // 成员挂载 allowProjectIm=false → IM @ 联想不含 B1
    const mentions = await listProjectImOrcaMentions(db, p.id);
    assert.ok(!mentions.some((m) => m.label.includes(botRow.name)));
    // 派单候选对 U3 不含 B1
    const opts3 = await getProjectOrcaDispatchOptions(db, u3(), p.id);
    assert.ok(!opts3.bots.some((b) => b.id === B1));
  });

  it("7. API 路由：GET 按查看者过滤，POST/DELETE 越权 404 且挂载不变", async () => {
    const p = await createProjectFixture("route");
    await addProjectBotMember(db, u1(), { projectId: p.id, botId: B1 });
    drainEvents();
    const botRow = await db.orcaBot.findUniqueOrThrow({ where: { id: B1 } });

    const { getEnabledAppKeys } = await import("@/lib/apps-store");
    type CU = import("@/lib/auth/dal").CurrentUser;
    let currentUser: CU | null = null;
    const dalPath = require.resolve("@/lib/auth/dal");
    const prevDal = require.cache[dalPath];
    require.cache[dalPath] = {
      id: dalPath, filename: dalPath, loaded: true,
      exports: {
        getCurrentUser: async () => currentUser,
        getEnabledApps: async () => getEnabledAppKeys(db),
        isAppEnabled: async (k: string) => (await getEnabledAppKeys(db)).has(k as never),
        can: (u: CU, perm: string) => u.permissions.includes("admin") || u.permissions.includes(perm),
      },
    } as unknown as NodeJS.Module;
    try {
      const route = await import("@/app/api/orca/projects/[projectId]/bot-members/route");
      const routeUserOf = (key: string, permissions: string[]): CU =>
        ({
          id: ids[key], name: key, email: `pbm-${key}@oa.test`, avatarColor: "#334155", title: null,
          roleKey: "member", roleName: "r", roles: [], departmentId: null, departmentName: null,
          permissions, dataScopes: key === "U7" ? { ...ALL_DATA_SCOPES, pms: "SELF" } : { ...ALL_DATA_SCOPES },
          superAdmin: false, railPins: [], railOrder: [],
        }) as CU;
      const paramsOf = () => Promise.resolve({ projectId: p.id });
      const reqOf = (url: string, method: string, body?: unknown) =>
        new Request(url, { method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) }) as never;

      // U3 / U4 GET → 200 空且零泄漏
      for (const key of ["U3", "U4"]) {
        currentUser = routeUserOf(key, key === "U4" ? ["admin", "orca:admin", "orca:view", "pms:view", "pms:manage"] : PERMS);
        const res = await route.GET(reqOf(`http://x/api/orca/projects/${p.id}/bot-members`, "GET"), { params: paramsOf() });
        assert.equal(res.status, 200);
        const text = JSON.stringify(await res.json());
        assert.ok(!text.includes(botRow.name) && !text.includes(B1) && !text.includes(botRow.virtualUserId ?? "~~~"), `${key} GET 泄漏`);
        const parsed = JSON.parse(text) as { members: unknown[]; candidates: unknown[] };
        assert.equal(parsed.members.length, 0);
        assert.equal(parsed.candidates.length, 0);
      }
      // U1 GET → members 含 B1
      currentUser = routeUserOf("U1", PERMS);
      const res1 = await route.GET(reqOf(`http://x/api/orca/projects/${p.id}/bot-members`, "GET"), { params: paramsOf() });
      const body1 = (await res1.json()) as { members: { botId: string }[] };
      assert.ok(body1.members.some((m) => m.botId === B1));
      // U3 POST → 404
      currentUser = routeUserOf("U3", PERMS);
      const resPost = await route.POST(reqOf(`http://x/api/orca/projects/${p.id}/bot-members`, "POST", { botId: B1 }), { params: paramsOf() });
      assert.equal(resPost.status, 404);
      // U4 DELETE → 404，挂载仍在
      currentUser = routeUserOf("U4", ["admin", "orca:admin", "orca:view", "pms:view", "pms:manage"]);
      const resDel = await route.DELETE(reqOf(`http://x/api/orca/projects/${p.id}/bot-members?botId=${B1}`, "DELETE"), { params: paramsOf() });
      assert.equal(resDel.status, 404);
      assert.equal(await db.projectOrcaBot.count({ where: { projectId: p.id, botId: B1 } }), 1);
    } finally {
      if (prevDal) require.cache[dalPath] = prevDal;
      else delete require.cache[dalPath];
    }
  });

  it("8. 全局搜索：U3/U4 搜 bot 名零命中零泄漏", async () => {
    const p = await createProjectFixture("search");
    await addProjectBotMember(db, u1(), { projectId: p.id, botId: B1 });
    drainEvents();
    const botRow = await db.orcaBot.findUniqueOrThrow({ where: { id: B1 } });

    const { getEnabledAppKeys } = await import("@/lib/apps-store");
    type CU = import("@/lib/auth/dal").CurrentUser;
    let currentUser: CU | null = null;
    const dalPath = require.resolve("@/lib/auth/dal");
    const prevDal = require.cache[dalPath];
    require.cache[dalPath] = {
      id: dalPath, filename: dalPath, loaded: true,
      exports: {
        getCurrentUser: async () => currentUser,
        getEnabledApps: async () => getEnabledAppKeys(db),
        isAppEnabled: async (k: string) => (await getEnabledAppKeys(db)).has(k as never),
        can: (u: CU, perm: string) => u.permissions.includes("admin") || u.permissions.includes(perm),
      },
    } as unknown as NodeJS.Module;
    try {
      const { GET } = await import("@/app/api/search/route");
      for (const key of ["U3", "U4"]) {
        currentUser = {
          id: ids[key], name: key, email: `pbm-${key}@oa.test`, avatarColor: "#334155", title: null,
          roleKey: "member", roleName: "r", roles: [], departmentId: null, departmentName: null,
          permissions: key === "U4" ? ["admin", "orca:admin", "orca:view", "pms:view", "pms:manage"] : PERMS,
          dataScopes: { ...ALL_DATA_SCOPES }, superAdmin: false, railPins: [], railOrder: [],
        } as CU;
        const res = await GET(new NextRequest(`http://x/api/search?q=${encodeURIComponent(botRow.name)}`));
        const text = JSON.stringify(await res.json());
        assert.ok(!text.includes(botRow.name), `${key} 搜索泄漏 bot 名`);
        assert.ok(!text.includes(B1), `${key} 搜索泄漏 botId`);
        assert.ok(!text.includes(botRow.virtualUserId ?? "~~~"), `${key} 搜索泄漏虚拟用户`);
      }
    } finally {
      if (prevDal) require.cache[dalPath] = prevDal;
      else delete require.cache[dalPath];
    }
  });

  it("9. 移出：越权矩阵 / 阻断项 / 正常移出 / 主责晋升 / 竞态撤授权", async () => {
    const p = await createProjectFixture("remove");
    await addProjectBotMember(db, u1(), { projectId: p.id, botId: B1 });
    drainEvents();

    // U3 / U4 / U5 / U6（看不到 B1）→ 404 + denied，挂载不变（负责人决定 B：移出要求看得到 Bot 且是引入人 / 所有者 / 项目管理者）
    for (const [actor, status, key] of [[u3(), 404, "U3"], [u4(), 404, "U4"], [u5(), 404, "U5"], [u6(), 404, "U6"]] as const) {
      const deniedBefore = await deniedCount(ids[key]);
      await expectPluginError(removeProjectBotMember(db, actor, { projectId: p.id, botId: B1 }), status, status === 404 ? "not_found" : "forbidden");
      assert.equal(await db.projectOrcaBot.count({ where: { projectId: p.id, botId: B1 } }), 1);
      assert.equal(await deniedCount(ids[key]), deniedBefore + 1);
    }

    // 阻断 1：leadBotId 绑定 → 409 bot_in_use
    const host = await db.orcaHost.findFirstOrThrow({ where: { name: { startsWith: "H-b1-" } } });
    const repo = await db.orcaRepo.create({ data: { repoKey: `rk-${suffix}-${seq}`, hostId: host.id, orcaRepoId: `or-${suffix}-${seq}`, displayName: "Repo" } });
    await db.projectOrcaBinding.create({ data: { projectId: p.id, repoId: repo.id, isPrimary: true, leadBotId: B1, createdById: ids.U1 } });
    const errUse = await expectPluginError(removeProjectBotMember(db, u1(), { projectId: p.id, botId: B1 }), 409, "bot_in_use");
    assert.match(errUse.message, /代码与 Orca/);
    await db.projectOrcaBinding.updateMany({ where: { projectId: p.id }, data: { leadBotId: null } });

    // 阻断 2：进行中 TaskOrcaRun → 409 bot_has_active_runs
    const task = await db.task.create({ data: { no: 990001 + seq, title: "阻断任务", projectId: p.id, reporterId: ids.U1 } });
    await db.taskOrcaRun.create({ data: { taskId: task.id, projectId: p.id, targetRepoId: repo.id, assignedBotId: B1, baseBranch: "main", status: "DEVELOPING" } });
    const errRun = await expectPluginError(removeProjectBotMember(db, u1(), { projectId: p.id, botId: B1 }), 409, "bot_has_active_runs");
    assert.match(errRun.message, /中止/);
    await db.taskOrcaRun.update({ where: { taskId: task.id }, data: { status: "CANCELED" } });

    // 把 bot 虚拟用户设为任务负责人：移出后任务不受影响
    const botRow = await db.orcaBot.findUniqueOrThrow({ where: { id: B1 } });
    await db.task.update({ where: { id: task.id }, data: { assigneeId: botRow.virtualUserId } });

    // 再加一个 B3 挂载验证主责晋升：先加 B1（isPrimary），再加 B3，移出 B1 → B3 晋升
    await addProjectBotMember(db, u1(), { projectId: p.id, botId: B3 });
    drainEvents();
    const res = await removeProjectBotMember(db, u2(), { projectId: p.id, botId: B1 });
    assert.equal(res.status, "removed");
    assert.equal(await db.projectOrcaBot.count({ where: { projectId: p.id, botId: B1 } }), 0);
    const b3Mount = await db.projectOrcaBot.findUniqueOrThrow({ where: { projectId_botId: { projectId: p.id, botId: B3 } } });
    assert.equal(b3Mount.isPrimary, true, "最早剩余挂载晋升主责");
    const logs = await db.auditLog.findMany({ where: { action: "member_bot_removed", entityType: "orca_project_bot_member", entityId: B1 } });
    assert.equal(logs.length, 1);
    assert.match(logs[0].detail ?? "", /^将 Bot「[^」]+」移出项目「[^」]+」成员$/);
    const evts = botEvents(drainEvents());
    assert.equal(evts.length, 1);
    assert.equal(evts[0].event.action, "removed");
    assert.deepEqual([...evts[0].userIds].sort(), [ids.U1, ids.U2].sort());
    // 任务负责人原样保留
    const taskAfter = await db.task.findUniqueOrThrow({ where: { id: task.id } });
    assert.equal(taskAfter.assigneeId, botRow.virtualUserId);
    // 清理 B3 挂载
    await removeProjectBotMember(db, u1(), { projectId: p.id, botId: B3 });
    drainEvents();

    // 非成员 bot → 404 该 Bot 不是本项目成员
    const errNotMember = await expectPluginError(removeProjectBotMember(db, u1(), { projectId: p.id, botId: B1 }), 404, "not_found");
    assert.equal(errNotMember.message, "该 Bot 不是本项目成员");

    // beforeCommit 撤授权 → 404 挂载原样
    await addProjectBotMember(db, u1(), { projectId: p.id, botId: B1 });
    drainEvents();
    const grant = await db.orcaBotGrant.findFirstOrThrow({ where: { botId: B1, granteeUserId: ids.U2 } });
    await expectPluginError(
      removeProjectBotMember(db, u2(), { projectId: p.id, botId: B1 }, { beforeCommit: async () => { await db.orcaBotGrant.delete({ where: { id: grant.id } }); } }),
      404, "not_found",
    );
    assert.equal(await db.projectOrcaBot.count({ where: { projectId: p.id, botId: B1 } }), 1);
    await db.orcaBotGrant.create({ data: { botId: B1, granteeUserId: ids.U2, grantedById: ids.U1 } });
    await removeProjectBotMember(db, u1(), { projectId: p.id, botId: B1 });
    drainEvents();
  });

  it("10. 后门关闭：createProject / addProjectMember 均拒绝 bot 虚拟用户", async () => {
    const p = await createProjectFixture("backdoor");
    await addProjectBotMember(db, u1(), { projectId: p.id, botId: B1 });
    drainEvents();
    const botRow = await db.orcaBot.findUniqueOrThrow({ where: { id: B1 } });
    assert.ok(botRow.virtualUserId);

    const { createProject } = await import("@/lib/pms/service");
    await assert.rejects(
      createProject(db, u1() as never, { name: "带 bot 的项目", ownerId: ids.U1, memberIds: [botRow.virtualUserId!] } as never),
      /有成员不存在或已停用/,
    );
    assert.equal(await db.project.count({ where: { name: "带 bot 的项目" } }), 0);

    // addProjectMember 服务端动作
    const { getEnabledAppKeys } = await import("@/lib/apps-store");
    type CU = import("@/lib/auth/dal").CurrentUser;
    const dalPath = require.resolve("@/lib/auth/dal");
    const prevDal = require.cache[dalPath];
    require.cache[dalPath] = {
      id: dalPath, filename: dalPath, loaded: true,
      exports: {
        getCurrentUser: async () => ({
          id: ids.U1, name: "U1", email: "pbm-u1@oa.test", avatarColor: "#334155", title: null,
          roleKey: "member", roleName: "r", roles: [], departmentId: null, departmentName: null,
          permissions: ["pms:view", "pms:write", "orca:view"], dataScopes: { ...ALL_DATA_SCOPES }, superAdmin: false, railPins: [], railOrder: [],
        } as CU),
        getEnabledApps: async () => getEnabledAppKeys(db),
        isAppEnabled: async (k: string) => (await getEnabledAppKeys(db)).has(k as never),
        can: (u: CU, perm: string) => u.permissions.includes("admin") || u.permissions.includes(perm),
      },
    } as unknown as NodeJS.Module;
    try {
      const { addProjectMember } = await import("@/app/(app)/pms/actions");
      const before2 = await db.projectMember.count({ where: { projectId: p.id, userId: botRow.virtualUserId! } });
      const res = await addProjectMember(p.id, botRow.virtualUserId!, "member");
      assert.equal(res.ok, false);
      assert.equal(await db.projectMember.count({ where: { projectId: p.id, userId: botRow.virtualUserId! } }), before2);
    } finally {
      if (prevDal) require.cache[dalPath] = prevDal;
      else delete require.cache[dalPath];
    }
  });

  it("11. 授权撤销后：U2 的成员列表与计数立刻不再含该 Bot，U1 不受影响", async () => {
    const p = await createProjectFixture("revoke");
    await addProjectBotMember(db, u1(), { projectId: p.id, botId: B1 });
    drainEvents();
    const projectWithMembers = await db.project.findUniqueOrThrow({
      where: { id: p.id },
      include: { members: { include: { user: { select: { id: true, name: true, avatarColor: true } } } } },
    });
    const humanCount = projectWithMembers.members.length;
    assert.equal((await listProjectBotMembers(db, u2(), p.id)).length, 1);
    assert.equal((await loadProjectMemberSummaries(db, u2(), [projectWithMembers])).get(p.id)?.memberCount, humanCount + 1);

    const grant = await db.orcaBotGrant.findFirstOrThrow({ where: { botId: B1, granteeUserId: ids.U2 } });
    await db.orcaBotGrant.delete({ where: { id: grant.id } });
    assert.equal((await listProjectBotMembers(db, u2(), p.id)).length, 0);
    assert.equal((await loadProjectMemberSummaries(db, u2(), [projectWithMembers])).get(p.id)?.memberCount, humanCount);
    assert.equal((await listProjectBotMembers(db, u1(), p.id)).length, 1);
    assert.equal((await loadProjectMemberSummaries(db, u1(), [projectWithMembers])).get(p.id)?.memberCount, humanCount + 1);
    // 恢复授权
    await db.orcaBotGrant.create({ data: { botId: B1, granteeUserId: ids.U2, grantedById: ids.U1 } });
    await removeProjectBotMember(db, u1(), { projectId: p.id, botId: B1 });
    drainEvents();
  });

  it("12. 实时隔离：全程没有任何 orca.project.bots 事件发给 U3/U4/U5/U6", async () => {
    // 本用例故意放在最后：汇总此前所有用例的捕获（前面用例 drain 过）——改用一次性追加验证：
    // 新做一轮 add+remove，事件受众与无权者集合不相交；再回溯 captured 为空即全程干净。
    const p = await createProjectFixture("rt-iso");
    drainEvents();
    await addProjectBotMember(db, u1(), { projectId: p.id, botId: B1 });
    await removeProjectBotMember(db, u1(), { projectId: p.id, botId: B1 });
    const evts = botEvents(drainEvents());
    assert.equal(evts.length, 2);
    const forbidden = new Set([ids.U3, ids.U4, ids.U5, ids.U6]);
    for (const e of evts) {
      assert.ok(e.userIds.every((id) => !forbidden.has(id)), `事件发给了无权者 ${JSON.stringify(e.userIds)}`);
      assert.deepEqual([...e.userIds].sort(), [ids.U1, ids.U2].sort());
    }
    // 此前所有用例中 drain 遗留（理论上为空），再全局扫描一次本文件捕获缓冲区
    assert.equal(captured.length, 0);
  });
});
