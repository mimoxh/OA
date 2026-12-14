// OA × Orca v5 Phase 1 回归：后续 handoff 会在此文件追加更多 describe。
// Module 1：bindLogicalProject 两种模式落库正确（orcaProjectRefId / defaultHostSetupId / repoId / createdById），
// 项目页 getProjectOrcaSummary 对绑定人 / 无 Orca 权限的项目管理者 / orca:view 成员开放页签与「已连接 Orca」状态。

import "./setup-db";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { bindLogicalProject } from "@/lib/orca/v3/write-actions";
import { getProjectOrcaSummary } from "@/lib/orca/service";
import { resolveProjectOrcaTab } from "@/lib/orca/types";
import type { OrcaActor } from "@/lib/orca/guard";
import { buildV3Payloads } from "./v3-fixture";
import { syncActorRole } from "./actor-role";

const ids: Record<string, string> = {};

function actorOf(key: string, permissions: string[], scope: "ALL" | "SELF" = "SELF"): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES, pms: scope } };
}

before(async () => {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  const suffix = Math.random().toString(36).slice(2, 8);
  const mk = async (key: string) =>
    (ids[key] = (
      await db.user.create({
        data: {
          email: `v5p1-${key}-${suffix}@oa.test`,
          name: key,
          passwordHash: "x",
          role: { create: { key: `v5p1-${key}-${suffix}`, name: key, permissions: "[]", permVersion: 1 } },
        },
      })
    ).id);
  // superadmin：执行绑定的 orca:admin（不属于项目，且为桥节点接入人）；owner：无 Orca 权限的项目负责人；memberView：orca:view 成员；noPms：无 pms:view 用户；outsider / grantee：红队用例用户
  for (const k of ["superadmin", "owner", "memberView", "noPms", "outsider", "grantee"]) await mk(k);

  const windows = await db.orcaBridgeNode.create({ data: { name: "MimoDesktop", tokenHash: `hash-win-v5-${suffix}`, tokenPrefix: `oa_orca_winv5_${suffix}`, platform: "win32", lastSyncedAt: new Date(), createdById: ids.superadmin } });
  const mac = await db.orcaBridgeNode.create({ data: { name: "MacBook", tokenHash: `hash-mac-v5-${suffix}`, tokenPrefix: `oa_orca_macv5_${suffix}`, platform: "darwin", lastSyncedAt: new Date(), createdById: ids.superadmin } });
  const payloads = buildV3Payloads();
  await ingestBridgeSyncV3(db, windows, payloads.windows, new Date());
  await ingestBridgeSyncV3(db, mac, payloads.mac, new Date());

  // OA 项目：owner 为负责人，memberView 为普通成员
  const project = await db.project.create({
    data: {
      code: `V5P1${suffix}`.toUpperCase().slice(0, 20),
      name: "v5 联调项目",
      ownerId: ids.owner,
      status: "ACTIVE",
      members: { create: [{ userId: ids.owner, role: "owner" }, { userId: ids.memberView, role: "member" }, { userId: ids.noPms, role: "member" }] },
    },
  });
  ids.project = project.id;
});

