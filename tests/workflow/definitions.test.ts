// PRJ001-31 A3：流程列表、草稿保存（修订号乐观锁）、启停归档、成员管理与导航入口
import "./setup-db";
import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import { db } from "@/lib/db";
import { studioEntry } from "@/lib/nav";
import { validateDefinition } from "@/lib/workflow/core/validate";
import { WorkflowAccessError } from "@/lib/workflow/server/access";
import {
  WorkflowDefinitionError,
  createWorkflow,
  getWorkflow,
  listWorkflowMembers,
  listWorkflows,
  removeWorkflowMember,
  saveWorkflowDraft,
  setWorkflowArchived,
  setWorkflowEnabled,
  setWorkflowMember,
} from "@/lib/workflow/server/definitions";
import { def, end, set, start, type RawNode } from "./core/helpers";

const PERMS = ["workflow:view", "workflow:edit", "workflow:run", "workflow:publish"];
const ROLES = ["viewer", "runner", "editor", "owner"] as const;
const WF = "wf1";
const OK_DRAFT = def([start(), set("a", "nodes.start.count + 1"), end("nodes.a.v")], ["start>a", "a>end"]);
const BAD_DRAFT = def([start(), set("a", "nodes.zz.v")], ["start>a"]);

type Failure = { code: string; message: string; status: number | null; issues: string[] };
async function failure(fn: () => Promise<unknown>): Promise<Failure | null> {
  try {
    await fn();
    return null;
  } catch (e) {
    if (e instanceof WorkflowAccessError) return { code: e.code, message: e.message, status: e.status, issues: [] };
    assert.ok(e instanceof WorkflowDefinitionError, String(e));
    return { code: e.code, message: e.message, status: null, issues: e.issues.map((i) => `${i.nodeId ?? ""}|${i.code}`) };
  }
}
const code = async (fn: () => Promise<unknown>) => (await failure(fn))?.code ?? null;
const setPlugin = (enabled: boolean) => db.appSetting.upsert({ where: { key: "workflow" }, create: { key: "workflow", enabled }, update: { enabled } });
const row = (id = WF) => db.workflow.findUniqueOrThrow({ where: { id } });
const names = async (userId: string, filter: Parameters<typeof listWorkflows>[2] = {}) => (await listWorkflows(db, userId, filter)).items.map((w) => w.name);

