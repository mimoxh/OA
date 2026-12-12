import "./setup-db";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { getDisabledApps } from "@/lib/apps-store";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { resetRateLimits } from "@/lib/ai/rate-limit";
import { loadSnapshots } from "@/lib/im/orca-catalog-sync";
import {
  authenticateBridgeNode,
  BRIDGE_PAIR_TTL_MS,
  exchangeBridgePairCode,
  ingestBridgeSync,
  issueBridgePairToken,
  revokeBridgeNode,
  rotateBridgeNodeToken,
} from "@/lib/orca/bridge";
import { canShowOrcaNavEntry, isOrcaPluginEnabled, OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { grantOrcaBot, revokeOrcaBotGrant } from "@/lib/orca/ownership";
import {
  bindRepoToProject,
  exportSessionToDoc,
  getProjectOrcaSummary,
  getSessionDetail,
  listAccessibleBoundProjects,
  listBridgeNodesAndHosts,
  listRawBots,
  listRawRepos,
  listSessions,
  searchOrcaForUser,
  setProjectBots,
  setSessionSharedProject,
  syncRepoToNewProject,
  unbindRepoFromProject,
  updateBotRoleTag,
} from "@/lib/orca/service";

let adminActor: OrcaActor;
let delegatedOrcaAdminActor: OrcaActor;
let memberActor: OrcaActor;
let orcaViewNoPmsActor: OrcaActor;
let outsiderActor: OrcaActor;
let noOrcaActor: OrcaActor;
let publicSpaceId: string;
let readOnlyPublicSpaceId: string;
let privateAdminSpaceId: string;

async function setPluginEnabled(enabled: boolean) {
  await db.appSetting.upsert({
    where: { key: "orca" },
    create: { key: "orca", enabled, updatedById: adminActor.id },
    update: { enabled, updatedById: adminActor.id },
  });
}

async function setPmsEnabled(enabled: boolean) {
  await db.appSetting.upsert({
    where: { key: "pms" },
    create: { key: "pms", enabled, updatedById: adminActor.id },
    update: { enabled, updatedById: adminActor.id },
  });
}

async function expectOrcaError(fn: () => Promise<unknown>, status: number, code?: string) {
  let caught: unknown = null;
  try {
    await fn();
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof OrcaPluginError, `预期抛出 OrcaPluginError，实际得到：${String(caught)}`);
  assert.equal(caught.status, status);
  if (code) assert.equal(caught.code, code);
}

before(async () => {
  const adminRole = await db.role.create({
    data: { key: "admin", name: "超级管理员", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true },
  });
  const memberRole = await db.role.create({
    data: {
      key: "member",
      name: "研发成员",
      permissions: JSON.stringify(["pms:view", "orca:view", "docs:view", "docs:edit"]),
      permVersion: 2,
      dataScopes: JSON.stringify({ pms: "SELF" }),
    },
  });
  const basicRole = await db.role.create({
    data: {
      key: "basic",
      name: "无Orca角色",
      permissions: JSON.stringify(["pms:view"]),
      permVersion: 2,
      dataScopes: JSON.stringify({ pms: "SELF" }),
    },
  });

  const [uAdmin, uDelegated, uMember, uNoPms, uOutsider, uNoOrca] = await Promise.all([
    db.user.create({ data: { email: "admin@orca.test", name: "超管张伟", passwordHash: "x", roleId: adminRole.id } }),
    db.user.create({ data: { email: "orcaadmin@orca.test", name: "分级Orca管", passwordHash: "x", roleId: memberRole.id } }),
    db.user.create({ data: { email: "dev@orca.test", name: "研发孙浩", passwordHash: "x", roleId: memberRole.id } }),
    db.user.create({ data: { email: "nopms@orca.test", name: "无PMS成员", passwordHash: "x", roleId: basicRole.id } }),
    db.user.create({ data: { email: "other@orca.test", name: "旁观李娜", passwordHash: "x", roleId: memberRole.id } }),
    db.user.create({ data: { email: "noorca@orca.test", name: "普通赵磊", passwordHash: "x", roleId: basicRole.id } }),
  ]);

  adminActor = { id: uAdmin.id, name: uAdmin.name, departmentId: null, permissions: ["admin"], dataScopes: ALL_DATA_SCOPES };
  delegatedOrcaAdminActor = {
    id: uDelegated.id,
    name: uDelegated.name,
    departmentId: null,
    permissions: ["orca:admin", "orca:view", "pms:view"],
    dataScopes: { ...ALL_DATA_SCOPES, pms: "SELF" },
  };
  memberActor = {
    id: uMember.id,
    name: uMember.name,
    departmentId: null,
    permissions: ["pms:view", "orca:view", "docs:view", "docs:edit"],
    dataScopes: { ...ALL_DATA_SCOPES, pms: "SELF" },
  };
  orcaViewNoPmsActor = {
    id: uNoPms.id,
    name: uNoPms.name,
    departmentId: null,
    permissions: ["orca:view", "docs:view", "docs:edit"],
    dataScopes: { ...ALL_DATA_SCOPES, pms: "SELF" },
  };
  outsiderActor = {
    id: uOutsider.id,
    name: uOutsider.name,
    departmentId: null,
    permissions: ["pms:view", "orca:view", "docs:view", "docs:edit"],
    dataScopes: { ...ALL_DATA_SCOPES, pms: "SELF" },
  };
  noOrcaActor = {
    id: uNoOrca.id,
    name: uNoOrca.name,
    departmentId: null,
    permissions: ["pms:view"],
    dataScopes: { ...ALL_DATA_SCOPES, pms: "SELF" },
  };

  const [pubSpace, roPubSpace, privSpace] = await Promise.all([
    db.space.create({ data: { name: "研发知识库", visibility: "PUBLIC", createdById: uAdmin.id } }),
    db.space.create({ data: { name: "公司公告只读库", visibility: "PUBLIC", publicReadOnly: true, createdById: uAdmin.id } }),
    db.space.create({ data: { name: "超管私密空间", visibility: "PRIVATE", createdById: uAdmin.id, members: { create: [{ userId: uAdmin.id, role: "owner" }] } } }),
  ]);
  publicSpaceId = pubSpace.id;
  readOnlyPublicSpaceId = roPubSpace.id;
  privateAdminSpaceId = privSpace.id;
});

describe("Orca 插件全链路集成测试（开关隔离 / 配对防重放 / 增量同步 / RBAC 隐私边界 / 一键建项目 / 云文档沉淀 / 审计）", () => {
  let nodeId = "";
  let nodeToken = "";
  let oaRepoId = "";
  let extraRepoId = "";
  let mimoBotId = "";
  let feBotId = "";
  let sharedSessionId = "";
  let privateSessionId = "";
  let syncedProjectId = "";

  it("1. 默认关闭态：全新库自动禁用 plugin:orca，导航/搜索/API 100% 零暴露", async () => {
    const disabled = await getDisabledApps(db);
    assert.equal(disabled.has("orca"), true);
    assert.equal(await isOrcaPluginEnabled(db), false);
    assert.equal(await canShowOrcaNavEntry(db, adminActor), false);
    assert.equal(await canShowOrcaNavEntry(db, memberActor), false);
    assert.deepEqual(await searchOrcaForUser(db, adminActor, "OA"), []);

    await expectOrcaError(() => issueBridgePairToken(db, adminActor), 403, "plugin_disabled");
    await expectOrcaError(() => exchangeBridgePairCode(db, { code: "oapair_fake1234567890" }), 403, "plugin_disabled");
    await expectOrcaError(() => authenticateBridgeNode(db, "Bearer oa_orca_fake"), 403, "plugin_disabled");
    await expectOrcaError(() => listBridgeNodesAndHosts(db, adminActor), 403, "plugin_disabled");
    await expectOrcaError(() => listRawRepos(db, adminActor), 403, "plugin_disabled");
    await expectOrcaError(() => listRawBots(db, adminActor), 403, "plugin_disabled");
    await expectOrcaError(() => listSessions(db, adminActor), 403, "plugin_disabled");
  });

  it("2. 启用插件 + 一次性配对码过期/防重放/限流 + Token 哈希存储", async () => {
    await setPluginEnabled(true);
    assert.equal(await isOrcaPluginEnabled(db), true);
    assert.equal(await canShowOrcaNavEntry(db, adminActor), true);
    assert.equal(await canShowOrcaNavEntry(db, memberActor), false, "尚未参与任何绑定 Orca 的项目时普通成员不展示入口");

    const now = new Date("2026-12-08T10:00:00.000Z");

    // 过期配对码拒绝
    const expiredPair = await issueBridgePairToken(db, adminActor, { nodeName: "ExpiredPC" }, now);
    await expectOrcaError(
      () => exchangeBridgePairCode(db, { code: expiredPair.code }, { rateKey: "test-exp", now: new Date(now.getTime() + BRIDGE_PAIR_TTL_MS + 1000) }),
      401,
      "pair_code_expired",
    );

    // 正常配对 + 单次消费防重放
    const pair = await issueBridgePairToken(db, adminActor, { nodeName: "MimoDesktop" }, now);
    const exchanged = await exchangeBridgePairCode(db, { code: pair.code, platform: "win32", bridgeVersion: "1.0.0" }, { rateKey: "test-ok", now });
    assert.ok(exchanged.token.startsWith("oa_orca_"));
    nodeId = exchanged.nodeId;
    nodeToken = exchanged.token;

    // 数据库不保存明文 Token
    const dbNode = await db.orcaBridgeNode.findUniqueOrThrow({ where: { id: nodeId } });
    assert.notEqual(dbNode.tokenHash, nodeToken);
    assert.equal(dbNode.tokenHash.length, 64);

    // 重放同一配对码被拒绝
    await expectOrcaError(
      () => exchangeBridgePairCode(db, { code: pair.code }, { rateKey: "test-replay", now }),
      401,
      "pair_code_consumed",
    );

    // 暴力猜测触发限流 429
    resetRateLimits();
    for (let i = 0; i < 15; i++) {
      await expectOrcaError(() => exchangeBridgePairCode(db, { code: `oapair_wrong_${i}_00000000` }, { rateKey: "brute-ip", now }), 401);
    }
    await expectOrcaError(() => exchangeBridgePairCode(db, { code: "oapair_wrong_16_0000000" }, { rateKey: "brute-ip", now }), 429, "rate_limited");
    resetRateLimits();
  });

  it("3. Bridge 增量幂等同步：多主机/多仓库/4 专职 Bot + Items/脱敏会话 + 兼容刷新 OrcaCatalogSnapshot", async () => {
    const node = await authenticateBridgeNode(db, `Bearer ${nodeToken}`);
    assert.equal(node.id, nodeId);

    const payload = {
      bridgeVersion: "1.0.0",
      platform: "win32",
      hosts: [
        {
          orcaHostId: "local",
          name: "MimoDesktop",
          kind: "local" as const,
          platform: "win32",
          online: true,
          agents: [
            {
              id: "antigravity",
              name: "Antigravity",
              isDefault: true,
              models: [{ id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", isDefault: true, efforts: ["low", "high"] }],
            },
          ],
          repos: [
            {
              orcaRepoId: "repo-oa",
              orcaProjectId: "git:192.168.124.220/mimox/OA",
              displayName: "OA",
              localPath: "D:\\Code\\SecretWorkspace\\OA",
              kind: "git" as const,
              remotes: [{ name: "origin", url: "http://192.168.124.220:3000/mimox/OA.git", webUrl: "http://u:p@192.168.124.220:3000/mimox/OA?secret=remote_web_leak" }],
              currentBranch: "oa-orca-plugin-p1",
              defaultBranch: "develop",
              recentCommits: [
                { sha: "8a6a08e111111111111111111111111111111111", shortSha: "8a6a08e", message: "feat(ui): Obsidian Slate", author: "MimoX", committedAt: "2026-12-08T09:00:00Z" },
              ],
              worktrees: [
                {
                  worktreeId: "12800dbc-1234::/Users/mimox/orca/workspaces/OA/oa-orca-plugin-p1",
                  name: "oa-orca-plugin-p1",
                  branch: "refs/heads/oa-orca-plugin-p1",
                  isMain: false,
                  state: "working",
                  agent: "antigravity",
                  linkedPr: {
                    number: 86,
                    title: "Orca Plugin Phase 1 sk-proj-PrSecret1111111111",
                    url: "http://u:pw@192.168.124.220:3000/mimox/OA/pulls/86?token=pr_tok_leak",
                    state: "open",
                  },
                  linkedIssue: {
                    number: 12,
                    title: "Issue AUTH_SECRET=issue_secret_leak",
                    url: "http://u:pw@192.168.124.220:3000/mimox/OA/issues/12?api_key=issue_key_leak",
                  },
                },
                {
                  worktreeId: "9a0467d6-5678::D:\\system_files\\projects\\OA",
                  name: "main",
                  branch: "refs/heads/develop",
                  isMain: true,
                  state: "idle",
                },
              ],
            },
            {
              orcaRepoId: "repo-damail",
              displayName: "damail_desktop",
              localPath: "D:\\Code\\SecretWorkspace\\damail_desktop",
              kind: "git" as const,
              remotes: [{ name: "origin", url: "https://github.com/mimoxh/damail_desktop.git" }],
              currentBranch: "main",
              defaultBranch: "main",
              recentCommits: [],
              worktrees: [],
            },
          ],
          bots: [
            {
              orcaBotId: "bot-mimo",
              name: "Mimo",
              agent: "antigravity",
              specialty: "总负责人，负责制定计划与编排智能体",
              chatCount: 12,
              activeItems: [
                {
                  uid: "item-86",
                  number: 86,
                  title: "OA Orca 研发协同插件",
                  status: "needs_you",
                  version: 1,
                  gist: "需要确认一期验收 Authorization: Bearer secret_item_token_123456",
                  question: {
                    eventId: "ev_86",
                    text: "是否合并分支？Authorization: Bearer secret_item_token_123456\n\n确认合并？\n   - 确认合入 (recommended)\n   - 暂缓",
                    decisions: [{ question: "确认合并？", replies: [{ label: "确认合入", recommended: true }, { label: "暂缓" }] }],
                  },
                },
              ],
            },
            { orcaBotId: "bot-fe", name: "前端工程师", agent: "antigravity", specialty: "负责现代质感前端设计实现", chatCount: 5, activeItems: [] },
            { orcaBotId: "bot-docs", name: "文档维护", agent: "antigravity", specialty: "维护项目文档一致性", chatCount: 3, activeItems: [] },
            { orcaBotId: "bot-rel", name: "发行说明", agent: "antigravity", specialty: "撰写版本 Release Notes", chatCount: 2, activeItems: [] },
          ],
          sessions: [
            {
              orcaSessionId: "sess-design",
              sessionKind: "bot_chat" as const,
              orcaBotId: "bot-mimo",
              orcaRepoId: "repo-oa",
              branch: "oa-orca-plugin-p1",
              agent: "antigravity",
              title: "OA Orca 插件架构讨论",
              state: "done" as const,
              lastAsked: "检查密钥 sk-proj-LeakSecretKey9988776655",
              lastSaid: "已处理完毕，无泄露。",
              lastActivityAt: "2026-12-08T09:30:00Z",
              entries: [
                { seq: 0, kind: "message" as const, role: "user" as const, content: "帮我检查 ghp_1234567890abcdefghij1234567890ab 与 AUTH_SECRET=topsecret99" },
                { seq: 1, kind: "tool_group" as const, role: "assistant" as const, content: JSON.stringify({ count: 2, tools: [{ name: "read_sk-proj-ToolGroupSecret99999999", count: 2 }] }) },
                { seq: 2, kind: "message" as const, role: "assistant" as const, content: "| 检查项 | 结论 |\n|---|---|\n| 脱敏 | 通过 |" },
              ],
            },
            {
              orcaSessionId: "sess-private",
              sessionKind: "bot_chat" as const,
              orcaBotId: "bot-mimo",
              title: "管理员私人规划草稿",
              state: "waiting" as const,
              lastAsked: "未公开的私密内容",
              lastSaid: "仅管理员自己可见",
              lastActivityAt: "2026-12-08T09:40:00Z",
              entries: [{ seq: 0, kind: "message" as const, role: "user" as const, content: "这是绝不共享给普通成员的私人会话正文" }],
            },
          ],
        },
        {
          orcaHostId: "env-macbook",
          name: "MacBook Pro",
          kind: "environment" as const,
          platform: "darwin",
          online: true,
          agents: [],
          repos: [{ orcaRepoId: "repo-game", displayName: "devin_game", localPath: "/Users/mimox/devin_game", kind: "git" as const, remotes: [], recentCommits: [], worktrees: [] }],
          bots: [],
          sessions: [],
        },
      ],
    };

    const stats1 = await ingestBridgeSync(db, node, payload);
    assert.equal(stats1.hostsUpserted, 2);
    assert.equal(stats1.reposUpserted, 3);
    assert.equal(stats1.botsUpserted, 4);
    assert.equal(stats1.sessionsUpserted, 2);
    assert.equal(stats1.entriesUpserted, 4);
    assert.equal(stats1.catalogSnapshotsUpdated, 1);

    // 验证向后兼容刷新了 OrcaCatalogSnapshot
    const snaps = await loadSnapshots(db);
    assert.ok(snaps.some((s) => s.host === "mimodesktop" && s.agents.some((a) => a.id === "antigravity")));

    // 验证入库脱敏生效
    const repos = await listRawRepos(db, adminActor);
    oaRepoId = repos.find((r) => r.displayName === "OA")!.id;
    extraRepoId = repos.find((r) => r.displayName === "damail_desktop")!.id;
    const bots = await listRawBots(db, adminActor);
    mimoBotId = bots.find((b) => b.name === "Mimo")!.id;
    feBotId = bots.find((b) => b.name === "前端工程师")!.id;
    assert.equal(bots.find((b) => b.id === mimoBotId)!.roleTag, "coordinator");
    assert.ok(!JSON.stringify(bots.find((b) => b.id === mimoBotId)!.activeItems).includes("secret_item_token_123456"));
    const syncedItem86 = await db.orcaBotItem.findUniqueOrThrow({ where: { botId_uid: { botId: mimoBotId, uid: "item-86" } } });
    assert.ok(!String(syncedItem86.questionJson ?? "").includes("secret_item_token_123456"));
    assert.ok(String(syncedItem86.questionJson ?? "").includes("[REDACTED]"));

    const sessList = await listSessions(db, adminActor);
    sharedSessionId = sessList.items.find((s) => s.orcaSessionId === "sess-design")!.id;
    privateSessionId = sessList.items.find((s) => s.orcaSessionId === "sess-private")!.id;
    const detail = await getSessionDetail(db, adminActor, sharedSessionId);
    assert.ok(!detail.entries[0].content.includes("ghp_1234567890"));
    assert.ok(!detail.entries[0].content.includes("topsecret99"));
    assert.match(detail.entries[0].content, /\[REDACTED\]/);
    // Major 4：tool_group 条目同样已脱敏
    assert.ok(!detail.entries[1].content.includes("ToolGroupSecret99999999"));
    assert.ok(detail.entries[1].content.includes("[REDACTED]"));

    // 修改 Bot roleTag 后二次增量同步（不传 entries），应幂等保留 roleTag 与已有 entries
    await updateBotRoleTag(db, adminActor, feBotId, "frontend");
    const incrementalPayload = {
      ...payload,
      hosts: [
        {
          ...payload.hosts[0],
          sessions: payload.hosts[0].sessions.map(({ entries: _omit, ...rest }) => {
            void _omit;
            return rest;
          }),
        },
      ],
    };
    const stats2 = await ingestBridgeSync(db, node, incrementalPayload);
    assert.equal(stats2.entriesUpserted, 0);
    const detailAfter = await getSessionDetail(db, adminActor, sharedSessionId);
    assert.equal(detailAfter.entries.length, 3, "未重发 entries 时应保留已有轮次");
    const botsAfter = await listRawBots(db, adminActor);
    assert.equal(botsAfter.find((b) => b.id === feBotId)!.roleTag, "frontend", "二次同步不应覆盖管理员已配置的 roleTag");
  });

  it("3.5. 会话 outbox：session.send_message 指令映射为 queued/running/delivered/failed 且文本脱敏", async () => {
    const node = await db.orcaBridgeNode.findFirstOrThrow();
    const mk = (status: string, text: string, errorMessage: string | null = null) =>
      db.orcaCommand.create({
        data: {
          nodeId: node.id,
          sessionId: sharedSessionId,
          commandType: "session.send_message",
          status,
          payloadJson: JSON.stringify({ messageText: `${text} token ghp_1234567890abcdefghij1234567890ab` }),
          errorMessage,
          requestedById: adminActor.id,
        },
      });
    await mk("QUEUED", "排队消息");
    await mk("RUNNING", "执行中消息");
    await mk("SUCCEEDED", "已送达消息");
    await mk("FAILED", "失败消息", "bridge offline");
    // 非本会话/非本类型的指令不得混入
    await db.orcaCommand.create({ data: { nodeId: node.id, commandType: "session.send_message", status: "QUEUED", payloadJson: JSON.stringify({ messageText: "别的会话" }) } });
    const detail = await getSessionDetail(db, adminActor, sharedSessionId);
    assert.ok(Array.isArray(detail.outbox) && detail.outbox.length >= 4, "outbox 必须返回该会话的发送指令");
    const byText = new Map(detail.outbox!.map((o) => [o.text.slice(0, 4), o]));
    assert.equal(byText.get("排队消息")?.status, "queued");
    assert.equal(byText.get("执行中消")?.status, "running");
    assert.equal(byText.get("已送达消")?.status, "delivered");
    assert.equal(byText.get("失败消息")?.status, "failed");
    assert.equal(byText.get("失败消息")?.error, "bridge offline");
    assert.ok(!detail.outbox!.some((o) => o.text.includes("ghp_1234567890")), "outbox 文本必须脱敏");
    assert.ok(detail.outbox!.every((o) => o.text.includes("[REDACTED]")), "密钥片段应替换为 [REDACTED]");
    // 成员非发起人：看不到任何 outbox 行
    const memberDetail = await getSessionDetail(db, memberActor, sharedSessionId).catch(() => null);
    if (memberDetail) assert.equal(memberDetail.outbox!.length, 0, "非发起人的成员不得看到他人 outbox");
    // 成员面包屑不得出现 /orca 管理端深链（PMS/成员面复用 SessionReader）
    if (memberDetail?.breadcrumb) {
      assert.ok(memberDetail.breadcrumb.every((c) => !c.href || !c.href.startsWith("/orca")), "成员面包屑不得包含 /orca 链接");
    }
    const adminDetail2 = await getSessionDetail(db, adminActor, sharedSessionId);
    // v5 起 Bot 面包屑深链指向 /messages IM 原生会话（/orca 不再承载 Bot 会话）
    assert.ok(adminDetail2.breadcrumb?.some((c) => c.href?.startsWith("/messages?orcaBot=")), "管理员面包屑应包含 Bot 的 /messages 深链");
  });

  it("4. 一键同步建开发项目 + 装配 Bot + 会话共享 + 严格 RBAC 隐私隔离（剥离 localPath / activeItems / 私人会话）", async () => {
    // v5 严格所有权：原始节点/仓库/Bot 池严格限于所有者 —— 非所有者不再 403 而是空集（零泄露，连存在性都不暴露）；
    // 未共享私人会话 404；无 orca:admin 的成员建项目写操作仍 403
    const memberNodesHosts = await listBridgeNodesAndHosts(db, memberActor);
    assert.equal(JSON.stringify(memberNodesHosts).includes("MimoDesktop"), false, "非所有者 nodes/hosts 零泄露");
    assert.deepEqual(await listRawRepos(db, memberActor), [], "非所有者仓库池为空");
    assert.deepEqual(await listRawBots(db, memberActor), [], "非所有者 Bot 池为空");
    const memberPrivSessions = await listSessions(db, memberActor, { scope: "private" });
    assert.equal(memberPrivSessions.total ?? memberPrivSessions.items.length, 0, "非所有者私人会话为零");
    await expectOrcaError(() => getSessionDetail(db, memberActor, privateSessionId), 404, "not_found");
    await expectOrcaError(() => syncRepoToNewProject(db, memberActor, { repoId: oaRepoId, name: "越权项目" }), 403, "forbidden");

    // 一键同步建私有开发项目，加入研发成员 memberActor，装配 Mimo(主责) + 前端工程师
    const synced = await syncRepoToNewProject(db, adminActor, {
      repoId: oaRepoId,
      name: "OA 核心研发",
      code: "OADEV",
      visibility: "PRIVATE",
      targetBranch: "develop",
      botIds: [mimoBotId, feBotId],
      primaryBotId: mimoBotId,
      memberIds: [memberActor.id],
    });
    syncedProjectId = synced.project.id;
    assert.equal(synced.project.code, "OADEV");
    assert.equal(synced.botCount, 2);

    // 导航可见性：项目成员 member 现在可见入口；非成员 outsider 与无 orca:view 的 noOrca 仍不可见
    assert.equal(await canShowOrcaNavEntry(db, memberActor), true);
    assert.equal(await canShowOrcaNavEntry(db, outsiderActor), false);
    assert.equal(await canShowOrcaNavEntry(db, noOrcaActor), false);

    // 共享设计会话至 OADEV 项目
    await setSessionSharedProject(db, adminActor, sharedSessionId, syncedProjectId);

    // memberActor 在 /orca 成员视图只看到 OADEV，且不含 localPath
    const memberProjects = await listAccessibleBoundProjects(db, memberActor);
    assert.equal(memberProjects.length, 1);
    assert.equal(memberProjects[0].code, "OADEV");
    assert.equal(memberProjects[0].sharedSessionCount, 1);
    assert.equal(JSON.stringify(memberProjects).includes("SecretWorkspace"), false, "成员视图严禁泄露宿主机路径");

    // outsiderActor 看不到私有项目 OADEV
    assert.deepEqual(await listAccessibleBoundProjects(db, outsiderActor), []);

    // 项目内「代码与 Orca」面板：memberActor 可见，但严格剥离 localPath、activeItems 与未挂载资产；
    // Bot 投影本身仅限所有者/被授权人，这里临时授权以验证安全投影形状。
    await grantOrcaBot(db, adminActor, mimoBotId, memberActor.id);
    await grantOrcaBot(db, adminActor, feBotId, memberActor.id);
    let memberSummary!: Awaited<ReturnType<typeof getProjectOrcaSummary>>;
    try {
      memberSummary = await getProjectOrcaSummary(db, memberActor, syncedProjectId);
    } finally {
      await revokeOrcaBotGrant(db, adminActor, mimoBotId, memberActor.id);
      await revokeOrcaBotGrant(db, adminActor, feBotId, memberActor.id);
    }
    assert.equal(memberSummary.showTab, true);
    assert.equal(memberSummary.canManage, false);
    assert.equal(memberSummary.bindings.length, 1);
    assert.equal("localPath" in memberSummary.bindings[0].repo, false, "普通项目成员严禁拿到 localPath");
    assert.equal(memberSummary.bindings[0].repo.recentCommits[0].shortSha, "8a6a08e");
    assert.equal(memberSummary.bindings[0].repo.worktrees[0].name, "oa-orca-plugin-p1");
    assert.equal(memberSummary.bots.length, 2);
    assert.equal("activeItems" in memberSummary.bots[0].bot, false, "普通项目成员严禁拿到 Bot 全局 Items");
    assert.equal(memberSummary.availableLogicalProjects, undefined);
    assert.equal(memberSummary.availableBots, undefined);
    assert.equal(memberSummary.sharedSessions.length, 1);
    assert.equal(JSON.stringify(memberSummary).includes("SecretWorkspace"), false);
    assert.equal(JSON.stringify(memberSummary).includes("item-86"), false);
    // Major 1 & Major 4：worktreeId 宿主机路径、PR/Issue/Remote 敏感凭据均严禁泄露给普通成员
    const memberSummaryJson = JSON.stringify(memberSummary);
    assert.doesNotMatch(memberSummaryJson, /\/Users\/mimox|D:\\system_files|C:\/|PrSecret1111111111|pr_tok_leak|issue_secret_leak|issue_key_leak|remote_web_leak|u:pw/i);
    assert.match(memberSummary.bindings[0].repo.worktrees[0].worktreeId, /^12800dbc-1234::wt_[a-f0-9]{12}$/);
    assert.match(memberSummary.bindings[0].repo.worktrees[1].worktreeId, /^9a0467d6-5678::wt_[a-f0-9]{12}$/);
    // 成员侧只给平台标识，绝不输出内网主机 / IP
    assert.equal(memberSummary.bindings[0].repo.remotes[0].hostLabel, "内网 Git");
    assert.doesNotMatch(memberSummaryJson, /192\.168\.|\b10\.\d+\.\d+\.\d+/);
    assert.ok(!("url" in memberSummary.bindings[0].repo.remotes[0]));
    assert.ok(!("webUrl" in memberSummary.bindings[0].repo.remotes[0]));

    // 管理员视角保留 localPath 与管理选项
    const adminSummary = await getProjectOrcaSummary(db, adminActor, syncedProjectId);
    assert.equal(adminSummary.canManage, true);
    assert.equal(adminSummary.bindings[0].repo.localPath, "D:\\Code\\SecretWorkspace\\OA");
    assert.ok((adminSummary.availableLogicalProjects?.length ?? 0) >= 1);

    // 跨项目隔离：outsiderActor 无法访问 OADEV 面板与共享会话；noOrcaActor 同样被拦截
    const outsiderSummary = await getProjectOrcaSummary(db, outsiderActor, syncedProjectId);
    assert.equal(outsiderSummary.showTab, false);
    await expectOrcaError(() => getSessionDetail(db, outsiderActor, sharedSessionId), 404, "not_found");
    await expectOrcaError(() => getSessionDetail(db, noOrcaActor, sharedSessionId), 404, "not_found");

    // 成员列表查询与全局搜索只命中已共享会话，绝不泄露私有会话或未导入仓库
    const memberSessions = await listSessions(db, memberActor, { q: "隐私" });
    assert.equal(memberSessions.total, 0);
    const memberAllSessions = await listSessions(db, memberActor);
    assert.equal(memberAllSessions.items.length, 1);
    assert.equal(memberAllSessions.items[0].id, sharedSessionId);

    const memberSearch = await searchOrcaForUser(db, memberActor, "管理员私人");
    assert.equal(memberSearch.length, 0);
    const memberSearchShared = await searchOrcaForUser(db, memberActor, "架构讨论");
    assert.equal(memberSearchShared.length, 1);
  });

  it("5. 会话一键沉淀云文档（含空间写权限校验）+ 绑定/解绑 + 取消共享 + 停用插件零丢数恢复", async () => {
    // memberActor 可将已共享会话沉淀至有写权的公开知识库空间
    const exported = await exportSessionToDoc(db, memberActor, {
      sessionId: sharedSessionId,
      spaceId: publicSpaceId,
      title: "Orca 架构讨论沉淀",
    });
    const doc = await db.document.findUniqueOrThrow({ where: { id: exported.documentId } });
    assert.equal(doc.title, "Orca 架构讨论沉淀");
    assert.ok(doc.text.includes("[REDACTED]"));
    assert.ok(!doc.text.includes("SecretWorkspace"), "导出云文档严禁泄露宿主机路径");

    // Minor 7：memberActor 无权写入管理员私有空间或只读公开空间，统一返回 403 forbidden 并写入 denied 审计
    await expectOrcaError(
      () => exportSessionToDoc(db, memberActor, { sessionId: sharedSessionId, spaceId: privateAdminSpaceId }),
      403,
      "forbidden",
    );
    await expectOrcaError(
      () => exportSessionToDoc(db, memberActor, { sessionId: sharedSessionId, spaceId: readOnlyPublicSpaceId }),
      403,
      "forbidden",
    );

    // Major 2：仅有 orca:view 无 pms:view（或 PMS 停用）时，严禁绕过 PMS 权限读取公开项目的 Orca 数据与共享会话
    const pubSynced = await syncRepoToNewProject(db, adminActor, {
      repoId: extraRepoId,
      name: "公开研发项目",
      code: "PUBDEV",
      visibility: "PUBLIC",
      botIds: [mimoBotId],
      primaryBotId: mimoBotId,
    });
    await setSessionSharedProject(db, adminActor, privateSessionId, pubSynced.project.id);
    assert.equal(await canShowOrcaNavEntry(db, orcaViewNoPmsActor), false);
    assert.deepEqual(await listAccessibleBoundProjects(db, orcaViewNoPmsActor), []);
    assert.equal((await getProjectOrcaSummary(db, orcaViewNoPmsActor, pubSynced.project.id)).showTab, false);
    assert.deepEqual(await listSessions(db, orcaViewNoPmsActor), { items: [], total: 0 });
    assert.deepEqual(await listSessions(db, orcaViewNoPmsActor, { projectId: pubSynced.project.id }), { items: [], total: 0 }, "v5：无 pms:view 时按项目过滤会话同为空集（零泄露）");
    await expectOrcaError(() => getSessionDetail(db, orcaViewNoPmsActor, privateSessionId), 404, "not_found");
    await expectOrcaError(
      () => exportSessionToDoc(db, orcaViewNoPmsActor, { sessionId: privateSessionId, spaceId: publicSpaceId }),
      404,
      "not_found",
    );
    assert.deepEqual(await searchOrcaForUser(db, orcaViewNoPmsActor, "管理员私人"), []);

    // PMS 应用停用时，即使有 pms:view 的 memberActor 也无法越权读取项目 Orca 数据与共享会话
    await setPmsEnabled(false);
    assert.equal(await canShowOrcaNavEntry(db, memberActor), false);
    assert.deepEqual(await listAccessibleBoundProjects(db, memberActor), []);
    assert.equal((await getProjectOrcaSummary(db, memberActor, syncedProjectId)).showTab, false);
    assert.deepEqual(await listSessions(db, memberActor), { items: [], total: 0 });
    await expectOrcaError(() => getSessionDetail(db, memberActor, sharedSessionId), 404, "not_found");
    assert.deepEqual(await searchOrcaForUser(db, memberActor, "架构讨论"), []);
    await setPmsEnabled(true);

    // Major 3：非超管 orca:admin 对无权管理的他人私有项目执行绑定/解绑/装配 Bot/共享/取消共享均被 403 拦截且不泄露项目名
    for (const op of [
      () => bindRepoToProject(db, delegatedOrcaAdminActor, { projectId: syncedProjectId, repoId: extraRepoId }),
      () => unbindRepoFromProject(db, delegatedOrcaAdminActor, syncedProjectId, oaRepoId),
      () => setProjectBots(db, delegatedOrcaAdminActor, { projectId: syncedProjectId, botIds: [mimoBotId] }),
      () => setSessionSharedProject(db, delegatedOrcaAdminActor, privateSessionId, syncedProjectId),
      () => setSessionSharedProject(db, delegatedOrcaAdminActor, sharedSessionId, null),
    ]) {
      let caught: unknown = null;
      try {
        await op();
      } catch (e) {
        caught = e;
      }
      assert.ok(caught instanceof OrcaPluginError);
      // v5：管理写 = orca:admin + 项目管理权 + 资产所有权 —— 越权表现为 403（无项目/角色能力）或 404（他人资产），两者皆为硬拒绝
      assert.ok(caught.status === 403 || caught.status === 404, `应为 403/404，实际 ${caught.status}`);
      assert.ok(caught.code === "forbidden" || caught.code === "not_found", `code 应为 forbidden/not_found，实际 ${caught.code}`);
      assert.ok(!caught.message.includes("OA 核心研发"), "错误消息不得泄露他人私有项目名称");
    }

    // 还原 privateSessionId 为私有状态
    await setSessionSharedProject(db, adminActor, privateSessionId, null);

    // 绑定额外仓库、调整 Bot、解绑仓库、取消会话共享
    await bindRepoToProject(db, adminActor, { projectId: syncedProjectId, repoId: extraRepoId, isPrimary: false });
    await unbindRepoFromProject(db, adminActor, syncedProjectId, extraRepoId);
    await setProjectBots(db, adminActor, { projectId: syncedProjectId, botIds: [mimoBotId], primaryBotId: mimoBotId });
    await setSessionSharedProject(db, adminActor, sharedSessionId, null);
    await expectOrcaError(() => getSessionDetail(db, memberActor, sharedSessionId), 404, "not_found");

    // v5：非节点接入人轮换/吊销他人节点 → 404 + orca_bridge denied 审计（覆盖越权审计面）
    await expectOrcaError(() => rotateBridgeNodeToken(db, memberActor, nodeId), 404, "not_found");

    // 轮换与吊销节点 Token
    const rotated = await rotateBridgeNodeToken(db, adminActor, nodeId);
    await expectOrcaError(() => authenticateBridgeNode(db, `Bearer ${nodeToken}`), 401, "invalid_token");
    const authed = await authenticateBridgeNode(db, `Bearer ${rotated.token}`);
    assert.equal(authed.id, nodeId);

    await revokeBridgeNode(db, adminActor, nodeId);
    await expectOrcaError(() => authenticateBridgeNode(db, `Bearer ${rotated.token}`), 401, "invalid_token");
    assert.equal(await db.orcaRepo.count(), 3, "吊销节点凭证不应删除已同步仓库数据");

    // 停用插件：API 与入口立即关闭，数据 0 丢失；重新启用后无损恢复
    await setPluginEnabled(false);
    assert.equal(await canShowOrcaNavEntry(db, adminActor), false);
    assert.deepEqual(await searchOrcaForUser(db, adminActor, "OA"), []);
    const disabledProj = await getProjectOrcaSummary(db, adminActor, syncedProjectId);
    assert.equal(disabledProj.enabled, false);
    assert.equal(disabledProj.showTab, false);
    await expectOrcaError(() => listRawRepos(db, adminActor), 403, "plugin_disabled");

    await setPluginEnabled(true);
    const restoredRepos = await listRawRepos(db, adminActor);
    assert.equal(restoredRepos.length, 3, "重新启用后仓库数据应无损恢复");

    // 验证审计日志覆盖全部关键操作与越权拦截
    const logs = await db.auditLog.findMany({
      where: { entityType: { startsWith: "orca_" } },
      select: { entityType: true, action: true },
    });
    const actions = new Set(logs.map((l) => `${l.entityType}:${l.action}`));
    for (const expected of [
      "orca_bridge:issue_pair_code",
      "orca_bridge:pair",
      "orca_bridge:rotate_token",
      "orca_bridge:revoke",
      "orca_bridge:denied",
      "orca_project_sync:sync_create_project",
      "orca_binding:bind",
      "orca_binding:unbind",
      "orca_project_bot:update_bots",
      "orca_session:share_session",
      "orca_session:unshare_session",
      "orca_session:export_doc",
      "orca_session:denied",
    ]) {
      assert.ok(actions.has(expected), `缺少预期审计记录：${expected}`);
    }
  });
});
