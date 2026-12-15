import type { OrcaWriteTx } from "@/lib/orca/v3/tx";
// Wave 4 终审收口回归：MacBook 红队 QA 6 Major + 6 Minor，Windows Droid 二轮复审 9 Major + 关键 Minor
import "./setup-db";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { generateNodeToken } from "@/lib/orca/bridge";
import { claimOrcaCommands, enqueueOrcaCommand, upsertIncrementalSession } from "@/lib/orca/commands";
import { canApproveOrMergeOrcaTask, OrcaPluginError } from "@/lib/orca/guard";
import { isInternalHost, memberRemoteKeyLabel, redactInternalHosts, stripInternalHostsDeep } from "@/lib/orca/remotes";
import { bindRepoToProject, getProjectOrcaSummary, listAccessibleBoundProjects } from "@/lib/orca/service";
import { handleSessionOrItemCommandComplete, replyOrcaBotItem } from "@/lib/orca/session-chat";
import { approvePlanAndDevelop, dispatchTaskToOrca, getTaskOrcaRun, handleTaskCommandComplete, handleTaskCommandProgress } from "@/lib/orca/task-loop";
import { ORCA_QA_VERDICT_META, type TaskOrcaRunDTO } from "@/lib/orca/types";
import { filterVisibleWorkers, resolveV3Access, RESTRICTED_OA_PROJECT } from "@/lib/orca/v3/access";
import { enqueueBotItemReply } from "@/lib/orca/v3/bot-led";
import { getV3Bot, listV3Bots, parseBotDependencies } from "@/lib/orca/v3/bots-view";
import { ingestBridgeSyncV3, mergeAgentCatalog } from "@/lib/orca/v3/ingest";
import { loadOrcaOverview } from "@/lib/orca/v3/overview";
import { getLogicalProject, listLogicalProjects } from "@/lib/orca/v3/projects-view";
import { dedupeSessionsByOrcaId } from "@/lib/orca/v3/session-dedupe";
import { listV3Sessions } from "@/lib/orca/v3/sessions-view";
import { readWorktreeAgent } from "@/lib/orca/v3/view-helpers";
import { isLocalExecutorLabel, resolveExecutorInstanceId } from "@/lib/orca/v3/worker-store";
import { isAwaitingQaHumanReview, QaReviewPanel } from "@/components/orca/cockpit/qa-review-panel";
import type { CockpitCtx } from "@/components/orca/cockpit/cockpit-context";
import {
  BRIDGE_VERSION,
  botHomePathIndex,
  buildV3Payload,
  collectLocalActivity,
  collectLocalInventory,
  composeBotItemReplyBody,
  createCommandEngine,
  createOrUpdatePullRequest,
  detectBotDependencies,
  mergeV3Sessions,
  normalizeWorktreeBots,
  resolveBotHomeDir,
} from "../../scripts/orca/oa-orca-bridge.mjs";
import {
  buildRealShapeLegacyBridgePayload,
  buildV3Payloads,
  REAL_BOT_HOME_SLUGS,
  REAL_BOT_IDS,
  REAL_BOT_KEYS,
  REAL_BOT_NAMES,
  REAL_LOCAL_DISPATCH_ID,
  REAL_LOCAL_ITEM_UID,
  realBotHomeLayout,
  realHomeSessionId,
  realShapeCliResults,
  realTopicSessionId,
} from "./v3-fixture";

let currentUser: CurrentUser | null = null;
const dalPath = require.resolve("@/lib/auth/dal");
require.cache[dalPath] = { id: dalPath, filename: dalPath, loaded: true, exports: {
  getCurrentUser: async () => currentUser,
  getEnabledApps: async () => getEnabledAppKeys(db),
  isAppEnabled: async (k: string) => (await getEnabledAppKeys(db)).has(k as never),
  can: (u: CurrentUser, p: string) => u.permissions.includes("admin") || u.permissions.includes(p),
} } as unknown as NodeJS.Module;

type CliResult = { ok: boolean; result?: Record<string, unknown>; error?: string; _meta?: Record<string, unknown> };
type BridgeExec = (bin: string, args: string[], timeout?: number, cwd?: string) => Promise<{ ok: boolean; stdout: string; stderr?: string; error?: string }>;

const INTERNAL_RE = /192\.168\.|\b10\.\d+\.\d+\.\d+|\.local\b/;
const root = process.cwd();
const src = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");

let seq = 0;
const uniq = (p: string) => `${p}-${Date.now().toString(36)}-${++seq}`;

async function resetOrca() {
  currentUser = null;
  await db.$executeRawUnsafe("PRAGMA foreign_keys = OFF");
  for (const table of [
    "Notification", "AuditLog", "OrcaProjectMergeSuggestion", "OrcaProjectMergeOverride",
    "TaskOrcaEvent", "TaskOrcaRun", "OrcaImThreadBinding", "OrcaCommand",
    "OrcaSessionEntry", "OrcaSession", "OrcaBotItemLink", "OrcaBotItem", "OrcaBot",
    "OrcaWorktree", "OrcaAutomation", "OrcaRun", "OrcaWorker", "OrcaPeerLink",
    "OrcaHostSetup", "OrcaProject", "OrcaInstance", "OrcaRepo", "OrcaHost", "OrcaBridgeNode",
    "ProjectOrcaBot", "ProjectOrcaBinding", "ProjectMember", "Comment", "Task", "Project",
  ]) {
    await db.$executeRawUnsafe(`DELETE FROM "${table}"`);
  }
  await db.$executeRawUnsafe("PRAGMA foreign_keys = ON");
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  await db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled: true }, update: { enabled: true } });
}

async function createNode(name = uniq("node")) {
  const token = generateNodeToken();
  const node = await db.orcaBridgeNode.create({ data: { name, tokenHash: token.hash, tokenPrefix: token.prefix, platform: "darwin", lastSyncedAt: new Date() } });
  return { node, token: token.token };
}

function inventoryPayload(installationId: string, extra: Record<string, unknown> = {}) {
  return {
    protocolVersion: 3,
    bridgeVersion: "3.2.0",
    platform: "darwin",
    syncedAt: new Date().toISOString(),
    layer: "inventory",
    instance: { installationId, runtimeId: `runtime-${installationId}`, name: `Machine ${installationId}`, agents: [{ id: "claude", name: "Claude", isDefault: true }] },
    complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true },
    peers: [], setups: [], worktrees: [], bots: [], automations: [], runs: [], workers: [], sessions: [], usage: [], ports: [],
    ...extra,
  } as never;
}

async function createUser(name = uniq("user")) {
  const role = await db.role.create({ data: { key: uniq("role"), name, permissions: JSON.stringify(["admin"]), permVersion: 2, system: false } });
  return db.user.create({ data: { email: `${uniq("u")}@oa.test`, name, passwordHash: "x", roleId: role.id } });
}

function actorOf(id: string, permissions: string[], scope: "ALL" | "SELF" = "SELF"): CurrentUser {
  const superAdmin = permissions.includes("admin");
  return {
    id, name: `actor-${id.slice(-4)}`, email: `${id}@x.test`, avatarColor: "#334155", title: null,
    roleKey: superAdmin ? "admin" : "member", roleName: "r", roles: [], departmentId: null, departmentName: null,
    permissions, dataScopes: { ...ALL_DATA_SCOPES, pms: superAdmin ? "ALL" : scope }, superAdmin, railPins: [], railOrder: [],
  } as CurrentUser;
}
const superAdmin = (id: string) => actorOf(id, ["admin"], "ALL");
const plainMember = (id: string) => actorOf(id, ["orca:view", "pms:view"]);
/** 非超管但持有 orca:admin（例如私有项目 B 的项目管理员） */
const orcaAdminOnly = (id: string) => actorOf(id, ["orca:admin", "orca:view", "orca:dispatch", "pms:view", "pms:manage"]);

async function expectPluginError(promise: Promise<unknown>, status: number, code: string) {
  try {
    await promise;
    assert.fail(`expected ${status} ${code}`);
  } catch (err) {
    assert.ok(err instanceof OrcaPluginError, `expected OrcaPluginError(${code}), got ${String(err)}`);
    assert.equal(err.code, code, err.message);
    assert.equal(err.status, status);
  }
}

/** 两台受管主机（Windows MimoDesktop + MacBook）+ 跨机逻辑项目 OA（内网 Gitea + GitHub 双远端）。 */
async function bootTwoHosts(patch?: (payloads: ReturnType<typeof buildV3Payloads>) => void) {
  const win = await createNode(uniq("win"));
  const mac = await createNode(uniq("mac"));
  const payloads = buildV3Payloads();
  patch?.(payloads);
  await ingestBridgeSyncV3(db, win.node, payloads.windows as never, new Date());
  await ingestBridgeSyncV3(db, mac.node, payloads.mac as never, new Date());
  const setups = await db.orcaHostSetup.findMany({ where: { displayName: "OA", legacyRepoId: { not: null } }, include: { instance: true } });
  const winSetup = setups.find((s) => s.instance.name === "MimoDesktop")!;
  const macSetup = setups.find((s) => s.instance.name !== "MimoDesktop")!;
  assert.ok(winSetup && macSetup, "需要两台主机上的 OA 检出");
  const bot = await db.orcaBot.findFirstOrThrow({ where: { instanceId: winSetup.instanceId, name: "Mimo" } });

  const owner = await createUser("owner");
    // v5 适配：测试夹具统一归属主测试用户（对应旧模型「管理员全量可见」）
    await db.orcaBridgeNode.updateMany({ data: { createdById: owner.id } });
    await db.orcaBot.updateMany({ data: { ownerUserId: owner.id } });
  return { win, mac, payloads, winSetup, macSetup, bot, owner, admin: superAdmin(owner.id) };
}
type TwoHosts = Awaited<ReturnType<typeof bootTwoHosts>>;

async function createBoundProject(ctx: TwoHosts, opts: { ownerId: string; code?: string; name?: string; defaultSetup?: TwoHosts["winSetup"]; memberIds?: string[] }) {
  const defaultSetup = opts.defaultSetup ?? ctx.winSetup;
  const project = await db.project.create({ data: { code: (opts.code ?? uniq("P")).slice(0, 20).toUpperCase(), name: opts.name ?? uniq("project"), ownerId: opts.ownerId } });
  for (const userId of opts.memberIds ?? []) await db.projectMember.create({ data: { projectId: project.id, userId, role: "member" } });
  await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: defaultSetup.legacyRepoId!, isPrimary: true, orcaProjectRefId: defaultSetup.projectId, defaultHostSetupId: defaultSetup.id, hostPolicy: "AUTO" } });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: ctx.bot.id, isPrimary: true } });
  return project;
}

async function createRun(ctx: TwoHosts, project: { id: string }, opts: { reporterId: string; title?: string; data?: Record<string, unknown>; execSetup?: TwoHosts["winSetup"]; defaultSetup?: TwoHosts["winSetup"] }) {
  const execSetup = opts.execSetup ?? ctx.winSetup;
  const defaultSetup = opts.defaultSetup ?? ctx.winSetup;
  const no = (await db.task.count({ where: { projectId: project.id } })) + 1;
  const task = await db.task.create({ data: { projectId: project.id, no, title: opts.title ?? "wave4 task", reporterId: opts.reporterId } });
  const run = await db.taskOrcaRun.create({
    data: {
      taskId: task.id, projectId: project.id, targetRepoId: defaultSetup.legacyRepoId!, assignedBotId: ctx.bot.id,
      targetInstanceId: execSetup.instanceId, targetHostSetupId: execSetup.id, orcaProjectRefId: execSetup.projectId,
      baseBranch: "main", workBranch: "oa-wave4", status: "AWAITING_APPROVAL", workMode: "WORKER_DIRECT", currentPlanVersion: 1,
      ...(opts.data ?? {}),
    } as never,
  });
  return { task, run };
}

