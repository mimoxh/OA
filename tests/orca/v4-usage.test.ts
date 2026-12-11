// v4 AI 提供商用量采集、跨主机去重、垃圾行过滤与权限隔离测试（U1, U2, U3, U5）
import "./setup-db";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { aggregateUsageFromInstances, loadOrcaUsage } from "@/lib/orca/v3/usage-view";
import { collectUsageFromAccountResult } from "../../scripts/orca/oa-orca-bridge.mjs";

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

let getUsageRoute: typeof import("@/app/api/orca/usage/route").GET;

function makeUser(id: string, permissions: string[], superAdmin: boolean): CurrentUser {
  return {
    id,
    name: id,
    email: `${id}@usage.test`,
    avatarColor: "#334155",
    title: null,
    roleKey: superAdmin ? "admin" : "member",
    roleName: "r",
    roles: [],
    departmentId: null,
    departmentName: null,
    permissions,
    dataScopes: { ...ALL_DATA_SCOPES, pms: "ALL" },
    superAdmin,
    railPins: [],
    railOrder: [],
  } as CurrentUser;
}

before(async () => {
  ({ GET: getUsageRoute } = await import("@/app/api/orca/usage/route"));
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
});

describe("v4 AI 提供商用量采集与聚合（U1, U2, U3, U5）", () => {
  it("U1：Bridge collectUsageFromAccountResult 过滤非提供商垃圾键、对账号做 12 位 hex 哈希、零邮箱/ID 泄露", () => {
    const rawAccountResult = {
      rateLimits: {
        claude: {
          status: "ok",
          planType: "max",
          email: "owner@company.example",
          accountId: "acct_secret_claude_99",
          session: { usedPercent: 42.5, resetsAt: "2026-12-11T05:00:00.000Z" },
          weekly: { usedPercent: 78, resetsAt: "2026-12-15T00:00:00.000Z" },
          updatedAt: "2026-12-11T00:00:00.000Z",
        },
        codex: {
          status: "ok",
          planType: "pro",
          session: { usedPercent: 18, resetsAt: "2026-12-11T04:00:00.000Z" },
          weekly: { usedPercent: 60, resetsAt: "2026-12-14T00:00:00.000Z" },
        },
        gemini: {
          status: "ok",
          email: "gem@company.example",
          buckets: [
            { name: "pro", usedPercent: 65, resetsAt: "2026-12-11T08:00:00.000Z" },
            { name: "flash", usedPercent: 12, resetsAt: "2026-12-11T08:00:00.000Z" },
          ],
        },
        kimi: { status: "unavailable", error: "not signed in" },
        // 6 类非提供商垃圾键：必须全部剔除
        claudeTarget: "systemDefault",
        codexAccounts: [{ email: "leak@company.example" }],
        geminiConfigured: true,
        antigravityTarget: "auto",
        minimaxAccounts: [],
        grokConfigured: false,
      },
      codex: { systemDefault: { email: "top-level-leak@company.example" } },
    };

    const rows = collectUsageFromAccountResult(rawAccountResult);
    const providers = rows.map((r: { provider: string }) => r.provider).sort();
    assert.deepEqual(providers, ["claude", "codex", "gemini", "kimi"]);

    const claude = rows.find((r: { provider: string }) => r.provider === "claude");
    assert.ok(claude);
    assert.match(claude.accountKey, /^g:[0-9a-f]{12}$/, "含邮箱等跨机云端身份时 accountKey 必须是 g:<12位hex>");
    assert.equal(claude.planType, "max");
    assert.equal(claude.sessionPercent, 42.5);
    assert.equal(claude.weeklyPercent, 78);

    const codex = rows.find((r: { provider: string }) => r.provider === "codex");
    assert.match(codex.accountKey, /^g:[0-9a-f]{12}$/, "来自顶层 systemDefault.email 的账号同样应生成 g:<12位hex> accountKey");

    const kimi = rows.find((r: { provider: string }) => r.provider === "kimi");
    assert.equal(kimi.status, "unavailable");
    assert.equal(kimi.errorKind, "auth");

    const gemini = rows.find((r: { provider: string }) => r.provider === "gemini");
    assert.equal(gemini.buckets.length, 2);
    assert.equal(gemini.buckets[0].name, "pro");

    // 同一邮箱与 accountId 在不同主机上产出确定性一致的 accountKey
    const rows2 = collectUsageFromAccountResult(rawAccountResult);
    assert.equal(rows2.find((r: { provider: string }) => r.provider === "claude").accountKey, claude.accountKey);

    const rawStr = JSON.stringify(rows);
    for (const secret of ["owner@company.example", "dev@company.example", "gem@company.example", "leak@company.example", "top-level-leak", "acct_secret_claude_99"]) {
      assert.equal(rawStr.includes(secret), false, `用量载荷严禁包含敏感信息：${secret}`);
    }
  });

  it("U2 & U5：跨主机同一账号按 accountKey（及老数据 resetTime）合并，过滤 3.2.0 垃圾行，15 分钟标 stale", () => {
    const now = new Date("2026-12-11T00:30:00.000Z");
    const freshTs = "2026-12-11T00:25:00.000Z";
    const olderTs = "2026-12-11T00:20:00.000Z";
    const staleTs = "2026-12-11T00:05:00.000Z"; // 25 分钟前 → stale

    const dto = aggregateUsageFromInstances(
      [
        {
          id: "inst-win",
          name: "MimoDesktop",
          usageJson: JSON.stringify([
            // 新版同账号（较旧一条）
            { provider: "claude", status: "ok", planType: "max", accountKey: "aabbccddeeff", sessionPercent: 30, sessionResetsAt: "2026-12-11T05:00:00.000Z", weeklyPercent: 80, weeklyResetsAt: "2026-12-15T00:00:00.000Z", updatedAt: olderTs },
            // 老版无 accountKey 同账号（用 resetTime 合并）
            { provider: "codex", sessionPercent: 25, sessionResetsAt: "2026-12-11T04:00:00.000Z", weeklyPercent: 50, weeklyResetsAt: "2026-12-14T00:00:00.000Z", updatedAt: olderTs },
            // Bridge 3.2.0 遗留 6 条垃圾行
            { provider: "claudeTarget" },
            { provider: "codexAccounts" },
            { provider: "geminiConfigured" },
            { provider: "antigravityTarget" },
            { provider: "minimaxAccounts" },
            { provider: "emptyProvider" },
            // 未登录
            { provider: "kimi", status: "unavailable", errorKind: "auth" },
          ]),
          lastInventoryAt: new Date(olderTs),
          lastHeartbeatAt: new Date(olderTs),
        },
        {
          id: "inst-mac",
          name: "MacBook",
          usageJson: JSON.stringify([
            // 同账号（更新一条，45% 应胜出并合并两台主机）
            { provider: "claude", status: "ok", planType: "max", accountKey: "aabbccddeeff", sessionPercent: 45, sessionResetsAt: "2026-12-11T05:00:00.000Z", weeklyPercent: 84, weeklyResetsAt: "2026-12-15T00:00:00.000Z", updatedAt: freshTs },
            // 同一提供商的不同账号（不得合并）
            { provider: "claude", status: "ok", planType: "pro", accountKey: "112233445566", sessionPercent: 10, sessionResetsAt: "2026-12-11T06:00:00.000Z", updatedAt: staleTs },
            // 老版无 accountKey 同账号（相同 resetTime，较新值 32% 胜出）
            { provider: "codex", sessionPercent: 32, sessionResetsAt: "2026-12-11T04:00:00.000Z", weeklyPercent: 55, weeklyResetsAt: "2026-12-14T00:00:00.000Z", updatedAt: freshTs },
            // 异常提供商
            { provider: "minimax", status: "unavailable", errorKind: "network" },
          ]),
          lastInventoryAt: new Date(freshTs),
          lastHeartbeatAt: new Date(freshTs),
        },
      ],
      now,
    );

    // 垃圾行彻底不可见
    const allProviderNames = [...dto.providers.map((p) => p.provider), ...dto.unavailable.map((u) => u.provider)];
    assert.deepEqual(allProviderNames.sort(), ["claude", "codex", "kimi", "minimax"]);

    // claude：2 个账号，其中 max 合并两主机并取最新 84% / 45%，pro 标记 stale
    const claude = dto.providers.find((p) => p.provider === "claude");
    assert.ok(claude);
    assert.equal(claude.accounts.length, 2);
    const mergedAcc = claude.accounts.find((a) => a.planType === "max");
    assert.ok(mergedAcc);
    assert.deepEqual(mergedAcc.hosts.sort(), ["MacBook", "MimoDesktop"]);
    assert.equal(mergedAcc.stale, false);
    assert.equal(mergedAcc.windows.find((w) => w.kind === "session")?.usedPercent, 45);
    assert.equal(mergedAcc.windows.find((w) => w.kind === "weekly")?.usedPercent, 84);
    const secondAcc = claude.accounts.find((a) => a.planType === "pro");
    assert.equal(secondAcc?.stale, true, "超过 15 分钟必须标 stale");

    // codex：老数据按 resetTime 合并为 1 个账号、2 台主机
    const codex = dto.providers.find((p) => p.provider === "codex");
    assert.ok(codex);
    assert.equal(codex.accounts.length, 1);
    assert.deepEqual(codex.accounts[0].hosts.sort(), ["MacBook", "MimoDesktop"]);
    assert.equal(codex.accounts[0].windows.find((w) => w.kind === "session")?.usedPercent, 32);

    // peak 指向最高使用率（claude weekly 84%）
    assert.deepEqual(dto.peak, { provider: "claude", label: "Claude", window: "weekly", usedPercent: 84 });

    // unavailable 包含 kimi(not_signed_in) 与 minimax(error)
    assert.equal(dto.unavailable.find((u) => u.provider === "kimi")?.reason, "not_signed_in");
    assert.equal(dto.unavailable.find((u) => u.provider === "minimax")?.reason, "error");
  });

  it("U3：GET /api/orca/usage 需 orca:view/orca:admin，无权限 403 + denied 审计，无 owned instance 空 DTO，管理员 200", async () => {
    const suffix = Math.random().toString(36).slice(2, 8);
    const role = await db.role.create({ data: { key: `v4usage-${suffix}`, name: "v4usage", permissions: JSON.stringify(["orca:view"]), permVersion: 2, system: true } });
    const adminDb = await db.user.create({ data: { email: `v4u-admin-${suffix}@oa.test`, name: "admin", passwordHash: "h", roleId: role.id } });
    const memberDb = await db.user.create({ data: { email: `v4u-member-${suffix}@oa.test`, name: "member", passwordHash: "h", roleId: role.id } });

    // 未登录 -> 401
    currentUser = null;
    assert.equal((await getUsageRoute()).status, 401);

    // v5：usage 门槛改为 orca:view || orca:admin —— 无 orca 权限的用户 403 + denied 审计
    currentUser = makeUser(memberDb.id, ["pms:view"], false);
    const beforeDenied = await db.auditLog.count({ where: { action: "denied", userId: memberDb.id } });
    const deniedRes = await getUsageRoute();
    assert.equal(deniedRes.status, 403);
    assert.ok((await db.auditLog.count({ where: { action: "denied", userId: memberDb.id } })) > beforeDenied);

    // 持 orca:view 但无 owned instance 的普通成员 → 200 空 DTO
    currentUser = makeUser(memberDb.id, ["orca:view", "pms:view"], false);
    const memberRes = await getUsageRoute();
    assert.equal(memberRes.status, 200, "orca:view 成员 usage 应 200");
    assert.deepEqual((await memberRes.json()).providers ?? [], [], "无 owned instance → 空 providers");

    // 管理员 -> 200
    currentUser = makeUser(adminDb.id, ["admin", "orca:admin"], true);
    const okRes = await getUsageRoute();
    assert.equal(okRes.status, 200);
    const body = await okRes.json();
    assert.ok(Array.isArray(body.providers));
    assert.ok(Array.isArray(body.unavailable));

    const direct = await loadOrcaUsage(db, currentUser);
    assert.ok(typeof direct.generatedAt === "string");
  });
});
