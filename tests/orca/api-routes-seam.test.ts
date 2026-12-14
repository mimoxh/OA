import "./setup-db";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";

// 仅 stub @/lib/auth/dal 的当前会话用户，其余路由处理器与服务层全走真实实现
let currentUser: CurrentUser | null = null;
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

import { issueBridgePairToken } from "@/lib/orca/bridge";
import { setSessionSharedProject, syncRepoToNewProject } from "@/lib/orca/service";

// 路由模块必须在 stub 注入 require.cache 之后动态加载（避免 ESM 静态 import 提升导致绑定真实 dal）
let getScript: typeof import("@/app/api/orca/bridge/script/route").GET;
let postPair: typeof import("@/app/api/orca/bridge/pair/route").POST;
let postSync: typeof import("@/app/api/orca/bridge/sync/route").POST;
let getOverview: typeof import("@/app/api/orca/overview/route").GET;
let getProjects: typeof import("@/app/api/orca/projects/route").GET;
let getBots: typeof import("@/app/api/orca/bots/route").GET;
let getNodes: typeof import("@/app/api/orca/nodes/route").GET;
let getSessions: typeof import("@/app/api/orca/sessions/route").GET;
let getSessionById: typeof import("@/app/api/orca/sessions/[id]/route").GET;
let postExportDoc: typeof import("@/app/api/orca/sessions/[id]/export-doc/route").POST;
let getProjectOrca: typeof import("@/app/api/orca/projects/[projectId]/route").GET;

function makeUser(id: string, name: string, email: string, permissions: string[], superAdmin = false): CurrentUser {
  return {
    id,
    name,
    email,
    avatarColor: "#334155",
    title: null,
    roleKey: superAdmin ? "admin" : "member",
    roleName: superAdmin ? "超级管理员" : "普通成员",
    roles: [{ id: "r", key: superAdmin ? "admin" : "member", name: superAdmin ? "超级管理员" : "普通成员", system: true }],
    departmentId: null,
    departmentName: null,
    permissions,
    dataScopes: { ...ALL_DATA_SCOPES, pms: superAdmin ? "ALL" : "SELF" },
    superAdmin,
    railPins: [],
    railOrder: [],
  };
}

let adminUser: CurrentUser;
let memberUser: CurrentUser;
let noPmsOrcaUser: CurrentUser;
let readOnlySpaceId = "";

