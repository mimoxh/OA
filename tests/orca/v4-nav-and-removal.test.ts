// v4 导航兼容、15 个运维路由裁剪与总览 attention 瘦身回归（N1, N2, N5）
import "./setup-db";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { db } from "@/lib/db";
import type { OrcaActor } from "@/lib/orca/guard";
import { loadOrcaOverview } from "@/lib/orca/v3/overview";
import { buildOrcaHref, ORCA_TABS, parseOrcaNav } from "@/lib/orca/v3/ui-shared";

const REMOVED_ROUTE_FILES = [
  "src/app/api/orca/runs/route.ts",
  "src/app/api/orca/workers/route.ts",
  "src/app/api/orca/workers/[dispatchId]/route.ts",
  "src/app/api/orca/workers/[dispatchId]/stop/route.ts",
  "src/app/api/orca/workers/[dispatchId]/retry/route.ts",
  "src/app/api/orca/workers/[dispatchId]/send/route.ts",
  "src/app/api/orca/hosts/route.ts",
  "src/app/api/orca/hosts/reorganize/route.ts",
  "src/app/api/orca/projects/logical/[id]/checkouts/route.ts",
  "src/app/api/orca/projects/logical/[id]/workspaces/route.ts",
  "src/app/api/orca/projects/logical/merge/route.ts",
  "src/app/api/orca/projects/logical/rename/route.ts",
  "src/app/api/orca/projects/logical/split/route.ts",
  "src/app/api/orca/projects/suggestions/[id]/route.ts",
  "src/app/api/orca/repos/route.ts",
];

const ADDED_V4_ROUTE_FILES = [
  "src/app/api/orca/usage/route.ts",
  "src/app/api/orca/bots/[id]/chats/route.ts",
  "src/app/api/orca/projects/logical/[id]/tasks/route.ts",
  "src/app/api/orca/task-picker/route.ts",
];

describe("v4 导航兼容与 15 个运维路由彻底裁剪（N1, N2）", () => {
  it("N1：v5 仅 2 个页签；runs/hosts/repos 旧书签精准映射；tab=bots/sessions 报重定向意图；worker 参数被静默忽略", () => {
    assert.deepEqual(ORCA_TABS.map((t) => t.key), ["overview", "projects"]);
    assert.deepEqual(parseOrcaNav({ tab: "runs", worker: "ctx_123" }), { tab: "overview" });
    assert.deepEqual(parseOrcaNav({ tab: "hosts" }), { tab: "overview" });
    // v5 Module 5：tab=sessions/bots 不再映射到 bots 页签，而是 /messages 重定向意图
    assert.deepEqual(parseOrcaNav({ tab: "sessions", session: "s_old" }), { tab: "overview", session: "s_old", legacyBotChat: { session: "s_old" } });
    assert.deepEqual(parseOrcaNav({ tab: "repos", project: "p1" }), { tab: "projects", project: "p1" });
    assert.equal(buildOrcaHref({ tab: "overview" }), "/orca?tab=overview");
    // v5：/orca 源码中不存在「Bot 会话」页签 UI
    const workbenchDir = path.resolve(process.cwd(), "src/components/orca/workbench");
    for (const f of fs.readdirSync(workbenchDir)) {
      if (!f.endsWith(".tsx") && !f.endsWith(".ts")) continue;
      const content = fs.readFileSync(path.join(workbenchDir, f), "utf8");
      assert.equal(content.includes("Bot 会话"), false, `${f} 不应再包含「Bot 会话」`);
    }
    // ChatWorkspace 已删除
    assert.equal(fs.existsSync(path.resolve(process.cwd(), "src/components/orca/chat/chat-workspace.tsx")), false, "chat-workspace 应已删除");
    assert.equal(fs.existsSync(path.resolve(process.cwd(), "src/components/orca/chat/chat-rail.tsx")), false, "chat-rail 应已删除");
  });

  it("N2：15 个运维路由文件、2 个运维服务文件与 6 个已下线前端视图文件均已彻底删除，4 个 v4 新路由已到位", () => {
    for (const rel of REMOVED_ROUTE_FILES) {
      assert.equal(fs.existsSync(path.resolve(process.cwd(), rel)), false, `应已删除运维路由：${rel}`);
    }
    for (const rel of [
      "src/lib/orca/v3/workers-view.ts",
      "src/lib/orca/v3/hosts-view.ts",
      "src/components/orca/workbench/runs-view.tsx",
      "src/components/orca/workbench/worker-drawer.tsx",
      "src/components/orca/workbench/hosts-view.tsx",
      "src/components/orca/workbench/project-detail-dialogs.tsx",
      "src/components/orca/workbench/bots-view.tsx",
      "src/components/orca/workbench/sessions-view.tsx",
    ]) {
      assert.equal(fs.existsSync(path.resolve(process.cwd(), rel)), false, `应已删除旧文件：${rel}`);
    }
    for (const rel of ADDED_V4_ROUTE_FILES) {
      assert.equal(fs.existsSync(path.resolve(process.cwd(), rel)), true, `v4 新增路由必须存在：${rel}`);
    }
  });
});