function postJson(url: string, body: unknown) {
  return new NextRequest(url, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
}

beforeEach(resetOrca);

// ════════════════════════════ 一、MacBook 红队 QA ════════════════════════════

describe("QA-Major 1 · 跨项目会话过滤越权：先审计再 403，绝不静默回退", () => {
  it("非 orca:admin 传无权 projectId / scope=private → denied 审计 + 403；有权项目只返回该项目会话", async () => {
    const ctx = await bootTwoHosts();
    const memberUser = await createUser("member");
    const member = plainMember(memberUser.id);
    const projectA = await createBoundProject(ctx, { ownerId: ctx.owner.id, code: "PRJA", name: "机密项目A" });
    const projectB = await createBoundProject(ctx, { ownerId: memberUser.id, code: "PRJB", name: "成员项目B" });
    const [sA, sB] = await db.orcaSession.findMany({ where: { sessionKind: "workspace_agent" }, orderBy: { id: "asc" }, take: 2 });
    await db.orcaSession.update({ where: { id: sA.id }, data: { sharedProjectId: projectA.id, sharedAt: new Date() } });
    await db.orcaSession.update({ where: { id: sB.id }, data: { sharedProjectId: projectB.id, sharedAt: new Date() } });

    const deniedCount = () => db.auditLog.count({ where: { action: "denied", entityType: "orca_session", userId: memberUser.id } });
    assert.equal(await deniedCount(), 0);

    await expectPluginError(listV3Sessions(db, member, { projectId: projectA.id }), 403, "forbidden");
    assert.equal(await deniedCount(), 1, "无权 projectId 必须写入 denied 审计");
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "denied", entityType: "orca_session", userId: memberUser.id } });
    assert.ok(audit.detail?.includes(projectA.id));

    // v5：scope=private 只是过滤维度（可见性由所有权 ∪ 成员规则结构化强制），不再单独 403；
    // 纯成员零资产 → 空集，且无需审计
    const privList = await listV3Sessions(db, member, { scope: "private" });
    assert.equal(privList.items.length, 0, "零资产成员 scope=private 为空而非 403");
    assert.equal(await deniedCount(), 1, "scope=private 不再产生审计");

    await expectPluginError(listV3Sessions(db, member, { projectId: "no-such-project" }), 403, "forbidden");
    assert.equal(await deniedCount(), 2);

    const ok = await listV3Sessions(db, member, { projectId: projectB.id });
    assert.equal(ok.items.length, 1);
    assert.equal(ok.items[0].id, sB.id);
    const all = await listV3Sessions(db, member, {});
    assert.deepEqual(all.items.map((s) => s.id), [sB.id], "成员默认只看到自己有权项目共享的会话");

    // HTTP 路由同样 403，不会回退成 200
    const { GET } = await import("@/app/api/orca/sessions/route");
    currentUser = member;
    const res = await GET(new NextRequest(`http://x/api/orca/sessions?projectId=${projectA.id}`));
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, "forbidden");
    const priv = await GET(new NextRequest("http://x/api/orca/sessions?scope=private"));
    assert.equal(priv.status, 200, "v5：scope=private 对登录用户合法，仅按可见性过滤");

    // 管理员不受影响
    const adminList = await listV3Sessions(db, ctx.admin, { projectId: projectA.id });
    assert.deepEqual(adminList.items.map((s) => s.id), [sA.id]);
  });
});

describe("QA-Major 2 · 普通成员侧不泄露内网 Git URL / IP", () => {
  it("纯函数：内网 URL / IP 被遮蔽，公网地址与站内路由不受影响", () => {
    assert.equal(redactInternalHosts("see http://192.168.124.220:3000/mimox/OA ok"), "see [内网地址] ok");
    assert.equal(redactInternalHosts("ssh 10.0.0.5:22 / nas.local:8080"), "ssh 内网地址 / 内网地址");
    const untouched = "https://github.com/mimoxh/OA v1.2.3 2026-12-10 /pms/tasks/abc 172.40.1.1 foo.example.com";
    assert.equal(redactInternalHosts(untouched), untouched);
    assert.equal(memberRemoteKeyLabel("git:192.168.124.220/mimox/oa"), "内网 Git · oa");
    assert.equal(memberRemoteKeyLabel("github:mimoxh/oa"), "GitHub mimoxh/oa");
    assert.ok(isInternalHost("192.168.124.220") && isInternalHost("gitea.local") && isInternalHost("172.16.0.9") && !isInternalHost("github.com"));
    assert.deepEqual(stripInternalHostsDeep({ webUrl: "http://192.168.124.220:3000/mimox/OA", prUrl: "https://github.com/a/b/pull/1", n: 1 }), { webUrl: null, prUrl: "https://github.com/a/b/pull/1", n: 1 });
  });

  it("任务详情 / 项目概览 / OrcaMemberHub DTO：成员零内网地址，管理员保留", async () => {
    const ctx = await bootTwoHosts();
    const memberUser = await createUser("member");
    const member = plainMember(memberUser.id);
    const project = await createBoundProject(ctx, { ownerId: memberUser.id, code: "PRJM", name: "成员项目" });
    const internalPr = "http://192.168.124.220:3000/mimox/OA/pulls/7";
    const { task, run } = await createRun(ctx, project, {
      reporterId: memberUser.id,
      data: { prUrl: internalPr, prNumber: 7, prState: "OPEN", planMarkdown: `参考 ${internalPr} 与 https://github.com/mimoxh/OA/pull/3`, statusText: "已推送到 192.168.124.220:3000" },
    });
    await db.taskOrcaEvent.create({ data: { runId: run.id, kind: "status_note", title: "推送到 http://192.168.124.220:3000/mimox/OA", bodyMarkdown: "gitea.local:3000 已更新", payloadJson: JSON.stringify({ url: internalPr }) } });

    const memberDto = await getTaskOrcaRun(db, member, task.id);
    assert.ok(memberDto);
    const memberJson = JSON.stringify(memberDto);
    assert.doesNotMatch(memberJson, INTERNAL_RE, "成员任务详情 DTO 不得含内网 host / IP");
    assert.equal(memberDto.targetRepo.webUrl, "https://github.com/mimoxh/OA", "有公网远端时给公网地址");
    assert.equal(memberDto.prUrl, null, "内网 PR 链接不下发给成员");
    assert.ok(memberDto.planMarkdown?.includes("https://github.com/mimoxh/OA/pull/3"), "公网链接保留");

    const adminDto = await getTaskOrcaRun(db, ctx.admin, task.id);
    assert.equal(adminDto?.targetRepo.webUrl, "http://192.168.124.220:3000/mimox/OA");
    assert.equal(adminDto?.prUrl, internalPr);

    // GET /api/orca/tasks/[taskId] 整个响应（run + options）
    const { GET } = await import("@/app/api/orca/tasks/[taskId]/route");
    currentUser = member;
    const res = await GET(new NextRequest(`http://x/api/orca/tasks/${task.id}`), { params: Promise.resolve({ taskId: task.id }) });
    assert.equal(res.status, 200);
    assert.doesNotMatch(await res.text(), INTERNAL_RE);

    // OrcaMemberHub 数据源
    const cards = await listAccessibleBoundProjects(db, member);
    assert.equal(cards.length, 1);
    assert.doesNotMatch(JSON.stringify(cards), INTERNAL_RE);
    const summary = cards[0].logical?.[0]?.remoteSummary ?? "";
    assert.ok(summary.includes("GitHub mimoxh/oa"), summary);
    assert.ok(summary.includes("内网 Git"), summary);
    assert.ok(["GitHub", "内网 Git"].includes(cards[0].repos[0].hostLabel ?? ""), "仓库主机只显示平台标识");
    const adminCards = await listAccessibleBoundProjects(db, ctx.admin);
    assert.match(JSON.stringify(adminCards), /192\.168\.124\.220/, "管理员仍可见完整远端");

    // 项目概览（代码与 Orca）
    const memberSummary = await getProjectOrcaSummary(db, member, project.id);
    assert.equal(memberSummary.showTab, true);
    assert.doesNotMatch(JSON.stringify(memberSummary), INTERNAL_RE);

    // 组件不再直接渲染原始 remoteKeysJson
    assert.equal(src("src/components/orca/orca-member-hub.tsx").includes("remoteKeysJson"), false);
  });
});

describe("QA-Major 3 · worktrees[].agents 协议字段与会话深链", () => {
  it("readWorktreeAgent 同时兼容 Bridge v3 字段与旧字段", () => {
    assert.deepEqual(readWorktreeAgent({ orcaSessionId: "s1", agentType: "codex", state: "working", toolName: "shell", lastAssistantMessage: "hi", taskTitle: "t" }), { agent: "codex", state: "working", tool: "shell", lastSaid: "hi", orcaSessionId: "s1" });
    assert.deepEqual(readWorktreeAgent({ agent: "claude", state: "running", tool: "edit", lastSaid: "old" }), { agent: "claude", state: "running", tool: "edit", lastSaid: "old", orcaSessionId: null });
    assert.equal(readWorktreeAgent(null), null);
  });

  it("总览与项目详情读出 agent / tool / lastSaid，并回填真实 OA sessionId；无匹配会话时为 null", async () => {
    const ctx = await bootTwoHosts((p) => {
      p.windows.worktrees[1].agents = [
        { orcaSessionId: "sess-w-work-000", agentType: "codex", state: "working", taskTitle: "合成任务", toolName: "shell", lastAssistantMessage: "合成：正在跑测试" },
        { orcaSessionId: "ghost-session-without-row", agentType: "claude", state: "working", taskTitle: null, toolName: "edit", lastAssistantMessage: "合成：无会话行" },
      ] as never;
    });
    const sessionRow = await db.orcaSession.findFirstOrThrow({ where: { orcaSessionId: "sess-w-work-000", instanceId: ctx.winSetup.instanceId } });

    const overview = await loadOrcaOverview(db, ctx.admin);
    const agents = overview.activeAgents as { agent: string | null; tool: string | null; lastSaid: string | null; sessionId: string | null; orcaSessionId: string | null }[];
    const real = agents.find((a) => a.orcaSessionId === "sess-w-work-000");
    assert.ok(real, "应出现在 activeAgents");
    assert.equal(real.agent, "codex");
    assert.equal(real.tool, "shell");
    assert.equal(real.lastSaid, "合成：正在跑测试");
    assert.equal(real.sessionId, sessionRow.id);
    const ghost = agents.find((a) => a.orcaSessionId === "ghost-session-without-row");
    assert.equal(ghost?.agent, "claude");
    assert.equal(ghost?.sessionId, null);

    const detail = await getLogicalProject(db, ctx.admin, ctx.winSetup.projectId!);
    const wt = detail.setups.flatMap((s) => s.worktrees).find((w) => w.workspaceKey === "oa-main")!;
    assert.deepEqual(wt.agents.map((a) => [a.agent, a.tool, a.lastSaid, a.sessionId]), [
      ["codex", "shell", "合成：正在跑测试", sessionRow.id],
      ["claude", "edit", "合成：无会话行", null],
    ]);

    // 该 sessionId 能被 /api/orca/sessions/[id] 正常打开（原始 orcaSessionId 则 404）
    const { GET } = await import("@/app/api/orca/sessions/[id]/route");
    currentUser = ctx.admin;
    const ok = await GET(new NextRequest(`http://x/api/orca/sessions/${sessionRow.id}`), { params: Promise.resolve({ id: sessionRow.id }) });
    assert.equal(ok.status, 200);
    const raw = await GET(new NextRequest("http://x/api/orca/sessions/sess-w-work-000"), { params: Promise.resolve({ id: "sess-w-work-000" }) });
    assert.equal(raw.status, 404);

    // 前端只在有真实 sessionId 时渲染链接
    const detailSrc = src("src/components/orca/workbench/project-detail.tsx");
    assert.equal(detailSrc.includes("a.sessionId ?? a.orcaSessionId"), false);
    assert.ok(detailSrc.includes("{a.sessionId && ("));
  });
});

describe("QA-Major 4 · QA NEEDS_REVIEW 人工复核面板闭环", () => {
  function ctxFor(overrides: Partial<TaskOrcaRunDTO>): CockpitCtx {
    const runData = { status: "QA_REVIEWING", qaVerdict: "NEEDS_REVIEW", qaSummary: "合成：QA 没有输出结论", testSummary: "合成：12 passed", workBranch: "oa-wave4", baseBranch: "main", canApproveOrMerge: true, ...overrides } as unknown as TaskOrcaRunDTO;
    return { taskId: "task-1", runData, pending: false, execAction: (async () => ({ ok: true, data: undefined })) as never, reloadRun: async () => {} } as unknown as CockpitCtx;
  }

  it("状态元数据补齐 NEEDS_REVIEW（琥珀色），面板按权限渲染输入框与放行 / 打回按钮", () => {
    assert.deepEqual(ORCA_QA_VERDICT_META.NEEDS_REVIEW, { label: "QA 待人工复核", color: "yellow" });
    assert.equal(isAwaitingQaHumanReview({ status: "QA_REVIEWING", qaVerdict: "NEEDS_REVIEW" }), true);
    assert.equal(isAwaitingQaHumanReview({ status: "PR_READY", qaVerdict: "PASS" }), false);

    const html = renderToStaticMarkup(createElement(QaReviewPanel, { ctx: ctxFor({}) }));
    for (const marker of ["data-orca-qa-review", "data-orca-qa-review-note", "data-orca-qa-review-pass", "data-orca-qa-review-block", "人工放行并继续建 PR（PASS）", "打回重修（BLOCK）", "合成：QA 没有输出结论"]) {
      assert.ok(html.includes(marker), marker);
    }
    const locked = renderToStaticMarkup(createElement(QaReviewPanel, { ctx: ctxFor({ canApproveOrMerge: false }) }));
    assert.ok(locked.includes("data-orca-qa-review-locked"));
    assert.equal(locked.includes("data-orca-qa-review-pass"), false, "无权用户不出现操作按钮");
    assert.equal(renderToStaticMarkup(createElement(QaReviewPanel, { ctx: ctxFor({ qaVerdict: "PASS", status: "PR_READY" }) })), "");

    // 驾驶舱已装配面板，并走 /api/orca/tasks/[taskId]/qa-review
    assert.ok(src("src/components/orca/task-orca-cockpit.tsx").includes("<QaReviewPanel ctx={ctx} />"));
    assert.ok(src("src/components/orca/cockpit/qa-review-panel.tsx").includes("/qa-review"));
  });

  it("路由闭环：BLOCK 打回重修、PASS 续跑建 PR；无权成员 403；畸形 JSON 400", async () => {
    const ctx = await bootTwoHosts();
    const project = await createBoundProject(ctx, { ownerId: ctx.owner.id });
    const outsider = await createUser("outsider");
    await db.projectMember.create({ data: { projectId: project.id, userId: outsider.id, role: "member" } });
    const reviewing = { status: "QA_REVIEWING", qaVerdict: "NEEDS_REVIEW", qaSummary: "无结论", remoteWorktreeRef: "wt-qa", checkpointJson: JSON.stringify({ workBranch: "oa-wave4", remoteWorktreeRef: "wt-qa" }) };
    const blockCase = await createRun(ctx, project, { reporterId: ctx.owner.id, data: reviewing });
    const passCase = await createRun(ctx, project, { reporterId: ctx.owner.id, data: reviewing });
    const { POST } = await import("@/app/api/orca/tasks/[taskId]/qa-review/route");
    const call = (taskId: string, body: unknown) => POST(postJson(`http://x/api/orca/tasks/${taskId}/qa-review`, body), { params: Promise.resolve({ taskId }) });

    currentUser = plainMember(outsider.id);
    assert.equal((await call(blockCase.task.id, { decision: "PASS" })).status, 403);

    currentUser = ctx.admin;
    const bad = await call(blockCase.task.id, "{not json");
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).code, "invalid_json");

    const block = await call(blockCase.task.id, { decision: "BLOCK", note: "合成：缺少回归测试" });
    assert.equal(block.status, 200);
    assert.equal((await block.json()).status, "CHANGES_REQUESTED");
    const blocked = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: blockCase.run.id } });
    assert.equal(blocked.status, "CHANGES_REQUESTED");
    assert.equal(blocked.qaVerdict, null);
    assert.ok(await db.orcaCommand.findFirst({ where: { taskId: blockCase.task.id, commandType: "task.changes_requested" } }));

    const pass = await call(passCase.task.id, { decision: "PASS", note: "合成：人工确认通过" });
    assert.equal(pass.status, 200);
    const passed = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: passCase.run.id } });
    assert.equal(passed.status, "QUEUED");
    assert.equal(passed.qaVerdict, "PASS");
    const resume = await db.orcaCommand.findFirstOrThrow({ where: { taskId: passCase.task.id, commandType: "task.develop_approved" } });
    assert.equal(resume.phase, "FINALIZE");
    assert.equal((JSON.parse(resume.payloadJson) as { resumeFinalize?: boolean }).resumeFinalize, true);
  });
});

