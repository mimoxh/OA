// PRJ001-31 A1：AI 工作流的插件开关、权限点与双层访问控制（模块权限点 + 流程级角色，两层都满足才放行）
import "./setup-db";
import assert from "node:assert/strict";
import path from "node:path";
import { before, beforeEach, describe, it } from "node:test";
import { build } from "esbuild";
import { APP_REQUIRES, moduleOfPermission } from "@/lib/apps";
import { getDisabledApps } from "@/lib/apps-store";
import { db } from "@/lib/db";
import { FINE_PERMISSIONS, PERMISSION_GROUPS, expandRolePermissions, isDefaultEnabledModule, isPluginModule, normalizePermissions } from "@/lib/permissions";
import {
  WORKFLOW_ACTIONS,
  WorkflowAccessError,
  assertWorkflowAccess,
  assertWorkflowRunRead,
  loadWorkflowActor,
  workflowScopeWhere,
  type WorkflowAction,
} from "@/lib/workflow/server/access";

const PERMS = ["workflow:view", "workflow:edit", "workflow:run", "workflow:publish", "workflow:manage"] as const;
type Perm = (typeof PERMS)[number];
const WF = "wf1";
const FLOW_ROLES = ["viewer", "runner", "editor", "owner"] as const;

const setPlugin = (enabled: boolean) => db.appSetting.upsert({ where: { key: "workflow" }, create: { key: "workflow", enabled }, update: { enabled } });

/** 整体替换某人的模块权限（每人一个专属角色） */
const grant = (userId: string, perms: readonly string[]) => db.role.update({ where: { id: `role-${userId}` }, data: { permissions: JSON.stringify(perms) } });

