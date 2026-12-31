/** OA 动作节点：只读动作直接读取，写动作经网关判级（oa-write.ts） */
import type { NodeAdapters } from "../engine";
import { executeRead, isReadAction, workflowActionCatalog } from "./oa-read";
import { executeWrite, resumeWrite, simulateWrite } from "./oa-write";
import { evaluateArgs } from "./value";

export const actionNode: NodeAdapters["action"] = {
  effect: (node) => (isReadAction(node.config.actionKey) ? "read" : "write"),
  validate: (node) => (workflowActionCatalog().has(node.config.actionKey) ? null : `动作「${node.config.actionKey}」不存在或不可用`),
  resolveInput: (node, scope) => evaluateArgs(node.config.args, scope),
  execute: (x) => (isReadAction(x.node.config.actionKey) ? executeRead(x) : executeWrite(x)),
  dryRun: simulateWrite,
  resume: resumeWrite,
};
