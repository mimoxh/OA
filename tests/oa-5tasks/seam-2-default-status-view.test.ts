// Seam 2（PRJ001-28）项目页默认只看「进行中」（#24）、按「项目 × 用户」记住选择（#25）。
// 只从对外入口观察：以真实账号渲染项目页，看桌面和手机各自显示什么；偏好的规则由共享模块约定。
// 静态标记里看不到的（localStorage、点筛选、桌面表格的行、新建时带入的状态）在 cdp/default-status-view.mjs 里用真实浏览器验。
import "./setup-db";
import { loadCurrentUser, renderNode, renderPage } from "./render";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createElement } from "react";
import ProjectPage from "@/app/(app)/pms/projects/[id]/page";
import { EmptyState } from "@/components/ui/page";
import { db } from "@/lib/db";
import { TASK_STATUS } from "@/lib/labels";
import * as pms from "@/lib/pms/service";
import { all, byAttr, loadModule, pending, shownOn, textOf, type El } from "./support";

type Status = keyof typeof TASK_STATUS;
type StatusViewModule = {
  /** 地址栏 ?status= 与本人上次的选择 → 实际生效的筛选；"all" 是全部 */
  resolveTaskStatusView: (param: unknown, saved?: string | null) => Status | "all";
  taskStatusViewStorageKey: (projectId: string, userId: string) => string;
};

/** 四种状态都有任务；「补单元测试」是一个还没开始的任务下面、正在做的子任务 */
const TASKS: { title: string; status: Status; parent?: string }[] = [
  { title: "写需求文档", status: "TODO" },
  { title: "排期评估", status: "TODO" },
  { title: "补单元测试", status: "IN_PROGRESS", parent: "写需求文档" },
  { title: "接口联调", status: "IN_PROGRESS" },
  { title: "登录页改版", status: "REVIEW" },
  { title: "立项评审", status: "DONE" },
];
const COUNTS = { all: 6, TODO: 2, IN_PROGRESS: 2, REVIEW: 1, DONE: 1 };
const DEVICES = ["desktop", "mobile"] as const;

let userId = "";
let projectId = "";
let idleProjectId = "";

const open = (search: Record<string, string> = {}, id = projectId) => renderPage(userId, ProjectPage, { pathname: `/pms/projects/${id}`, params: { id }, search });

/** 状态筛选条：每项带 data-task-status="<状态 | all>"，当前项带 aria-current，数量用等宽数字 */
function filterOn(page: El, device: (typeof DEVICES)[number]) {
  const items = byAttr(page, "data-task-status").filter((e) => shownOn(e, device));
  const count = (e: El) => Number(textOf(all(e, (x) => (x.attrs.class ?? "").split(" ").includes("font-mono")).at(-1) ?? e));
  return {
    current: items.filter((e) => "aria-current" in e.attrs && e.attrs["aria-current"] !== "false").map((e) => e.attrs["data-task-status"]),
    counts: Object.fromEntries(items.map((e) => [e.attrs["data-task-status"], count(e)])),
    labels: items.map(textOf),
  };
}
const assertCurrent = (page: El, status: string) => {
  for (const device of DEVICES) assert.deepEqual(filterOn(page, device).current, [status], device);
};

const mobileList = (page: El) => byAttr(page, "data-mobile-task-list")[0];
/** 手机列表里能看到哪些状态的任务（跳过「写需求文档」：它可以作为父任务名出现在子任务旁边） */
function statusesOnMobile(page: El): Status[] {
  const text = textOf(mobileList(page));
  return [...new Set(TASKS.filter((t) => t.title !== "写需求文档" && text.includes(t.title)).map((t) => t.status))];
}

before(async () => {
  const role = await db.role.create({ data: { key: "member-5t", name: "成员", permissions: JSON.stringify(["pms:view"]), permVersion: 2, dataScopes: JSON.stringify({ pms: "SELF" }) } });
  userId = (await db.user.create({ data: { email: "pm@oa5.test", name: "张明", passwordHash: "x", roleId: role.id } })).id;
  const actor = (await loadCurrentUser(userId))!;
  const newProject = async (code: string, name: string) =>
    (await db.project.create({ data: { code, name, ownerId: userId, status: "ACTIVE", members: { create: { userId, role: "owner" } } } })).id;
  projectId = await newProject("ALP", "Alpha");
  idleProjectId = await newProject("IDL", "还没开工的项目");
  const ids = new Map<string, string>();
  for (const t of TASKS) ids.set(t.title, (await pms.createTask(db, actor, projectId, { title: t.title, status: t.status, parentId: t.parent ? ids.get(t.parent) : null })).id);
  await pms.createTask(db, actor, idleProjectId, { title: "等排期", status: "TODO" });
});

after(() => db.$disconnect());

