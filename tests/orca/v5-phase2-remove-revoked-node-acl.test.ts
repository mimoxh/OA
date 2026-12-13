// Orca v5 Phase 2 · #97 对齐：移除已撤销桥节点记录的 ACL 矩阵
// 模型：仅节点接入人本人（createdById === actor.id）可移除；超管 / orca:admin 无旁路；
// 他人节点与不存在的节点同为 404 not_found（存在性不可探测）；写锁内以 fresh actor 复查
// 激活态 / 权限 / 插件启用态 / 所有权 / 撤销态，拒绝时 0 删除且 denied 审计在回滚后落库。
import "./setup-db";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { removeRevokedBridgeNode } from "@/lib/orca/bridge";
import { syncActorRole } from "./actor-role";

const currentUser: CurrentUser | null = null;
const dalPath = require.resolve("@/lib/auth/dal");
require.cache[dalPath] = {
  id: dalPath,
  filename: dalPath,
  loaded: true,
  exports: {
    getCurrentUser: async () => currentUser,
    getEnabledApps: async () => getEnabledAppKeys(db),
    isAppEnabled: async (k: string) => (await getEnabledAppKeys(db)).has(k as never),
    can: (u: CurrentUser, p: string) => u.permissions.includes("admin") || u.permissions.includes(p),
  },
} as unknown as NodeJS.Module;

function actorOf(id: string, name: string, permissions: readonly string[]): OrcaActor {
  return { id, name, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES } };
}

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

