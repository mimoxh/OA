// UI 静态接缝：三个显式派单弹窗只在显式派单路径传 deferOrcaTakeover；task-drawer 读取 orcaTakeover 并弹出接管提示。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const read = (p: string) => readFileSync(p, "utf8");

describe("task-bot-takeover UI 接缝", () => {
  it("task-dialog / task-center / quick-task-dialog 仅在显式派单路径传 deferOrcaTakeover", () => {
    for (const file of ["src/components/pms/task-dialog.tsx", "src/components/pms/task-center.tsx", "src/components/im/quick-task-dialog.tsx"]) {
      const src = read(file);
      assert.match(src, /deferOrcaTakeover: true/, `${file} 应在显式派单路径 deferOrcaTakeover`);
      // deferOrcaTakeover 必须与"用户选了 Orca Bot"的条件绑定（snapOrcaBot / orcaBot 之类）
      assert.match(src, /snapOrcaBot|orcaBot|findOrcaBotByVirtualUserId/, `${file} defer 应与显式 Bot 选择绑定`);
    }
  });

  it("task-drawer 读取 orcaTakeover 并给出接管提示", () => {
    const src = read("src/components/pms/task-drawer.tsx");
    assert.match(src, /orcaTakeover/);
    assert.match(src, /已接手|已排队|toastTakeover/);
  });

  it("弹窗 defer 只在 createTask 显式派单场景：不能把 defer 无条件平铺到所有 createTask 调用", () => {
    for (const file of ["src/components/pms/task-dialog.tsx", "src/components/pms/task-center.tsx", "src/components/im/quick-task-dialog.tsx"]) {
      const src = read(file);
      // deferOrcaTakeover 应以三元 / 条件形式出现（snapOrcaBot ? { deferOrcaTakeover: true } : undefined）
      assert.match(src, /\?\s*\{\s*deferOrcaTakeover: true\s*\}\s*:\s*undefined/, `${file} deferOrcaTakeover 必须是条件式`);
    }
  });
});