describe("QA-Major 5 · 移动端 390px /orca?tab=projects 零横向溢出", () => {
  it("分类 SegmentedControl 自身横向滚动；标题块级截断，右侧标签不被挤压", () => {
    const view = src("src/components/orca/workbench/projects-view.tsx");
    assert.match(view, /<div className="max-w-full overflow-x-auto" data-orca-project-categories>\s*<SegmentedControl/);
    assert.match(view, /className="block min-w-0 flex-1 truncate[^"]*"[^>]*data-orca-project-title/);
    assert.match(view, /className="shrink-0[^"]*"[^>]*data-orca-project-category/);
    assert.ok(view.includes('className="flex min-w-0 flex-1 basis-[180px] items-center gap-2"'));
    assert.equal(/<span className="max-w-full truncate text-\[13\.5px\]/.test(view), false, "行内 span 的 truncate 不生效，不得保留");
  });
});

describe("QA-Major 6 · 非超管 orca:admin 不得看到无权的私有 OA 项目元数据", () => {
  it("总览 / 逻辑项目 / Bot 挂载 / Worker 关联任务：无权项目只给脱敏占位；超管仍全量", async () => {
    const ctx = await bootTwoHosts();
    const bUser = await createUser("pm-b");
    const pmB = orcaAdminOnly(bUser.id);
    const projectA = await createBoundProject(ctx, { ownerId: ctx.owner.id, code: "PRJA", name: "机密项目A" });
    const projectB = await createBoundProject(ctx, { ownerId: bUser.id, code: "PRJB", name: "乙方项目B" });
    const secret = await createRun(ctx, projectA, { reporterId: ctx.owner.id, title: "SECRET_A_TASK_TITLE", data: { status: "AWAITING_APPROVAL", remoteDispatchId: "dispatch-1" } });
    const visible = await createRun(ctx, projectB, { reporterId: bUser.id, title: "VISIBLE_B_TASK_TITLE", data: { status: "PR_READY" } });
    const sharedA = await db.orcaSession.findFirstOrThrow({ where: { sessionKind: "workspace_agent" } });
    await db.orcaSession.update({ where: { id: sharedA.id }, data: { sharedProjectId: projectA.id } });

    // v5 适配：可见性不再是 orca:admin 而是所有权 —— 把两台主机转让给 pmB，
    // 测试主体变为「资产所有者但 OA 项目范围受限」，原受限占位断言全部保持有效
    await db.orcaBridgeNode.updateMany({ data: { createdById: bUser.id } });
    await db.orcaBot.updateMany({ data: { ownerUserId: bUser.id } });

    const access = await resolveV3Access(db, pmB);
    assert.equal(access.hasAdminPerm, true);
    assert.deepEqual([...(access.oaVisibleProjectIds ?? [])], [projectB.id]);
    assert.equal((await resolveV3Access(db, ctx.admin)).oaVisibleProjectIds, null, "超管 OA 范围不限");
    // 注：v5 下 ctx.admin（超管）不再拥有资产所有权（已转让给 pmB），其 Orca 可见性反而为零

    const leaks = ["SECRET_A_TASK_TITLE", "机密项目A", "PRJA", projectA.id, secret.task.id];
    const assertNoLeak = (label: string, value: unknown) => {
      const json = JSON.stringify(value);
      for (const leak of leaks) assert.equal(json.includes(leak), false, `${label} 泄露 ${leak}`);
    };

    const overview = await loadOrcaOverview(db, pmB);
    assertNoLeak("overview", overview);
    assert.ok(overview.attention.some((a) => a.source === "oa_task" && a.title === "VISIBLE_B_TASK_TITLE"), "有权项目的待拍板任务仍可见");
    assert.ok(overview.attention.some((a) => a.source === "bot_item"), "Orca 自身资产（Bot 工作项）不受影响");

    const projects = await listLogicalProjects(db, pmB);
    assertNoLeak("projects", projects);
    const oa = projects.find((p) => p.id === ctx.winSetup.projectId)!;
    assert.equal(oa.boundProjects.length, 2);
    const restricted = oa.boundProjects.filter((b) => b.restricted);
    assert.equal(restricted.length, 1);
    assert.equal(restricted[0].name, RESTRICTED_OA_PROJECT.name);
    assert.equal(restricted[0].name, "受限私有项目");
    assert.equal(restricted[0].code, null);
    assert.ok(oa.boundProjects.some((b) => !b.restricted && b.projectId === projectB.id && b.code === "PRJB"));

    const detail = await getLogicalProject(db, pmB, oa.id);
    assertNoLeak("project detail", detail);
    assert.equal(detail.boundProjects.filter((b) => b.restricted).length, 1);

    const bots = await listV3Bots(db, pmB);
    assertNoLeak("bots", bots);
    const mimo = bots.find((b) => b.id === ctx.bot.id)!;
    assert.equal(mimo.mountedProjects.filter((m) => m.restricted).length, 1);
    assert.ok(mimo.mountedProjects.some((m) => !m.restricted && m.projectId === projectB.id));

    assertNoLeak("sessions", await listV3Sessions(db, pmB, {}));

    // 超级管理员仍然全量可见
    const full = JSON.stringify([await loadOrcaOverview(db, ctx.admin), await listLogicalProjects(db, ctx.admin), await listV3Bots(db, ctx.admin)]);
    for (const leak of ["SECRET_A_TASK_TITLE", "机密项目A", "PRJA"]) assert.ok(full.includes(leak), `超管应可见 ${leak}`);
    assert.ok(visible.task.id);

    // HTTP 路由
    const { GET: getOverview } = await import("@/app/api/orca/overview/route");
    const { GET: getProjects } = await import("@/app/api/orca/projects/route");
    currentUser = pmB;
    for (const res of [await getOverview(), await getProjects()]) {
      assert.equal(res.status, 200);
      const text = await res.text();
      for (const leak of leaks) assert.equal(text.includes(leak), false, leak);
    }
  });
});

describe("QA-Minor 1 ~ 6", () => {
  it("m1 ~ m4：前端兼容解析、模型显示名 / 配额重置时间、重复输入框、重试按钮权限", () => {
    const handoffDialog = src("src/components/orca/chat/handoff-dialog.tsx");
    assert.match(handoffDialog, /Array\.isArray\(d\) \? d : Array\.isArray\(d\?\.bots\) \? d\.bots : \[\]/, "m1：兼容 { bots: [...] } 包装");

    const usageView = src("src/lib/orca/v3/usage-view.ts");
    for (const key of ["sessionResetsAt", "weeklyResetsAt"]) assert.ok(usageView.includes(key), `m2：${key}`);

    const count = (text: string, needle: string) => text.split(needle).length - 1;
    assert.equal(count(src("src/components/orca/cockpit/dispatch-form.tsx"), "补充验收要求"), 0, "m3：派单表单不再重复渲染");
    assert.equal(count(src("src/components/orca/task-orca-assign-bar.tsx"), "补充验收要求（可选）"), 1, "m3：只保留配置条里的一个");

    const header = src("src/components/orca/cockpit/cockpit-header.tsx");
    assert.ok(header.includes('["FAILED", "CANCELED", "DRAFT"].includes(runData.status) && runData.canApproveOrMerge && ('), "m4：一键重试仅 canApproveOrMerge");
    assert.equal(header.includes("runData.canApproveOrMerge || runData.canDispatch"), false);
  });

  it("m5：写路由先插件开关与 RBAC，再安全解析 JSON（越权 403、畸形 400 invalid_json、绝不 500）", async () => {
    const ctx = await bootTwoHosts();
    const memberUser = await createUser("member");
    const project = await createBoundProject(ctx, { ownerId: ctx.owner.id, memberIds: [memberUser.id] });
    const { task } = await createRun(ctx, project, { reporterId: ctx.owner.id });
    const session = await db.orcaSession.findFirstOrThrow();
    const worker = await db.orcaWorker.findFirstOrThrow();
    const p = <T extends Record<string, string>>(params: T) => ({ params: Promise.resolve(params) });
    const BAD = '{"oops": ';
    type Handler = (req: NextRequest, ctx: never) => Promise<Response>;
    const adminRoutes: [string, Handler, unknown][] = [
      ["bots/items/reply", (await import("@/app/api/orca/bots/items/reply/route")).POST as unknown as Handler, undefined],
      ["bots/[id]/topics", (await import("@/app/api/orca/bots/[id]/topics/route")).POST as unknown as Handler, p({ id: ctx.bot.id })],
      ["projects/logical/[id]/bind", (await import("@/app/api/orca/projects/logical/[id]/bind/route")).POST as unknown as Handler, p({ id: ctx.winSetup.projectId! })],
      ["sessions/[id]/reply", (await import("@/app/api/orca/sessions/[id]/reply/route")).POST as unknown as Handler, p({ id: session.id })],
    ];
    void worker;
    const taskRoutes: [string, Handler][] = [
      ["tasks/plan", (await import("@/app/api/orca/tasks/[taskId]/plan/route")).POST as unknown as Handler],
      ["tasks/pr", (await import("@/app/api/orca/tasks/[taskId]/pr/route")).POST as unknown as Handler],
      ["tasks/dispatch", (await import("@/app/api/orca/tasks/[taskId]/dispatch/route")).POST as unknown as Handler],
      ["tasks/consult", (await import("@/app/api/orca/tasks/[taskId]/consult/route")).POST as unknown as Handler],
      ["tasks/qa-review", (await import("@/app/api/orca/tasks/[taskId]/qa-review/route")).POST as unknown as Handler],
      ["tasks/item-reply", (await import("@/app/api/orca/tasks/[taskId]/item-reply/route")).POST as unknown as Handler],
      ["tasks/recover", (await import("@/app/api/orca/tasks/[taskId]/recover/route")).POST as unknown as Handler],
      ["tasks/bind-item", (await import("@/app/api/orca/tasks/[taskId]/bind-item/route")).POST as unknown as Handler],
    ];
    const sessionRoutes: [string, Handler][] = [
      ["sessions/export-doc", (await import("@/app/api/orca/sessions/[id]/export-doc/route")).POST as unknown as Handler],
      ["sessions/create-task", (await import("@/app/api/orca/sessions/[id]/create-task/route")).POST as unknown as Handler],
    ];
    const taskParams = p({ taskId: task.id }) as never;

    // 1) v5 严格所有权：这四条写路由的前置守卫改为「插件 + 登录态」，资产所有权在服务层逐一强制。
    //    畸形 JSON 对任何登录用户一律 400 invalid_json（无信息泄露、绝不 500）；
    //    越权语义由「有效请求体 + 他人资产 → 404 not_found + denied 审计」保证（紧随其后的断言）。
    currentUser = plainMember(memberUser.id);
    for (const [name, handler, params] of adminRoutes) {
      const res = await handler(postJson(`http://x/api/orca/${name}`, BAD), params as never);
      assert.equal(res.status, 400, `${name} 畸形 JSON 应 400 invalid_json（所有权在服务层判定），实际 ${res.status}`);
    }
    const deniedBefore = await db.auditLog.count({ where: { action: "denied", userId: memberUser.id } });
    const foreignAttempts: [string, Handler, unknown, Record<string, unknown>][] = [
      ["bots/items/reply", adminRoutes[0][1], undefined, { botId: ctx.bot.id, itemNumber: 1, comment: "x" }],
      ["bots/[id]/topics", adminRoutes[1][1], adminRoutes[1][2], { text: "越权话题" }],
      ["projects/logical/[id]/bind", adminRoutes[2][1], adminRoutes[2][2], { mode: "bind", oaProjectId: project.id, defaultHostSetupId: ctx.winSetup.id, workMode: "WORKER_DIRECT" }],
      ["sessions/[id]/reply", adminRoutes[3][1], adminRoutes[3][2], { message: "越权回复" }],
    ];
    for (const [name, handler, params, validBody] of foreignAttempts) {
      const res = await handler(postJson(`http://x/api/orca/${name}`, validBody), params as never);
      assert.equal(res.status, 404, `${name} 成员对他人资产应 404，实际 ${res.status}`);
    }
    assert.ok(await db.auditLog.count({ where: { action: "denied", userId: memberUser.id } }) > deniedBefore, "越权写必须留下 denied 审计");

    // 2) 有权管理员：畸形 JSON 一律 400 invalid_json，绝不 500
    currentUser = ctx.admin;
    for (const [name, handler, params] of adminRoutes) {
      const res = await handler(postJson(`http://x/api/orca/${name}`, BAD), params as never);
      assert.equal(res.status, 400, `${name} 畸形 JSON 应 400，实际 ${res.status}`);
      assert.equal((await res.json()).code, "invalid_json", name);
    }
    for (const [name, handler] of taskRoutes) {
      const res = await handler(postJson(`http://x/api/orca/${name}`, BAD), taskParams);
      assert.equal(res.status, 400, `${name} 畸形 JSON 应 400，实际 ${res.status}`);
      assert.equal((await res.json()).code, "invalid_json", name);
    }
    for (const [name, handler] of sessionRoutes) {
      const res = await handler(postJson(`http://x/api/orca/${name}`, BAD), p({ id: session.id }) as never);
      assert.equal(res.status, 400, `${name} 畸形 JSON 应 400，实际 ${res.status}`);
      assert.equal((await res.json()).code, "invalid_json", name);
    }
    // 数组 / 标量请求体同样 400，而不是在业务层炸成 500
    const arr = await taskRoutes[0][1](postJson("http://x/api/orca/tasks/plan", "[1,2]"), taskParams);
    assert.equal(arr.status, 400);

    // 3) 插件停用：即使请求体畸形也先返回 403 plugin_disabled
    await db.appSetting.update({ where: { key: "orca" }, data: { enabled: false } });
    for (const [name, handler, params] of [...adminRoutes, ...taskRoutes.map(([n, h]) => [n, h, taskParams] as [string, Handler, unknown])]) {
      const res = await handler(postJson(`http://x/api/orca/${name}`, BAD), params as never);
      assert.equal(res.status, 403, `${name} 插件停用应 403`);
      assert.equal((await res.json()).code, "plugin_disabled", name);
    }
    await db.appSetting.update({ where: { key: "orca" }, data: { enabled: true } });

    // 4) Server Action 入口补齐插件开关与任务可见性校验
    const actions = src("src/app/(app)/orca/actions.ts");
    for (const fn of ["replyTaskBotItemAction", "recoverOrcaRunAction"]) {
      const body = actions.slice(actions.indexOf(`export async function ${fn}`), actions.indexOf(`export async function ${fn}`) + 500);
      assert.ok(body.includes("await assertOrcaPluginEnabled(db);"), `${fn} 需先校验插件开关`);
      assert.ok(body.includes("await assertOrcaTaskAccess(db, user, taskId"), `${fn} 需校验任务可见性`);
    }
  });

  it("m6：item-reply / recover / bind-item 与拍板守卫统一校验 isPmsAppEnabled 与 canViewTask", async () => {
    const ctx = await bootTwoHosts();
    const project = await createBoundProject(ctx, { ownerId: ctx.owner.id });
    const { task } = await createRun(ctx, project, { reporterId: ctx.owner.id, data: { status: "FAILED", workMode: "BOT_LED", botItemUid: "item-needs-you" } });
    const stranger = await createUser("stranger");
    const routes = {
      "item-reply": (await import("@/app/api/orca/tasks/[taskId]/item-reply/route")).POST,
      recover: (await import("@/app/api/orca/tasks/[taskId]/recover/route")).POST,
      "bind-item": (await import("@/app/api/orca/tasks/[taskId]/bind-item/route")).POST,
    };
    const bodies: Record<string, unknown> = { "item-reply": { answer: "ok", version: 0 }, recover: { action: "retry_step" }, "bind-item": { itemUid: "item-needs-you" } };
    const call = (name: keyof typeof routes) => routes[name](postJson(`http://x/api/orca/tasks/${task.id}/${name}`, bodies[name]), { params: Promise.resolve({ taskId: task.id }) });

    // 对任务不可见的用户（非项目成员）：一律 404，不泄露任务是否存在
    currentUser = actorOf(stranger.id, ["orca:view", "orca:dispatch", "pms:view"]);
    for (const name of Object.keys(routes) as (keyof typeof routes)[]) {
      const res = await call(name);
      assert.equal(res.status, 404, `${name} 不可见任务应 404，实际 ${res.status}`);
    }

    // PMS 应用停用：超管 / 创建人也不得操作
    await db.appSetting.update({ where: { key: "pms" }, data: { enabled: false } });
    currentUser = ctx.admin;
    for (const name of Object.keys(routes) as (keyof typeof routes)[]) {
      const res = await call(name);
      assert.equal(res.status, 403, `${name} PMS 停用应 403，实际 ${res.status}`);
    }
    assert.equal(await canApproveOrMergeOrcaTask(db, ctx.admin, { id: task.id, projectId: project.id, reporterId: ctx.owner.id }), false, "PMS 停用时拍板守卫为 false");
    await db.appSetting.update({ where: { key: "pms" }, data: { enabled: true } });
    assert.equal(await canApproveOrMergeOrcaTask(db, ctx.admin, { id: task.id, projectId: project.id, reporterId: ctx.owner.id }), true);
    // 任务创建人如果已看不到该任务（被移出私有项目），同样不能拍板
    const exReporter = await createUser("ex-reporter");
    const orphan = await db.task.create({ data: { projectId: project.id, no: 99, title: "orphan", reporterId: exReporter.id } });
    assert.equal(await canApproveOrMergeOrcaTask(db, plainMember(exReporter.id), { id: orphan.id, projectId: project.id, reporterId: exReporter.id }), false);
  });
});

// ════════════════════════════ 二、Windows Droid 二轮复审 ════════════════════════════

function materializeBotHomes(botsRoot: string, withBotJson = true) {
  for (const home of realBotHomeLayout()) {
    const dir = path.join(botsRoot, home.slug);
    fs.mkdirSync(dir, { recursive: true });
    if (withBotJson) fs.writeFileSync(path.join(dir, "bot.json"), JSON.stringify(home.botJson));
    for (const f of home.files) fs.writeFileSync(path.join(dir, f), "x");
    for (const d of home.dirs) fs.mkdirSync(path.join(dir, d), { recursive: true });
  }
}

/** 假 `orca` CLI：返回 Windows 真机的真实形状。 */
function realShapeCli(opts: { installationId?: string; botsRoot: string; fail?: string[]; failModelsFor?: string[]; psWithoutBotHome?: boolean }) {
  const shapes = realShapeCliResults({ installationId: opts.installationId ?? "real-shape-install", botsRoot: opts.botsRoot, joinPath: path.join });
  const calls: string[] = [];
  const runOrca = async (args: string[]): Promise<CliResult> => {
    const j = args.join(" ");
    calls.push(j);
    if ((opts.fail ?? []).some((prefix) => j.startsWith(prefix))) return { ok: false, error: "timeout" };
    const botName = args.includes("--bot") ? args[args.indexOf("--bot") + 1] : "";
    if (j.startsWith("worktree ps")) {
      const ps = opts.psWithoutBotHome
        ? { ...shapes.worktreePs, worktrees: shapes.worktreePs.worktrees.map((w) => { const { botHome: _b, path: _p, ...rest } = w as Record<string, unknown>; void _b; void _p; return rest; }) }
        : shapes.worktreePs;
      return { ok: true, result: ps as unknown as Record<string, unknown>, _meta: { runtimeId: "rt-real" } };
    }
    if (j.startsWith("worktree list")) return { ok: true, result: { worktrees: [] } };
    if (j.startsWith("project setups")) return { ok: true, result: { setups: [] } };
    if (j.startsWith("repo list")) return { ok: true, result: { repos: [] } };
    if (j.startsWith("agent installed")) return { ok: true, result: { agents: [{ id: "codex", name: "Codex", default: true }, { id: "claude", name: "Claude" }] } };
    if (j.startsWith("agent models")) {
      const agent = args[args.indexOf("--agent") + 1];
      if ((opts.failModelsFor ?? []).includes(agent)) return { ok: false, error: "agent not configured" };
      return { ok: true, result: { models: Array.from({ length: agent === "codex" ? 8 : 2 }, (_, i) => ({ id: `${agent}-m${i}`, label: `${agent} M${i}` })) } };
    }
    if (j.startsWith("bot list")) return { ok: true, result: shapes.botList as unknown as Record<string, unknown> };
    if (j.startsWith("bot chats")) return { ok: true, result: shapes.botChats(botName) as unknown as Record<string, unknown> };
    if (j.startsWith("bot item list")) return { ok: true, result: shapes.botItems(botName) as unknown as Record<string, unknown> };
    if (j.startsWith("bot tools")) return { ok: true, result: { own: [], inherited: [] } };
    if (j.startsWith("automations list")) return { ok: true, result: { automations: [] } };
    if (j.startsWith("orchestration run-list")) return { ok: true, result: { runs: [] } };
    if (j.startsWith("orchestration worker-list")) return { ok: true, result: shapes.workerList as unknown as Record<string, unknown> };
    if (j.startsWith("account list")) return { ok: true, result: { rateLimits: { codex: { session: { usedPercent: 12, resetsAt: "2026-12-10T12:00:00.000Z" }, weekly: { usedPercent: 40, resetsAt: "2026-12-14T00:00:00.000Z" } } } } };
    if (j.startsWith("ports")) return { ok: true, result: { ports: [{ port: 3000, protocol: "http" }] } };
    if (j.startsWith("environment list")) return { ok: true, result: { environments: [] } };
    return { ok: true, result: {} };
  };
  return { calls, runOrca };
}

function tmpDir(prefix: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("Droid-m9 · 夹具覆盖真机真实形状", () => {
  it("slug Bot 目录、bot_chat + workspace_agent 同 orcaSessionId 碰撞、wt.bot 显示名、executorHostLabel: local", () => {
    // 3/4 是中文名 Bot，真实目录是 slug：既不是 UUID 也不是显示名
    assert.deepEqual(REAL_BOT_HOME_SLUGS, { mimo: "mimo", docs: "docs-upkeep", release: "release-notes", frontend: "bot" });
    for (const key of REAL_BOT_KEYS) {
      assert.notEqual(REAL_BOT_HOME_SLUGS[key], REAL_BOT_IDS[key]);
      if (key !== "mimo") assert.notEqual(REAL_BOT_HOME_SLUGS[key].toLowerCase(), REAL_BOT_NAMES[key].toLowerCase());
    }
    assert.equal(REAL_BOT_KEYS.filter((k) => /[^\x00-\x7f]/.test(REAL_BOT_NAMES[k])).length, 3);

    const cli = realShapeCliResults({ installationId: "x", botsRoot: "/bots", joinPath: path.posix.join });
    const homes = cli.worktreePs.worktrees.filter((w) => (w as { botHome?: boolean }).botHome === true) as { bot: string; path: string }[];
    assert.equal(homes.length, 4);
    assert.ok(homes.every((w) => Object.values(REAL_BOT_NAMES).includes(w.bot as never)), "wt.bot 是显示名");
    assert.ok(homes.every((w) => !Object.values(REAL_BOT_IDS).includes(w.bot as never)), "wt.bot 不是 UUID");
    assert.equal(cli.workerList.workers[0].host, "local");
    assert.equal(cli.botItems(REAL_BOT_NAMES.mimo).items[0].links[0].host, "local");

    const legacy = buildRealShapeLegacyBridgePayload("real-shape-legacy");
    const ids = legacy.sessions.map((s) => s.orcaSessionId);
    const dup = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
    assert.equal(dup.length, 5, "真机：4 个 Bot Home + 1 个 topic 共 5 对重复 orcaSessionId");
    for (const id of dup) {
      const pair = legacy.sessions.filter((s) => s.orcaSessionId === id);
      assert.deepEqual(pair.map((s) => s.sessionKind), ["bot_chat", "workspace_agent"], "bot_chat 在前，空 workspace_agent 在后");
      assert.equal(pair[1].orcaBotId, null);
    }
    assert.ok(legacy.worktrees.filter((w) => "botOrcaId" in w).every((w) => Object.values(REAL_BOT_NAMES).includes((w as { botOrcaId: string }).botOrcaId as never)));
    assert.equal(legacy.workers[0].executorHostLabel, "local");
  });
});

describe("Droid-Major 1 · 中文名专职 Bot 的 slug 目录依赖探测", () => {
  it("resolveBotHomeDir：botHome 路径 → bot.json(id / name) → <root>/<id|name>（大小写不敏感），找不到返回 null", () => {
    const botsRoot = tmpDir("oa-w4-bots-");
    try {
      materializeBotHomes(botsRoot);
      // 只有 slug 目录：按 id / name 直接拼路径必然找不到，必须靠 bot.json
      for (const key of REAL_BOT_KEYS) {
        assert.equal(resolveBotHomeDir(botsRoot, [REAL_BOT_IDS[key], REAL_BOT_NAMES[key]]), path.join(botsRoot, REAL_BOT_HOME_SLUGS[key]), key);
      }
      assert.deepEqual(detectBotDependencies(botsRoot, [REAL_BOT_IDS.frontend, REAL_BOT_NAMES.frontend]), { soul: true, memory: false, skills: true });
      assert.deepEqual(detectBotDependencies(botsRoot, [REAL_BOT_IDS.release, REAL_BOT_NAMES.release]), { soul: true, memory: true, skills: false });
      assert.deepEqual(detectBotDependencies(botsRoot, [REAL_BOT_IDS.docs, REAL_BOT_NAMES.docs]), { soul: true, memory: true, skills: true });

      // 定位不到 → null（未知），绝不是全 false
      assert.equal(detectBotDependencies(botsRoot, ["unknown-id", "不存在的 Bot"]), null);
      assert.equal(detectBotDependencies(path.join(botsRoot, "missing-root"), [REAL_BOT_IDS.mimo]), null);
      assert.equal(detectBotDependencies(botsRoot, ["../etc", "..", "a/b"]), null, "路径穿越候选一律忽略");

      // 没有 bot.json：优先用 worktree ps 的 botHome 真实路径
      const noJsonRoot = tmpDir("oa-w4-bots-nojson-");
      try {
        materializeBotHomes(noJsonRoot, false);
        assert.equal(detectBotDependencies(noJsonRoot, [REAL_BOT_IDS.docs, REAL_BOT_NAMES.docs]), null);
        assert.deepEqual(detectBotDependencies(noJsonRoot, [REAL_BOT_IDS.docs, REAL_BOT_NAMES.docs], { homePaths: [path.join(noJsonRoot, "docs-upkeep")] }), { soul: true, memory: true, skills: true });
        // 最后回退：<root>/<name> 大小写不敏感（Mimo → mimo）
        assert.deepEqual(detectBotDependencies(noJsonRoot, [REAL_BOT_IDS.mimo, "MIMO"]), { soul: true, memory: true, skills: true });
      } finally {
        fs.rmSync(noJsonRoot, { recursive: true, force: true });
      }

      const index = botHomePathIndex(realShapeCliResults({ installationId: "x", botsRoot, joinPath: path.join }).worktreePs.worktrees);
      assert.deepEqual(index.get(REAL_BOT_NAMES.frontend), [path.join(botsRoot, "bot")]);
    } finally {
      fs.rmSync(botsRoot, { recursive: true, force: true });
    }
  });

  it("真机形状采集：4 个 Bot 的依赖全部如实探测；定位不到上报 null，服务端 / 前端显示「未探测」而非 ✗", async () => {
    const botsRoot = tmpDir("oa-w4-bots-inv-");
    const emptyRoot = tmpDir("oa-w4-bots-empty-");
    try {
      materializeBotHomes(botsRoot, false); // 无 bot.json：只能靠 worktree ps 的 botHome 路径
      const inv = await collectLocalInventory({ runOrca: realShapeCli({ botsRoot }).runOrca, botsRoot });
      const deps = Object.fromEntries((inv.bots as { name: string; dependencies?: unknown }[]).map((b) => [b.name, b.dependencies]));
      assert.deepEqual(deps, {
        [REAL_BOT_NAMES.mimo]: { soul: true, memory: true, skills: true },
        [REAL_BOT_NAMES.docs]: { soul: true, memory: true, skills: true },
        [REAL_BOT_NAMES.release]: { soul: true, memory: true, skills: false },
        [REAL_BOT_NAMES.frontend]: { soul: true, memory: false, skills: true },
      });
      assert.equal(JSON.stringify(buildV3Payload("inventory", inv)).includes(botsRoot), false, "Bot 目录路径只在本机使用，绝不上传");

      // 完全定位不到（无 botHome、无目录）→ null
      const unknown = await collectLocalInventory({ runOrca: realShapeCli({ botsRoot: emptyRoot, psWithoutBotHome: true }).runOrca, botsRoot: emptyRoot });
      assert.ok((unknown.bots as { dependencies?: unknown }[]).every((b) => b.dependencies === null));

      const { node } = await createNode();
      await ingestBridgeSyncV3(db, node, buildV3Payload("inventory", unknown) as never);
      const adminUser = await createUser();
      await db.orcaBridgeNode.updateMany({ data: { createdById: adminUser.id } });
      await db.orcaBot.updateMany({ data: { ownerUserId: adminUser.id } });
      const admin = superAdmin(adminUser.id);
      const rows = await listV3Bots(db, admin);
      assert.equal(rows.length, 4);
      for (const r of rows) assert.deepEqual([r.deps.soul, r.deps.memory, r.deps.skills], [null, null, null], r.name);

      // 再次同步带回真实结果：null 被真实值替换
      await ingestBridgeSyncV3(db, node, buildV3Payload("inventory", inv) as never);
      const fixed = await listV3Bots(db, admin);
      assert.deepEqual(fixed.map((r) => [r.name, r.deps.soul, r.deps.memory, r.deps.skills]).sort(), [
        [REAL_BOT_NAMES.mimo, true, true, true],
        [REAL_BOT_NAMES.frontend, true, false, true],
        [REAL_BOT_NAMES.release, true, true, false],
        [REAL_BOT_NAMES.docs, true, true, true],
      ].sort());

      assert.equal(parseBotDependencies(null), null);
      assert.equal(parseBotDependencies("null"), null);
      assert.deepEqual(parseBotDependencies(JSON.stringify({ soul: true, memory: false })), { soul: true, memory: false, skills: null });
      const botsViewSvc = src("src/lib/orca/v3/bots-view.ts");
      assert.ok(botsViewSvc.includes("soul: botDeps?.soul ?? null"), "soul 为 null 时不得回退成 persona 布尔值");
    } finally {
      fs.rmSync(botsRoot, { recursive: true, force: true });
      fs.rmSync(emptyRoot, { recursive: true, force: true });
    }
  });
});

describe("Droid-Major 2 · Bot Home 主页会话不被同 orcaSessionId 的空 workspace_agent 覆盖", () => {
  it("Bridge：bot_chat 绝对优先，重复 orcaSessionId 不再产出，只补缺失的 worktree 引用", async () => {
    const merged = mergeV3Sessions(
      [{ orcaSessionId: "h1", sessionKind: "bot_chat", orcaBotId: "bot-1", isHomeChat: true, chatKind: "home", title: "主页", entries: [{ seq: 0 }] }],
      [
        { orcaSessionId: "h1", sessionKind: "workspace_agent", orcaBotId: null, isHomeChat: false, title: "空行", workspaceKey: "folder:home", worktreeName: "Bot Home" },
        { orcaSessionId: "a1", sessionKind: "workspace_agent", workspaceKey: "worktree:x", title: "只在工作区" },
      ],
    ) as Record<string, unknown>[];
    assert.equal(merged.length, 2);
    assert.deepEqual(merged[0], { orcaSessionId: "h1", sessionKind: "bot_chat", orcaBotId: "bot-1", isHomeChat: true, chatKind: "home", title: "主页", entries: [{ seq: 0 }], workspaceKey: "folder:home", worktreeName: "Bot Home" });
    assert.equal(merged[1].orcaSessionId, "a1");

    const botsRoot = tmpDir("oa-w4-m2-");
    try {
      materializeBotHomes(botsRoot);
      for (const collect of [collectLocalInventory, collectLocalActivity]) {
        const out = await collect({ runOrca: realShapeCli({ botsRoot }).runOrca, botsRoot });
        const ids = out.sessions.map((s: { orcaSessionId: string }) => s.orcaSessionId);
        assert.equal(new Set(ids).size, ids.length, "同一 orcaSessionId 只上报一次");
        for (const key of REAL_BOT_KEYS) {
          const home = out.sessions.find((s: { orcaSessionId: string }) => s.orcaSessionId === realHomeSessionId(key)) as Record<string, unknown>;
          assert.equal(home.sessionKind, "bot_chat");
          assert.equal(home.isHomeChat, true);
          assert.equal(home.chatKind, "home");
          assert.equal(home.orcaBotId, REAL_BOT_IDS[key]);
          assert.ok(typeof home.workspaceKey === "string" && home.workspaceKey, "补上 Home 工作区引用");
        }
        const topic = out.sessions.find((s: { orcaSessionId: string }) => s.orcaSessionId === realTopicSessionId("mimo")) as Record<string, unknown>;
        assert.equal(topic.sessionKind, "bot_chat");
      }
    } finally {
      fs.rmSync(botsRoot, { recursive: true, force: true });
    }
  });

  it("服务端：旧 Bridge 的重复载荷与后续空 workspace_agent 增量都不能降级主页会话", async () => {
    const pure = dedupeSessionsByOrcaId([
      { orcaSessionId: "x", sessionKind: "workspace_agent", orcaBotId: null, isHomeChat: false, workspaceKey: "wk" },
      { orcaSessionId: "x", sessionKind: "bot_chat", orcaBotId: "b", isHomeChat: true },
    ] as never[]) as Record<string, unknown>[];
    assert.equal(pure.length, 1);
    assert.equal(pure[0].sessionKind, "bot_chat");
    assert.equal(pure[0].workspaceKey, "wk", "只补工作区引用");

    const { node } = await createNode();
    const legacy = buildRealShapeLegacyBridgePayload("real-shape-legacy");
    await ingestBridgeSyncV3(db, node, legacy as never);
    const adminUser = await createUser();
      await db.orcaBridgeNode.updateMany({ data: { createdById: adminUser.id } });
      await db.orcaBot.updateMany({ data: { ownerUserId: adminUser.id } });
      const admin = superAdmin(adminUser.id);
    const assertHomes = async (label: string) => {
      for (const key of REAL_BOT_KEYS) {
        const rows = await db.orcaSession.findMany({ where: { orcaSessionId: realHomeSessionId(key) }, include: { bot: true } });
        assert.equal(rows.length, 1, `${label}: ${key} 只有一行`);
        assert.equal(rows[0].sessionKind, "bot_chat", `${label}: ${key}`);
        assert.equal(rows[0].isHomeChat, true, `${label}: ${key}`);
        assert.equal(rows[0].bot?.orcaBotId, REAL_BOT_IDS[key], `${label}: ${key}`);
        assert.equal(rows[0].messageCount, 3, `${label}: ${key} 正文保留`);
        const detail = await getV3Bot(db, admin, rows[0].botId!);
        assert.equal(detail.chats.home.length, 1, `${label}: ${key} Bot 工作台主页会话不为空`);
      }
      const bots = await listV3Bots(db, admin);
      assert.ok(bots.every((b) => b.deps.homeChat === true), `${label}: homeChat 全部为 true`);
    };
    await assertHomes("inventory");

    // 后续 activity 只带空 workspace_agent 行（真机上 worktree ps 每 10 秒一轮）
    const activity = {
      ...legacy,
      layer: "activity" as const,
      complete: undefined,
      setups: undefined,
      bots: undefined,
      sessions: legacy.sessions.filter((s) => s.sessionKind === "workspace_agent").map((s) => ({ ...s, state: "working" as const, lastActivityAt: "2026-12-09T11:00:00.000Z" })),
    };
    await ingestBridgeSyncV3(db, node, activity as never);
    await assertHomes("activity");
    const home = await db.orcaSession.findFirstOrThrow({ where: { orcaSessionId: realHomeSessionId("docs") } });
    assert.equal(home.state, "working", "状态与活跃时间仍可刷新");
    assert.equal(home.title.includes("主页"), true, "标题不被工作区名覆盖");

    // 指令回写的增量会话同样不能把主页会话降级
    const host = await db.orcaHost.findUniqueOrThrow({ where: { id: home.hostId } });
    await upsertIncrementalSession(db, host, { orcaSessionId: home.orcaSessionId, sessionKind: "worker_dispatch", state: "working" });
    assert.equal((await db.orcaSession.findUniqueOrThrow({ where: { id: home.id } })).sessionKind, "bot_chat");
  });
});

describe("Droid-Major 3 · worktrees[].botOrcaId 规范化为 Bot UUID，homeWorkspace 不再恒为 false", () => {
  it("Bridge 把 wt.bot 显示名映射成 orcaBotId（保留 botName）；服务端同时兼容 UUID 与显示名", async () => {
    const wts = normalizeWorktreeBots(
      [{ workspaceKey: "a", botOrcaId: "前端工程师" }, { workspaceKey: "b", botOrcaId: REAL_BOT_IDS.mimo }, { workspaceKey: "c", botOrcaId: "陌生 Bot" }, { workspaceKey: "d", botOrcaId: null }],
      [{ orcaBotId: REAL_BOT_IDS.frontend, name: "前端工程师" }, { orcaBotId: REAL_BOT_IDS.mimo, name: "Mimo" }],
    ) as { botOrcaId: string | null; botName?: string }[];
    assert.deepEqual(wts.map((w) => [w.botOrcaId, w.botName ?? null]), [[REAL_BOT_IDS.frontend, "前端工程师"], [REAL_BOT_IDS.mimo, "Mimo"], ["陌生 Bot", null], [null, null]]);

    const botsRoot = tmpDir("oa-w4-m3-");
    try {
      materializeBotHomes(botsRoot);
      const inv = await collectLocalInventory({ runOrca: realShapeCli({ botsRoot }).runOrca, botsRoot });
      const homes = inv.worktrees.filter((w: { botOrcaId?: string | null }) => w.botOrcaId) as { botOrcaId: string; botName: string }[];
      assert.equal(homes.length, 4);
      assert.deepEqual(homes.map((w) => w.botOrcaId).sort(), Object.values(REAL_BOT_IDS).sort(), "上报的是 UUID");
      assert.deepEqual(homes.map((w) => w.botName).sort(), Object.values(REAL_BOT_NAMES).sort());

      const { node } = await createNode();
      await ingestBridgeSyncV3(db, node, buildV3Payload("inventory", inv) as never);
      const adminUser = await createUser();
      await db.orcaBridgeNode.updateMany({ data: { createdById: adminUser.id } });
      await db.orcaBot.updateMany({ data: { ownerUserId: adminUser.id } });
      const admin = superAdmin(adminUser.id);
      assert.ok((await listV3Bots(db, admin)).every((b) => b.deps.homeWorkspace === true), "新 Bridge：4 个 Bot 的 homeWorkspace 全为 true");
    } finally {
      fs.rmSync(botsRoot, { recursive: true, force: true });
    }

    // 旧 Bridge（botOrcaId = 显示名）：入库时按本机 Bot 清单规范化
    await resetOrca();
    const { node } = await createNode();
    await ingestBridgeSyncV3(db, node, buildRealShapeLegacyBridgePayload("real-shape-legacy") as never);
    const stored = await db.orcaWorktree.findMany({ where: { botOrcaId: { not: null } }, select: { botOrcaId: true } });
    assert.deepEqual(stored.map((w) => w.botOrcaId).sort(), Object.values(REAL_BOT_IDS).sort());
    const adminUser = await createUser();
      await db.orcaBridgeNode.updateMany({ data: { createdById: adminUser.id } });
      await db.orcaBot.updateMany({ data: { ownerUserId: adminUser.id } });
      const admin = superAdmin(adminUser.id);
    assert.ok((await listV3Bots(db, admin)).every((b) => b.deps.homeWorkspace === true));

    // 历史行仍是显示名：视图层兜底同样命中
    for (const key of REAL_BOT_KEYS) await db.orcaWorktree.updateMany({ where: { botOrcaId: REAL_BOT_IDS[key] }, data: { botOrcaId: REAL_BOT_NAMES[key] } });
    assert.ok((await listV3Bots(db, admin)).every((b) => b.deps.homeWorkspace === true));
    await db.orcaWorktree.updateMany({ where: { botOrcaId: REAL_BOT_NAMES.docs }, data: { removedAt: new Date() } });
    const after = await listV3Bots(db, admin);
    assert.equal(after.find((b) => b.name === REAL_BOT_NAMES.docs)?.deps.homeWorkspace, false, "不是恒 true");
  });
});

describe("Droid-Major 4 · 管理员回复 / 拍板 Bot 工作项的决策正文不再丢失（v4 会话改道）", () => {
  it("composeBotItemReplyBody 兼容所有键，直接输出选项 label 不加「选择方案：」前缀，全空返回空串", () => {
    assert.equal(composeBotItemReplyBody({ answerText: "【OA 拍板】Item #12\n方案 A" }), "【OA 拍板】Item #12\n方案 A");
    assert.equal(composeBotItemReplyBody({ comment: "先做 A", decisionLabel: "方案 A" }), "方案 A\n\n先做 A");
    assert.equal(composeBotItemReplyBody({ comment: "方案 A\n\n先做 A", decisionLabel: "方案 A" }), "方案 A\n\n先做 A", "服务端已拼好的正文不重复拼接");
    assert.equal(composeBotItemReplyBody({ decisionLabel: "方案 B" }), "方案 B");
    assert.equal(composeBotItemReplyBody({ body: "走 body" }), "走 body");
    assert.equal(composeBotItemReplyBody({ text: "走 text" }), "走 text");
    assert.equal(composeBotItemReplyBody({ message: "走 message" }), "走 message");
    assert.equal(composeBotItemReplyBody({ decision: "approve" }), "approve");
    assert.equal(composeBotItemReplyBody({ comment: "  ", body: "" }), "");
  });

  it("桥端：先 show 核验 needs_you 与版本，送入 agent send 并在成功后回传最新 item 快照", async () => {
    const calls: string[][] = [];
    let version = 5;
    let status = "needs-you";
    const runOrca = async (args: string[]): Promise<CliResult> => {
      calls.push(args);
      if (args[0] === "bot" && args[2] === "show") {
        return {
          ok: true,
          result: {
            item: {
              uid: "item-uid-1",
              number: 12,
              title: "合成事项",
              status,
              version,
              chat: "sess-w4-12",
              question: status === "needs-you" ? { eventId: "ev_w4_12", text: "选方案" } : null,
            },
          },
        };
      }
      if (args[0] === "agent" && args[1] === "send") {
        version = 6;
        status = "in-progress";
        return { ok: true, result: { requestId: "req-w4-12" } };
      }
      if (args[0] === "agent" && args[1] === "wait") {
        return { ok: true, result: { done: true } };
      }
      return { ok: true, result: {} };
    };
    const exec: BridgeExec = async () => { throw new Error("legacy 处理器不应被调用"); };
    const engine = createCommandEngine({ runOrca, exec, statePath: null });
    const cmd = {
      id: "cmd-w4-reply",
      commandType: "bot_item.reply",
      hostKind: "local",
      payload: {
        botItemUid: "item-uid-1",
        itemNumber: 12,
        botName: "研发",
        orcaBotId: "bot-rd",
        decisionLabel: "方案 A",
        comment: "请先补回归测试",
        transport: "chat",
      },
    };
    const out = await engine.tick(cmd as never) as { done: boolean; result: { replied: boolean; version: number; acknowledged: boolean; item: { uid: string; status: string; version: number } } };
    assert.equal(out.done, true);
    assert.equal(calls[0].slice(0, 4).join(" "), "bot item show item-uid-1", "先读当前事项状态与版本");
    const sendArgs = calls.find((a) => a[0] === "agent" && a[1] === "send")!;
    assert.ok(sendArgs, "应通过 agent send 唤醒 Bot 会话");
    assert.ok(sendArgs.some((x) => x.includes("方案 A") && x.includes("请先补回归测试")));
    assert.equal(calls[calls.length - 1][2], "show", "执行成功后回读最新工作项");
    assert.deepEqual([out.result.item.uid, out.result.item.status, out.result.item.version, out.result.version, out.result.acknowledged], ["item-uid-1", "in-progress", 6, 6, true]);

    // 全空：拒绝执行，绝不发空消息
    const before = calls.length;
    await assert.rejects(() => engine.tick({ ...cmd, id: "cmd-w4-reply-3", payload: { botItemUid: "item-uid-1", comment: "", decisionLabel: null } } as never), /回复正文为空/);
    assert.equal(calls.slice(before).some((a) => a[0] === "agent" && a[1] === "send"), false);
  });

  it("服务端：载荷走 v4 transport=chat（含 answerText / expectedVersion / chatOrcaSessionId）；完成回传的 item 立即刷新 OrcaBotItem 与 activeItemsJson", async () => {
    const ctx = await bootTwoHosts();
    const item = await db.orcaBotItem.findFirstOrThrow({ where: { botId: ctx.bot.id, uid: "item-needs-you" } });
    await replyOrcaBotItem(db, ctx.admin, { botId: ctx.bot.id, itemNumber: item.number!, itemUid: item.uid, decisionLabel: "确认启动", comment: "请先补回归测试", version: item.version });
    const cmd = await db.orcaCommand.findFirstOrThrow({ where: { commandType: "bot_item.reply" }, orderBy: { createdAt: "desc" } });
    const payload = JSON.parse(cmd.payloadJson) as Record<string, unknown>;
    assert.equal(payload.transport, "chat");
    assert.equal(payload.expectedVersion, item.version);
    assert.equal(payload.chatOrcaSessionId, "sess-bot-home-0");
    assert.ok(String(payload.answerText).includes("确认启动") && String(payload.answerText).includes("请先补回归测试"));
    assert.equal(String(payload.answerText).includes("选择方案："), false);
    assert.equal(composeBotItemReplyBody(payload), payload.answerText);

    await handleSessionOrItemCommandComplete(db, { id: cmd.id, commandType: cmd.commandType, sessionId: null, payloadJson: cmd.payloadJson, host: null }, {
      replied: true,
      botItemUid: item.uid,
      version: item.version + 1,
      item: { uid: item.uid, number: item.number, title: item.title, status: "in-progress", question: null, version: item.version + 1, updatedAt: "2026-12-10T08:00:00.000Z", links: [] },
    });
    const refreshed = await db.orcaBotItem.findUniqueOrThrow({ where: { id: item.id } });
    assert.equal(refreshed.status, "in-progress");
    assert.equal(refreshed.version, item.version + 1);
    assert.equal(refreshed.questionJson, null);
    const active = JSON.parse((await db.orcaBot.findUniqueOrThrow({ where: { id: ctx.bot.id } })).activeItemsJson) as { uid: string; status: string }[];
    assert.equal(active.find((x) => x.uid === item.uid)?.status, "in-progress");

    // BOT_LED 拍板：带最新 expectedVersion、transport=chat 与 answerText
    const project = await createBoundProject(ctx, { ownerId: ctx.owner.id });
    const { run } = await createRun(ctx, project, { reporterId: ctx.owner.id, data: { workMode: "BOT_LED", botItemUid: item.uid, botItemNumber: item.number, status: "AWAITING_APPROVAL" } });
    await db.orcaBotItem.update({ where: { id: item.id }, data: { status: "needs-you", version: 9 } });
    await enqueueBotItemReply(db as OrcaWriteTx, { runId: run.id, userId: ctx.owner.id, decision: "approve", text: "同意，按方案 A 推进", authorizedBotId: ctx.bot.id });
    const ledCmd = await db.orcaCommand.findFirstOrThrow({ where: { commandType: "bot_item.reply" }, orderBy: { createdAt: "desc" } });
    const led = JSON.parse(ledCmd.payloadJson) as Record<string, unknown>;
    assert.equal(led.expectedVersion, 9);
    assert.equal(led.transport, "chat");
    assert.ok(String(led.answerText).includes("同意，按方案 A 推进"));
    assert.equal(led.botId, ctx.bot.id);
  });
});

describe("Droid-Major 5 · complete.agents=false 不清空已存基座模型目录；usage / ports 采集失败保留快照", () => {
  const model = (id: string) => ({ id, label: id.toUpperCase(), efforts: [] as string[] });
  const codex8 = { id: "codex", name: "Codex", isDefault: true, models: Array.from({ length: 8 }, (_, i) => model(`gpt-${i}`)) };

  it("mergeAgentCatalog：按基座增量合并", () => {
    const prior = [codex8, { id: "devin", name: "Devin", isDefault: false, models: [model("d1")] }] as never[];
    const partial = mergeAgentCatalog(prior, [{ id: "codex", name: "Codex", isDefault: true, models: [], modelsComplete: false }, { id: "claude", name: "Claude", isDefault: false, models: [model("c1")] }] as never[], false);
    assert.deepEqual(partial.map((a) => [a.id, a.models.length]), [["codex", 8], ["claude", 1], ["devin", 1]], "失败基座保留旧目录，缺席的旧基座也保留");
    assert.ok(partial.every((a) => !("modelsComplete" in a)));
    const complete = mergeAgentCatalog(prior, [{ id: "codex", name: "Codex", isDefault: true, models: [] }] as never[], true);
    assert.deepEqual(complete.map((a) => [a.id, a.models.length]), [["codex", 0]], "complete.agents=true 时上报即权威");
    const flagged = mergeAgentCatalog(prior, [{ id: "codex", name: "Codex", isDefault: true, models: [], modelsComplete: false }] as never[], true);
    assert.equal(flagged[0].models.length, 8, "单基座显式标注失败时即使整节 complete 也保留");
  });

  it("入库：codex 8 → 探测失败后仍是 8；usage / ports 未完成不清空", async () => {
    const { node } = await createNode();
    const first = inventoryPayload("inst-agents", {
      instance: { installationId: "inst-agents", runtimeId: "rt", name: "MimoDesktop", agents: [codex8, { id: "claude", name: "Claude", models: [model("c1"), model("c2")] }] },
      complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true, agents: true, usage: true, ports: true },
      usage: [{ provider: "codex", sessionPercent: 12, weeklyPercent: 40 }],
      ports: [{ port: 3000, protocol: "http" }],
    });
    await ingestBridgeSyncV3(db, node, first);
    const modelsOf = async () => {
      const inst = await db.orcaInstance.findUniqueOrThrow({ where: { installationId: "inst-agents" } });
      const host = await db.orcaHost.findUniqueOrThrow({ where: { id: inst.legacyHostId! } });
      const count = (raw: string) => Object.fromEntries((JSON.parse(raw) as { id: string; models: unknown[] }[]).map((a) => [a.id, a.models.length]));
      return { instance: count(inst.agentsJson), host: count(host.agentsJson), usage: JSON.parse(inst.usageJson ?? "null"), ports: JSON.parse(inst.portsJson ?? "null") };
    };
    assert.deepEqual((await modelsOf()).instance, { codex: 8, claude: 2 });

    // 真机：codex 未配置导致 `orca agent models` 失败 → complete.agents=false、codex.models=[]；account / ports 同轮也失败
    const second = inventoryPayload("inst-agents", {
      instance: { installationId: "inst-agents", runtimeId: "rt", name: "MimoDesktop", agents: [{ id: "codex", name: "Codex", isDefault: true, models: [], modelsComplete: false }, { id: "claude", name: "Claude", models: [model("c1"), model("c2"), model("c3")] }] },
      complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true, agents: false, usage: false, ports: false },
      usage: [],
      ports: [],
    });
    await ingestBridgeSyncV3(db, node, second);
    const after = await modelsOf();
    assert.deepEqual(after.instance, { codex: 8, claude: 3 }, "codex 目录保留，claude 正常刷新");
    assert.deepEqual(after.host, { codex: 8, claude: 3 }, "兼容 OrcaHost 清单同样不被清空");
    assert.deepEqual(after.usage, [{ provider: "codex", sessionPercent: 12, weeklyPercent: 40 }]);
    assert.deepEqual(after.ports, [{ port: 3000, protocol: "http" }]);

    // 旧 Bridge 不带 modelsComplete，只有 complete.agents=false + 空 models：同样保留
    await ingestBridgeSyncV3(db, node, inventoryPayload("inst-agents", {
      instance: { installationId: "inst-agents", runtimeId: "rt", name: "MimoDesktop", agents: [{ id: "codex", name: "Codex", isDefault: true, models: [] }] },
      complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true, agents: false },
    }));
    assert.deepEqual((await modelsOf()).instance, { codex: 8, claude: 3 });

    // 完整且成功的采集才是权威：usage 正常覆盖
    await ingestBridgeSyncV3(db, node, inventoryPayload("inst-agents", {
      instance: { installationId: "inst-agents", runtimeId: "rt", name: "MimoDesktop", agents: [{ id: "codex", name: "Codex", isDefault: true, models: [model("only")] }] },
      complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true, agents: true, usage: true, ports: true },
      usage: [],
      ports: [],
    }));
    const fresh = await modelsOf();
    assert.deepEqual(fresh.instance, { codex: 1 });
    assert.deepEqual(fresh.usage, []);
  });

  it("Bridge：单基座 models 失败标注 modelsComplete=false；account / ports 失败省略字段并标记不完整", async () => {
    const botsRoot = tmpDir("oa-w4-m5-");
    try {
      const inv = await collectLocalInventory({ runOrca: realShapeCli({ botsRoot, failModelsFor: ["codex"], fail: ["account list", "ports"] }).runOrca, botsRoot });
      const agents = inv.instance.agents as { id: string; models: unknown[]; modelsComplete?: boolean }[];
      assert.deepEqual(agents.map((a) => [a.id, a.models.length, a.modelsComplete ?? true]), [["codex", 0, false], ["claude", 2, true]]);
      assert.equal(inv.complete.agents, false);
      assert.equal(inv.complete.usage, false);
      assert.equal(inv.complete.ports, false);
      assert.equal("usage" in inv, false);
      assert.equal("ports" in inv, false);
      const payload = buildV3Payload("inventory", inv) as Record<string, unknown>;
      assert.equal("usage" in payload, false);

      const ok = await collectLocalInventory({ runOrca: realShapeCli({ botsRoot }).runOrca, botsRoot });
      assert.equal(ok.complete.usage, true);
      assert.equal((ok.usage as unknown[]).length, 1);
      assert.ok((ok.instance.agents as { modelsComplete?: boolean }[]).every((a) => a.modelsComplete === undefined));
      assert.equal(BRIDGE_VERSION, "3.6.0");
    } finally {
      fs.rmSync(botsRoot, { recursive: true, force: true });
    }
  });
});

