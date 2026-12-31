/** SQL 节点：按 config.source 分派到 OA 数据（sql.ts）或外部数据库（sql-external.ts） */
import "server-only";
import { hasPermission } from "@/lib/permissions";
import { loadExternalDatabase } from "../../connect/databases";
import type { WorkflowNode } from "../../core/types";
import type { NodeAdapter, NodeExecution } from "../engine";
import { sqlOaNode, type SqlOaNode } from "./sql";
import { externalSqlNode, type SqlExternalNode } from "./sql-external";
import { NodeError } from "./value";

type SqlNode = Extract<WorkflowNode, { type: "sql" }>;

const external = externalSqlNode(loadExternalDatabase);
const isOa = (node: SqlNode): node is SqlNode & SqlOaNode => node.config.source === "oa";
const asExternal = (x: NodeExecution<SqlNode>) => ({ ...x, node: x.node as SqlExternalNode });

/** 没有经过审批的语句只有能管理的人才能执行：草稿保存之后，权限可能已被收回，或换了别人来试运行 */
function assertTrialAllowed({ run, identity }: NodeExecution<SqlNode>): void {
  if (!run.versionId && !hasPermission(identity.permissions, "workflow:manage")) throw new NodeError("permission_denied", "运行身份缺少权限 workflow:manage，不能执行没有经过审批的 SQL");
}

export const sqlNode: NodeAdapter<SqlNode> = {
  effect: (node) => (isOa(node) ? sqlOaNode.effect() : external.effect(node as SqlExternalNode)),
  requires: (node) => (isOa(node) ? sqlOaNode.requires(node) : []),
  validate: (node) => (isOa(node) ? sqlOaNode.validate(node) : external.validate(node as SqlExternalNode)),
  resolveInput: (node, scope) => (isOa(node) ? sqlOaNode.resolveInput(node, scope) : external.resolveInput(node as SqlExternalNode, scope)),
  async execute(x) {
    if (isOa(x.node)) return sqlOaNode.execute(x);
    assertTrialAllowed(x);
    return external.execute(asExternal(x));
  },
  /** 只有外部数据库的写入会走到这里：检查语句与登记的数据库，不连接 */
  async dryRun(x) {
    assertTrialAllowed(x);
    return external.dryRun(asExternal(x));
  },
};
