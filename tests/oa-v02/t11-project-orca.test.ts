// T11 / 1.4：/orca 项目详情并进项目应用的「代码与 Orca」——派单列常驻右侧、普通成员只见共享内容、已绑定项目的旧链接跳转。
import "../orca/setup-db";
import {
  addBotMember,
  actorOf,
  assertNoLeak,
  botMarkers,
  callRoute,
  createUser,
  enableOrcaAndPms,
  grantAs,
  mustCreateTask,
  registerOwnerNode,
  seedProject,
  seedProjectBinding,
  type OwnerNode,
  type SeededProject,
  type V5User,
} from "../orca/v5-harness";
import { renderNode, renderPage } from "../oa-5tasks/render";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createElement } from "react";
import ProjectPage from "@/app/(app)/pms/projects/[id]/page";
import { getProjectOrcaSummary } from "@/lib/orca/service";
import { pageDispatchOptions } from "@/lib/orca/project-tab";
import { getProjectOrcaDispatchOptions } from "@/lib/orca/virtual-user";
import type { DbClient } from "@/lib/db";
import type { OrcaActor } from "@/lib/orca/guard";
import type { ProjectOrcaSummaryDTO } from "@/lib/orca/types";
import { db } from "@/lib/db";
import { all, byAttr, classesOf, loadModule, textOf, type El } from "../oa-5tasks/support";

type TabView = { audience: "team" | "shared"; summary: ProjectOrcaSummaryDTO };
type Redirect = (client: DbClient, user: OrcaActor, params: Record<string, string | undefined>) => Promise<string | null>;

let owner: V5User, manager: V5User, member: V5User, grantee: V5User, stranger: V5User;
let node: OwnerNode;
let project: SeededProject;
let orcaProjectId = "";
let unboundOrcaProjectId = "";
let sharedId = "";
let markers: string[] = [];

const PRIVATE_TITLE = "没有共享出来的会话标题";
const orcaTab = (user: V5User) => renderPage(user.id, ProjectPage as never, { pathname: `/pms/projects/${project.id}`, params: { id: project.id }, search: { view: "orca" } });
const tabOf = (root: El) => {
  const tabs = byAttr(root, "data-project-orca-tab");
  assert.equal(tabs.length, 1, "应渲染「代码与 Orca」");
  return tabs[0];
};

before(async () => {
  await enableOrcaAndPms();
  owner = await createUser("所有者", { superAdmin: true });
  manager = await createUser("项目管理者");
  member = await createUser("普通成员");
  grantee = await createUser("被授权人");
  stranger = await createUser("无关同事");
  node = await registerOwnerNode(owner);
  project = await seedProject(owner, [{ user: manager, role: "owner" }, { user: member, role: "member" }, { user: grantee, role: "member" }]);
  await seedProjectBinding(project, node);
  const bot = Object.values(node.bots)[0];
  const mounted = await addBotMember(owner, project.id, bot.id);
  assert.ok(mounted.ok, "挂载 Bot 应成功");
  await grantAs(owner, bot.id, grantee);
  await mustCreateTask(owner, project.id, { title: "待派给 Bot 的任务", status: "TODO", priority: "MEDIUM" } as never);

  const setups = await db.orcaHostSetup.findMany({ where: { instance: { installationId: node.installationId }, removedAt: null, projectId: { not: null } }, select: { id: true, projectId: true, displayName: true, instanceId: true } });
  const boundSetup = setups.find((s) => s.displayName === "OA")!;
  orcaProjectId = boundSetup.projectId!;
  unboundOrcaProjectId = setups.find((s) => s.projectId !== orcaProjectId)?.projectId ?? "";
  if (!unboundOrcaProjectId) {
    const lone = await db.orcaProject.create({ data: { projectKey: "t11-unbound", displayName: "未绑定仓库", kind: "git" } as never });
    const src = await db.orcaHostSetup.findUniqueOrThrow({ where: { id: boundSetup.id } });
    await db.orcaHostSetup.create({ data: { ...src, id: undefined, orcaRepoId: "t11-unbound", projectId: lone.id, legacyRepoId: null } as never });
    unboundOrcaProjectId = lone.id;
  }
  const host = await db.orcaHost.findFirstOrThrow({ where: { node: { createdById: owner.id } }, select: { id: true, name: true } });
  const shared = await db.orcaSession.create({
    data: { sessionKey: "t11-shared", orcaSessionId: "t11-shared", hostId: host.id, botId: bot.id, title: `${bot.name} 修复登录`, sharedProjectId: project.id, sharedAt: new Date(), instanceId: boundSetup.instanceId, hostSetupId: boundSetup.id },
  });
  sharedId = shared.id;
  await db.orcaSession.create({ data: { sessionKey: "t11-private", orcaSessionId: "t11-private", hostId: host.id, botId: bot.id, title: PRIVATE_TITLE, instanceId: boundSetup.instanceId, hostSetupId: boundSetup.id } });
  markers = [...Object.values(node.bots).flatMap(botMarkers), node.nodeName, host.name, node.installationId, PRIVATE_TITLE];
});
after(async () => {
  await db.$disconnect();
});

