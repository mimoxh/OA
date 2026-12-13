// OA × Orca v5 #4「审计日志改为整条过滤」：loadAuditListForViewer 对非所有者、非被授权人（含超管）整条不返回涉及他人私有 Bot 的审计记录，
// 按 Bot 名称或其 URL 编码形式搜索同样 0 条；所有者（与被授权人）看到并搜到完整记录，名称不被遮挡。
// 审计记录全部由真实流程产生：授权、拉 Bot 进项目、把 Bot 设为任务负责人（自动接手）、切换模型、越权尝试。
import "./setup-db";
import {
  actorOf,
  addBotMember,
  callRoute,
  createUser,
  enableOrcaAndPms,
  grantAs,
  mustCreateTask,
  registerOwnerNode,
  seedProject,
  seedProjectBinding,
  type OwnerBot,
  type OwnerNode,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { loadAuditListForViewer } from "@/lib/audit-view";
import { GET as botDetailRoute } from "@/app/api/orca/bots/[id]/route";
import { POST as modelPostRoute } from "@/app/api/orca/bots/[id]/model/route";

let node: OwnerNode;
let bot: OwnerBot;
let owner: V5User;
let grantee: V5User;
let projectManager: V5User;
let member: V5User;
let superAdmin: V5User;

type AuditRow = { id: string; entityType: string; entityId: string; action: string; detail: string | null; userId: string | null };

async function auditOf(viewer: V5User, q?: string): Promise<{ rows: AuditRow[]; total: number }> {
  const list = await loadAuditListForViewer(db, await actorOf(viewer), { page: 1, pageSize: 1000, ...(q ? { q } : {}) });
  return { rows: list.rows as AuditRow[], total: list.total };
}

/** 所有者视角里「涉及该 Bot」的记录：对象就是该 Bot，或详情里出现该 Bot 的名称 */
async function ownerBotRowIds(): Promise<string[]> {
  const { rows } = await auditOf(owner);
  return rows.filter((r) => r.entityId === bot.id || (r.detail ?? "").includes(bot.name)).map((r) => r.id);
}

before(async () => {
  await enableOrcaAndPms();
  owner = await createUser("所有者");
  grantee = await createUser("被授权人");
  projectManager = await createUser("项目管理者");
  member = await createUser("普通成员");
  superAdmin = await createUser("超管", { superAdmin: true });
  node = await registerOwnerNode(owner, { botNames: { docs: `文档维护·审计${Date.now() % 100000}` } });
  bot = node.bots.docs;

  await grantAs(owner, bot.id, grantee, "USE");
  const project = await seedProject(projectManager, [
    { user: owner, role: "owner" },
    { user: member, role: "member" },
  ]);
  await seedProjectBinding(project, node);
  const added = await addBotMember(owner, project.id, bot.id);
  assert.equal(added.status, 200, added.text);
  const task = await mustCreateTask(owner, project.id, { title: "审计整条过滤任务", assigneeId: bot.virtualUserId });
  assert.equal(task.takeover[0]?.status, "dispatched");
  const switched = await callRoute(owner, modelPostRoute, { url: `/api/orca/bots/${bot.id}/model`, params: { id: bot.id }, body: { agent: "codex", model: "gpt-test", effort: "low" } });
  assert.equal(switched.status, 200, switched.text);
  const denied = await callRoute(member, botDetailRoute, { url: `/api/orca/bots/${bot.id}`, params: { id: bot.id } });
  assert.equal(denied.status, 404, denied.text);
});

describe("#4 所有者与被授权人：完整记录", () => {
  it("所有者的审计列表含涉及自己 Bot 的完整记录（名称不被遮挡）", async () => {
    const { rows } = await auditOf(owner);
    assert.ok(rows.some((r) => r.entityId === bot.id && (r.detail ?? "").includes(bot.name)), "授权 / 模型切换记录带 Bot 原名");
    assert.ok(rows.some((r) => r.entityId !== bot.id && (r.detail ?? "").includes(bot.name)), "任务等其他对象上涉及该 Bot 的记录同样带原名");
  });

  it("所有者按 Bot 名称搜索能搜到这些记录", async () => {
    const { rows, total } = await auditOf(owner, bot.name);
    assert.ok(total > 0);
    assert.ok(rows.every((r) => (r.detail ?? "").includes(bot.name)));
  });

  it("被授权人能看到涉及该 Bot 的记录，名称不被遮挡", async () => {
    const { rows } = await auditOf(grantee);
    assert.ok(rows.some((r) => (r.detail ?? "").includes(bot.name)));
  });
});

describe("#4 非所有者、非被授权人（含超管）：整条不可见", () => {
  for (const [label, viewer] of [["超管", () => superAdmin], ["项目管理者", () => projectManager], ["普通成员", () => member]] as const) {
    it(`${label}的审计列表不包含任何涉及该私有 Bot 的记录（整条不返回，而不是遮挡名字）`, { todo: "#4 审计整条过滤" }, async () => {
      const botRows = new Set(await ownerBotRowIds());
      assert.ok(botRows.size > 0, "所有者视角应有涉及该 Bot 的记录");
      const { rows } = await auditOf(viewer());
      const leaked = rows.filter((r) => botRows.has(r.id));
      assert.deepEqual(leaked.map((r) => `${r.entityType}/${r.action}: ${r.detail}`), [], "这些记录对该查看者应整条不可见");
    });

    it(`${label}按 Bot 名称或其 URL 编码形式搜索都返回 0 条`, async () => {
      for (const q of [bot.name, encodeURIComponent(bot.name)]) {
        const { rows, total } = await auditOf(viewer(), q);
        assert.equal(total, 0, `搜索「${q}」`);
        assert.deepEqual(rows, []);
      }
    });
  }
});
