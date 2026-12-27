/** 任务详情链接：项目内任务在项目页打开任务抽屉，独立任务（没有项目）用独立任务页 */
export function getTaskHref(task: { id: string; projectId?: string | null }): string {
  return task.projectId ? `/pms/projects/${task.projectId}?task=${task.id}` : `/pms/tasks/${task.id}`;
}

/** 来源消息的定位链接：/messages/<会话>?seq=<序号>，话题消息再带 &thread=<根消息> */
export function sourceMessageHref(input: { conversationId: string; seq?: number | null; threadRootId?: string | null }): string {
  const params = new URLSearchParams();
  if (input.seq != null && input.seq > 0) params.set("seq", String(input.seq));
  if (input.threadRootId) params.set("thread", input.threadRootId);
  const qs = params.toString();
  return `/messages/${input.conversationId}${qs ? `?${qs}` : ""}`;
}
