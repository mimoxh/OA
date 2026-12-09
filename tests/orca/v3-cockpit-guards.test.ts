import "./setup-db";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import {
  approvePlanAndDevelop,
  cancelOrcaRun,
  requestChangesOnPr,
  requestMergePr,
  resumeOrcaRunStep,
  cleanupOrcaRunWorktree,
  retryOrcaRun,
  reviewQaNeedsReview,
  submitPlanFeedback,
  requestBotConsult,
} from "@/lib/orca/task-loop";
import { bindBotItemToTask } from "@/lib/orca/v3/bot-led";
import { buildV3Payloads } from "./v3-fixture";

let currentUser: CurrentUser | null = null;
const dalPath = require.resolve("@/lib/auth/dal");
require.cache[dalPath] = { id: dalPath, filename: dalPath, loaded: true, exports: {
  getCurrentUser: async () => currentUser,
  getEnabledApps: async () => getEnabledAppKeys(db),
  isAppEnabled: async (k: string) => (await getEnabledAppKeys(db)).has(k as never),
  can: (u: CurrentUser, p: string) => u.permissions.includes("admin") || u.permissions.includes(p),
} } as unknown as NodeJS.Module;

let postItemReply: typeof import("@/app/api/orca/tasks/[taskId]/item-reply/route").POST;

function makeUser(id: string, permissions: string[], superAdmin = false): CurrentUser {
  return { id, name: id, email: `${id}@x.test`, avatarColor: "#334155", title: null, roleKey: superAdmin ? "admin" : "member", roleName: "r", roles: [], departmentId: null, departmentName: null, permissions, dataScopes: { ...ALL_DATA_SCOPES, pms: "SELF" }, superAdmin, railPins: [], railOrder: [] } as CurrentUser;
}

type Boot = Awaited<ReturnType<typeof bootFresh>>;
let bootPromise: Promise<Boot> | null = null;
function boot() {
  bootPromise ??= bootFresh();
  return bootPromise;
}

async function bootFresh() {
  ({ POST: postItemReply } = await import("@/app/api/orca/tasks/[taskId]/item-reply/route"));
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  const suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `v3cg-${suffix}`, name: "v3cg", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
  const adminDb = await db.user.create({ data: { email: `v3cg-admin-${suffix}@oa.test`, name: "admin", passwordHash: "h", roleId: role.id } });
  const memberDb = await db.user.create({ data: { email: `v3cg-member-${suffix}@oa.test`, name: "member", passwordHash: "h", roleId: role.id } });
  const node = await db.orcaBridgeNode.create({ data: { name: "MimoDesktop", tokenHash: `hash-win-cg-${suffix}`, tokenPrefix: `oa_orca_wincg_${suffix}`, platform: "win32", lastSyncedAt: new Date() } });
  const payloads = buildV3Payloads();
  await ingestBridgeSyncV3(db, node, payloads.windows, new Date());
  const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { legacyRepoId: { not: null } } });
  const repo = await db.orcaRepo.findUniqueOrThrow({ where: { id: setup.legacyRepoId! } });
  const bot = await db.orcaBot.findFirstOrThrow({ where: { instanceId: { not: null } } });
  return { admin: makeUser(adminDb.id, ["admin"], true), member: makeUser(memberDb.id, ["orca:view", "pms:view"]), memberDb, adminDb, repo, bot, setup };
}

async function makeRun(ctx: Boot, opts: { workMode?: string; botItemUid?: string } = {}) {
  const project = await db.project.create({ data: { code: `CG${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`.slice(0, 20), name: "guard proj", ownerId: ctx.adminDb.id } });
  await db.projectMember.create({ data: { projectId: project.id, userId: ctx.memberDb.id, role: "member" } });
  await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: ctx.repo.id, isPrimary: true, defaultHostSetupId: ctx.setup.id } });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: ctx.bot.id, isPrimary: true } });
  const task = await db.task.create({ data: { projectId: project.id, no: 1, title: "guard task", reporterId: ctx.adminDb.id } });
  const run = await db.taskOrcaRun.create({
    data: {
      taskId: task.id, projectId: project.id, targetRepoId: ctx.repo.id, assignedBotId: ctx.bot.id,
      targetInstanceId: ctx.setup.instanceId, baseBranch: "main", workBranch: "oa-guard",
      workMode: opts.workMode ?? "WORKER_DIRECT", status: "FAILED",
      botItemUid: opts.botItemUid ?? null,
    },
  });
  return { project, task, run };
}

function expectForbidden(e: unknown, label: string) {
  const status = (e as { status?: number }).status;
  assert.equal(status, 403, `${label} 应对非创建人/非管理员成员 403，实际 ${status}: ${(e as Error)?.message}`);
}

before(async () => { await boot(); });

describe("orca v3 cockpit guards（非创建人非项目管理员成员 → 全部 403）", () => {
  it("table-driven：每个座舱写操作服务端均拒绝 plain member", async () => {
    const ctx = await boot();
    const { task } = await makeRun(ctx);
    const member = ctx.member;
    const cases: [string, () => Promise<unknown>][] = [
      ["plan feedback", () => submitPlanFeedback(db, member, task.id, { answers: [], extraFeedback: "x" })],
      ["approve", () => approvePlanAndDevelop(db, member, task.id, {})],
      ["request changes", () => requestChangesOnPr(db, member, task.id, { feedback: "x" })],
      ["merge", () => requestMergePr(db, member, task.id, {})],
      ["cancel", () => cancelOrcaRun(db, member, task.id)],
      ["retry", () => retryOrcaRun(db, member, task.id)],
      ["qa-review", () => reviewQaNeedsReview(db, member, task.id, { decision: "PASS" })],
      ["bind-item", () => bindBotItemToTask(db, member, task.id, "some-uid")],
      ["recover retry_step", () => resumeOrcaRunStep(db, member, task.id)],
      ["recover cleanup_worktree", () => cleanupOrcaRunWorktree(db, member, task.id)],
      ["consult", () => requestBotConsult(db, member, task.id, { botId: ctx.bot.id, prompt: "x" })],
    ];
    for (const [label, fn] of cases) {
      await assert.rejects(fn, (e: unknown) => { expectForbidden(e, label); return true; }, `${label} 必须 reject`);
    }
    // item-reply 走路由（守卫在路由层）
    const botRun = await makeRun(ctx, { workMode: "BOT_LED", botItemUid: "guard-item-1" });
    await db.orcaBotItem.create({ data: { botId: ctx.bot.id, uid: "guard-item-1", title: "guard item", status: "needs_you" } }).catch(() => null);
    currentUser = member;
    const res = await postItemReply(
      new NextRequest(`http://oa.test/api/orca/tasks/${botRun.task.id}/item-reply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ answer: "hi", version: 0 }) }),
      { params: Promise.resolve({ taskId: botRun.task.id }) },
    );
    assert.equal(res.status, 403, "item-reply 对 plain member 必须 403");
  });

  it("任务创建人本人不被误伤（守卫通过后才轮到业务校验）", async () => {
    const ctx = await boot();
    const { task } = await makeRun(ctx);
    // creator = adminDb（reporterId），管理员权限用户应通过守卫——结果可以是业务 409/网络错误，但绝不能是 403
    try {
      await cancelOrcaRun(db, ctx.admin, task.id);
    } catch (e) {
      assert.notEqual((e as { status?: number }).status, 403, "创建人不应被守卫 403");
    }
  });
});