async function addUser(id: string, perms: readonly string[], extra: { active?: boolean; isBot?: boolean } = {}) {
  await db.role.create({ data: { id: `role-${id}`, key: `k-${id}`, name: id, permissions: JSON.stringify(perms), permVersion: 2 } });
  await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}`, ...extra } });
}

before(async () => {
  for (const id of [...ROLES, "outsider"]) await addUser(id, PERMS);
  await addUser("manager", ["workflow:manage"]);
  await addUser("reader", ["workflow:view"]);
  await addUser("nobody", ["docs:view"]);
  await addUser("inactive", PERMS, { active: false });
  await addUser("robot", PERMS, { isBot: true });
});

beforeEach(async () => {
  await setPlugin(true);
  await db.workflow.deleteMany();
  await db.auditLog.deleteMany();
  await db.workflow.create({
    data: {
      id: WF,
      name: "周报汇总",
      description: "机密描述",
      ownerId: "owner",
      draftJson: JSON.stringify(OK_DRAFT),
      draftRevision: 3,
      members: { create: [{ userId: "viewer", role: "VIEWER" }, { userId: "runner", role: "RUNNER" }, { userId: "editor", role: "EDITOR" }] },
    },
  });
});

/** 全部入口，各自使用合法参数 */
const operations = (userId: string, id = WF): Record<string, () => Promise<unknown>> => ({
  read: () => getWorkflow(db, userId, id),
  members: () => listWorkflowMembers(db, userId, id),
  save: async () => saveWorkflowDraft(db, userId, id, { definition: OK_DRAFT, baseRevision: (await row()).draftRevision }),
  toggle: () => setWorkflowEnabled(db, userId, id, false),
  setMember: () => setWorkflowMember(db, userId, id, { userId: "reader", role: "VIEWER" }),
  removeMember: () => removeWorkflowMember(db, userId, id, "reader"),
  archive: () => setWorkflowArchived(db, userId, id, true),
});

describe("权限", () => {
  it("四种角色矩阵：查看者与运行者只读，编辑者可存草稿与启停，所有者另可管理成员与归档", async () => {
    const allowed: Record<(typeof ROLES)[number], string[]> = {
      viewer: ["read", "members"],
      runner: ["read", "members"],
      editor: ["read", "members", "save", "toggle"],
      owner: ["read", "members", "save", "toggle", "setMember", "removeMember", "archive"],
    };
    for (const u of ROLES) for (const [name, run] of Object.entries(operations(u))) assert.equal(await code(run), allowed[u].includes(name) ? null : "role_insufficient", `${u} ${name}`);
  });

  it("范围外与不存在：每个入口的错误完全一致，且不改数据", async () => {
    const before = await row();
    for (const u of ["outsider", "manager"]) {
      const gone = operations(u, "nope");
      for (const [name, run] of Object.entries(operations(u))) {
        if (u === "manager" && name === "toggle") continue;
        const outside = await failure(run);
        assert.ok(outside, `${u} ${name}`);
        assert.deepEqual(outside, await failure(gone[name]), `${u} ${name}`);
      }
    }
    // 不合法的草稿也不能让外人分辨流程是否存在
    const bad = (id: string) => failure(() => saveWorkflowDraft(db, "outsider", id, { definition: BAD_DRAFT, baseRevision: 0 }));
    assert.equal((await bad(WF))?.code, "not_found");
    assert.deepEqual(await bad(WF), await bad("nope"));
    assert.deepEqual(await row(), before);
  });

  it("插件停用：所有者的列表、新建与全部操作都拒绝", async () => {
    await setPlugin(false);
    const all = { ...operations("owner"), list: () => listWorkflows(db, "owner"), create: () => createWorkflow(db, "owner", { name: "x" }) };
    for (const [name, run] of Object.entries(all)) assert.equal(await code(run), "plugin_disabled", name);
    assert.equal(await db.workflow.count(), 1);
  });

  it("没有权限点、停用账号、机器人账号：列表与新建都拒绝；只有查看权限不能新建", async () => {
    for (const u of ["nobody", "inactive", "robot"]) {
      assert.equal(await code(() => listWorkflows(db, u)), "forbidden", u);
      assert.equal(await code(() => createWorkflow(db, u, { name: "x" })), "forbidden", u);
    }
    assert.equal(await code(() => createWorkflow(db, "reader", { name: "x" })), "forbidden");
    assert.deepEqual(await names("reader"), []);
  });
});

describe("保存草稿", () => {
  const save = (definition: unknown, baseRevision: number) => saveWorkflowDraft(db, "editor", WF, { definition, baseRevision });

  it("成功后修订号加一，可连续保存", async () => {
    const next = { ...OK_DRAFT, nodes: OK_DRAFT.nodes.map((n): RawNode => ({ ...n, name: `${n.name}!` })) };
    assert.deepEqual(await save(next, 3), { draftRevision: 4 });
    assert.deepEqual((await getWorkflow(db, "editor", WF)).draft, next);
    assert.deepEqual(await save(OK_DRAFT, 4), { draftRevision: 5 });
  });

  it("非法引用：拒绝并给出定位，草稿与修订号不变", async () => {
    const before = await row();
    const f = await failure(() => save(BAD_DRAFT, 3));
    assert.equal(f?.code, "invalid_definition");
    assert.deepEqual(f?.issues, ["a|unknown_node"]);
    assert.deepEqual(await row(), before);
  });

  it("超过 512 KB、未知节点、不是对象：拒绝，草稿与修订号不变", async () => {
    const before = await row();
    const big = def([start(), { ...set("a"), name: "大", config: { fields: [{ key: "v", type: { type: "string" }, value: `"${"中".repeat(180_000)}"` }] } }], []);
    assert.deepEqual((await failure(() => save(big, 3)))?.issues, ["|definition_too_large"]);
    for (const bad of [def([{ ...set("a"), type: "shell" }], []), null, "x"]) assert.equal(await code(() => save(bad, 3)), "invalid_definition");
    assert.deepEqual(await row(), before);
  });

  it("旧修订：返回冲突，不覆盖别人的内容；同一修订并发保存只成功一次", async () => {
    await saveWorkflowDraft(db, "owner", WF, { definition: OK_DRAFT, baseRevision: 3 });
    const before = await row();
    for (const stale of [3, 0, 99]) assert.equal(await code(() => save(def([start()], []), stale)), "draft_conflict", String(stale));
    assert.deepEqual(await row(), before);
    const results = await Promise.all([1, 2, 3].map(() => code(() => save(OK_DRAFT, 4))));
    assert.deepEqual(results.sort(), ["draft_conflict", "draft_conflict", null].sort());
    assert.equal((await row()).draftRevision, 5);
  });
});

describe("列表", () => {
  beforeEach(async () => {
    const base = { ownerId: "owner", draftJson: "{}" };
    await db.workflow.createMany({
      data: [
        { ...base, id: "on", name: "合同提醒", enabled: true, publishedVersionId: "v-on" },
        { ...base, id: "off", name: "库存预警", publishedVersionId: "v-off" },
        { ...base, id: "old", name: "旧流程", archivedAt: new Date() },
      ],
    });
    await db.workflowVersion.create({ data: { id: "v-on", workflowId: "on", version: 7, definitionJson: "{}", contentHash: "h", runAsUserId: "owner", submittedById: "owner", status: "APPROVED" } });
    await db.workflowRun.create({ data: { workflowId: "on", definitionJson: '{"secret":1}', mode: "LIVE", triggerKind: "MANUAL", runAsUserId: "owner", status: "FAILED", error: "node_failed" } });
  });

  it("状态筛选与计数；默认不含已归档", async () => {
    const all = await listWorkflows(db, "owner");
    assert.deepEqual(all.items.map((w) => w.name).sort(), ["合同提醒", "周报汇总", "库存预警"].sort());
    assert.deepEqual(all.counts, { draft: 1, enabled: 1, disabled: 1, archived: 1 });
    assert.deepEqual(await names("owner", { status: "draft" }), ["周报汇总"]);
    assert.deepEqual(await names("owner", { status: "enabled" }), ["合同提醒"]);
    assert.deepEqual(await names("owner", { status: "disabled" }), ["库存预警"]);
    assert.deepEqual(await names("owner", { status: "archived" }), ["旧流程"]);
  });

  it("搜索名称与描述，计数随搜索变化", async () => {
    assert.deepEqual(await names("owner", { q: "合同" }), ["合同提醒"]);
    assert.deepEqual(await names("owner", { q: "机密" }), ["周报汇总"]);
    assert.deepEqual((await listWorkflows(db, "owner", { q: "合同" })).counts, { draft: 0, enabled: 1, disabled: 0, archived: 0 });
    assert.deepEqual(await names("owner", { q: "没有这个" }), []);
  });

  it("成员只看到自己的流程，带角色、版本号与最近运行；非成员为空", async () => {
    assert.deepEqual(await names("editor"), ["周报汇总"]);
    assert.deepEqual(await names("outsider"), []);
    const [on] = (await listWorkflows(db, "owner", { status: "enabled" })).items;
    assert.deepEqual([on.role, on.version, on.lastRun?.status, on.owner.name], ["OWNER", 7, "FAILED", "owner"]);
    assert.doesNotMatch(JSON.stringify(on), /secret|draftJson|definitionJson/);
    const [mine] = (await listWorkflows(db, "viewer")).items;
    assert.deepEqual([mine.role, mine.can], ["VIEWER", { view: true, toggle: false, archive: false, members: false }]);
  });

  it("workflow:manage 看到全部流程的元数据，但看不到也搜不到非成员流程的描述", async () => {
    const { items } = await listWorkflows(db, "manager");
    assert.equal(items.length, 3);
    const w = items.find((i) => i.id === WF)!;
    assert.deepEqual([w.role, w.description, w.can], [null, null, { view: false, toggle: true, archive: false, members: false }]);
    assert.deepEqual(await names("manager", { q: "机密" }), []);
    assert.deepEqual(await names("manager", { q: "周报" }), ["周报汇总"]);
  });

  it("分页", async () => {
    await db.workflow.createMany({ data: Array.from({ length: 25 }, (_, i) => ({ name: `批量${i}`, ownerId: "owner" })) });
    const one = await listWorkflows(db, "owner", { q: "批量" });
    const two = await listWorkflows(db, "owner", { q: "批量", page: 2 });
    assert.deepEqual([one.total, one.items.length, two.items.length], [25, one.pageSize, 25 - one.pageSize]);
    assert.equal(new Set([...one.items, ...two.items].map((w) => w.id)).size, 25);
  });
});

describe("新建、启停与归档", () => {
  it("新建：本人为所有者，未启用，初始草稿可通过草稿校验", async () => {
    const { id } = await createWorkflow(db, "outsider", { name: "  新流程 ", description: " " });
    const w = await getWorkflow(db, "outsider", id);
    assert.deepEqual([w.name, w.description, w.status, w.role, w.draftRevision], ["新流程", null, "draft", "OWNER", 0]);
    assert.equal(validateDefinition(w.draft, { mode: "draft" }).ok, true);
    for (const name of ["", "   ", "长".repeat(101)]) assert.equal(await code(() => createWorkflow(db, "owner", { name })), "invalid_input");
    assert.equal(await code(() => createWorkflow(db, "owner", { name: "x", description: "长".repeat(501) })), "invalid_input");
  });

  it("未发布不能启用；发布过的可启停；manage 可启停他人流程；重复操作不重复留痕", async () => {
    assert.equal(await code(() => setWorkflowEnabled(db, "editor", WF, true)), "not_published");
    await db.workflow.update({ where: { id: WF }, data: { publishedVersionId: "v1" } });
    await setWorkflowEnabled(db, "editor", WF, true);
    await setWorkflowEnabled(db, "editor", WF, true);
    assert.equal((await row()).enabled, true);
    await setWorkflowEnabled(db, "manager", WF, false);
    assert.equal((await row()).enabled, false);
    const logs = await db.auditLog.findMany({ where: { entityType: "workflow" }, orderBy: { createdAt: "asc" } });
    assert.deepEqual(logs.map((l) => [l.action, l.userId]), [["enable", "editor"], ["disable", "manager"]]);
  });

  it("归档同时停用，归档后只读；恢复后仍为停用", async () => {
    await db.workflow.update({ where: { id: WF }, data: { publishedVersionId: "v1", enabled: true } });
    await setWorkflowArchived(db, "owner", WF, true);
    assert.deepEqual([(await row()).enabled, !!(await row()).archivedAt], [false, true]);
    assert.equal((await getWorkflow(db, "viewer", WF)).status, "archived");
    for (const [name, run] of Object.entries({ ...operations("owner"), enable: () => setWorkflowEnabled(db, "owner", WF, true) })) {
      if (["save", "enable", "setMember", "removeMember"].includes(name)) assert.equal(await code(run), "archived", name);
    }
    assert.equal((await row()).draftRevision, 3);
    await setWorkflowArchived(db, "owner", WF, false);
    assert.deepEqual([(await row()).enabled, (await row()).archivedAt], [false, null]);
  });
});

describe("成员", () => {
  it("canEdit：编辑者可以改草稿，查看者不行，归档后谁都不行", async () => {
    const canEdit = async (userId: string) => (await getWorkflow(db, userId, WF)).canEdit;
    assert.deepEqual([await canEdit("owner"), await canEdit("editor"), await canEdit("viewer")], [true, true, false]);
    await setWorkflowArchived(db, "owner", WF, true);
    assert.deepEqual([await canEdit("owner"), await canEdit("editor")], [false, false]);
  });

  it("添加、改角色、移除立即影响访问，并留痕", async () => {
    assert.equal(await code(() => getWorkflow(db, "outsider", WF)), "not_found");
    await setWorkflowMember(db, "owner", WF, { userId: "outsider", role: "VIEWER" });
    assert.equal((await getWorkflow(db, "outsider", WF)).role, "VIEWER");
    await setWorkflowMember(db, "owner", WF, { userId: "outsider", role: "EDITOR" });
    assert.equal((await getWorkflow(db, "outsider", WF)).role, "EDITOR");
    await removeWorkflowMember(db, "owner", WF, "outsider");
    assert.equal(await code(() => getWorkflow(db, "outsider", WF)), "not_found");
    assert.deepEqual((await db.auditLog.findMany({ orderBy: { createdAt: "asc" } })).map((l) => l.action), ["member_added", "update", "member_removed"]);
  });

  it("列出所有者与成员，并标出缺少 workflow:view、暂时打不开的人", async () => {
    await setWorkflowMember(db, "owner", WF, { userId: "nobody", role: "VIEWER" });
    const list = await listWorkflowMembers(db, "viewer", WF);
    assert.deepEqual(list.map((m) => [m.id, m.role, m.canOpen]), [["owner", "OWNER", true], ["viewer", "VIEWER", true], ["runner", "RUNNER", true], ["editor", "EDITOR", true], ["nobody", "VIEWER", false]]);
  });

  it("不能添加所有者、停用账号、机器人、不存在的人，不接受未知角色", async () => {
    for (const userId of ["owner", "inactive", "robot", "ghost"]) assert.equal(await code(() => setWorkflowMember(db, "owner", WF, { userId, role: "VIEWER" })), "invalid_input", userId);
    assert.equal(await code(() => setWorkflowMember(db, "owner", WF, { userId: "reader", role: "OWNER" })), "invalid_input");
    assert.equal(await db.workflowMember.count(), 3);
  });
});

describe("「AI 协作」入口", () => {
  const WITH = ["docs", "workflow"];
  const WITHOUT = ["docs"];
  it("插件停用：与现状一致，只看 ai:use，去处都是 /studio", () => {
    for (const perms of [["ai:use"], ["ai:use", "workflow:view"], ["admin"]]) assert.deepEqual(studioEntry(perms, WITHOUT), { href: "/studio", ai: true, workflows: false });
    for (const perms of [["workflow:view"], ["docs:view"], []]) assert.equal(studioEntry(perms, WITHOUT), null);
  });
  it("插件启用：没有 ai:use 但有 workflow:view 的成员也有入口，直接进入工作流", () => {
    assert.deepEqual(studioEntry(["workflow:view"], WITH), { href: "/studio/workflows", ai: false, workflows: true });
    assert.deepEqual(studioEntry(["ai:use", "workflow:view"], WITH), { href: "/studio", ai: true, workflows: true });
    assert.deepEqual(studioEntry(["ai:use"], WITH), { href: "/studio", ai: true, workflows: false });
    assert.equal(studioEntry(["docs:view"], WITH), null);
  });
});
