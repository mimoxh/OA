import type { DbClient } from "@/lib/db";
import { taskAudienceIds } from "@/lib/pms/task-access";
import { hasRealtimeBuffer, queueEvent } from "@/lib/realtime/buffer";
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
    const event = { type: "orca.run.updated", taskId, projectId, status, statusText, at: new Date().toISOString() };
    if (hasRealtimeBuffer()) queueEvent(userIds, event);
    else await publish([{ userIds, event }]);
  } catch {
    // 实时推送失败不影响业务提交
  }
}