describe("T11 代码与 Orca：管理者与普通成员看到的内容", () => {
  it("管理者：派单列常驻右侧（与正文同一行的独立一列），有 Bot 团队、相关会话、只读工作区", async () => {
    const tab = tabOf(await orcaTab(owner));
    assert.equal(tab.attrs["data-project-orca-tab"], "team");
    const dispatch = byAttr(tab, "data-project-orca-dispatch");
    assert.equal(dispatch.length, 1, "派单列只有一处");
    const columns = dispatch[0].parent!;
    assert.ok(classesOf(columns).some((c) => /^(lg|xl|@\S+):grid-cols-/.test(c)), "正文与派单分两列");
    assert.equal(columns.children.at(-1), dispatch[0], "派单在最右一列");
    assert.ok(all(dispatch[0]).concat(dispatch[0]).some((e) => classesOf(e).some((c) => /:sticky$/.test(c))), "滚动时派单列保持可见");
    for (const attr of ["data-project-orca-bots", "data-orca-project-sessions", "data-orca-readonly-worktrees"]) assert.ok(byAttr(tab, attr).length >= 1, attr);
    assert.ok(textOf(tab).includes(node.nodeName) || textOf(tab).includes(Object.values(node.bots)[0].name), "管理者能看到 Bot 信息");
  });

  it("被授权使用 Bot 的成员也能派单，但没有管理入口", async () => {
    const tab = tabOf(await orcaTab(grantee));
    assert.equal(byAttr(tab, "data-project-orca-dispatch").length, 1);
    assert.equal(byAttr(tab, "data-project-orca-manage-bots").length, 0);
  });

  it("普通成员：只有已连接的仓库名和共享会话；没有派单、Bot、主机、工作区，也没有任何私有信息", async () => {
    const tab = tabOf(await orcaTab(member));
    assert.equal(tab.attrs["data-project-orca-tab"], "shared");
    assert.deepEqual(byAttr(tab, "data-project-orca-session").map((e) => e.attrs["data-project-orca-session"]), [sharedId]);
    assert.ok(byAttr(tab, "data-project-orca-connected").length >= 1);
    for (const attr of ["data-project-orca-dispatch", "data-project-orca-bots", "data-orca-project-sessions", "data-orca-readonly-worktrees", "data-project-orca-policy-section", "data-project-orca-manage-bots"]) {
      assert.equal(byAttr(tab, attr).length, 0, `普通成员不应看到 ${attr}`);
    }
    assert.doesNotMatch(textOf(tab), /主机|专职 Bot|交给 Bot/);
  });

  it("发给普通成员浏览器的数据本身就不含 Bot 与主机（不是只在界面上藏起来）", async () => {
    const { projectOrcaTabView } = await loadModule<{ projectOrcaTabView: (s: ProjectOrcaSummaryDTO) => TabView }>("@/lib/orca/project-tab", ["projectOrcaTabView"]);
    const mine = projectOrcaTabView(await getProjectOrcaSummary(db, await actorOf(member), project.id));
    assert.equal(mine.audience, "shared");
    assertNoLeak(mine, markers, "普通成员的面板数据");
    assert.deepEqual([mine.summary.bots, mine.summary.bindings, mine.summary.logicalProjects ?? []], [[], [], []]);
    assert.ok(mine.summary.sharedSessions.every((s) => s.botName === null && s.hostName === null && s.hostId === null && s.worktreeName === null));
    assert.equal(projectOrcaTabView(await getProjectOrcaSummary(db, await actorOf(owner), project.id)).audience, "team");
  });
});

