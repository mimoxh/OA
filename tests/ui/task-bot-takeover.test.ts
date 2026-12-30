// UI 静态接缝：三个显式派单弹窗在创建调用内一次传 orcaDispatch；task-drawer 读取接管结果并用统一文案提示。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { describeTakeoverOutcome } from "@/lib/orca/task-takeover-shared";

const read = (p: string) => readFileSync(p, "utf8");
const files = ["src/components/pms/task-dialog.tsx", "src/components/pms/task-center.tsx", "src/components/im/quick-task-dialog.tsx"];

describe("task-bot-takeover UI 接缝", () => {
  it("task-dialog / task-center / quick-task-dialog 在显式 Bot 路径传 orcaDispatch", () => {
    for (const file of files) {
      const src = read(file);
      assert.match(src, /orcaDispatch/, `${file} 应传 orcaDispatch`);
      assert.match(src, /snapOrcaBot|findOrcaBotByVirtualUserId/, `${file} orcaDispatch 应与显式 Bot 选择绑定`);
      assert.match(src, /describeTakeoverOutcome/, `${file} 应使用统一接管文案`);
    }
  });

  it("创建后不再跟随调用 dispatchTaskToOrcaAction，也不再使用 deferOrcaTakeover", () => {
    for (const file of files) {
      const src = read(file);
      assert.doesNotMatch(src, /dispatchTaskToOrcaAction/, `${file} 不得在创建后二次派单`);
      assert.doesNotMatch(src, /deferOrcaTakeover|deferTakeover/, `${file} 不得再推迟接管`);
      assert.doesNotMatch(src, /已创建并派单/, `${file} 不得使用未核实结果的静态派单成功文案`);
    }
  });

  it("task-drawer 读取 orcaTakeover 并经 describeTakeoverOutcome 给出接管提示", () => {
    const src = read("src/components/pms/task-drawer.tsx");
    assert.match(src, /orcaTakeover/);
    assert.match(src, /describeTakeoverOutcome/);
    assert.match(src, /toastTakeover/);
  });

  it("任务多维表格新建与更新行后同样提示接管结果；没有同机检出按警告提示", () => {
    const src = read("src/components/base/base-workspace.tsx");
    assert.match(src, /toastTakeover\(orcaTakeover, "create"\)/);
    assert.match(src, /toastTakeover\(orcaTakeover, "update"\)/);
    const { tone, message } = describeTakeoverOutcome([{ status: "skipped", reason: "bot_host_no_checkout", hint: "原因说明" }], { context: "update" });
    assert.equal(tone, "warning");
    assert.match(message, /原因说明/);
  });
});
