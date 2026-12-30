import type { NodeAdapters } from "../engine";
import { done, evaluateArgs } from "./value";

/** 输出即整个流程的结果 */
export const endNode: NodeAdapters["end"] = {
  effect: () => "read",
  validate: () => null,
  resolveInput: (node, scope) => evaluateArgs(node.config.outputs, scope),
  execute: async ({ input }) => done(input),
};