describe("v4 总览「需要处理」瘦身（N5）", () => {
  it("N5：即使库里同时存在离线主机、目录缺失、等待人工 Worker、失败 Worker、不可达配对、项目归并建议与未推送分支，attention 也只含 bot_item / oa_task", async () => {
    await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
    const suffix = Math.random().toString(36).slice(2, 8);
    const role = await db.role.create({ data: { key: `v4n5-${suffix}`, name: "v4n5", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
    const admin = await db.user.create({ data: { email: `v4n5-${suffix}@oa.test`, name: "admin", passwordHash: "h", roleId: role.id } });
    const node = await db.orcaBridgeNode.create({ data: { name: `Offline-${suffix}`, tokenHash: `hash-n5-${suffix}`, tokenPrefix: `oa_n5_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", createdById: admin.id } });
    const host = await db.orcaHost.create({ data: { hostKey: `${node.id}:local`, nodeId: node.id, orcaHostId: "local", name: "OfflineHost" } });
    // 1. 离线主机（10 分钟前心跳）
    const inst = await db.orcaInstance.create({
      data: {
        installationId: `n5-inst-${suffix}`,
        nodeId: node.id,
        legacyHostId: host.id,
        name: "OfflineHost",
        platform: "darwin",
        authority: "bridge",
        lastHeartbeatAt: new Date(Date.now() - 10 * 60_000),
      },
    });
    // 2. 不可达配对环境
    await db.orcaPeerLink.create({
      data: { fromInstanceId: inst.id, environmentId: `env-dead-${suffix}`, name: `dead-peer-${suffix}`, reachable: false },
    });
    // 3. 目录缺失 + 未推送分支的 HostSetup
    const proj = await db.orcaProject.create({ data: { projectKey: `n5-proj-${suffix}`, kind: "git", displayName: "NoiseProj" } });
    const setup = await db.orcaHostSetup.create({
      data: {
        instanceId: inst.id,
        projectId: proj.id,
        orcaRepoId: `n5-repo-${suffix}`,
        displayName: "NoiseProj",
        kind: "git",
        dirExists: false,
        unpushedBranchesJson: JSON.stringify(["feat/unpushed"]),
      },
    });
    // 4. 项目归并建议
    await db.orcaProjectMergeSuggestion.create({
      data: { pairKey: `n5-pair-${suffix}`, setupRefA: setup.orcaRepoId, setupRefB: "other", rule: "C_REMOTE_OVERLAP", reason: "noise", status: "PENDING" },
    });
    // 5. 等待人工 Worker 与失败 Worker
    await db.orcaWorker.create({
      data: { dispatchId: `n5-wait-${suffix}`, state: "waiting", waitingOnHuman: true, title: "Noise Waiting Worker", originInstanceId: inst.id },
    });
    await db.orcaWorker.create({
      data: { dispatchId: `n5-fail-${suffix}`, state: "failed", title: "Noise Failed Worker", originInstanceId: inst.id, settledAt: new Date() },
    });
    // 6. 一条真实的 Bot 待拍板事项
    const bot = await db.orcaBot.create({
      data: { botKey: `${node.id}:n5-bot`, hostId: host.id, instanceId: inst.id, orcaBotId: `n5-bot-${suffix}`, name: "N5Bot" },
    });
    await db.orcaBotItem.create({
      data: { botId: bot.id, uid: `n5-item-${suffix}`, number: 501, title: "唯一应出现的待拍板项", status: "needs_you", version: 1 },
    });

    const ov = await loadOrcaOverview(db, {
      id: admin.id,
      permissions: ["admin", "orca:admin", "orca:view", "pms:view"],
      dataScopes: { pms: "ALL" },
      roleKey: "admin",
      superAdmin: true,
    } as unknown as OrcaActor);

    assert.equal(ov.counts.attention, ov.attention.length, "counts.attention 必须严格等于 attention.length");
    assert.ok(ov.attention.some((a) => a.botItem?.uid === `n5-item-${suffix}`));
    const forbiddenKinds = new Set([
      "worker_waiting",
      "host_offline",
      "dir_missing",
      "peer_unreachable",
      "merge_suggestion",
      "worker_failed",
      "unpushed_branch",
    ]);
    for (const a of ov.attention) {
      assert.ok(a.source === "bot_item" || a.source === "oa_task", `总览 attention 混入了非拍板项：${a.source}/${a.kind}`);
      assert.equal(forbiddenKinds.has(a.kind), false, `总览 attention 混入了已下线运维噪音：${a.kind}`);
    }
  });
});
