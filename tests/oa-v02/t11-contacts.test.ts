// T11 / 1.2：通讯录页面（分组、自己与同事的资料面板、个性化背景的呈现）与「共同项目与在办任务」的权限。
import "../oa-5tasks/setup-db";
import { drainAfterTasks, loadCurrentUser, renderPage } from "../oa-5tasks/render";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import ContactsPage from "@/app/(app)/contacts/page";
import type { CurrentUser } from "@/lib/auth/dal";
import type { DbClient } from "@/lib/db";
import { db } from "@/lib/db";
import { all, byAttr, classesOf, loadModule, shownOn, textOf, type El } from "../oa-5tasks/support";

type Collab = {
  projects: { id: string; code: string; name: string; href: string }[];
  projectTotal: number;
  tasks: { id: string; code: string; title: string; href: string; projectName: string | null }[];
  taskTotal: number;
};
type Loader = (client: DbClient, viewer: CurrentUser, targetId: string) => Promise<Collab | null>;

const id: Record<string, string> = {};
const project: Record<string, string> = {};
let load: Loader;

const contacts = (as: string, search: Record<string, string> = {}) => renderPage(id[as], ContactsPage, { pathname: "/contacts", search });
const collab = async (viewer: string, target: string) => load(db, (await loadCurrentUser(id[viewer]))!, id[target]);
const one = (root: El, attr: string, value?: string) => {
  const hits = byAttr(root, attr, value);
  assert.equal(hits.length, 1, `应恰好有一个 ${attr}${value ? `=${value}` : ""}`);
  return hits[0];
};

before(async () => {
  await db.appSetting.create({ data: { key: "pms", enabled: true } });
  const mkRole = (key: string, permissions: string[], pms = "SELF") =>
    db.role.create({ data: { key: `t11c-${key}`, name: key, permissions: JSON.stringify(permissions), permVersion: 2, dataScopes: JSON.stringify({ pms }) } });
  const member = await mkRole("员工", ["pms:view", "docs:view"]);
  const noPms = await mkRole("无项目权限", ["docs:view"]);
  const dev = await db.department.create({ data: { name: "研发中心", sortOrder: 1 } });
  const web = await db.department.create({ data: { name: "前端组", sortOrder: 2, parentId: dev.id } });
  await db.department.create({ data: { name: "空部门", sortOrder: 3 } });
  const mk = async (key: string, name: string, data: object = {}, roleId = member.id) => {
    id[key] = (await db.user.create({ data: { email: `${key}@t11c.test`, name, passwordHash: "x", roleId, ...data } })).id;
  };
  await mk("viewer", "张伟", { departmentId: dev.id, title: "产品经理" });
  await mk("target", "李娜", { departmentId: web.id, title: "前端工程师", phone: "13800000000" });
  await mk("outsider", "王强", { departmentId: dev.id });
  await mk("nopms", "赵敏", {}, noPms.id);
  await mk("gone", "已停用", { active: false });
  await mk("bot", "某人的私有机器人", { isBot: true });
  id.nobody = "nobody";

  const mkProject = async (key: string, name: string, owner: string, members: string[], visibility: "PRIVATE" | "PUBLIC" = "PRIVATE") => {
    const p = await db.project.create({ data: { code: `T11${key.toUpperCase()}`, name, ownerId: id[owner], status: "ACTIVE", visibility, members: { create: [owner, ...members].map((m) => ({ userId: id[m], role: m === owner ? "owner" : "member" })) } } });
    project[key] = p.id;
  };
  await mkProject("shared", "共同项目甲", "viewer", ["target"]);
  await mkProject("secret", "机密项目乙", "target", ["outsider"]);
  await mkProject("public", "公开项目丙", "target", [], "PUBLIC");
  let no = 0;
  const mkTask = (title: string, projectKey: string | null, data: object) =>
    db.task.create({ data: { no: ++no, title, projectId: projectKey ? project[projectKey] : null, reporterId: id.target, assigneeId: id.target, status: "IN_PROGRESS", ...data } });
  await mkTask("共同项目里的在办", "shared", {});
  await mkTask("共同项目里已完成", "shared", { status: "DONE" });
  await mkTask("共同项目里别人的", "shared", { assigneeId: id.viewer });
  await mkTask("机密任务标题", "secret", {});
  await mkTask("公开项目的待办", "public", { status: "TODO" });
  await mkTask("对方的私人任务", null, {});
  await mkTask("我派给对方的独立任务", null, { reporterId: id.viewer });
  await mkTask("协作中的任务", "shared", { assigneeId: null, collaborators: { create: { userId: id.target } } });
  ({ loadContactCollab: load } = await loadModule<{ loadContactCollab: Loader }>("@/lib/pms/contact-collab", ["loadContactCollab"]));
});
after(async () => {
  await drainAfterTasks();
  await db.$disconnect();
});