describe("Droid-Major 6 · 被 400 / 409 / 422 拒绝的同步请求零数据库副作用", () => {
  it("全 false 残缺载荷：先 422，不改名、不覆盖 agentsJson、不刷新心跳", async () => {
    const { node } = await createNode();
    const t0 = new Date("2026-12-09T08:00:00.000Z");
    await ingestBridgeSyncV3(db, node, inventoryPayload("inst-m6"), t0);
    const snapshot = async () => {
      const inst = await db.orcaInstance.findUniqueOrThrow({ where: { installationId: "inst-m6" } });
      const n = await db.orcaBridgeNode.findUniqueOrThrow({ where: { id: node.id } });
      const host = await db.orcaHost.findUniqueOrThrow({ where: { id: inst.legacyHostId! } });
      return JSON.stringify({ inst, host, node: { lastHeartbeatAt: n.lastHeartbeatAt, lastSyncedAt: n.lastSyncedAt, bridgeVersion: n.bridgeVersion, installationId: n.installationId } });
    };
    const before = await snapshot();

    const broken = inventoryPayload("inst-m6", {
      bridgeVersion: "9.9.9",
      instance: { installationId: "inst-m6", runtimeId: "runtime-changed", name: "HIJACKED-NAME", agents: [{ id: "evil", name: "Evil", models: [{ id: "x" }] }] },
      complete: { setups: false, worktrees: false, bots: false, items: false, automations: false, workers: false, agents: true },
    });
    await expectPluginError(ingestBridgeSyncV3(db, node, broken, new Date("2026-12-09T09:00:00.000Z")), 422, "incomplete_payload");
    assert.equal(await snapshot(), before, "被 422 拒绝的请求不得改动任何行");

    // 全新 installation：422 后不得留下实例 / 主机行
    const other = await createNode();
    await expectPluginError(ingestBridgeSyncV3(db, other.node, inventoryPayload("inst-m6-new", { complete: { setups: false, worktrees: false, bots: false } })), 422, "incomplete_payload");
    assert.equal(await db.orcaInstance.count({ where: { installationId: "inst-m6-new" } }), 0);
    assert.equal(await db.orcaHost.count({ where: { nodeId: other.node.id } }), 0);
    assert.equal((await db.orcaBridgeNode.findUniqueOrThrow({ where: { id: other.node.id } })).installationId, null);

    // 非法 installationId（400）与身份冲突（409）同样零副作用
    await expectPluginError(ingestBridgeSyncV3(db, other.node, inventoryPayload("local-installation")), 400, "invalid_installation_id");
    await expectPluginError(ingestBridgeSyncV3(db, other.node, inventoryPayload("inst-m6", { instance: { installationId: "inst-m6", runtimeId: "x", name: "STEAL", agents: [] } })), 409, "installation_mismatch");
    assert.equal(await snapshot(), before);
    assert.equal(await db.orcaInstance.count(), 1);
  });
});