describe("#24 默认只看「进行中」，用 ?status= 切换", () => {
  it("测试数据：四种状态都有任务，正在做的里有一个子任务", async () => {
    const rows = await db.task.groupBy({ by: ["status"], where: { projectId }, _count: true });
    assert.deepEqual(Object.fromEntries(rows.map((r) => [r.status, r._count])), { TODO: 2, IN_PROGRESS: 2, REVIEW: 1, DONE: 1 });
    assert.equal(await db.task.count({ where: { projectId, status: "IN_PROGRESS", parentId: { not: null } } }), 1);
  });

  it("不带参数打开：桌面和手机都停在「进行中」，不含待办和待验收", pending("#24 默认进行中"), async () => {
    const page = await open();
    assertCurrent(page, "IN_PROGRESS");
    assert.deepEqual(statusesOnMobile(page), ["IN_PROGRESS"]);
  });

  it("每个状态旁边有任务数，两端相同；手机列表的行数和当前项的数对得上（子任务也算、也列出来）", pending("#24 角标计数"), async () => {
    const page = await open();
    for (const device of DEVICES) assert.deepEqual(filterOn(page, device).counts, COUNTS, device);
    const labels = filterOn(page, "desktop").labels.join(" ");
    for (const label of ["全部", ...Object.values(TASK_STATUS).map((s) => s.label)]) assert.ok(labels.includes(label), label);
    assert.equal(all(mobileList(page), (e) => e.tag === "li").length, COUNTS.IN_PROGRESS);
    assert.ok(textOf(mobileList(page)).includes("补单元测试"));
  });

  it("?status= 指定哪个状态就看哪个，已完成也直接展开；all 是全部；不认识的值回到默认", pending("#24 深链接"), async () => {
    for (const status of ["TODO", "REVIEW", "DONE"] as const) {
      const page = await open({ status });
      assertCurrent(page, status);
      assert.deepEqual(statusesOnMobile(page), [status]);
    }
    const everything = await open({ status: "all" });
    assertCurrent(everything, "all");
    for (const title of ["排期评估", "接口联调", "登录页改版"]) assert.ok(textOf(mobileList(everything)).includes(title), title);
    assertCurrent(await open({ status: "BLOCKED" }), "IN_PROGRESS");
  });

  it("和页签参数 ?view= 互不影响：旧的 view=board 链接照样能带状态", pending("#24 深链接"), async () => {
    assertCurrent(await open({ view: "board", status: "REVIEW" }), "REVIEW");
  });

  it("带着 ?status= 打开里程碑、成员、统计页签，仍是那个页签，不显示任务", async () => {
    for (const view of ["milestones", "members", "overview"]) assert.equal(mobileList(await open({ view, status: "DONE" })), undefined, view);
  });

  it("没有进行中的任务：两端都用共用的 EmptyState 说明，并能一键查看全部", pending("#24 空状态"), async () => {
    const page = await open({}, idleProjectId);
    const shell = all(renderNode(createElement(EmptyState, { title: "x" })))[0].attrs.class;
    for (const device of DEVICES) {
      const empty = byAttr(page, "class", shell).filter((e) => shownOn(e, device) && textOf(e).includes("当前没有进行中的任务"));
      assert.equal(empty.length, 1, device);
      const link = all(empty[0], (e) => e.tag === "a").find((e) => textOf(e).includes("查看全部"));
      assert.ok(link, `${device} 有「查看全部」`);
      const target = new URL(link.attrs.href, `http://oa.test/pms/projects/${idleProjectId}`);
      assert.deepEqual([target.pathname, target.searchParams.get("status")], [`/pms/projects/${idleProjectId}`, "all"], device);
    }
  });

  it("空状态不拆掉两端的任务容器（桌面表格、手机列表的挂钩都在）", async () => {
    const page = await open({}, idleProjectId);
    assert.equal(byAttr(page, "data-project-task-table", idleProjectId).length, 1);
    assert.ok(mobileList(page));
  });
});

describe("#25 按「项目 × 用户」记住选择", () => {
  const load = () => loadModule<StatusViewModule>("@/lib/pms/task-status-view", ["resolveTaskStatusView", "taskStatusViewStorageKey"]);

  it("地址栏优先于本人的选择，本人的选择优先于默认；不认识的值当作没有", pending("#25 偏好记忆"), async () => {
    const { resolveTaskStatusView: resolve } = await load();
    assert.deepEqual(
      [resolve(undefined), resolve(undefined, "REVIEW"), resolve("DONE", "REVIEW"), resolve("all", "REVIEW"), resolve(undefined, "all")],
      ["IN_PROGRESS", "REVIEW", "DONE", "all", "all"],
    );
    assert.deepEqual([resolve("BLOCKED", "REVIEW"), resolve(undefined, "BLOCKED"), resolve(["DONE", "TODO"], null)], ["REVIEW", "IN_PROGRESS", "IN_PROGRESS"]);
  });

  it("换项目或换人就是另一份记录", pending("#25 偏好记忆"), async () => {
    const { taskStatusViewStorageKey: key } = await load();
    const keys = [key("p1", "u1"), key("p2", "u1"), key("p1", "u2"), key("u1", "p1")];
    assert.equal(new Set(keys).size, keys.length);
    assert.equal(key("p1", "u1"), keys[0]);
  });
});