describe("T11 共同项目与在办任务：权限", () => {
  it("只列双方都参与且我能看的项目；任务只列对方在办且我能看的", async () => {
    const got = (await collab("viewer", "target"))!;
    assert.deepEqual(got.projects.map((p) => p.name), ["共同项目甲"]);
    assert.equal(got.projects[0].href, `/pms/projects/${project.shared}`);
    assert.equal(got.projectTotal, 1);
    assert.deepEqual(got.tasks.map((t) => t.title).sort(), ["共同项目里的在办", "公开项目的待办", "协作中的任务", "我派给对方的独立任务"].sort());
    assert.equal(got.taskTotal, 4);
    assert.doesNotMatch(JSON.stringify(got), /机密|私人/, "没权限的项目与任务连数量都不带出");
  });

  it("没有共同项目的人只看到公开内容；没有项目权限、项目应用停用、对方是机器人 / 停用 / 不存在时整块为空", async () => {
    const got = (await collab("outsider", "viewer"))!;
    assert.deepEqual([got.projects, got.tasks], [[], []]);
    assert.equal(await collab("nopms", "target"), null);
    assert.equal(await collab("viewer", "bot"), null);
    assert.equal(await collab("viewer", "gone"), null);
    assert.equal(await collab("viewer", "nobody"), null);
    await db.appSetting.update({ where: { key: "pms" }, data: { enabled: false } });
    try {
      assert.equal(await collab("viewer", "target"), null);
    } finally {
      await db.appSetting.update({ where: { key: "pms" }, data: { enabled: true } });
    }
  });
});

describe("T11 通讯录：列表", () => {
  it("默认按部门分组：下级部门带上级名称、没部门的单独一组、空部门不出现；可切到按字母", async () => {
    const root = await contacts("viewer");
    const groups = byAttr(root, "data-contact-group");
    assert.deepEqual(groups.map((g) => g.attrs["data-contact-group"]), ["研发中心", "研发中心 / 前端组", "未分配部门"]);
    const modes = all(root, (e) => e.attrs.role === "tab" && /^按(部门|字母)$/.test(textOf(e)));
    assert.deepEqual(modes.map((e) => [textOf(e), e.attrs["aria-selected"]]), [["按部门", "true"], ["按字母", "false"]]);
    const { groupContacts } = await loadModule<{ groupContacts: (rows: unknown[], by: "dept" | "letter") => { key: string; title: string; rows: { id: string }[] }[] }>("@/lib/contacts", ["groupContacts"]);
    const row = (rid: string, name: string, letter: string, groupKey: string, group: string) => ({ id: rid, name, letter, groupKey, group });
    const rows = [row("1", "阿一", "A", "d1", "研发"), row("2", "陈二", "C", "d2", "销售"), row("3", "安三", "A", "d2", "销售")];
    assert.deepEqual(groupContacts(rows, "letter").map((g) => [g.title, g.rows.map((r) => r.id)]), [["A", ["1", "3"]], ["C", ["2"]]]);
    assert.deepEqual(groupContacts(rows, "dept").map((g) => [g.title, g.rows.map((r) => r.id)]), [["研发", ["1"]], ["销售", ["2", "3"]]]);
  });

  it("手机上字母条浮在右缘、不占列表宽度：列表容器没有给它留白", async () => {
    const root = await contacts("viewer");
    const strip = one(root, "data-letter-index");
    assert.ok(shownOn(strip, "mobile") && !shownOn(strip, "desktop"));
    assert.ok(classesOf(strip).includes("fixed") && classesOf(strip).includes("right-0"));
    const list = one(root, "data-contact-list");
    for (const e of [list, ...all(list)]) assert.ok(!classesOf(e).some((c) => /^max-md:m[rx]-/.test(c)), "列表不再为字母条让出外边距");
  });

  it("搜索只留命中的人；没有命中时说明", async () => {
    assert.deepEqual(byAttr(await contacts("viewer", { q: "李娜" }), "data-contact-id").map((e) => e.attrs["data-contact-id"]), [id.target]);
    assert.match(textOf(await contacts("viewer", { q: "查无此人" })), /没有找到成员/);
  });
});