describe("v5 Phase2 移除已撤销节点 ACL", () => {
  const suffix = Math.random().toString(36).slice(2, 8);
  let seq = 0;

  before(async () => {
    await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  });

  /** 真实 User 行 + 数据库角色承载权限（写事务内 reloadFreshUserForTx 只信数据库） */
  async function createUser(tag: string, permissions: string[]): Promise<OrcaActor> {
    seq += 1;
    const placeholder = await db.role.create({
      data: { key: `acl-placeholder-${tag}-${seq}-${suffix}`, name: `acl-${tag}-${seq}`, permissions: "[]", permVersion: 2 },
    });
    const row = await db.user.create({
      data: { email: `acl-${tag}-${seq}-${suffix}@oa.test`, name: `acl-${tag}-${seq}`, passwordHash: "h", roleId: placeholder.id },
    });
    const actor = actorOf(row.id, row.name, permissions);
    await syncActorRole(db, actor);
    return actor;
  }

  /** 一套撤销节点夹具：节点 + 主机 + 仓库 + Bot（ownerUserId = 接入人）+ 会话 + 已完结指令 */
  async function createFixture(tag: string, ownerId: string | null, opts: { enabled?: boolean } = {}) {
    seq += 1;
    const key = `${tag}-${seq}-${suffix}`;
    const node = await db.orcaBridgeNode.create({
      data: {
        name: `Node-${key}`,
        tokenHash: `th-${key}`,
        tokenPrefix: `tp-${key}`,
        platform: "darwin",
        bridgeVersion: "3.5.0",
        enabled: opts.enabled ?? false,
        createdById: ownerId,
      },
    });
    const host = await db.orcaHost.create({
      data: { hostKey: `${node.id}:local`, nodeId: node.id, orcaHostId: "local", name: `Host-${key}`, kind: "local", platform: "darwin", online: true },
    });
    const repo = await db.orcaRepo.create({
      data: { repoKey: `${node.id}:repo`, hostId: host.id, orcaRepoId: `repo-${key}`, displayName: `Repo-${key}` },
    });
    const bot = await db.orcaBot.create({
      data: { botKey: `${node.id}:bot`, hostId: host.id, orcaBotId: `bot-${key}`, name: `Bot-${key}`, agent: "codex", ownerUserId: ownerId },
    });
    const session = await db.orcaSession.create({
      data: { sessionKey: `${node.id}:session`, hostId: host.id, botId: bot.id, repoId: repo.id, orcaSessionId: `session-${key}`, title: `Session-${key}`, state: "waiting" },
    });
    const command = await db.orcaCommand.create({
      data: { nodeId: node.id, hostId: host.id, commandType: "session.send_message", payloadJson: "{}", status: "SUCCEEDED" },
    });
    return { node, host, repo, bot, session, command };
  }

  /** 0 删除：全部资产行仍在，且无 remove 审计 */
  async function assertZeroDeletion(fx: Awaited<ReturnType<typeof createFixture>>) {
    assert.ok(await db.orcaBridgeNode.findUnique({ where: { id: fx.node.id } }), "节点行仍在");
    assert.ok(await db.orcaHost.findUnique({ where: { id: fx.host.id } }), "主机行仍在");
    assert.ok(await db.orcaRepo.findUnique({ where: { id: fx.repo.id } }), "仓库行仍在");
    assert.ok(await db.orcaBot.findUnique({ where: { id: fx.bot.id } }), "Bot 行仍在");
    assert.ok(await db.orcaSession.findUnique({ where: { id: fx.session.id } }), "会话行仍在");
    assert.ok(await db.orcaCommand.findUnique({ where: { id: fx.command.id } }), "指令行仍在");
    assert.equal(
      await db.auditLog.count({ where: { action: "remove", entityType: "orca_bridge", entityId: fx.node.id } }),
      0,
      "无 remove 审计",
    );
  }

  /** denied 审计恰好一条（调用返回后计数，即已随回滚补写落库） */
  async function assertDeniedAudit(nodeId: string, userId: string, entityType = "orca_bridge", entityId?: string) {
    assert.equal(
      await db.auditLog.count({ where: { action: "denied", entityType, entityId: entityId ?? nodeId, userId } }),
      1,
      `恰好一条 denied 审计（${entityType}/${entityId ?? nodeId}）`,
    );
  }

  it("接入人移除自己的已撤销节点：级联清理且仅留一条 remove 审计", async () => {
    const owner = await createUser("owner", ["orca:view", "pms:view"]);
    const fx = await createFixture("own", owner.id);
    const res = await removeRevokedBridgeNode(db, owner, fx.node.id);
    assert.deepEqual(res, { nodeId: fx.node.id, nodeName: fx.node.name });
    assert.equal(await db.orcaBridgeNode.findUnique({ where: { id: fx.node.id } }), null);
    assert.equal(await db.orcaHost.findUnique({ where: { id: fx.host.id } }), null);
    assert.equal(await db.orcaRepo.findUnique({ where: { id: fx.repo.id } }), null);
    assert.equal(await db.orcaBot.findUnique({ where: { id: fx.bot.id } }), null);
    assert.equal(await db.orcaSession.findUnique({ where: { id: fx.session.id } }), null);
    assert.equal(await db.orcaCommand.findUnique({ where: { id: fx.command.id } }), null);
    const removes = await db.auditLog.findMany({ where: { action: "remove", entityType: "orca_bridge", entityId: fx.node.id } });
    assert.equal(removes.length, 1, "恰好一条 remove 审计");
    assert.equal(removes[0].userId, owner.id);
  });

  it("超管（admin + orca:admin + orca:view，非接入人）→ 404 not_found + denied 审计，0 删除", async () => {
    const owner = await createUser("owner2", ["orca:view"]);
    const superAdmin = await createUser("superadmin", ["admin", "orca:admin", "orca:view"]);
    const fx = await createFixture("sadmin", owner.id);
    await expectPluginError(removeRevokedBridgeNode(db, superAdmin, fx.node.id), 404, "not_found");
    await assertZeroDeletion(fx);
    await assertDeniedAudit(fx.node.id, superAdmin.id);
  });

  it("orca:admin + orca:view 成员（非接入人）→ 404 not_found + denied 审计，0 删除", async () => {
    const owner = await createUser("owner3", ["orca:view"]);
    const member = await createUser("adminmem", ["orca:admin", "orca:view"]);
    const fx = await createFixture("adminmem", owner.id);
    await expectPluginError(removeRevokedBridgeNode(db, member, fx.node.id), 404, "not_found");
    await assertZeroDeletion(fx);
    await assertDeniedAudit(fx.node.id, member.id);
  });

  it("普通 orca:view 成员（非接入人）→ 404 not_found + denied 审计，0 删除", async () => {
    const owner = await createUser("owner4", ["orca:view"]);
    const member = await createUser("plainmem", ["orca:view"]);
    const fx = await createFixture("plainmem", owner.id);
    await expectPluginError(removeRevokedBridgeNode(db, member, fx.node.id), 404, "not_found");
    await assertZeroDeletion(fx);
    await assertDeniedAudit(fx.node.id, member.id);
  });

  it("不存在的节点 id → 与他人节点完全相同的 status/code/message（存在性不可探测）+ denied 审计", async () => {
    const owner = await createUser("owner5", ["orca:view"]);
    const member = await createUser("probe", ["orca:view"]);
    const fx = await createFixture("probe", owner.id);
    const foreignErr = await expectPluginError(removeRevokedBridgeNode(db, member, fx.node.id), 404, "not_found");
    const missingId = `missing-${suffix}`;
    const missingErr = await expectPluginError(removeRevokedBridgeNode(db, member, missingId), 404, "not_found");
    assert.equal(missingErr.message, foreignErr.message, "错误文案一致，存在性不可探测");
    await assertDeniedAudit(missingId, member.id);
  });

  it("接入人角色缺少 orca:view → 403 forbidden + denied 审计（orca_session / remove_node:<id>），0 删除", async () => {
    const owner = await createUser("noview", ["pms:view"]);
    const fx = await createFixture("noview", owner.id);
    await expectPluginError(removeRevokedBridgeNode(db, owner, fx.node.id), 403, "forbidden");
    await assertZeroDeletion(fx);
    await assertDeniedAudit(fx.node.id, owner.id, "orca_session", `remove_node:${fx.node.id}`);
  });

  it("节点仍处于启用状态 → 409 node_enabled，0 删除且无 denied 审计", async () => {
    const owner = await createUser("enabled", ["orca:view"]);
    const fx = await createFixture("enabled", owner.id, { enabled: true });
    await expectPluginError(removeRevokedBridgeNode(db, owner, fx.node.id), 409, "node_enabled");
    await assertZeroDeletion(fx);
    assert.equal(await db.auditLog.count({ where: { action: "denied", entityId: fx.node.id, userId: owner.id } }), 0, "无 denied 审计");
  });

  it("锁内所有权复查：beforeCommit 改 createdById 为他人 → 404 not_found + denied 审计，0 删除", async () => {
    const owner = await createUser("raceown", ["orca:view"]);
    const other = await createUser("raceother", ["orca:view"]);
    const fx = await createFixture("raceown", owner.id);
    await expectPluginError(
      removeRevokedBridgeNode(db, owner, fx.node.id, {
        beforeCommit: async () => {
          await db.orcaBridgeNode.update({ where: { id: fx.node.id }, data: { createdById: other.id } });
        },
      }),
      404,
      "not_found",
    );
    // 恢复所有权不影响结论：行必须仍在（0 删除）
    assert.ok((await db.orcaBridgeNode.findUniqueOrThrow({ where: { id: fx.node.id } })).createdById === other.id);
    await assertZeroDeletion(fx);
    await assertDeniedAudit(fx.node.id, owner.id);
  });

  it("锁内操作人复查：beforeCommit 停用接入人 → 403 forbidden + denied 审计，0 删除", async () => {
    const owner = await createUser("racedeact", ["orca:view"]);
    const fx = await createFixture("racedeact", owner.id);
    await expectPluginError(
      removeRevokedBridgeNode(db, owner, fx.node.id, {
        beforeCommit: async () => {
          await db.user.update({ where: { id: owner.id }, data: { active: false } });
        },
      }),
      403,
      "forbidden",
    );
    await assertZeroDeletion(fx);
    await assertDeniedAudit(fx.node.id, owner.id);
  });

  it("锁内权限复查：beforeCommit 摘掉接入人角色的 orca:view → 403 forbidden + denied 审计，0 删除", async () => {
    const owner = await createUser("raceperm", ["orca:view"]);
    const fx = await createFixture("raceperm", owner.id);
    await expectPluginError(
      removeRevokedBridgeNode(db, owner, fx.node.id, {
        beforeCommit: async () => {
          const row = await db.user.findUniqueOrThrow({ where: { id: owner.id } });
          await db.role.update({ where: { id: row.roleId! }, data: { permissions: JSON.stringify(["pms:view"]) } });
        },
      }),
      403,
      "forbidden",
    );
    await assertZeroDeletion(fx);
    await assertDeniedAudit(fx.node.id, owner.id, "orca_session", `remove_node:${fx.node.id}`);
  });

  it("锁内插件复查：beforeCommit 停用 orca 应用 → 403 plugin_disabled，0 删除", async () => {
    const owner = await createUser("raceplugin", ["orca:view"]);
    const fx = await createFixture("raceplugin", owner.id);
    try {
      await expectPluginError(
        removeRevokedBridgeNode(db, owner, fx.node.id, {
          beforeCommit: async () => {
            await db.appSetting.update({ where: { key: "orca" }, data: { enabled: false } });
          },
        }),
        403,
        "plugin_disabled",
      );
    } finally {
      await db.appSetting.update({ where: { key: "orca" }, data: { enabled: true } });
    }
    await assertZeroDeletion(fx);
  });

  it("锁内状态复查：beforeCommit 重新启用节点 → 409 node_enabled，0 删除", async () => {
    const owner = await createUser("raceenabled", ["orca:view"]);
    const fx = await createFixture("raceenabled", owner.id);
    await expectPluginError(
      removeRevokedBridgeNode(db, owner, fx.node.id, {
        beforeCommit: async () => {
          await db.orcaBridgeNode.update({ where: { id: fx.node.id }, data: { enabled: true } });
        },
      }),
      409,
      "node_enabled",
    );
    await assertZeroDeletion(fx);
  });

  it("孤儿节点（createdById 为 null）+ 超管 → 404 not_found，0 删除", async () => {
    const superAdmin = await createUser("orphanadmin", ["admin", "orca:admin", "orca:view"]);
    const fx = await createFixture("orphan", null);
    await expectPluginError(removeRevokedBridgeNode(db, superAdmin, fx.node.id), 404, "not_found");
    await assertZeroDeletion(fx);
    await assertDeniedAudit(fx.node.id, superAdmin.id);
  });
});