before(async () => {
  ({ GET: getScript } = await import("@/app/api/orca/bridge/script/route"));
  ({ POST: postPair } = await import("@/app/api/orca/bridge/pair/route"));
  ({ POST: postSync } = await import("@/app/api/orca/bridge/sync/route"));
  ({ GET: getOverview } = await import("@/app/api/orca/overview/route"));
  ({ GET: getProjects } = await import("@/app/api/orca/projects/route"));
  ({ GET: getBots } = await import("@/app/api/orca/bots/route"));
  ({ GET: getNodes } = await import("@/app/api/orca/nodes/route"));
  ({ GET: getSessions } = await import("@/app/api/orca/sessions/route"));
  ({ GET: getSessionById } = await import("@/app/api/orca/sessions/[id]/route"));
  ({ POST: postExportDoc } = await import("@/app/api/orca/sessions/[id]/export-doc/route"));
  ({ GET: getProjectOrca } = await import("@/app/api/orca/projects/[projectId]/route"));
  await db.orcaSessionEntry.deleteMany();
  await db.orcaSession.deleteMany();
  await db.projectOrcaBinding.deleteMany();
  await db.projectOrcaBot.deleteMany();
  await db.orcaRepo.deleteMany();
  await db.orcaBot.deleteMany();
  await db.orcaHost.deleteMany();
  await db.orcaBridgePairToken.deleteMany();
  await db.orcaBridgeNode.deleteMany();
  await db.appSetting.deleteMany({ where: { key: "orca" } });

  const adminRole = await db.role.upsert({
    where: { key: "admin_seam" },
    update: {},
    create: { key: "admin_seam", name: "超管Seam", permissions: JSON.stringify(["admin"]), permVersion: 2 },
  });
  const memberRole = await db.role.upsert({
    where: { key: "member_seam" },
    update: {},
    create: {
      key: "member_seam",
      name: "成员Seam",
      permissions: JSON.stringify(["pms:view", "orca:view"]),
      permVersion: 2,
      dataScopes: JSON.stringify({ pms: "SELF" }),
    },
  });

  const uAdmin = await db.user.upsert({
    where: { email: "admin-seam@orca.test" },
    update: {},
    create: { email: "admin-seam@orca.test", name: "超管Seam", passwordHash: "x", roleId: adminRole.id },
  });
  const uMember = await db.user.upsert({
    where: { email: "member-seam@orca.test" },
    update: {},
    create: { email: "member-seam@orca.test", name: "成员Seam", passwordHash: "x", roleId: memberRole.id },
  });

  const uNoPms = await db.user.upsert({
    where: { email: "nopms-seam@orca.test" },
    update: {},
    create: { email: "nopms-seam@orca.test", name: "无PMSSeam", passwordHash: "x", roleId: memberRole.id },
  });

  const roSpace = await db.space.create({
    data: { name: "Seam只读公开空间", visibility: "PUBLIC", publicReadOnly: true, createdById: uAdmin.id },
  });
  readOnlySpaceId = roSpace.id;

  adminUser = makeUser(uAdmin.id, uAdmin.name, uAdmin.email, ["admin"], true);
  memberUser = makeUser(uMember.id, uMember.name, uMember.email, ["pms:view", "orca:view", "docs:view", "docs:edit"], false);
  noPmsOrcaUser = makeUser(uNoPms.id, uNoPms.name, uNoPms.email, ["orca:view"], false);
});