describe("T11 派单候选（随项目页发给每个成员）", () => {
  it("主机名与在线状态只给主机的所有者；没有可用 Bot 的成员拿到的整份数据不含任何私有信息", async () => {
    const options = async (user: V5User) => getProjectOrcaDispatchOptions(db, await actorOf(user), project.id);
    const mine = await options(owner);
    assert.ok(mine.repos.length >= 1 && mine.repos.every((r) => r.hostName), "所有者看得到自己的主机");
    for (const user of [manager, member, grantee]) {
      const seen = await options(user);
      assert.deepEqual(seen.repos.map((r) => [r.hostName, r.hostOnline]), mine.repos.map(() => [null, null]), user.name);
    }
    assertNoLeak(pageDispatchOptions(await options(member)), markers, "普通成员的项目页派单候选");
    assert.ok(pageDispatchOptions(await options(grantee))!.hostOptions!.length >= 1, "被授权人仍能选派单主机");
  });
});

describe("T11 项目派单数据接口", () => {
  type Tasks = { tasks: { title: string }[]; projectBots: { name: string }[]; oaProjects: { id: string }[] };
  const get = async (user: V5User | null, projectId = project.id) => {
    const { GET } = await loadModule<{ GET: never }>("@/app/api/orca/projects/[projectId]/tasks/route", ["GET"]);
    return callRoute<Tasks>(user, GET, { url: `/api/orca/projects/${projectId}/tasks`, params: { projectId } });
  };
  it("能用 Bot 的人拿到本项目的任务与可用 Bot；普通成员 403；无关的人 404；未登录 401", async () => {
    const mine = await get(owner);
    assert.equal(mine.status, 200, mine.text);
    assert.deepEqual(mine.body.tasks.map((t) => t.title), ["待派给 Bot 的任务"]);
    assert.deepEqual(mine.body.oaProjects.map((p) => p.id), [project.id]);
    assert.equal(mine.body.projectBots.length, 1);
    assert.equal((await get(grantee)).status, 200);
    const plain = await get(member);
    assert.equal(plain.status, 403);
    assertNoLeak(plain.text, markers, "普通成员的派单接口");
    assert.equal((await get(stranger)).status, 404);
    assert.equal((await get(null)).status, 401);
  });
});

describe("T11 旧 /orca 项目链接", () => {
  let resolve: Redirect;
  before(async () => {
    ({ resolveBoundProjectRedirect: resolve } = await loadModule<{ resolveBoundProjectRedirect: Redirect }>("@/lib/orca/v3/bound-project-redirect", ["resolveBoundProjectRedirect"]));
  });
  it("已绑定的跳到项目应用并带上会话；未绑定的留在 /orca；没指定项目不跳", async () => {
    const me = await actorOf(owner);
    assert.equal(await resolve(db, me, { tab: "projects", project: orcaProjectId }), `/pms/projects/${project.id}?view=orca`);
    assert.equal(await resolve(db, me, { tab: "projects", project: orcaProjectId, session: sharedId }), `/pms/projects/${project.id}?view=orca&session=${sharedId}`);
    assert.equal(await resolve(db, me, { tab: "projects", project: unboundOrcaProjectId }), null);
    assert.equal(await resolve(db, me, { tab: "projects" }), null);
    assert.equal(await resolve(db, me, { tab: "projects", project: "nope" }), null);
  });
  it("看不到所绑定 OA 项目的人不跳，也不透露绑定到哪", async () => {
    assert.equal(await resolve(db, await actorOf(stranger), { tab: "projects", project: orcaProjectId }), null);
    assert.equal(await resolve(db, await actorOf(member), { tab: "projects", project: orcaProjectId }), `/pms/projects/${project.id}?view=orca`);
  });
  it("/orca 项目详情不再自带派单列表，绑定后的项目由客户端转到项目应用", async () => {
    const { ProjectDetail } = await loadModule<{ ProjectDetail: never }>("@/components/orca/workbench/project-detail", ["ProjectDetail"]);
    const html = renderNode(createElement(ProjectDetail as never, { projectId: orcaProjectId, bots: [], options: { projects: [], convertibleProjects: [], writableSpaces: [] }, onMutated() {} }), "/orca");
    assert.equal(byAttr(html, "data-orca-batch-handoff").length, 0);
    const { boundProjectHref } = await loadModule<{ boundProjectHref: (rows: { projectId: string; restricted?: boolean }[]) => string | null }>("@/lib/orca/v3/ui-shared", ["boundProjectHref"]);
    assert.equal(boundProjectHref([{ projectId: "x", restricted: true }, { projectId: "p1" }]), "/pms/projects/p1?view=orca");
    assert.equal(boundProjectHref([{ projectId: "x", restricted: true }]), null);
    assert.equal(boundProjectHref([]), null);
  });
});
