// 工单 114：运行记录的游标分页与筛选，以及 Skill 一键升级
import "./setup-db";
import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SkillUpgradeSummary } from "@/components/settings/workflow/skill-history";
import { EditorContext, type EditorContextValue } from "@/components/workflow/canvas/context";
import { SkillRevisionBadge } from "@/components/workflow/canvas/skill-revision-badge";
import { db } from "@/lib/db";
import { createWorkflowConnection } from "@/lib/workflow/connect/connections";
import { createWorkflowSkill, setWorkflowSkillEnabled, updateWorkflowSkill, upgradeSkillInDrafts } from "@/lib/workflow/connect/skills";
import type { SkillParam, WorkflowSkillInput } from "@/lib/workflow/connect/skills-shared";
import type { WorkflowDefinition, WorkflowNode } from "@/lib/workflow/core/types";
import { validateDefinition } from "@/lib/workflow/core/validate";
import { pinSkill, skillPinProblem } from "@/lib/workflow/editor/skill-pin";
import type { WorkflowDependency } from "@/lib/workflow/publish-shared";
import { parseNodeError } from "@/lib/workflow/run-errors";
import { parseRunFilter } from "@/lib/workflow/run-filter";
import { WorkflowAccessError } from "@/lib/workflow/server/access";
import { WorkflowDefinitionError } from "@/lib/workflow/server/definitions";
import { definitionHash } from "@/lib/workflow/server/publish-approval";
import { previewWorkflowPublish } from "@/lib/workflow/server/publish";
import { runWorkflowTick } from "@/lib/workflow/server/runner";
import { listWorkflowRuns, startTrialRun, workflowRunsOverview, type RunFilter } from "@/lib/workflow/server/runs";
import { def, end, raw, start, type RawNode } from "./core/helpers";

const PERMS = ["workflow:view", "workflow:edit", "workflow:run", "workflow:publish"];
const USERS = { owner: PERMS, editor: PERMS, viewer: ["workflow:view"], outsider: PERMS, manager: ["workflow:manage"], nobody: [] as string[] };