async function addUser(id: string, perms: readonly string[], extra: { active?: boolean; isBot?: boolean } = {}) {
  await db.role.create({ data: { id: `role-${id}`, key: `k-${id}`, name: id, permissions: JSON.stringify(perms), permVersion: 2 } });
  await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}`, ...extra } });
}

type Denial = { status: number; code: string; message: string };
async function denial(fn: () => Promise<unknown>): Promise<Denial | null> {
  try {
    await fn();
    return null;
  } catch (e) {
    assert.ok(e instanceof WorkflowAccessError, String(e));
    return { status: e.status, code: e.code, message: e.message };
  }
}
const tryAction = (userId: string, action: WorkflowAction, workflowId = WF) => denial(() => assertWorkflowAccess(db, userId, workflowId, action));
const tryRun = (userId: string, runId: string, what: "meta" | "payload") => denial(() => assertWorkflowRunRead(db, userId, runId, what));

before(async () => {
  for (const id of [...FLOW_ROLES, "outsider", "manager", "root"]) await addUser(id, PERMS);
  // 停用账号与机器人账号：权限齐全，且分别是流程的编辑者 / 所有者，仍须拒绝
  await addUser("inactive", ["admin"], { active: false });
  await addUser("robot", ["admin"], { isBot: true });
  await db.workflow.create({
    data: {
      id: WF,
      name: "周报汇总",
      ownerId: "owner",
      members: {
        create: [
          { userId: "viewer", role: "VIEWER" },
          { userId: "runner", role: "RUNNER" },
          { userId: "editor", role: "EDITOR" },
          { userId: "inactive", role: "EDITOR" },
        ],
      },
    },
  });
  await db.workflow.create({ data: { id: "wf-robot", name: "机器人名下", ownerId: "robot" } });
  const run = (id: string, startedById: string | null, runAsUserId: string) => ({ id, workflowId: WF, definitionJson: "{}", mode: "LIVE", triggerKind: "MANUAL", startedById, runAsUserId });
  await db.workflowRun.createMany({ data: [run("run-runner", "runner", "owner"), run("run-editor", "editor", "editor"), run("run-cron", null, "owner"), run("run-outsider", "outsider", "outsider")] });
});

beforeEach(async () => {
  await setPlugin(true);
  for (const id of [...FLOW_ROLES, "outsider"]) await grant(id, PERMS.filter((p) => p !== "workflow:manage"));
  await grant("manager", ["workflow:manage"]);
  await grant("root", ["admin"]);
});

describe("插件与权限点目录", () => {
  it("workflow 是默认停用、无依赖的扩展插件", async () => {
    assert.ok(isPluginModule("workflow"));
    assert.equal(isDefaultEnabledModule("workflow"), false);
    assert.deepEqual(APP_REQUIRES.workflow, []);
    await db.appSetting.deleteMany({ where: { key: "workflow" } });
    assert.ok((await getDisabledApps(db)).has("workflow"));
  });

  it("5 个权限点在角色权限分组中成组展示，仅 manage 标高危", () => {
    const group = PERMISSION_GROUPS.find((g) => g.key === "workflow");
    assert.equal(group?.app, "workflow");
    assert.deepEqual(group?.items.map((i) => i.key), PERMS);
    assert.deepEqual(group?.items.filter((i) => "danger" in i && i.danger).map((i) => i.key), ["workflow:manage"]);
    for (const p of PERMS) {
      assert.ok(FINE_PERMISSIONS.includes(p));
      assert.equal(moduleOfPermission(p), "workflow");
    }
  });

  it("任一动作隐含 workflow:view，动作之间互不隐含；旧版角色不会获得", () => {
    for (const p of PERMS) assert.deepEqual(normalizePermissions([p]), [...new Set(["workflow:view", p])]);
    assert.ok(!expandRolePermissions(["docs:edit", "oa:edit", "pms:edit"], 1).some((p) => p.startsWith("workflow:")));
  });
});

describe("第一层：插件、账号与模块权限点", () => {
  it("插件停用：所有身份（含所有者与超级管理员）的所有动作一律拒绝，且不透露流程是否存在", async () => {
    await setPlugin(false);
    for (const u of ["owner", "manager", "root"]) {
      for (const a of WORKFLOW_ACTIONS) {
        const d = await tryAction(u, a);
        assert.equal(d?.code, "plugin_disabled", `${u} ${a}`);
        assert.deepEqual(await tryAction(u, a, "nope"), d);
      }
      assert.equal((await tryRun(u, "run-runner", "meta"))?.code, "plugin_disabled");
    }
  });

  it("停用账号、机器人账号、不存在的账号拒绝，即便权限齐全且是流程成员或所有者", async () => {
    for (const [u, wf] of [["inactive", WF], ["robot", "wf-robot"], ["ghost", WF]] as const) {
      for (const a of WORKFLOW_ACTIONS) assert.equal((await tryAction(u, a, wf))?.code, "forbidden", `${u} ${a}`);
      assert.equal((await denial(() => loadWorkflowActor(db, u)))?.status, 403);
    }
  });

  it("所有者缺少对应权限点时该动作被拒，其余动作不受影响；提示与流程是否存在无关", async () => {
    const needs: [WorkflowAction, Perm][] = [["edit", "workflow:edit"], ["trial", "workflow:edit"], ["members", "workflow:edit"], ["run", "workflow:run"], ["publish", "workflow:publish"], ["toggle", "workflow:publish"]];
    for (const missing of ["workflow:edit", "workflow:run", "workflow:publish"] as const) {
      await grant("owner", PERMS.filter((p) => p !== missing && p !== "workflow:manage"));
      for (const [action, perm] of needs) {
        const d = await tryAction("owner", action);
        if (perm !== missing) assert.equal(d, null, `缺 ${missing} 时 ${action}`);
        else {
          assert.equal(d?.code, "forbidden", `缺 ${missing} 时 ${action}`);
          assert.deepEqual(await tryAction("owner", action, "nope"), d);
        }
      }
      assert.equal(await tryAction("owner", "view"), null);
    }
  });

  it("没有任何 workflow 权限点：所有者也不能查看", async () => {
    await grant("owner", ["docs:view"]);
    for (const a of WORKFLOW_ACTIONS) assert.equal((await tryAction("owner", a))?.code, "forbidden", a);
    assert.equal((await tryRun("owner", "run-cron", "payload"))?.code, "forbidden");
  });

  it("权限按数据库现值判断：收回后立即失效", async () => {
    assert.equal(await tryAction("editor", "edit"), null);
    await grant("editor", ["workflow:view"]);
    assert.equal((await tryAction("editor", "edit"))?.code, "forbidden");
  });
});

describe("第二层：流程级角色", () => {
  it("查看者 / 运行者 / 编辑者 / 所有者矩阵（模块权限齐全，无 manage）", async () => {
    const allowed: Record<(typeof FLOW_ROLES)[number], WorkflowAction[]> = {
      viewer: ["view_meta", "view"],
      runner: ["view_meta", "view", "run"],
      editor: ["view_meta", "view", "edit", "trial", "run", "publish", "toggle"],
      owner: [...WORKFLOW_ACTIONS],
    };
    for (const u of FLOW_ROLES) {
      for (const a of WORKFLOW_ACTIONS) {
        const d = await tryAction(u, a);
        if (allowed[u].includes(a)) assert.equal(d, null, `${u} 应可 ${a}`);
        else assert.equal(d?.code, "role_insufficient", `${u} 不应可 ${a}`);
      }
    }
  });

  it("未知的成员角色按无权处理", async () => {
    await db.workflowMember.create({ data: { workflowId: WF, userId: "outsider", role: "SUPER" } });
    try {
      assert.equal((await tryAction("outsider", "view"))?.code, "not_found");
      assert.equal(await db.workflow.count({ where: workflowScopeWhere(await loadWorkflowActor(db, "outsider"), "content") }), 0);
    } finally {
      await db.workflowMember.deleteMany({ where: { userId: "outsider" } });
    }
  });

  it("非成员：每个动作的结果都与流程不存在时完全一致", async () => {
    for (const a of WORKFLOW_ACTIONS) {
      const outside = await tryAction("outsider", a);
      assert.equal(outside?.status, 404, a);
      assert.deepEqual(await tryAction("outsider", a, "nope"), outside);
    }
  });

  it("列表范围：成员只查到自己的流程，非成员为空", async () => {
    const list = async (u: string, scope: "content" | "meta") => (await db.workflow.findMany({ where: workflowScopeWhere(await loadWorkflowActor(db, u), scope), orderBy: { id: "asc" } })).map((w) => w.id);
    for (const u of FLOW_ROLES) assert.deepEqual(await list(u, "content"), [WF], u);
    assert.deepEqual(await list("outsider", "meta"), []);
    assert.deepEqual(await list("manager", "content"), []);
    assert.deepEqual(await list("manager", "meta"), ["wf-robot", WF].sort());
  });
});

describe("workflow:manage 与超级管理员", () => {
  it("非成员只能看元数据与启停；流程内容、编辑、运行、发布与不存在的流程同样提示", async () => {
    for (const u of ["manager", "root"]) {
      for (const a of WORKFLOW_ACTIONS) {
        const d = await tryAction(u, a);
        if (a === "view_meta" || a === "toggle") assert.equal(d, null, `${u} ${a}`);
        else {
          assert.ok(d, `${u} ${a}`);
          assert.deepEqual(await tryAction(u, a, "nope"), d);
        }
        if (a === "view_meta" || a === "toggle") assert.equal((await tryAction(u, a, "nope"))?.code, "not_found");
      }
    }
  });

  it("可见他人运行的元数据，默认不可读他人运行的节点输入输出", async () => {
    for (const u of ["manager", "root"]) {
      assert.equal(await tryRun(u, "run-runner", "meta"), null);
      assert.equal((await tryRun(u, "run-runner", "payload"))?.code, "payload_forbidden");
    }
  });

  it("manage 同时是流程成员：仍不能读他人运行的输入输出", async () => {
    await grant("editor", PERMS);
    assert.equal(await tryRun("editor", "run-editor", "payload"), null);
    assert.equal((await tryRun("editor", "run-runner", "payload"))?.code, "payload_forbidden");
  });
});

describe("运行记录的读取", () => {
  it("流程成员可见元数据；输入输出只给发起人与运行身份本人", async () => {
    for (const u of FLOW_ROLES) for (const r of ["run-runner", "run-editor", "run-cron"]) assert.equal(await tryRun(u, r, "meta"), null, `${u} ${r}`);
    const readers: Record<string, string[]> = { "run-runner": ["runner", "owner"], "run-editor": ["editor"], "run-cron": ["owner"] };
    for (const [r, who] of Object.entries(readers)) {
      for (const u of FLOW_ROLES) assert.equal((await tryRun(u, r, "payload"))?.code ?? null, who.includes(u) ? null : "payload_forbidden", `${u} ${r}`);
    }
  });

  it("已不是成员的发起人与外人一样：结果与运行不存在时完全一致", async () => {
    for (const what of ["meta", "payload"] as const) {
      const gone = await tryRun("outsider", "nope", what);
      assert.equal(gone?.status, 404);
      assert.deepEqual(await tryRun("outsider", "run-outsider", what), gone);
      assert.deepEqual(await tryRun("outsider", "run-runner", what), gone);
    }
  });
});

it("access.ts 及其依赖不引入 next/*（server/realtime.ts 可安全复用）", async () => {
  const out = await build({ entryPoints: [path.resolve("src/lib/workflow/server/access.ts")], bundle: true, write: false, metafile: true, platform: "node", format: "esm", packages: "external", logLevel: "silent" });
  const imports = Object.values(out.metafile.inputs).flatMap((i) => i.imports.map((x) => x.path));
  assert.ok(imports.length > 0);
  assert.deepEqual(imports.filter((p) => /^next(\/|$)/.test(p)), []);
});
