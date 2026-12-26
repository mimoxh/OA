// 项目页的状态筛选落到桌面表格上的部分：表格只向服务端要当前状态的行，行数和筛选条上的数对得上；按状态分列的看板不受限。
// 以及整页加载时，记住的选择在首次绘制前生效。页面渲染出来的筛选条和手机列表在 tests/oa-5tasks/seam-2-default-status-view.test.ts。
import "./setup-db";
import { loadCurrentUser, setSessionUser } from "../orca/v5-session";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import vm from "node:vm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PathnameContext, SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { GET as loadRoute } from "@/app/api/base/[app]/[table]/route";
import { POST as queryRoute } from "@/app/api/base/[app]/[table]/query/route";
import { POST as createRoute } from "@/app/api/base/[app]/[table]/rows/route";
import { serializeViewQuery } from "@/components/base/lib/field-rules";
import { createBaseTableClient, type WorkspacePayload } from "@/components/base/lib/table-client";
import { TaskStatusArea, TaskStatusViewProvider } from "@/components/pms/task-status-view";
import { db } from "@/lib/db";
import * as pms from "@/lib/pms/service";
import { countTaskStatuses, newTaskStatus, TASK_STATUS_VIEWS, taskStatusFilters, taskStatusViewStorageKey, type TaskStatusView } from "@/lib/pms/task-status-view";

const viaRoute = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input), "http://oa.test");
  const route = url.pathname.endsWith("/query") ? queryRoute : url.pathname.endsWith("/rows") ? createRoute : loadRoute;
  return route(new Request(url, init), { params: Promise.resolve({ app: "pms", table: "task" }) });
}) as typeof fetch;

let userId = "";
let projectId = "";
let payload: WorkspacePayload;

before(async () => {
  const role = await db.role.create({ data: { key: "member", name: "成员", permissions: JSON.stringify(["pms:view"]), permVersion: 2, dataScopes: JSON.stringify({ pms: "SELF" }) } });
  userId = (await db.user.create({ data: { email: "pm@status.test", name: "张明", passwordHash: "x", roleId: role.id } })).id;
  const actor = (await loadCurrentUser(userId))!;
  const project = (code: string) => db.project.create({ data: { code, name: code, ownerId: userId, status: "ACTIVE", members: { create: { userId, role: "owner" } } } });
  projectId = (await project("ALP")).id;
  const add = (title: string, status: "TODO" | "IN_PROGRESS" | "REVIEW" | "DONE", parentId?: string, inProject = projectId) => pms.createTask(db, actor, inProject, { title, status, parentId });
  const parent = await add("写需求文档", "TODO");
  await add("补单元测试", "IN_PROGRESS", parent.id);
  await add("接口联调", "IN_PROGRESS");
  await add("登录页改版", "REVIEW");
  await add("立项评审", "DONE");
  await add("别的项目的任务", "IN_PROGRESS", undefined, (await project("BET")).id);
  setSessionUser(userId);
  payload = await client().load();
});

after(() => db.$disconnect());

const client = () => createBaseTableClient("pms", "task", { projectId }, { fetch: viaRoute });
const query = (viewId: string, status: TaskStatusView) => {
  const view = payload.views.find((v) => v.id === viewId)!;
  return client().query(serializeViewQuery(view, { fields: payload.table.fields, userId, extraFilters: taskStatusFilters(status, view), groupPropertyId: view.groupPropertyId }));
};

describe("桌面表格的状态筛选", () => {
  it("每个状态取回的行正好是这个状态的任务（含子任务），总数和筛选条上的数一致", async () => {
    const tasks = await db.task.findMany({ where: { projectId }, orderBy: { title: "asc" } });
    const counts = countTaskStatuses(tasks);
    assert.deepEqual(counts, { all: 5, TODO: 1, IN_PROGRESS: 2, REVIEW: 1, DONE: 1 });
    for (const status of TASK_STATUS_VIEWS) {
      const page = await query("preset_all", status);
      assert.deepEqual(page.rows.map((r) => r.title).sort(), tasks.filter((t) => status === "all" || t.status === status).map((t) => t.title).sort(), status);
      assert.equal(page.total, counts[status], status);
    }
  });

  it("「状态看板」四列都有各自的任务；换成按负责人分列就照常按状态筛", async () => {
    const board = await query("preset_board", "IN_PROGRESS");
    assert.deepEqual(board.groups?.map((g) => [g.key, g.total]), [["TODO", 1], ["IN_PROGRESS", 2], ["REVIEW", 1], ["DONE", 1]]);
    assert.deepEqual(taskStatusFilters("IN_PROGRESS", { type: "board", groupPropertyId: "sys_assignee" }), [{ propertyId: "sys_status", operator: "equals", value: "IN_PROGRESS" }]);
  });
});

it("新建的任务带上正在看的状态，看全部时是待办；表格里新建的行重新查询后还在", async () => {
  assert.deepEqual(TASK_STATUS_VIEWS.map(newTaskStatus), ["TODO", "TODO", "IN_PROGRESS", "REVIEW", "DONE"]);
  const row = await client().createRow({ title: "", properties: { sys_status: newTaskStatus("REVIEW") } });
  assert.ok((await query("preset_all", "REVIEW")).rows.some((r) => r.id === row.id));
});

describe("整页加载：服务端不知道本人上次的选择，先按默认渲染", () => {
  const render = (search: string, active = true) => {
    const area = createElement(TaskStatusArea, null, "任务列表");
    const provider = createElement(TaskStatusViewProvider, { projectId: "p1", userId: "u1", active, counts: countTaskStatuses([]) }, area);
    const html = renderToStaticMarkup(
      createElement(PathnameContext.Provider, { value: "/pms/projects/p1" }, createElement(SearchParamsContext.Provider, { value: new URLSearchParams(search) }, provider)),
    );
    return /<script>(.*?)<\/script>/.exec(html)?.[1];
  };
  /** 浏览器解析到内联脚本时的效果：这一块有没有被标记为「另有选择」 */
  const marks = (script: string, getItem: (key: string) => string | null) => {
    const dataset: Record<string, string> = {};
    vm.runInNewContext(script, { localStorage: { getItem }, document: { currentScript: { parentElement: { dataset } } } });
    return "saved" in dataset;
  };

  it("上次选了别的状态，就在首次绘制前先藏起来；选的就是默认、没选过或浏览器禁用存储时照常显示", () => {
    const script = render("")!;
    const saved = (value: string | null) => (key: string) => (key === taskStatusViewStorageKey("p1", "u1") ? value : null);
    assert.deepEqual([marks(script, saved("REVIEW")), marks(script, saved("IN_PROGRESS")), marks(script, saved(null))], [true, false, false]);
    assert.equal(marks(script, () => { throw new Error("SecurityError"); }), false);
  });

  it("地址栏已经指定状态，或者不在任务页签上，就用不着藏", () => {
    assert.equal(render("status=DONE"), undefined);
    assert.equal(render("", false), undefined);
    assert.ok(render("status=BLOCKED"), "不认识的值当作没给");
  });
});
