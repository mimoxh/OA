// 移除已撤销节点确认对话框：文案覆盖全部阻断情形 + 短屏布局回归（头部可滚动、底栏不收缩）
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import path from "node:path";
import { REVOKED_NODE_REMOVAL_CONFIRM_DESCRIPTION } from "@/lib/orca/v3/ui-shared";

const root = path.resolve(__dirname, "../..");

describe("移除已撤销节点确认对话框文案与布局", () => {
  it("确认文案覆盖全部阻断情形", () => {
    for (const fragment of [
      "项目绑定",
      "默认检出",
      "lead Bot",
      "任务研发记录",
      "目标实例",
      "历史报告",
      "合成实例",
      "脱管",
      "共享到项目",
      "群话题",
      "任务关联",
      "仅关联 Bot",
      "已结束指令",
      "排队中或执行中",
    ]) {
      assert.ok(REVOKED_NODE_REMOVAL_CONFIRM_DESCRIPTION.includes(fragment), `文案缺少「${fragment}」`);
    }
  });

  it("确认文案写明对聊天的影响", () => {
    for (const fragment of ["退出所在的群聊", "和它们的单聊也不再显示", "标为已失效"]) {
      assert.ok(REVOKED_NODE_REMOVAL_CONFIRM_DESCRIPTION.includes(fragment), `文案缺少「${fragment}」`);
    }
  });

  it("节点接入对话框使用统一文案常量", () => {
    const src = readFileSync(path.join(root, "src/components/settings/orca-node-access-dialog.tsx"), "utf8");
    assert.ok(src.includes("description={REVOKED_NODE_REMOVAL_CONFIRM_DESCRIPTION}"));
  });

  it("Dialog 容器使用 dvh 上限、头部可滚动、底栏 shrink-0", () => {
    const src = readFileSync(path.join(root, "src/components/ui/dialog.tsx"), "utf8");
    assert.ok(src.includes("max-h-[min(78vh,calc(100dvh-2rem))]"), "容器必须使用 dvh 高度上限");
    assert.ok(src.includes("min-h-0 min-w-0 flex-1 self-stretch overflow-y-auto"), "头部文字区必须可滚动");
    const footer = src.match(/<div className="flex shrink-0 items-center justify-end gap-2 border-t/);
    assert.ok(footer, "底栏必须 shrink-0");
  });
});