describe("Droid-Major 7 · 跨机首次派单的 hostId / 会话归属严格取实际执行机", () => {
  it("默认仓在 Mac、执行在 Windows：指令路由、claim 机器名与研发会话都落在 Windows，不产生第二行", async () => {
    const ctx = await bootTwoHosts();
    const project = await createBoundProject(ctx, { ownerId: ctx.owner.id, defaultSetup: ctx.macSetup });
    await db.projectOrcaBinding.updateMany({ where: { projectId: project.id }, data: { defaultHostSetupId: null } });
    const task = await db.task.create({ data: { projectId: project.id, no: 1, title: "cross host first dispatch", reporterId: ctx.owner.id } });

    const res = await dispatchTaskToOrca(db, ctx.admin, { taskId: task.id, hostSetupId: ctx.winSetup.id, executionMode: "DIRECT_DEVELOP" });
    const cmd = await db.orcaCommand.findUniqueOrThrow({ where: { id: res.commandId! } });
    const winInstance = await db.orcaInstance.findUniqueOrThrow({ where: { id: ctx.winSetup.instanceId } });
    const macInstance = await db.orcaInstance.findUniqueOrThrow({ where: { id: ctx.macSetup.instanceId } });
    assert.equal(cmd.targetInstanceId, winInstance.id);
    assert.equal(cmd.nodeId, ctx.win.node.id);
    assert.equal(cmd.hostId, winInstance.legacyHostId, "hostId 取执行机的 legacy host，而不是绑定默认仓所在机");
    assert.notEqual(cmd.hostId, macInstance.legacyHostId);
    const payload = JSON.parse(cmd.payloadJson) as Record<string, unknown>;
    assert.equal(payload.orcaRepoId, ctx.winSetup.orcaRepoId);
    assert.equal(payload.hostSetupId, ctx.winSetup.id);
    const run = await db.taskOrcaRun.findUniqueOrThrow({ where: { taskId: task.id } });
    assert.equal(run.targetInstanceId, winInstance.id);
    assert.equal(run.targetHostSetupId, ctx.winSetup.id);

    // 执行机 claim 到的机器名是自己
    assert.equal((await claimOrcaCommands(db, ctx.mac.node)).length, 0, "Mac 节点认领不到");
    const claimed = await claimOrcaCommands(db, ctx.win.node);
    assert.equal(claimed.length, 1);
    assert.equal(claimed[0].hostName, "MimoDesktop");
    assert.equal(claimed[0].hostId, winInstance.legacyHostId);

    // 历史指令 hostId 记的是另一台机器：progress / complete 仍按 targetInstanceId 归属
    const macHost = await db.orcaHost.findUniqueOrThrow({ where: { id: macInstance.legacyHostId! } });
    const winHost = await db.orcaHost.findUniqueOrThrow({ where: { id: winInstance.legacyHostId! } });
    const staleCmd = { id: cmd.id, taskId: task.id, projectId: project.id, commandType: cmd.commandType, payloadJson: cmd.payloadJson, requestedById: ctx.owner.id, targetInstanceId: winInstance.id, host: { id: macHost.id, hostKey: macHost.hostKey } };
    await handleTaskCommandProgress(db, staleCmd, { phaseStatus: "DEVELOPING", session: { orcaSessionId: "w4-dev-session", sessionKind: "worker_dispatch", title: "合成开发会话", state: "working" } });
    await handleTaskCommandComplete(db, staleCmd, {
      workBranch: "oa-w4-cross", prNumber: 5, prUrl: "https://github.com/mimoxh/OA/pull/5", qaVerdict: "PASS",
      session: { orcaSessionId: "w4-dev-session", sessionKind: "worker_dispatch", title: "合成开发会话", state: "done" },
      qaSession: { orcaSessionId: "w4-qa-session", sessionKind: "worker_dispatch", title: "合成 QA 会话", state: "done" },
    });
    for (const sid of ["w4-dev-session", "w4-qa-session"]) {
      const rows = await db.orcaSession.findMany({ where: { orcaSessionId: sid } });
      assert.equal(rows.length, 1, sid);
      assert.equal(rows[0].hostId, winHost.id, `${sid} 落在执行机主机下`);
      assert.equal(rows[0].sessionKey, `${winHost.hostKey}:${sid}`);
      assert.equal(rows[0].instanceId, winInstance.id);
    }
    const done = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    const devRow = await db.orcaSession.findFirstOrThrow({ where: { orcaSessionId: "w4-dev-session" } });
    assert.equal(done.devSessionId, devRow.id);

    // 随后执行机真机同步上报同一 orcaSessionId：仍然只有一行
    await ingestBridgeSyncV3(db, ctx.win.node, {
      ...ctx.payloads.windows,
      layer: "activity",
      complete: undefined,
      setups: undefined,
      bots: undefined,
      sessions: [{ orcaSessionId: "w4-dev-session", sessionKind: "worker_dispatch", title: "合成开发会话", state: "done", workspaceKey: "oa-main" }],
    } as never);
    assert.equal(await db.orcaSession.count({ where: { orcaSessionId: "w4-dev-session" } }), 1, "不产生重复错机会话行");
  });
});

