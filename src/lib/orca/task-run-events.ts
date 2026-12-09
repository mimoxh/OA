import type { DbClient } from "@/lib/db";
import { taskAudienceIds } from "@/lib/pms/task-access";
import { publish } from "@/lib/realtime/publish";

export async function publishTaskRunEvent(
  client: DbClient,
  taskId: string,
  projectId: string,
  status: string,
  statusText: string | null,
) {
  try {
    const userIds = await taskAudienceIds(client, taskId);
    if (!userIds.length) return;
    await publish([{ userIds, event: { type: "orca.run.updated", taskId, projectId, status, statusText, at: new Date().toISOString() } }]);
  } catch {
    // 实时推送失败不影响业务提交
  }
}
