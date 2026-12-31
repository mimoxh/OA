/** 工作流页面的地址，全部链接都从这里产生：列表、某个流程、某次运行。客户端与服务端共用 */
export function workflowHref(workflowId?: string, runId?: string): string {
  if (!workflowId) return "/workflows";
  return `/workflows/${workflowId}${runId ? `/runs/${runId}` : ""}`;
}

/** 某个流程的运行记录列表 */
export const workflowRunsHref = (workflowId: string) => `${workflowHref(workflowId)}/runs`;