before(async () => {
  for (const [id, perms] of Object.entries(USERS)) {
    await db.role.create({ data: { id: `role-${id}`, key: `k-${id}`, name: id, permissions: JSON.stringify(perms), permVersion: 2 } });
    await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}` } });
  }
});

async function codeOf(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (e) {
    if (e instanceof WorkflowAccessError || e instanceof WorkflowDefinitionError) return e.code;
    throw e;
  }
}

describe("运行记录", () => {
  const T0 = new Date("2027-01-04T02:00:00Z").getTime();
  type Over = Partial<{ workflowId: string; at: number; status: string; triggerKind: string; startedById: string | null; mode: string; retryOfId: string }>;
  const add = async (id: string, { at = 0, workflowId = "wf", ...over }: Over = {}) =>
    void (await db.workflowRun.create({ data: { id, workflowId, definitionJson: "{}", mode: "LIVE", triggerKind: "MANUAL", runAsUserId: "owner", startedById: "owner", status: "SUCCEEDED", createdAt: new Date(T0 + at), ...over } }));
  const page = (filter: RunFilter = {}, cursor: string | null = null, user = "owner", size?: number) => listWorkflowRuns(db, user, "wf", filter, cursor, size);
  const ids = async (filter: RunFilter, user = "owner") => (await page(filter, null, user)).items.map((r) => r.id).sort();

  beforeEach(async () => {
    await db.workflow.deleteMany();
    await db.workflow.create({ data: { id: "wf", name: "对账", ownerId: "owner", members: { create: [{ userId: "editor", role: "EDITOR" }, { userId: "viewer", role: "VIEWER" }] } } });
    await db.workflow.create({ data: { id: "other", name: "别的", ownerId: "outsider" } });
  });

  /** 一页页翻到底；每翻一页后执行 between */
  async function walk(size: number, between: (n: number) => Promise<void> = async () => {}, filter: RunFilter = {}) {
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let n = 0; n < 50; n++) {
      const p = await page(filter, cursor, "owner", size);
      assert.ok(p.items.length <= size);
      seen.push(...p.items.map((r) => r.id));
      cursor = p.nextCursor;
      if (!cursor) return seen;
      await between(n);
    }
    return assert.fail("翻不到底");
  }

  it("逐页取完全部运行，新的在前；同一毫秒创建的跨页也不重复不遗漏", async () => {
    for (let i = 0; i < 7; i++) await add(`r${i}`, { at: i < 3 ? i : 3 });
    assert.deepEqual(await walk(2), ["r6", "r5", "r4", "r3", "r2", "r1", "r0"]);
    assert.equal((await page({}, null, "owner", 7)).nextCursor, null, "正好一页时没有下一页");
  });

  it("翻页途中插入新运行、删除游标所在的运行，都不影响后面的页", async () => {
    for (let i = 0; i < 6; i++) await add(`r${i}`, { at: i });
    const seen = await walk(2, async (n) => {
      await add(`new${n}`, { at: 1000 + n });
      if (n === 0) await db.workflowRun.delete({ where: { id: "r4" } });
    });
    assert.deepEqual(seen, ["r5", "r4", "r3", "r2", "r1", "r0"]);
  });

  it("按状态、触发方式、时间范围、发起人筛选，可以同时用，翻页时照样生效", async () => {
    await add("ok", { at: 0 });
    await add("bad", { at: 1000, status: "FAILED", startedById: "editor" });
    await add("cron", { at: 2000, triggerKind: "SCHEDULE", startedById: null });
    await add("cronBad", { at: 3000, triggerKind: "SCHEDULE", startedById: null, status: "FAILED" });
    await add("again", { at: 4000, retryOfId: "bad", startedById: "editor" });
    assert.deepEqual(await ids({ status: "FAILED" }), ["bad", "cronBad"]);
    assert.deepEqual(await ids({ trigger: "SCHEDULE" }), ["cron", "cronBad"]);
    assert.deepEqual(await ids({ trigger: "MANUAL" }), ["bad", "ok"], "重跑显示为「重跑」，不算手动");
    assert.deepEqual(await ids({ trigger: "RERUN" }), ["again"]);
    assert.deepEqual(await ids({ startedBy: "editor" }), ["again", "bad"]);
    assert.deepEqual(await ids({ from: new Date(T0 + 1000), before: new Date(T0 + 3000) }), ["bad", "cron"], "含开始，不含结束");
    assert.deepEqual(await ids({ status: "FAILED", trigger: "SCHEDULE" }), ["cronBad"]);
    assert.deepEqual(await walk(1, undefined, { status: "FAILED" }), ["cronBad", "bad"]);
  });

  it("只列这个流程的运行；外人与没有权限的人看不到，管理员能看元数据", async () => {
    await add("mine");
    await add("theirs", { workflowId: "other" });
    for (const user of ["owner", "viewer", "manager"]) assert.deepEqual(await ids({}, user), ["mine"], user);
    for (const fn of [page, workflowRunsOverviewOf]) {
      assert.equal(await codeOf(() => fn({}, null, "outsider")), "not_found");
      assert.equal(await codeOf(() => fn({}, null, "nobody")), "forbidden");
    }
    const { items } = await page({}, null, "viewer");
    assert.deepEqual([items[0].mine, items[0].startedBy?.name, "definitionJson" in items[0]], [false, "owner", false]);
  });
  const workflowRunsOverviewOf = (_f: RunFilter, _c: null, user: string) => workflowRunsOverview(db, user, "wf");

  it("别的流程的游标、写坏的游标都不会带出别的流程的运行", async () => {
    await add("mine");
    await add("theirs1", { workflowId: "other", at: 5 });
    await add("theirs2", { workflowId: "other", at: 6 });
    const { nextCursor } = await listWorkflowRuns(db, "outsider", "other", {}, null, 1);
    assert.deepEqual((await page({}, nextCursor)).items.map((r) => r.id), ["mine"]);
    for (const bad of ["x", "_", "12", "1e3_x", "99999999999999999999_x"]) assert.equal(await codeOf(() => page({}, bad)), "invalid_input", bad);
  });

  it("页头信息：流程名、能否打开流程、出现过的发起人", async () => {
    await add("a", { startedById: "editor" });
    await add("b", { startedById: "editor" });
    await add("c", { startedById: null, triggerKind: "SCHEDULE" });
    await add("d", { startedById: "deleted-user" });
    await add("e", { startedById: "outsider", workflowId: "other" });
    assert.deepEqual(await workflowRunsOverview(db, "viewer", "wf"), { name: "对账", canOpen: true, starters: [{ id: "editor", name: "editor" }] });
    assert.equal((await workflowRunsOverview(db, "manager", "wf")).canOpen, false);
  });

  it("地址栏参数：结束日期含当天，不认识的值忽略", () => {
    const local = (y: number, m: number, d: number) => new Date(y, m - 1, d);
    assert.deepEqual(parseRunFilter({ status: "FAILED", trigger: "RERUN", by: "editor", from: "2027-01-04", to: "2027-01-31" }), { status: "FAILED", trigger: "RERUN", startedBy: "editor", from: local(2027, 1, 4), before: local(2027, 2, 1) });
    assert.deepEqual(parseRunFilter({ status: "x", trigger: "constructor", by: "", from: "2027-02-31", to: "昨天" }), {});
  });
});

describe("Skill 一键升级", () => {
  const TITLE: SkillParam = { key: "title", type: { type: "string" }, required: true };
  const NOTE: SkillParam = { key: "note", type: { type: "string" }, required: true };
  let conn = "";
  let skillId = "";
  before(async () => {
    conn = (await createWorkflowConnection(db, "manager", { name: "工单", baseUrl: "http://127.0.0.1:9/api", authKind: "NONE", authName: "", secret: "", allowPrivateNetwork: true, allowedMethods: ["POST"], allowedPathPrefixes: ["/tickets"] })).id;
  });
  const content = (params: SkillParam[]) => ({ name: "建工单", description: "", kind: "http", params, outputs: [], config: { connectionId: conn, method: "POST", url: "/tickets", headers: [], body: "" } }) as WorkflowSkillInput;
  const revise = (base: number, params: SkillParam[]) => updateWorkflowSkill(db, "manager", skillId, content(params), base);
  type Pin = { skillId: string; revision: number };
  const call = (args: string[], pin?: Pin, id = "k") => raw(id, "skill", { skillId, args: args.map((key) => ({ key, value: '"漏水"' })), ...(pin ? { pin } : {}) });
  const flow = (...nodes: RawNode[]) => def([start([]), ...nodes, end()], ["start", ...nodes.map((n) => n.id), "end"].slice(0, -1).map((id, i) => `${id}>${[...nodes.map((n) => n.id), "end"][i]}`));
  const addDraft = (id: string, definition: unknown, over: { ownerId?: string; archivedAt?: Date; members?: { create: { userId: string; role: string }[] } } = {}) =>
    db.workflow.create({ data: { id, name: id, ownerId: "editor", draftJson: JSON.stringify(definition), draftRevision: 3, ...over } });
  const draftOf = async (id: string) => {
    const w = await db.workflow.findUniqueOrThrow({ where: { id } });
    const nodes = (JSON.parse(w.draftJson) as WorkflowDefinition).nodes.filter((n) => n.type === "skill");
    return { revision: w.draftRevision, json: w.draftJson, pins: nodes.map((n) => n.config.pin?.revision ?? null) };
  };

  beforeEach(async () => {
    await db.workflow.deleteMany();
    await db.workflowSkill.deleteMany();
    await db.auditLog.deleteMany();
    skillId = (await createWorkflowSkill(db, "manager", content([TITLE]))).id;
  });
  const pin = (revision: number, id = skillId): Pin => ({ skillId: id, revision });

  it("三类结果：参数对得上的升级并加一版草稿，参数不兼容的说明原因、不改动", async () => {
    await revise(1, [TITLE, { ...NOTE, required: false }]);
    await revise(2, [TITLE, NOTE]);
    await addDraft("both", flow(call(["title", "note"], pin(2))));
    await addDraft("lacking", flow(call(["title"], pin(1))));
    await addDraft("unpinned", flow(call(["title", "note"], undefined, "a"), call(["title", "note"], pin(1, "old-skill"), "b")));
    await addDraft("latest", flow(call(["title", "note"], pin(3))));
    await addDraft("unrelated", flow());
    const before = (await draftOf("lacking")).json;
    const r = await upgradeSkillInDrafts(db, "editor", skillId);
    assert.deepEqual(r, { latest: 3, updated: [{ workflowId: "both", name: "both" }, { workflowId: "unpinned", name: "unpinned" }], conflict: [], incompatible: [{ workflowId: "lacking", name: "lacking", reason: "缺少参数 note" }] });
    assert.deepEqual([(await draftOf("both")).pins, (await draftOf("both")).revision], [[3], 4]);
    assert.deepEqual((await draftOf("unpinned")).pins, [3, 3]);
    assert.deepEqual(await draftOf("lacking"), { revision: 3, json: before, pins: [1] });
    assert.equal((await draftOf("latest")).revision, 3, "已经是最新的不动");
    assert.deepEqual((await db.auditLog.findMany({ where: { entityType: "workflow" }, select: { entityId: true, userId: true } })).map((a) => [a.entityId, a.userId]).sort(), [["both", "editor"], ["unpinned", "editor"]]);
    assert.deepEqual((await upgradeSkillInDrafts(db, "editor", skillId)).updated, [], "再点一次没有可升级的");
  });

  it("参数改了类型也算不兼容", async () => {
    await revise(1, [{ ...TITLE, type: { type: "number" } }]);
    await addDraft("w", flow(call(["title"], pin(1))));
    assert.deepEqual((await upgradeSkillInDrafts(db, "editor", skillId)).incompatible, [{ workflowId: "w", name: "w", reason: "参数 title 的类型变了" }]);
  });

  it("读取之后草稿被别人保存过：记为冲突，不覆盖，其余照常升级", async () => {
    await revise(1, [TITLE]);
    for (const id of ["a", "b"]) await addDraft(id, flow(call(["title"], pin(1))));
    let first = true;
    const racing = new Proxy(db, {
      get(target, key) {
        if (key !== "$transaction") return Reflect.get(target, key) as unknown;
        return async (fn: never) => {
          if (first) await db.workflow.update({ where: { id: "a" }, data: { draftJson: JSON.stringify(flow()), draftRevision: 4 } });
          first = false;
          return target.$transaction(fn);
        };
      },
    });
    const r = await upgradeSkillInDrafts(racing, "editor", skillId);
    assert.deepEqual([r.updated.map((x) => x.workflowId), r.conflict.map((x) => x.workflowId)], [["b"], ["a"]]);
    assert.deepEqual([(await draftOf("a")).json, (await draftOf("a")).revision], [JSON.stringify(flow()), 4]);
  });

  it("只改自己能编辑的草稿：别人的、只读的、已归档的跳过，也不透露名称", async () => {
    await revise(1, [TITLE]);
    const old = flow(call(["title"], pin(1)));
    await addDraft("mine", old);
    await addDraft("shared", old, { ownerId: "owner", members: { create: [{ userId: "editor", role: "EDITOR" }] } });
    await addDraft("readonly", old, { ownerId: "owner", members: { create: [{ userId: "editor", role: "VIEWER" }] } });
    await addDraft("foreign", old, { ownerId: "owner" });
    await addDraft("archived", old, { archivedAt: new Date() });
    const r = await upgradeSkillInDrafts(db, "editor", skillId);
    assert.deepEqual([r.updated.map((x) => x.workflowId), r.conflict, r.incompatible], [["mine", "shared"], [], []]);
    for (const id of ["readonly", "foreign", "archived"]) assert.deepEqual([(await draftOf(id)).pins, (await draftOf(id)).revision], [[1], 3], id);
    for (const user of ["viewer", "manager"]) assert.equal(await codeOf(() => upgradeSkillInDrafts(db, user, skillId)), "forbidden", user);
  });

  it("停用、不存在的 Skill 不能升级", async () => {
    await addDraft("w", flow(call(["title"])));
    await setWorkflowSkillEnabled(db, "manager", skillId, false);
    await assert.rejects(upgradeSkillInDrafts(db, "editor", skillId), /已停用/);
    await assert.rejects(upgradeSkillInDrafts(db, "editor", "none"), /没有登记/);
    assert.equal((await draftOf("w")).revision, 3);
  });

  it("已发布版本不受影响，也不会自动送审；重新送审时才固定到新修订", async () => {
    await addDraft("w", flow(call(["title"], pin(1))));
    const preview = async () => (await previewWorkflowPublish(db, "editor", "w", { baseRevision: (await draftOf("w")).revision }, { stage: "B" })).dependencies.filter((d): d is Extract<WorkflowDependency, { kind: "skill" }> => d.kind === "skill");
    const [dep] = await preview();
    const v = await db.workflowVersion.create({ data: { workflowId: "w", version: 1, status: "APPROVED", definitionJson: (await draftOf("w")).json, contentHash: "h", dependenciesJson: JSON.stringify([dep]), runAsUserId: "editor", submittedById: "editor" } });
    await db.workflow.update({ where: { id: "w" }, data: { publishedVersionId: v.id, enabled: true } });
    await revise(1, [TITLE]);
    assert.deepEqual((await preview()).map((d) => d.revision), [1], "固定了修订的草稿送审时沿用它");
    assert.equal((await upgradeSkillInDrafts(db, "editor", skillId)).updated.length, 1);
    assert.deepEqual(await db.workflowVersion.findMany(), [v]);
    const after = await db.workflow.findUniqueOrThrow({ where: { id: "w" } });
    assert.deepEqual([after.publishedVersionId, after.enabled, await db.approvalInstance.count()], [v.id, true, 0]);
    assert.deepEqual((await preview()).map((d) => d.revision), [2]);
  });

  it("试运行按草稿固定的修订；没有固定、或换过 Skill 的跟随最新", async () => {
    await revise(1, [TITLE, NOTE]);
    const trial = async (id: string, node: RawNode) => {
      await addDraft(id, flow(node));
      const run = await startTrialRun(db, "editor", id, { input: {}, baseRevision: 3, step: false });
      await runWorkflowTick(db, new Date());
      const row = await db.workflowRun.findUniqueOrThrow({ where: { id: run.id }, include: { nodeRuns: { where: { nodeId: "k" } } } });
      return [row.status, parseNodeError(row.nodeRuns[0].error)?.message ?? null];
    };
    assert.deepEqual(await trial("pinned", call(["title"], pin(1))), ["SUCCEEDED", null]);
    assert.deepEqual(await trial("follow", call(["title"])), ["FAILED", "Skill「建工单」缺少参数 note"]);
    assert.deepEqual(await trial("switched", call(["title"], pin(1, "old-skill"))), ["FAILED", "Skill「建工单」缺少参数 note"]);
  });

  it("同一个流程里不能把同一个 Skill 固定在两个修订上送审", async () => {
    await revise(1, [TITLE]);
    await addDraft("w", flow(call(["title"], pin(1), "a"), call(["title"], undefined, "b")));
    await assert.rejects(previewWorkflowPublish(db, "editor", "w", { baseRevision: 3 }, { stage: "B" }), /两个修订/);
  });

  it("没有 pin 的旧定义哈希不变；修订号须为正整数", () => {
    const parse = (node: RawNode) => validateDefinition(flow(node), { mode: "draft" });
    const old = parse(raw("k", "skill", { skillId: "s1", args: [{ key: "title", value: '"漏水"' }] }));
    assert.ok(old.ok);
    // 在加入 pin 之前的代码上算出来的
    assert.equal(definitionHash(old.definition), "b06a34df647f26e05d16ba8173dc01b6e88aa933285b61ea035f5e694fa398b1");
    assert.equal(parse(call(["title"], pin(1))).ok, true);
    assert.equal(parse(call(["title"], pin(0))).ok, false);
  });

  describe("界面", () => {
    const parsed = (...nodes: RawNode[]) => {
      const r = validateDefinition(flow(...nodes), { mode: "draft" });
      assert.ok(r.ok);
      return r.definition;
    };
    const render = (definition: WorkflowDefinition, params: SkillParam[] = [TITLE], revision = 3) => {
      const state = { history: { present: definition } };
      const value = { canEdit: true, options: { skills: [{ id: skillId, name: "建工单", revision, params }] }, store: { definition, subscribe: () => () => {}, getState: () => state, commit: () => {} } } as unknown as EditorContextValue;
      const node = definition.nodes.find((n) => n.type === "skill") as Extract<WorkflowNode, { type: "skill" }>;
      return renderToStaticMarkup(createElement(EditorContext.Provider, { value }, createElement(SkillRevisionBadge, { node })));
    };

    it("画布：显示固定的修订与最新修订，落后时可以升级，参数对不上时说明原因", () => {
      const behind = render(parsed(call(["title"], pin(1))));
      for (const t of [">r1<", ">r3<", "升级到最新"]) assert.ok(behind.includes(t), t);
      assert.ok(!/<button[^>]* disabled=""/.test(behind));
      const blocked = render(parsed(call(["title"], pin(1))), [TITLE, NOTE]);
      assert.ok(blocked.includes("缺少参数 note") && /<button[^>]* disabled=""/.test(blocked));
      const latest = render(parsed(call(["title"], pin(3))));
      assert.ok(latest.includes("已是最新") && !latest.includes("<button"));
      const follow = render(parsed(call(["title"])));
      assert.ok(follow.includes("跟随最新修订") && !follow.includes("<button"));
    });

    it("画布上升级时，同一个 Skill 的节点一起改", () => {
      const d = parsed(call(["title"], pin(1), "a"), call(["title"], undefined, "b"));
      assert.deepEqual(pinSkill(d, skillId, 3).nodes.flatMap((n) => (n.type === "skill" ? [n.config.pin] : [])), [pin(3), pin(3)]);
      assert.equal(skillPinProblem(d, skillId, [TITLE]), null);
      assert.equal(skillPinProblem(parsed(call(["title"], pin(1), "a"), call([], undefined, "b")), skillId, [TITLE]), "缺少参数 title");
    });

    it("升级结果分三类列出，并提醒重新送审", () => {
      const item = (name: string) => ({ workflowId: name, name });
      const html = renderToStaticMarkup(createElement(SkillUpgradeSummary, { result: { latest: 3, updated: [item("甲")], conflict: [item("乙")], incompatible: [{ ...item("丙"), reason: "缺少参数 note" }] } }));
      for (const t of ["已升级", "甲", "重新提交发布", "草稿刚被其他人改过", "乙", "参数不兼容", "丙", "缺少参数 note"]) assert.ok(html.includes(t), t);
      assert.ok(renderToStaticMarkup(createElement(SkillUpgradeSummary, { result: { latest: 3, updated: [], conflict: [], incompatible: [] } })).includes("没有需要升级的草稿"));
    });
  });
});
