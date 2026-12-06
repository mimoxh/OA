/** 任务详情链接：项目内任务在项目页打开任务抽屉，独立任务（没有项目）用独立任务页 */
export function getTaskHref(task: { id: string; projectId?: string | null }): string {
  return task.projectId ? `/pms/projects/${task.projectId}?task=${task.id}` : `/pms/tasks/${task.id}`;
}
