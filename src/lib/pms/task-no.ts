/**
 * 任务编号分配：项目内任务在每个项目内递增（key 带项目 id），独立任务（projectId 为空）共用一条全局序列。
 * 序列行落后于表里已有的最大编号时（有行绕过服务直接插入）先补齐再用，保证不重号。
 */
import type { DbClient } from "@/lib/db";

export async function nextTaskNo(client: DbClient, projectId: string | null): Promise<number> {
  const key = projectId ? `base:pms.task:code:${projectId}` : "base:pms.task:code";
  const agg = await client.task.aggregate({ where: { projectId }, _max: { no: true } });
  const max = agg._max.no ?? 0;
  const seq = await client.sequence.upsert({
    where: { key },
    create: { key, value: max + 1 },
    update: { value: { increment: 1 } },
  });
  if (seq.value <= max) {
    const bumped = await client.sequence.update({ where: { key }, data: { value: max + 1 } });
    return bumped.value;
  }
  return seq.value;
}
