// OA 简化第二轮 #02「删掉只被测试调用的 Orca REST 端点」（.scratch/oa-simplify-r2/issues/02-orca-rest.md）：
// 15 个 /api/orca/* 端点前端和桥接脚本都不调用，删掉；页面照常走 Server Action，桥接照常走 bridge 端点；
// 没有 Server Action 的 bind-item 能力保留在服务层（bindBotItemToTask）。代码和注释里写到的 /api/orca 路径都必须还有对应的路由。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { ROOT, exists, read, sourceFiles } from "./support";

const TODO = { todo: "#02 删掉只被测试调用的 Orca REST 端点" };
const ORCA_API = "src/app/api/orca";

/** 盘点核对过：前端、桥接脚本、手机和桌面壳都不调用，只有测试调用 */
const REMOVED = [
  "bots/[id]/grants",
  "bots/[id]/topics",
  "bots/items/reply",
  "projects/[projectId]/bot-members",
  "projects/logical/[id]/bind",
  "sessions/[id]/create-task",
  "sessions/[id]/export-doc",
  "sessions/[id]/reply",
  "tasks/[taskId]/bind-item",
  "tasks/[taskId]/consult",
  "tasks/[taskId]/dispatch",
  "tasks/[taskId]/item-reply",
  "tasks/[taskId]/plan",
  "tasks/[taskId]/pr",
  "tasks/[taskId]/recover",
];

/** 页面上这些能力走的 Server Action（与被删端点共用同一条服务链路） */
const SERVER_ACTIONS = [
  "grantOrcaBotAction",
  "revokeOrcaBotGrantAction",
  "listOrcaBotGrantsAction",
  "startBotTopicAction",
  "replyOrcaBotItemAction",
  "addProjectBotMemberAction",
  "removeProjectBotMemberAction",
  "bindLogicalProjectAction",
  "convertSessionToTaskAction",
  "exportSessionToDocAction",
  "sendOrcaSessionMessageAction",
  "requestBotConsultAction",
  "dispatchTaskToOrcaAction",
  "replyTaskBotItemAction",
  "submitPlanFeedbackAction",
  "approvePlanAndDevelopAction",
  "requestChangesOnPrAction",
  "requestMergePrAction",
  "cancelOrcaRunAction",
  "retryOrcaRunAction",
  "recoverOrcaRunAction",
];

/** 文件里写到的 /api/orca 路径；模板字符串的 ${…} 记为 [*]，句末的点去掉 */
function orcaPathsIn(rel: string): string[] {
  const text = read(rel).replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, "[*]");
  return [...text.matchAll(/\/api\/orca(?:\/[\w.*\-[\]]+)*/g)].map((m) => m[0].replace(/\.+$/, ""));
}

/** 路径能否对应到现有的路由目录：[x]、[*]、* 匹配任意一层，** 匹配其余全部；字面段也能落到动态目录（具体 id） */
function resolves(urlPath: string): boolean {
  let dirs = [path.join(ROOT, ORCA_API)];
  for (const seg of urlPath.replace(/^\/api\/orca\/?/, "").split("/").filter(Boolean)) {
    if (seg === "**") return true;
    const wild = seg === "*" || /^\[.*\]$/.test(seg);
    dirs = dirs.flatMap((dir) =>
      fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && (wild || e.name === seg || /^\[[^\]]+\]$/.test(e.name)))
        .map((e) => path.join(dir, e.name)),
    );
    if (!dirs.length) return false;
  }
  return true;
}

describe("#02 删掉只被测试调用的 Orca REST 端点", () => {
  it("15 个只被测试调用的端点已删除", TODO, () => {
    assert.deepEqual(
      REMOVED.filter((p) => exists(`${ORCA_API}/${p}/route.ts`)),
      [],
    );
  });

  it("前端、服务端和桥接脚本的代码与注释里写到的每个 /api/orca 路径都还有对应的路由", () => {
    const bridgeScripts = fs
      .readdirSync(path.join(ROOT, "scripts/orca"))
      .filter((f) => f.endsWith(".mjs"))
      .map((f) => `scripts/orca/${f}`);
    const files = [...sourceFiles("src"), ...sourceFiles("server"), ...bridgeScripts];
    const broken = files.flatMap((f) =>
      orcaPathsIn(f)
        .filter((p) => !resolves(p))
        .map((p) => `${f}: ${p}`),
    );
    assert.deepEqual(broken, []);
  });

  it("页面上的这些能力照常走 Server Action", () => {
    const actions = read("src/app/(app)/orca/actions.ts");
    assert.deepEqual(
      SERVER_ACTIONS.filter((name) => !new RegExp(`export async function ${name}\\b`).test(actions)),
      [],
    );
  });

  it("没有 Server Action 的 bind-item 能力保留在服务层", () => {
    assert.match(read("src/lib/orca/v3/bot-led.ts"), /export async function bindBotItemToTask\b/);
  });
});