describe("API Route 真实处理器契约（/api/orca/** 插件守卫与权限隔离）", () => {
  it("插件关闭时全部 /api/orca/* 统一返回 403 plugin_disabled", async () => {
    currentUser = adminUser;
    const responses = await Promise.all([
      getScript(),
      postPair(new NextRequest("http://127.0.0.1/api/orca/bridge/pair", { method: "POST", body: JSON.stringify({ code: "oapair_1234567890" }) })),
      // Minor 9：插件关闭时即便请求体不是合法 JSON 也优先返回 403 plugin_disabled
      postPair(new NextRequest("http://127.0.0.1/api/orca/bridge/pair", { method: "POST", body: "not-valid-json{{{" })),
      postSync(new NextRequest("http://127.0.0.1/api/orca/bridge/sync", { method: "POST", headers: { Authorization: "Bearer oa_orca_x" }, body: "{}" })),
      getOverview(),
      getProjects(),
      getBots(new NextRequest("http://127.0.0.1/api/orca/bots")),
      getNodes(),
      getSessions(new NextRequest("http://127.0.0.1/api/orca/sessions")),
      getSessionById(new NextRequest("http://127.0.0.1/api/orca/sessions/s1"), { params: Promise.resolve({ id: "s1" }) }),
      getProjectOrca(new NextRequest("http://127.0.0.1/api/orca/projects/p1"), { params: Promise.resolve({ projectId: "p1" }) }),
    ]);

    for (const res of responses) {
      assert.equal(res.status, 403);
      const body = (await res.json()) as { code?: string };
      assert.equal(body.code, "plugin_disabled");
    }
  });

  it("启用后走通 script -> pair -> sync -> overview/repos/bots/sessions/project HTTP 全链路与非管理员拦截", async () => {
    await db.appSetting.upsert({
      where: { key: "orca" },
      create: { key: "orca", enabled: true },
      update: { enabled: true },
    });

    // 1. 脚本下载端点可用
    const scriptRes = await getScript();
    assert.equal(scriptRes.status, 200);
    const scriptText = await scriptRes.text();
    assert.match(scriptText, /export function redactSecrets/);

    // 2. 配对 & 同步
    const pair = await issueBridgePairToken(db, adminUser, { nodeName: "SeamNode" });
    const pairRes = await postPair(
      new NextRequest("http://127.0.0.1/api/orca/bridge/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: pair.code, platform: "darwin", bridgeVersion: "1.0.0" }),
      }),
    );
    assert.equal(pairRes.status, 200);
    const pairJson = (await pairRes.json()) as { token: string };

    const syncRes = await postSync(
      new NextRequest("http://127.0.0.1/api/orca/bridge/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${pairJson.token}` },
        body: JSON.stringify({
          bridgeVersion: "1.0.0",
          platform: "darwin",
          hosts: [
            {
              orcaHostId: "local",
              name: "SeamMac",
              kind: "local",
              platform: "darwin",
              online: true,
              repos: [
                {
                  orcaRepoId: "r-seam",
                  displayName: "OA-Seam",
                  localPath: "/Users/secret/private/OA-Seam",
                  kind: "git",
                  remotes: [{ name: "origin", url: "https://github.com/org/oa-seam.git" }],
                  currentBranch: "main",
                  recentCommits: [{ sha: "1234567890abcdef", shortSha: "1234567", message: "init", author: "dev" }],
                  worktrees: [
                    {
                      worktreeId: "12800dbc-seam::/Users/mimox/orca/workspaces/OA/seam-wt",
                      name: "seam-wt",
                      branch: "refs/heads/main",
                      isMain: false,
                      state: "working",
                    },
                    {
                      worktreeId: "9a0467d6-seam::D:\\system_files\\OA-Seam",
                      name: "main",
                      branch: "refs/heads/main",
                      isMain: true,
                      state: "idle",
                    },
                  ],
                },
              ],
              bots: [
                {
                  orcaBotId: "b-seam",
                  name: "Mimo",
                  agent: "antigravity",
                  specialty: "主责编排",
                  activeItems: [{ uid: "it-secret", number: 99, title: "绝密待拍板", status: "needs_you" }],
                },
              ],
              sessions: [
                {
                  orcaSessionId: "s-pub",
                  orcaBotId: "b-seam",
                  orcaRepoId: "r-seam",
                  title: "共享研发会话",
                  entries: [{ seq: 0, kind: "message", role: "user", content: "测试正文 Bearer top_secret_token_99999999" }],
                },
                {
                  orcaSessionId: "s-priv",
                  orcaBotId: "b-seam",
                  title: "私有会话",
                  entries: [{ seq: 0, kind: "message", role: "user", content: "私有正文" }],
                },
              ],
            },
          ],
        }),
      }),
    );
    assert.equal(syncRes.status, 200);

    // 同步建项目并共享一条会话
    const repo = await db.orcaRepo.findFirstOrThrow({ where: { displayName: "OA-Seam" } });
    const bot = await db.orcaBot.findFirstOrThrow({ where: { name: "Mimo" } });
    const synced = await syncRepoToNewProject(db, adminUser, {
      repoId: repo.id,
      name: "Seam Dev",
      visibility: "PRIVATE",
      botIds: [bot.id],
      primaryBotId: bot.id,
      memberIds: [memberUser.id],
    });
    const pubSess = await db.orcaSession.findFirstOrThrow({ where: { orcaSessionId: "s-pub" } });
    const privSess = await db.orcaSession.findFirstOrThrow({ where: { orcaSessionId: "s-priv" } });
    await setSessionSharedProject(db, adminUser, pubSess.id, synced.project.id);

    // 3. v5 严格所有权：普通成员 —— 绑定到可见项目的逻辑项目走成员投影（200）；nodes/bots 管理列表为空；未共享会话 404
    currentUser = memberUser;
    const memberProjects = await getProjects();
    assert.equal(memberProjects.status, 200, "成员对可见逻辑项目列表 200（成员投影）");
    assert.equal(JSON.stringify(await memberProjects.json()).includes("/Users/secret"), false, "成员投影零宿主机路径");

    const memberNodes = await getNodes();
    assert.equal(memberNodes.status, 200);
    assert.equal(JSON.stringify(await memberNodes.json()).includes("MimoDesktop"), false, "nodes 不得泄露他人节点");

    const privSessRes = await getSessionById(new NextRequest(`http://127.0.0.1/api/orca/sessions/${privSess.id}`), { params: Promise.resolve({ id: privSess.id }) });
    assert.equal(privSessRes.status, 404, "未共享会话对非所有者 404");

    const memberBots = await getBots(new NextRequest("http://127.0.0.1/api/orca/bots"));
    assert.equal(memberBots.status, 200);
    assert.deepEqual((await memberBots.json()).bots ?? [], [], "非所有者 bot 管理列表为空");

    // 4. 普通成员调用 overview 走 member 模式，调用项目端点剥离 localPath 与 activeItems
    const memberOverview = await getOverview();
    assert.equal(memberOverview.status, 200);
    const ovJson = await memberOverview.json();
    assert.equal(ovJson.mode, "member");
    assert.equal(ovJson.projects.length, 1);
    assert.ok(!JSON.stringify(ovJson).includes("/Users/secret"));

    const projRes = await getProjectOrca(new NextRequest(`http://127.0.0.1/api/orca/projects/${synced.project.id}`), {
      params: Promise.resolve({ projectId: synced.project.id }),
    });
    assert.equal(projRes.status, 200);
    const projJson = await projRes.json();
    assert.equal(projJson.showTab, true);
    const projRaw = JSON.stringify(projJson);
    assert.doesNotMatch(projRaw, /\/Users\/secret|\/Users\/mimox|D:\\system_files|C:\//i, "项目接口严禁泄露宿主机路径");
    assert.ok(!projRaw.includes("绝密待拍板"));

    // 5. 普通成员可读共享会话且正文已脱敏；向只读空间导出云文档返回 403 forbidden（Minor 7）
    const pubSessRes = await getSessionById(new NextRequest(`http://127.0.0.1/api/orca/sessions/${pubSess.id}`), {
      params: Promise.resolve({ id: pubSess.id }),
    });
    assert.equal(pubSessRes.status, 200);
    const pubSessJson = await pubSessRes.json();
    assert.ok(pubSessJson.entries[0].content.includes("[REDACTED]"));
    assert.ok(!pubSessJson.entries[0].content.includes("top_secret_token_99999999"));

    const exportDeniedRes = await postExportDoc(
      new NextRequest(`http://127.0.0.1/api/orca/sessions/${pubSess.id}/export-doc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ spaceId: readOnlySpaceId }),
      }),
      { params: Promise.resolve({ id: pubSess.id }) },
    );
    assert.equal(exportDeniedRes.status, 403);
    assert.equal(((await exportDeniedRes.json()) as { code?: string }).code, "forbidden");

    // 6. Major 2：仅有 orca:view 无 pms:view 无法通过 overview 或 project 接口读到公开项目
    const pubProject = await syncRepoToNewProject(db, adminUser, {
      repoId: repo.id,
      name: "Seam Public",
      visibility: "PUBLIC",
      botIds: [bot.id],
    });
    currentUser = noPmsOrcaUser;
    // v5：overview 不再整体 403 —— 成员规则集在缺少 pms:view 时为空，有 owner 资产才走 owner 投影；该用户一无所有 → 200 空数据
    const noPmsOv = await getOverview();
    assert.equal(noPmsOv.status, 200, "v5：无 pms:view 时 overview 退化为空数据而非 403");
    const noPmsOvJson = await noPmsOv.json();
    assert.equal((noPmsOvJson.projects ?? []).length, 0, "无 pms:view → 成员项目集为空");
    assert.equal(JSON.stringify(noPmsOvJson).includes("Seam"), false, "任何项目数据都不得出现");
    const noPmsProj = await getProjectOrca(new NextRequest(`http://127.0.0.1/api/orca/projects/${pubProject.project.id}`), {
      params: Promise.resolve({ projectId: pubProject.project.id }),
    });
    assert.equal(noPmsProj.status, 403);
    assert.equal(((await noPmsProj.json()) as { code?: string }).code, "forbidden");
  });
});
