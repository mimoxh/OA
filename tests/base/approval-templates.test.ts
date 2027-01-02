// 出厂审批流程的步骤：只有出差减为一步；报销保留财务复核。已有的流程不改
import "./setup-db";
import assert from "node:assert/strict";
import { it } from "node:test";
import { db } from "@/lib/db";
import { ensureWorkspaceDefaults } from "@/lib/setup/defaults";

const steps = async () =>
  Object.fromEntries((await db.approvalFlow.findMany()).map((f) => [f.key, (JSON.parse(f.steps) as { approverType: string; roleKey?: string }[]).map((s) => s.roleKey ?? s.approverType)]));

it("新库的审批步骤", async () => {
  await ensureWorkspaceDefaults(db);
  assert.deepEqual(await steps(), {
    leave: ["manager"],
    expense: ["manager", "finance"],
    trip: ["manager"],
    general: ["manager"],
    purchase_order: ["manager", "finance"],
    workflow_publish: ["manager"],
  });
});

it("已有的流程再次执行默认配置后步骤不变", async () => {
  const before = JSON.stringify([{ name: "直属主管审批", approverType: "manager" }, { name: "总经理审批", approverType: "role", roleKey: "manager" }]);
  await db.approvalFlow.update({ where: { key: "trip" }, data: { steps: before } });
  await ensureWorkspaceDefaults(db);
  assert.equal((await db.approvalFlow.findUniqueOrThrow({ where: { key: "trip" } })).steps, before);
});
