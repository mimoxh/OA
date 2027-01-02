import type { TypeDecl, WorkflowDefinition } from "./schema";

export type { TypeDecl, WorkflowDefinition, WorkflowEdge, WorkflowNode, WorkflowNodeType } from "./schema";

/** draft：保存草稿；trial：试运行前；publish：送审前。后两者检查相同，写动作在试运行中如何处理由执行器决定 */
export type ValidateMode = "draft" | "trial" | "publish";

/** 放行到哪个阶段的节点：A 只含内部计算、AI 与只读动作；B 另含写动作、HTTP、MCP、Skill、审批 */
export type WorkflowStage = "A" | "B";

/** 可用的 OA 动作，由服务端按权限整理后传入 */
export type ActionSpec = {
  effect: "read" | "write";
  inputs: readonly { key: string; type: TypeDecl; required: boolean }[];
  output?: TypeDecl;
};
export type ActionCatalog = ReadonlyMap<string, ActionSpec>;

export type ValidateOptions = {
  mode: ValidateMode;
  /** 默认 B */
  stage?: WorkflowStage;
  /** 试运行 / 送审时不给目录，任何动作都不放行 */
  actions?: ActionCatalog;
};

export type IssueCode =
  // 结构
  | "invalid_schema"
  | "unsupported_version"
  | "definition_too_large"
  | "unknown_node_type"
  | "duplicate_id"
  | "duplicate_key"
  | "invalid_edge"
  | "invalid_parent"
  // 表达式与引用
  | "syntax"
  | "expression_limit"
  | "forbidden"
  | "unknown_identifier"
  | "unknown_function"
  | "unknown_node"
  | "unknown_field"
  | "not_upstream"
  | "needs_default"
  | "loop_scope"
  | "nullable"
  | "type_mismatch"
  // OA 动作
  /** 动作不属于节点写的业务模块 */
  | "module_mismatch"
  // 安全
  | "untrusted_system"
  // 试运行 / 送审
  | "required"
  | "missing_start"
  | "multiple_start"
  | "missing_end"
  | "unreachable"
  | "dead_end"
  | "cycle"
  | "branch_unconnected"
  | "empty_loop"
  | "node_not_available"
  | "write_not_allowed"
  | "unknown_action"
  | "unknown_resource"
  | "too_many_nodes"
  | "too_many_edges"
  | "loop_too_deep"
  | "too_many_iterations"
  | "out_of_range";

export type ValidationIssue = {
  code: IssueCode;
  message: string;
  nodeId?: string;
  edgeId?: string;
  /** 出错的字段路径，如 config.branches.0.when；没有 nodeId / edgeId 时相对整份定义 */
  field?: string;
  /** 表达式内的字符位置，从 0 起 */
  pos?: number;
};

export type ValidationResult = { ok: true; issues: []; definition: WorkflowDefinition } | { ok: false; issues: ValidationIssue[] };
