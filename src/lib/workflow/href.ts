/** 工作流页面的地址，全部链接都从这里产生：列表、某个流程、某次运行。客户端与服务端共用 */
export function workflowHref(workflowId?: string, runId?: string): string {
  if (!workflowId) return "/workflows";
  return `/workflows/${workflowId}${runId ? `/runs/${runId}` : ""}`;
}

/** 某个流程的运行记录列表 */
export const workflowRunsHref = (workflowId: string) => `${workflowHref(workflowId)}/runs`;

/** 改路由前的地址，已存的通知里还有；只用来认出旧数据，不用来生成链接 */
export const LEGACY_WORKFLOW_BASE = "/studio/workflows";