describe("Droid-Major 8 · 失败 / 取消后重新派单重置上一轮脏字段", () => {
  it("重派清空 PR / QA / Commit / Checkpoint / 会话 / 远端句柄；完成回写不回退旧轮次残留", async () => {
    const ctx = await bootTwoHosts();
    const project = await createBoundProject(ctx, { ownerId: ctx.owner.id });
    const staleSession = await db.orcaSession.findFirstOrThrow();
    const stale = {
      status: "FAILED", approvedAt: null, currentPlanVersion: 0,
      prNumber: 7, prUrl: "https://github.com/mimoxh/OA/pull/7", prState: "OPEN", testSummary: "old tests",
      qaVerdict: "PASS", qaSummary: "old qa", qaRound: 2,
      commitShasJson: JSON.stringify([{ sha: "a".repeat(40), shortSha: "aaaaaaa", message: "old commit" }]),
      checkpointJson: JSON.stringify({ failedStep: "pr", qaDispatchId: "old-qa-dispatch", workBranch: "oa-old", remoteWorktreeRef: "wt-old" }),
      remoteDispatchId: "old-dispatch", remoteWorktreeRef: "wt-old", workBranch: "oa-old",
      planSessionId: staleSession.id, devSessionId: staleSession.id, qaSessionId: staleSession.id,
      mergeCommitSha: "b".repeat(40), mergeStrategy: "squash", lastError: "boom",
    };
    const { task, run } = await createRun(ctx, project, { reporterId: ctx.owner.id, data: stale });

    await dispatchTaskToOrca(db, ctx.admin, { taskId: task.id, executionMode: "DIRECT_DEVELOP" });
    const fresh = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(fresh.status, "QUEUED");
    for (const key of ["prNumber", "prUrl", "prState", "testSummary", "qaVerdict", "qaSummary", "remoteDispatchId", "remoteWorktreeRef", "workBranch", "planSessionId", "devSessionId", "qaSessionId", "mergeCommitSha", "mergeStrategy", "lastError"] as const) {
      assert.equal(fresh[key], null, `${key} 必须清空`);
    }
    assert.equal(fresh.commitShasJson, "[]");
    assert.equal(fresh.qaRound, 0);
    const checkpoint = JSON.parse(fresh.checkpointJson ?? "{}") as Record<string, unknown>;
    assert.deepEqual(Object.keys(checkpoint).sort(), ["hostReason", "roundToken"], "旧 checkpoint（failedStep / qaDispatchId …）不带进新一轮");
    assert.equal(typeof checkpoint.roundToken, "string");
    const dto = await getTaskOrcaRun(db, ctx.admin, task.id);
    assert.equal(dto?.recovery?.failedStep, null);

    // 即使 run 上仍有残留（例如经由拍板重试路径），全新一轮开发完成回写也只认本轮结果
    await db.taskOrcaRun.update({ where: { id: run.id }, data: { prNumber: 9, prUrl: "https://github.com/mimoxh/OA/pull/9", qaVerdict: "PASS", qaSummary: "stale", testSummary: "stale", commitShasJson: stale.commitShasJson } });
    const cmd = await db.orcaCommand.findFirstOrThrow({ where: { taskId: task.id, commandType: "task.direct_develop" }, orderBy: { createdAt: "desc" } });
    await handleTaskCommandComplete(db, { id: cmd.id, taskId: task.id, projectId: project.id, commandType: cmd.commandType, payloadJson: cmd.payloadJson, requestedById: ctx.owner.id, targetInstanceId: cmd.targetInstanceId, host: null }, { workBranch: "oa-new", commits: [] });
    const completed = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.deepEqual([completed.prNumber, completed.prUrl, completed.prState, completed.qaVerdict, completed.qaSummary, completed.testSummary], [null, null, null, null, null, null]);
    assert.equal(completed.commitShasJson, "[]");
    assert.equal(completed.workBranch, "oa-new");

    // 同一轮的后续指令（打回增量修改 / FINALIZE 续跑）仍沿用本轮已有的 PR 与 QA 结论
    await db.taskOrcaRun.update({ where: { id: run.id }, data: { prNumber: 11, prUrl: "https://github.com/mimoxh/OA/pull/11", qaVerdict: "PASS", status: "CHANGES_REQUESTED" } });
    await handleTaskCommandComplete(db, { id: "c-changes", taskId: task.id, projectId: project.id, commandType: "task.changes_requested", payloadJson: "{}", requestedById: ctx.owner.id, targetInstanceId: cmd.targetInstanceId, host: null }, { workBranch: "oa-new" });
    const updated = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.deepEqual([updated.prNumber, updated.qaVerdict, updated.status], [11, "PASS", "PR_READY"]);
    await db.taskOrcaRun.update({ where: { id: run.id }, data: { status: "QUEUED" } });
    await handleTaskCommandComplete(db, { id: "c-resume", taskId: task.id, projectId: project.id, commandType: "task.develop_approved", payloadJson: JSON.stringify({ resumeFinalize: true }), requestedById: ctx.owner.id, targetInstanceId: cmd.targetInstanceId, host: null }, { workBranch: "oa-new" });
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } })).prNumber, 11);
  });
});

