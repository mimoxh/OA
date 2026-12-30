import { ELSE_HANDLE } from "../../core/schema";
import type { NodeAdapters } from "../engine";
import { NodeError, done, evaluate } from "./value";

type Checked = { id: string; label: string; matched: boolean };

/** 从上到下求值，遇到第一个成立的分支为止；输入里记下求过值的分支 */
export const conditionNode: NodeAdapters["condition"] = {
  effect: () => "read",
  validate: () => null,
  resolveInput(node, scope) {
    const branches: Checked[] = [];
    for (const { id, label, when } of node.config.branches) {
      const matched = evaluate(when, scope);
      if (typeof matched !== "boolean") throw new NodeError("expression_error", `分支「${label || id}」的条件结果不是「是 / 否」`);
      branches.push({ id, label, matched });
      if (matched) break;
    }
    return { branches };
  },
  execute: async ({ input }) => done({ branch: (input as { branches: Checked[] }).branches.find((b) => b.matched)?.id ?? ELSE_HANDLE }),
};