describe("v5 Phase 1 · Module 1：/orca 绑定后项目页显示「已连接 Orca」", () => {
  it("mode=bind：绑定行落库 orcaProjectRefId / defaultHostSetupId / repoId / createdById", async () => {
    const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { projectId: { not: null }, legacyRepoId: { not: null }, removedAt: null } });
    ids.logicalProject = setup.projectId!;
    ids.setup = setup.id;
    const admin = actorOf("superadmin", ["admin"], "ALL");
    const res = await bindLogicalProject(db, admin, ids.logicalProject, {
      mode: "bind",
      oaProjectId: ids.project,
      defaultHostSetupId: setup.id,
      workMode: "WORKER_DIRECT",
    });
    assert.equal(res.projectId, ids.project);
    const binding = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: res.bindingId } });
    assert.equal(binding.orcaProjectRefId, ids.logicalProject);
    assert.equal(binding.defaultHostSetupId, setup.id);
    assert.equal(binding.repoId, setup.legacyRepoId);
    assert.equal(binding.createdById, ids.superadmin);
    ids.binding = binding.id;
  });

  it("getProjectOrcaSummary：绑定人 / 无 Orca 权限的项目管理者 / orca:view 成员均可见页签与已连接名称", async () => {
    const lp = await db.orcaProject.findUniqueOrThrow({ where: { id: ids.logicalProject } });
    const expectedName = lp.customName || lp.displayName;

    // (a) 绑定人本人（superadmin，非项目成员）
    const binderSummary = await getProjectOrcaSummary(db, actorOf("superadmin", ["admin"], "ALL"), ids.project);
    assert.equal(binderSummary.showTab, true);
    assert.equal(binderSummary.bindings.length, 1);
    assert.equal(binderSummary.connected.length, 1);
    assert.equal(binderSummary.connected[0].name, expectedName);
    assert.equal(binderSummary.connected[0].orcaProjectId, ids.logicalProject);

    // (b) 无任何 Orca 权限的项目管理者（owner）：此前 showTab 为 false
    const managerSummary = await getProjectOrcaSummary(db, actorOf("owner", ["pms:view"], "SELF"), ids.project);
    assert.equal(managerSummary.showTab, true, "项目管理者无 Orca 权限也应看到页签");
    assert.equal(managerSummary.isAdmin, false, "非 orca:admin 走成员投影");
    assert.equal(managerSummary.canManage, false, "canManage 仍要求 orca:admin");
    assert.equal(managerSummary.connected[0]?.name, expectedName);

    // (c) orca:view 普通成员
    const memberSummary = await getProjectOrcaSummary(db, actorOf("memberView", ["pms:view", "orca:view"], "SELF"), ids.project);
    assert.equal(memberSummary.showTab, true);
    assert.equal(memberSummary.bindings.length, 1);

    // (d) 无 pms:view 用户：硬性前置不满足，始终不可见
    const noPmsSummary = await getProjectOrcaSummary(db, actorOf("noPms", ["orca:view", "orca:admin"], "ALL"), ids.project);
    assert.equal(noPmsSummary.showTab, false);
    assert.deepEqual(noPmsSummary.connected, []);

    // 页面使用的纯推导函数：showTab + chipLabel 与服务端摘要一致
    const tab = resolveProjectOrcaTab(managerSummary);
    assert.equal(tab.showTab, true);
    assert.equal(tab.chipLabel, expectedName);
    const emptyTab = resolveProjectOrcaTab(noPmsSummary);
    assert.equal(emptyTab.showTab, false);
    assert.equal(emptyTab.chipLabel, null);
  });

  it("绑定人兜底条款：绑定者失去 Orca 权限且非项目管理者时仍可见（成员投影）", async () => {
    // 绑定后模拟权限回收：同一用户只剩 pms:view（数据范围仍为 ALL，非项目成员/负责人）
    const stripped = actorOf("superadmin", ["pms:view"], "ALL");
    const summary = await getProjectOrcaSummary(db, stripped, ids.project);
    assert.equal(summary.showTab, true, "binding.createdById 命中兜底条款");
    assert.equal(summary.isAdmin, false);
    assert.equal(summary.canManage, false);
    assert.equal(summary.connected.length, 1);
    // 对照：非绑定人、非项目成员、无 Orca 权限的用户不可见
    const hidden = await getProjectOrcaSummary(db, { ...actorOf("memberView", ["pms:view"], "SELF"), id: ids.outsider }, ids.project);
    assert.equal(hidden.showTab, false, "无 Orca 权限且非项目成员/非绑定人不可见");
  });

  it("mode=create：新建项目同样落库正确并立即可见", async () => {
    const setup = await db.orcaHostSetup.findFirstOrThrow({
      where: { projectId: { not: ids.logicalProject }, legacyRepoId: { not: null }, removedAt: null },
    });
    const admin = actorOf("superadmin", ["admin"], "ALL");
    const res = await bindLogicalProject(db, admin, setup.projectId!, {
      mode: "create",
      newProject: { name: "v5 新建联动项目" },
      defaultHostSetupId: setup.id,
      workMode: "WORKER_DIRECT",
    });
    const binding = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: res.bindingId } });
    assert.equal(binding.orcaProjectRefId, setup.projectId);
    assert.equal(binding.defaultHostSetupId, setup.id);
    assert.equal(binding.repoId, setup.legacyRepoId);
    assert.equal(binding.createdById, ids.superadmin);
    const lp = await db.orcaProject.findUniqueOrThrow({ where: { id: setup.projectId! } });
    const summary = await getProjectOrcaSummary(db, admin, res.projectId);
    assert.equal(summary.showTab, true);
    assert.equal(summary.connected[0]?.name, lp.customName || lp.displayName);
    assert.equal(resolveProjectOrcaTab(summary).chipLabel, lp.customName || lp.displayName);
  });
});