describe("T11 通讯录：资料面板", () => {
  it("没选人时桌面显示自己，手机只显示列表；自己能换背景、不能给自己发消息", async () => {
    const root = await contacts("viewer");
    const detail = one(root, "data-contact-detail", id.viewer);
    assert.ok(shownOn(detail, "desktop") && !shownOn(detail, "mobile"));
    assert.ok(shownOn(one(root, "data-contact-list"), "mobile"));
    one(detail, "data-profile-bg-open");
    assert.equal(byAttr(detail, "data-contact-action").length, 0);
  });

  it("选中同事：四个操作齐全、名字可截断、表单按容器宽度换列、整体限宽居中；手机上整屏显示并可返回；没有换背景入口", async () => {
    const root = await contacts("viewer", { member: id.target });
    const detail = one(root, "data-contact-detail", id.target);
    assert.ok(shownOn(detail, "mobile") && shownOn(detail, "desktop"));
    assert.ok(!shownOn(one(root, "data-contact-list"), "mobile"));
    assert.deepEqual(byAttr(detail, "data-contact-action").map((e) => e.attrs["data-contact-action"]), ["message", "collab", "audio", "video"]);
    assert.equal(byAttr(detail, "data-profile-bg-open").length, 0, "只有本人能换自己的背景");
    assert.ok(classesOf(one(detail, "data-contact-detail-name")).includes("truncate"));
    assert.ok(classesOf(one(detail, "data-contact-body")).includes("mx-auto"));
    assert.ok(classesOf(one(detail, "data-contact-fields")).some((c) => /^@\S*:grid-cols-2$/.test(c)), "两列只在容器够宽时出现");
    assert.ok(all(detail, (e) => e.tag === "a" && e.attrs.href === "/contacts" && shownOn(e, "mobile")).length >= 1, "手机上有返回列表");
    assert.match(textOf(detail), /共同项目甲/);
    assert.doesNotMatch(textOf(root), /机密/);
  });

  it("找不到的人、停用的人、别人的私有机器人都是同一句话，不说明原因", async () => {
    const texts = [];
    for (const key of ["gone", "bot", "nobody"]) {
      const root = await contacts("viewer", { member: id[key] });
      const detail = one(root, "data-contact-missing");
      texts.push(textOf(detail));
      assert.doesNotMatch(textOf(root), /已停用|私有机器人/);
    }
    assert.equal(new Set(texts).size, 1);
  });
});

describe("T11 通讯录：背景呈现", () => {
  const layerOf = (root: El) => byAttr(root, "data-profile-bg");
  it("没设置：干净白底、没有背景层也没有毛玻璃；预设：引用色板变量；图片：整个面板铺满且居中裁切", async () => {
    let root = await contacts("viewer", { member: id.target });
    assert.equal(layerOf(root).length, 0);
    assert.equal(one(root, "data-profile-card").attrs["data-profile-card"], "plain");

    await db.user.update({ where: { id: id.target }, data: { profileBgType: "preset", profileBgValue: "dusk" } });
    root = await contacts("viewer", { member: id.target });
    assert.equal(layerOf(root).length, 1);
    assert.match(layerOf(root)[0].attrs.style, /var\(--profile-bg-dusk\)/);
    assert.equal(one(root, "data-profile-card").attrs["data-profile-card"], "glass");

    const key = "0b8f3c1e-5c0d-4a56-9d0e-0f6f1c0c9f11";
    await db.user.update({ where: { id: id.target }, data: { profileBgType: "image", profileBgValue: key, profileBgMime: "image/png" } });
    root = await contacts("viewer", { member: id.target });
    const img = all(root, (e) => e.tag === "img" && (e.attrs.src ?? "").includes("/background"))[0];
    assert.equal(img.attrs.src, `/api/users/${id.target}/background?v=${key}`);
    for (const c of ["object-cover", "object-center", "size-full"]) assert.ok(classesOf(img).includes(c), c);

    await db.user.update({ where: { id: id.target }, data: { profileBgType: "preset", profileBgValue: "已下架的预设" } });
    assert.equal(layerOf(await contacts("viewer", { member: id.target })).length, 0, "认不出的预设按默认处理");
  });
});