describe("Droid-Major 9 · Fork / 多远端下 gh pr view / create 显式 --repo", () => {
  function ghHarness(existing: boolean) {
    const calls: string[][] = [];
    let created = false;
    const exec: BridgeExec = async (bin, args) => {
      assert.equal(bin, "gh");
      calls.push(args);
      if (args[1] === "view") return existing || created ? { ok: true, stdout: JSON.stringify({ number: 42, url: "https://github.com/me/OA/pull/42", state: "OPEN" }) } : { ok: false, stdout: "", stderr: "no pull requests found" };
      if (args[1] === "create") { created = true; return { ok: true, stdout: "https://github.com/me/OA/pull/42\n" }; }
      return { ok: false, stdout: "" };
    };
    return { calls, exec };
  }
  const forkRemotes = [
    { name: "upstream", url: "https://github.com/original/OA.git", provider: "github", webUrl: "https://github.com/original/OA" },
    { name: "origin", url: "git@github.com:me/OA.git", provider: "github", webUrl: "https://github.com/me/OA" },
  ];
  const base = { repoPath: os.tmpdir(), baseBranch: "main", workBranch: "oa-task-1", title: "T", body: "B", fetchImpl: (async () => { throw new Error("不应走 Forgejo"); }) as unknown as typeof fetch, env: {}, forgejoToken: undefined };

  it("建 PR：view → create → view 全部带 --repo <push 远端 owner/repo>，绝不落到上游", async () => {
    const h = ghHarness(false);
    const pr = await createOrUpdatePullRequest({ ...base, remotes: forkRemotes, exec: h.exec, pushRemoteName: "origin" });
    assert.deepEqual([pr.prNumber, pr.prUrl], [42, "https://github.com/me/OA/pull/42"]);
    assert.deepEqual(h.calls.map((a) => a[1]), ["view", "create", "view"]);
    for (const args of h.calls) {
      assert.equal(args[args.indexOf("--repo") + 1], "me/OA", args.join(" "));
      assert.equal(args.join(" ").includes("original/OA"), false);
    }

    // origin 指向上游、fork 是另一个远端名：按 pushRemoteName 取 fork
    const reversed = [
      { name: "origin", url: "https://github.com/original/OA.git", provider: "github", webUrl: "https://github.com/original/OA" },
      { name: "fork", url: "https://github.com/me/OA.git", provider: "github", webUrl: "https://github.com/me/OA" },
    ];
    const h2 = ghHarness(true);
    await createOrUpdatePullRequest({ ...base, remotes: reversed, exec: h2.exec, pushRemoteName: "fork" });
    assert.equal(h2.calls.length, 1);
    assert.deepEqual(h2.calls[0].slice(0, 4), ["pr", "view", "--repo", "me/OA"]);

    // 无法解析 owner/repo 时拒绝，而不是让 gh 自行猜测目标仓库
    await assert.rejects(() => createOrUpdatePullRequest({ ...base, remotes: [{ name: "origin", url: "", provider: "github", webUrl: null }], exec: ghHarness(false).exec, pushRemoteName: "origin" }), /owner\/repo/);
  });
});