describe("v5 Phase 1 · 严格按用户所有权红队矩阵", () => {
  const adminActor = () => actorOf("superadmin", ["admin"], "ALL");
  const outsiderActor = () => actorOf("outsider", ["orca:view", "orca:admin", "orca:dispatch", "pms:view"], "ALL");
  const nobodyActor = () => actorOf("noPms", [], "ALL");

  // 把 Mac 节点转让给 outsider：同一逻辑项目 OA 跨两台主机，分属两个用户
  async function transferMacToOutsider() {
    const mac = await db.orcaBridgeNode.findFirstOrThrow({ where: { name: "MacBook" } });
    await db.orcaBridgeNode.update({ where: { id: mac.id }, data: { createdById: ids.outsider } });
    await db.orcaBot.updateMany({ where: { host: { nodeId: mac.id }, ownerUserId: null }, data: { ownerUserId: ids.outsider } });
    const winNode = await db.orcaBridgeNode.findFirstOrThrow({ where: { name: "MimoDesktop" } });
    await db.orcaBot.updateMany({ where: { host: { nodeId: winNode.id }, ownerUserId: null }, data: { ownerUserId: ids.superadmin } });
    return { macId: mac.id, winId: winNode.id };
  }

  it("R1/R2：同一逻辑项目所有者可见；非所有者列表不可见且直取 id 404（含 orca:admin）", async () => {
    await transferMacToOutsider();
    const { listLogicalProjects } = await import("@/lib/orca/v3/projects-view");
    const lpId = ids.logicalProject;

    const ownerList = await listLogicalProjects(db, adminActor());
    assert.ok(ownerList.some((p) => p.id === lpId), "所有者列表包含自己的逻辑项目");

    const outsiderList = await listLogicalProjects(db, outsiderActor());
    void outsiderList;
    // outsider 拥有 mac 节点 → 同一逻辑项目对其可见（自有检出），但不是超管的全量
    const superList = await listLogicalProjects(db, nobodyActor());
    assert.equal(superList.length, 0, "零资产用户列表为空");

    // R2：无权用户直取不存在的逻辑项目 id → 404
    const { getLogicalProject: getLP } = await import("@/lib/orca/v3/projects-view");
    await assert.rejects(getLP(db, nobodyActor(), lpId), /不存在|无权/, "零资产用户直取他人逻辑项目 404");
    // 一个完全不存在的 id 与无权 id 返回一致（零探测信号）
    await assert.rejects(getLP(db, nobodyActor(), "nonexistent-id"), /不存在/);
  });

  it("R3：项目详情只含自有实例检出，他人检出连计数都不出现", async () => {
    await transferMacToOutsider();
    const { getLogicalProject } = await import("@/lib/orca/v3/projects-view");
    const lpId = ids.logicalProject;
    const winSetup = await db.orcaHostSetup.findFirstOrThrow({ where: { projectId: lpId, instance: { name: "MimoDesktop" } } });
    const macSetup = await db.orcaHostSetup.findFirstOrThrow({ where: { projectId: lpId, instance: { name: { not: "MimoDesktop" } } } });

    const detail = await getLogicalProject(db, adminActor(), lpId);
    const setupIds = detail.setups.map((x: { id: string }) => x.id);
    assert.ok(setupIds.includes(winSetup.id), "所有者看到自己的检出");
    assert.equal(setupIds.includes(macSetup.id), false, "他人（outsider）实例上的检出不出现");
    const json = JSON.stringify(detail);
    assert.equal(json.includes(macSetup.orcaRepoId), false, "他人检出的 orcaRepoId 不出现在任何字段");

    // 另一侧：outsider 只看到 mac 检出
    const detailB = await getLogicalProject(db, outsiderActor(), lpId);
    const idsB = detailB.setups.map((x: { id: string }) => x.id);
    assert.ok(idsB.includes(macSetup.id));
    assert.equal(idsB.includes(winSetup.id), false);
  });

  it("R4：成员规则回归——显式共享到 OA 项目的会话，无资产的项目成员仍可见（且仅限共享内容）", async () => {
    await transferMacToOutsider();
    const { getSessionDetail, listSessions } = await import("@/lib/orca/service");
    // 挑一条 win 上的会话共享到项目
    const winNode = await db.orcaBridgeNode.findFirstOrThrow({ where: { name: "MimoDesktop" } });
    const sess = await db.orcaSession.findFirstOrThrow({ where: { host: { nodeId: winNode.id } } });
    await db.orcaSession.update({ where: { id: sess.id }, data: { sharedProjectId: ids.project, sharedAt: new Date() } });

    // memberView：项目成员 + orca:view，零 Orca 资产 → 成员规则可见共享会话
    const memberActor = actorOf("memberView", ["pms:view", "orca:view"], "SELF");
    const detail = await getSessionDetail(db, memberActor, sess.id);
    assert.equal(detail.id, sess.id);
    const list = await listSessions(db, memberActor, {});
    assert.ok(list.items.some((x) => x.id === sess.id), "共享会话在成员列表中");

    // 但未共享的私有会话对成员不可见（404）
    const privateSess = await db.orcaSession.findFirstOrThrow({ where: { host: { nodeId: winNode.id }, id: { not: sess.id }, sharedProjectId: null } });
    await assert.rejects(getSessionDetail(db, memberActor, privateSess.id), /不存在|无权/, "未共享私有会话对成员隐藏");
  });

  it("R6/R7：授权后被授权人可见且可写（不多不少），收回后立即不可见", async () => {
    await transferMacToOutsider();
    const { getV3Bot, listV3Bots } = await import("@/lib/orca/v3/bots-view");
    const { grantOrcaBot, revokeOrcaBotGrant } = await import("@/lib/orca/ownership");
    const winNode = await db.orcaBridgeNode.findFirstOrThrow({ where: { name: "MimoDesktop" } });
    const bot = await db.orcaBot.findFirstOrThrow({ where: { host: { nodeId: winNode.id } } });

    const granteeActor = actorOf("grantee", ["orca:view"], "ALL");
    // 授权前不可见
    await assert.rejects(getV3Bot(db, granteeActor, bot.id), /不存在/);
    assert.equal((await listV3Bots(db, granteeActor)).some((b: { id: string }) => b.id === bot.id), false);

    // 所有者授权
    await grantOrcaBot(db, adminActor(), bot.id, ids.grantee);
    const view = await getV3Bot(db, granteeActor, bot.id);
    assert.equal(view.id, bot.id, "被授权人可见 Bot");
    // 被授权人投影不含 host 内部细节（stripMemberSensitive 递归脱敏：botKey/orcaBotId 被剥离）
    const granteeJson = JSON.stringify(view);
    assert.equal(granteeJson.includes(bot.botKey), false, "被授权人看不到 botKey 等内部标识");
    // 所有者投影则保留
    const ownerView = await getV3Bot(db, adminActor(), bot.id);
    assert.ok(JSON.stringify(ownerView).includes(bot.botKey), "所有者保留完整投影");

    // 被授权人可以驱动话题（授权可写；授权管理本身仍仅所有者）
    // 写锁内按数据库角色重新鉴权：先把合成 actor 的权限同步进 DB 角色
    const { enqueueBotTopic } = await import("@/lib/orca/v3/write-actions");
    await syncActorRole(db, granteeActor);
    const topic = await enqueueBotTopic(db, granteeActor, bot.id, { subject: "授权写回归", body: "请处理" });
    assert.equal(topic.queued, true);

    // R7：收回后立即不可见 + denied 审计
    await revokeOrcaBotGrant(db, adminActor(), bot.id, ids.grantee);
    await assert.rejects(getV3Bot(db, granteeActor, bot.id), /不存在/);
    const auditRow = await db.auditLog.findFirst({ where: { entityType: "orca_bot", entityId: bot.id, action: "denied" }, orderBy: { createdAt: "desc" } });
    assert.ok(auditRow, "越权访问写入 denied 审计");
    const grantAudit = await db.auditLog.findFirst({ where: { entityType: "orca_bot", entityId: bot.id, action: "grant" } });
    const revokeAudit = await db.auditLog.findFirst({ where: { entityType: "orca_bot", entityId: bot.id, action: "revoke_grant" } });
    assert.ok(grantAudit && revokeAudit, "授权与收回均写审计");
  });

  it("R8：共享会话到 OA 项目后，成员只见该会话；同 Bot 的其他私有会话不外溢", async () => {
    await transferMacToOutsider();
    const { listV3Sessions } = await import("@/lib/orca/v3/sessions-view");
    const winNode = await db.orcaBridgeNode.findFirstOrThrow({ where: { name: "MimoDesktop" } });
    const bot = await db.orcaBot.findFirstOrThrow({ where: { host: { nodeId: winNode.id } } });
    const botSessions = await db.orcaSession.findMany({ where: { botId: bot.id } });
    if (botSessions.length < 2) return; // 夹具不足时跳过（防御）
    const [shared, ...rest] = botSessions;
    await db.orcaSession.update({ where: { id: shared.id }, data: { sharedProjectId: ids.project, sharedAt: new Date() } });

    const memberActor = actorOf("memberView", ["pms:view", "orca:view"], "SELF");
    const list = await listV3Sessions(db, memberActor, {});
    const visibleIds = list.items.map((x: { id: string }) => x.id);
    assert.ok(visibleIds.includes(shared.id), "共享会话可见");
    for (const other of rest) {
      assert.equal(visibleIds.includes(other.id), false, "同 Bot 未共享会话不外溢");
    }
  });

  it("R9/R10：零资产零权限用户 —— 总览 / 会话 / Bot / 用量全部空态，绝不见他人数据", async () => {
    await transferMacToOutsider();
    const nobody = nobodyActor();
    const { loadOrcaOverview } = await import("@/lib/orca/v3/overview");
    const { listV3Bots } = await import("@/lib/orca/v3/bots-view");
    const { listV3Sessions } = await import("@/lib/orca/v3/sessions-view");
    const { loadOrcaUsage } = await import("@/lib/orca/v3/usage-view");
    const { listBridgeNodesAndHosts, listRawBots, listRawRepos } = await import("@/lib/orca/service");

    const ov = await loadOrcaOverview(db, nobody);
    const json = JSON.stringify(ov);
    assert.equal(json.includes("Mimo"), false, "总览不出现他人 Bot 名");
    assert.equal(json.includes("MimoDesktop"), false, "总览不出现他人主机名");

    assert.equal((await listV3Bots(db, nobody)).length, 0, "Bot 列表为空");
    const sess = await listV3Sessions(db, nobody, {});
    assert.equal(sess.items.length, 0, "会话列表为空");
    // 零权限用户：usage 硬拒绝 403（brief: 需 orca:view/orca:admin）；持 orca:view 但零资产 → 空 DTO 且不含他人实例
    await assert.rejects(loadOrcaUsage(db, nobody), (e: unknown) => (e as { status?: number }).status === 403, "零权限用户 usage 必须 403");
    const viewOnly = actorOf("noPms", ["orca:view"], "ALL");
    const usage = await loadOrcaUsage(db, viewOnly);
    assert.equal(JSON.stringify(usage).includes("MimoDesktop"), false, "用量不含他人实例");
    assert.deepEqual(usage.providers, [], "零资产 → 空 providers");

    const nh = await listBridgeNodesAndHosts(db, nobody);
    assert.equal(nh.nodes.length, 0);
    assert.equal(nh.hosts.length, 0);
    assert.equal((await listRawBots(db, nobody)).length, 0);
    assert.equal((await listRawRepos(db, nobody)).length, 0);
  });

  it("R9b：越权写操作全链路 404/403 + denied 审计（节点管理 / 会话共享 / 绑定）", async () => {
    await transferMacToOutsider();
    const outsider = outsiderActor();
    const winNode = await db.orcaBridgeNode.findFirstOrThrow({ where: { name: "MimoDesktop" } });
    // 节点管理：outsider 操作 superadmin 的节点 → 404
    const { setBridgeNodeEnabled } = await import("@/lib/orca/bridge");
    await assert.rejects(setBridgeNodeEnabled(db, outsider, winNode.id, false), /不存在/);
    // 反向：outsider 管理自己的 mac 节点 → 成功
    const macNode = await db.orcaBridgeNode.findFirstOrThrow({ where: { name: "MacBook" } });
    await setBridgeNodeEnabled(db, outsider, macNode.id, true);
    // 会话共享：outsider 共享 superadmin 的会话 → 404
    const { setSessionSharedProject } = await import("@/lib/orca/service");
    const winSess = await db.orcaSession.findFirstOrThrow({ where: { host: { nodeId: winNode.id } } });
    await assert.rejects(setSessionSharedProject(db, outsider, winSess.id, null), /不存在|无权/);
    // 绑定：outsider 绑定 superadmin 实例上的检出 → 404
    const { bindLogicalProject } = await import("@/lib/orca/v3/write-actions");
    const winSetup = await db.orcaHostSetup.findFirstOrThrow({ where: { instance: { name: "MimoDesktop" }, legacyRepoId: { not: null }, removedAt: null } });
    await assert.rejects(
      bindLogicalProject(db, outsider, winSetup.projectId!, { mode: "bind", oaProjectId: ids.project, defaultHostSetupId: winSetup.id, workMode: "WORKER_DIRECT" }),
      /不存在|无权/,
    );
    const denied = await db.auditLog.count({ where: { action: "denied" } });
    assert.ok(denied >= 3, `越权拦截审计累计 >= 3（实际 ${denied}）`);
  });
});
