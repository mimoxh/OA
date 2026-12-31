/**
 * 运行与节点的错误类别，执行器与界面共用。
 * WorkflowRun.error 只存类别代码（workflow:manage 可见）；WorkflowNodeRun.error 存「代码: 明细」，明细可能含业务数据。
 */
export const RUN_ERROR_LABELS = {
  // 运行身份失效：停止运行
  account_inactive: "运行身份的账号已停用或不可用",
  run_permission_revoked: "运行身份不再有运行流程的权限",
  membership_revoked: "运行身份不再是流程成员，或角色不够",
  // 单个节点缺权限
  permission_denied: "运行身份缺少节点所需的权限或数据范围",
  app_disabled: "节点依赖的应用已停用",
  // 其他
  // 不再产生，只用来显示工作流还能停用时留下的运行记录
  plugin_disabled: "AI 工作流插件已停用",
  invalid_definition: "流程定义不合法",
  node_not_available: "当前版本不能运行这类节点",
  expression_error: "表达式计算失败",
  payload_too_large: "节点输入或输出超过上限",
  loop_limit: "遍历的项数或循环次数超过上限",
  node_execution_limit: "节点执行次数超过上限",
  active_time_limit: "运行时间超过上限",
  ai_call_limit: "AI 调用次数超过上限",
  outcome_unknown: "结果不明：节点可能已经生效，请核对后再处理",
  interrupted: "节点多次执行中断",
  node_failed: "节点执行失败",
  internal_error: "执行器内部错误",
} as const;

export type RunErrorCode = keyof typeof RUN_ERROR_LABELS;

const DETAIL_MAX = 1000;

export const formatNodeError = (code: RunErrorCode, message: string) => `${code}: ${message.length > DETAIL_MAX ? `${message.slice(0, DETAIL_MAX - 1)}…` : message}`;

export function parseNodeError(error: string | null): { code: RunErrorCode; message: string } | null {
  if (!error) return null;
  const at = error.indexOf(": ");
  const code = error.slice(0, at);
  return Object.hasOwn(RUN_ERROR_LABELS, code) ? { code: code as RunErrorCode, message: error.slice(at + 2) } : { code: "node_failed", message: error };
}
