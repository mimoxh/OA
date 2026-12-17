// OA 简化第一轮 #01「死代码清理」（.scratch/oa-simplify-r1/issues/01-dead-code.md）：
// 删掉零引用的文件、jpush / getui 两个只打印警告的推送驱动桩和无人调用的 Orca 标识符校验；把放在 src/ 下、从没被 pnpm test 执行过的
// 白板测试移进 tests/；同步因删除而过时的文档。被结构测试当锚点的 publishOrcaSessionsClosed 保留。
import "./setup-db";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { activePushDrivers } from "@/lib/push/drivers";
import { exists, read, sourceFiles } from "./support";

const TODO = { todo: "#01 死代码清理" };

/** 在本轮的基线上仍然没有任何地方引用的文件 */
const DEAD_FILES = [
  "src/components/docs/database/property-dialogs.tsx",
  "src/components/docs/database/toolbar-panels.tsx",
  "src/components/docs/database/views/board-view.tsx",
  "src/components/docs/database/views/calendar-view.tsx",
  "src/components/docs/database/views/gallery-view.tsx",
  "src/components/docs/database/views/table-view.tsx",
  "src/components/orca/pair-node-dialog.tsx",
  "src/components/pms/my-task-list.tsx",
  "src/lib/push/drivers/jpush.ts",
  "src/lib/push/drivers/getui.ts",
];

describe("#01 死代码清理", () => {
  it("零引用的文件和 jpush / getui 两个推送驱动桩已删除", TODO, () => {
    assert.deepEqual(DEAD_FILES.filter(exists), []);
  });

  it("src/ 下没有测试文件；白板文字对齐的测试在 tests/ 里，由 pnpm test 收集", TODO, () => {
    assert.deepEqual(
      sourceFiles("src").filter((f) => /\.test\.tsx?$/.test(f)),
      [],
    );
    assert.ok(exists("tests/docs/whiteboard-text-align.test.ts"));
  });

  it("推送驱动只剩 realtime：PUSH_DRIVERS 里写了 jpush / getui 也按未知名称忽略", TODO, () => {
    const prev = process.env.PUSH_DRIVERS;
    try {
      process.env.PUSH_DRIVERS = "realtime,jpush,getui";
      assert.deepEqual(
        activePushDrivers().map((d) => d.name),
        ["realtime"],
      );
    } finally {
      if (prev === undefined) delete process.env.PUSH_DRIVERS;
      else process.env.PUSH_DRIVERS = prev;
    }
  });

  it("手机端真机清单不再建议启用 jpush / getui", TODO, () => {
    assert.doesNotMatch(read("docs/mobile/M2-device-checklist.md"), /PUSH_DRIVERS=[^`\s]*(jpush|getui)/);
  });

  it("无人调用的 assertSafeOrcaIdentifier / isSafeRemoteName 已删除", TODO, () => {
    assert.doesNotMatch(read("src/lib/orca/redact.ts"), /\b(assertSafeOrcaIdentifier|isSafeRemoteName)\b/);
  });

  it("被结构测试当锚点的 publishOrcaSessionsClosed 保留", () => {
    assert.match(read("src/lib/orca/session-chat.ts"), /export async function publishOrcaSessionsClosed\(/);
  });
});