describe("Droid 关键 Minor", () => {
  it("mA：run.targetHostSetup 被软删后，后续指令拒绝入队并返回 409 host_setup_removed", async () => {
    const ctx = await bootTwoHosts();
    const project = await createBoundProject(ctx, { ownerId: ctx.owner.id });
    const { task } = await createRun(ctx, project, { reporterId: ctx.owner.id, data: { status: "AWAITING_APPROVAL" } });
    await db.orcaHostSetup.update({ where: { id: ctx.winSetup.id }, data: { removedAt: new Date() } });
    const before = await db.orcaCommand.count();
    await expectPluginError(approvePlanAndDevelop(db, ctx.admin, task.id, {}), 409, "host_setup_removed");
    await expectPluginError(enqueueOrcaCommand(db as OrcaWriteTx, { nodeId: "", targetInstanceId: ctx.winSetup.instanceId, commandType: "task.direct_develop", payload: { orcaRepoId: ctx.winSetup.orcaRepoId, hostSetupId: ctx.winSetup.id } } as never), 409, "host_setup_removed");
    assert.equal(await db.orcaCommand.count(), before, "没有任何指令入队");
  });

  it("mC：任务↔会话关联与成员 Worker 可见性统一按 OrcaSession.id 匹配", async () => {
    const ctx = await bootTwoHosts();
    const memberUser = await createUser("member");
    const member = plainMember(memberUser.id);
    const project = await createBoundProject(ctx, { ownerId: memberUser.id, code: "MCP" });
    const devSession = await db.orcaSession.findFirstOrThrow({ where: { orcaSessionId: "sess-w-work-001", instanceId: ctx.winSetup.instanceId } });
    await db.orcaSession.update({ where: { id: devSession.id }, data: { sharedProjectId: project.id, sharedAt: new Date(), sharedById: memberUser.id } });
    // 干扰项：另一条会话的 orcaSessionId 恰好等于 devSession 的主键形态不可能出现，但旧实现拿 orcaSessionId 去比对主键 → 永远匹配不上
    const { task } = await createRun(ctx, project, { reporterId: memberUser.id, data: { devSessionId: devSession.id, status: "DEVELOPING" } });
    assert.notEqual(devSession.id, devSession.orcaSessionId);

    const page = await listV3Sessions(db, ctx.admin, { q: "OA 合成工作会话 1", limit: 100 });
    const row = page.items.find((s) => s.id === devSession.id)!;
    assert.ok(row, "会话应在列表中");
    assert.equal(row.linkedTaskId, task.id);
    assert.equal(row.linkedTaskCode, "MCP-1");
    assert.ok(page.items.filter((s) => s.id !== devSession.id).every((s) => s.linkedTaskId === null));

    const worker = await db.orcaWorker.create({ data: { dispatchId: "w4-mc-worker", state: "running", hostSetupId: ctx.winSetup.id, orcaSessionId: devSession.orcaSessionId, executorInstanceId: ctx.winSetup.instanceId } });
    const stranger = await db.orcaWorker.create({ data: { dispatchId: "w4-mc-other", state: "running", hostSetupId: ctx.winSetup.id, orcaSessionId: "sess-w-work-040", executorInstanceId: ctx.winSetup.instanceId } });
    const access = await resolveV3Access(db, member);
    const visible = await filterVisibleWorkers(db, access, [worker, stranger]);
    assert.deepEqual(visible.map((w) => w.dispatchId), ["w4-mc-worker"]);
  });

  it("m7-local：executorHostLabel === \"local\" 的 Worker 与 Item Link 归属到上报实例", async () => {
    assert.equal(isLocalExecutorLabel("local"), true);
    assert.equal(isLocalExecutorLabel(" LOCAL "), true);
    assert.equal(isLocalExecutorLabel("192.168.233.101"), false);
    assert.equal(isLocalExecutorLabel(null), false);

    const { node } = await createNode("MimoDesktop");
    await ingestBridgeSyncV3(db, node, buildRealShapeLegacyBridgePayload("real-shape-legacy") as never);
    const instance = await db.orcaInstance.findUniqueOrThrow({ where: { installationId: "real-shape-legacy" } });
    assert.equal(await resolveExecutorInstanceId(db, instance.id, "local"), instance.id);

    const worker = await db.orcaWorker.findUniqueOrThrow({ where: { dispatchId: REAL_LOCAL_DISPATCH_ID } });
    assert.equal(worker.executorInstanceId, instance.id, "local Worker 命中上报实例");
    assert.equal(worker.executorHostLabel, "local");
    const link = await db.orcaBotItemLink.findFirstOrThrow({ where: { ref: REAL_LOCAL_DISPATCH_ID, item: { uid: REAL_LOCAL_ITEM_UID } } });
    assert.equal(link.executorInstanceId, instance.id, "local Item Link 命中上报实例");

    // 负载统计与按实例筛选恢复准确
    const byInstance = await db.orcaWorker.findMany({ where: { executorInstanceId: instance.id } });
    assert.deepEqual(byInstance.map((w) => w.dispatchId), [REAL_LOCAL_DISPATCH_ID]);
    assert.equal(byInstance[0].executorInstanceId, instance.id);
    assert.equal(await db.orcaWorker.count({ where: { executorInstanceId: instance.id, settledAt: null } }), 1);

    // 旧版本入库的历史行（executorInstanceId 为空）在下一轮同步时自愈
    await db.orcaBotItemLink.update({ where: { id: link.id }, data: { executorInstanceId: null } });
    await db.orcaWorker.update({ where: { id: worker.id }, data: { executorInstanceId: null } });
    await ingestBridgeSyncV3(db, node, buildRealShapeLegacyBridgePayload("real-shape-legacy") as never);
    assert.equal((await db.orcaBotItemLink.findUniqueOrThrow({ where: { id: link.id } })).executorInstanceId, instance.id);
    assert.equal((await db.orcaWorker.findUniqueOrThrow({ where: { id: worker.id } })).executorInstanceId, instance.id);
  });

  it("mI：bindRepoToProject 仅传 orcaProjectRefId 时优选就绪 Setup，而不是 id 最小的检出", async () => {
    const ctx = await bootTwoHosts();
    const [first, second] = [ctx.winSetup, ctx.macSetup].sort((a, b) => a.id.localeCompare(b.id));
    // id 最小的检出目录缺失（不可用）
    await db.orcaHostSetup.update({ where: { id: first.id }, data: { dirExists: false } });
    const project = await db.project.create({ data: { code: "MIBIND", name: "mI bind", ownerId: ctx.owner.id } });
    await bindRepoToProject(db, ctx.admin, { projectId: project.id, orcaProjectRefId: first.projectId! } as never);
    const binding = await db.projectOrcaBinding.findFirstOrThrow({ where: { projectId: project.id } });
    assert.equal(binding.repoId, second.legacyRepoId, "选中就绪的那台主机上的检出");
    assert.notEqual(binding.repoId, first.legacyRepoId);
    assert.equal(binding.orcaProjectRefId, first.projectId);
  });
});
