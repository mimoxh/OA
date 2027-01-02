import "server-only";
import type { DbClient } from "@/lib/db";

/** 手机一侧由手机自己来取，不需要写回队列 */
export const PHONE = "PHONE";

/**
 * 日程变动后，把它在外部日历里的对应条目标为待写回，并让相关账户尽快同步。
 * 和业务修改放在同一个事务里：进程中途退出也不会漏写。
 */
export async function queueEventSync(client: DbClient, eventId: string, op: "put" | "delete"): Promise<void> {
  const now = new Date();
  await client.calendarSyncLink.updateMany({
    where: { eventId, state: { not: "DELETED" }, account: { provider: { not: PHONE } } },
    data: { state: op === "put" ? "PENDING_PUT" : "PENDING_DELETE", attempts: 0, nextAttemptAt: null, lastErrorCode: null },
  });
  const event = await client.calendarEvent.findUnique({ where: { id: eventId }, select: { organizerId: true, sourceAccountId: true, attendees: { select: { userId: true } } } });
  if (!event) return;
  const people = [event.organizerId, ...event.attendees.map((a) => a.userId)];
  await client.calendarAccount.updateMany({
    where: {
      enabled: true,
      provider: { not: PHONE },
      // 正在退避的账户按原计划重试，不被日程改动提前
      failureCount: 0,
      status: { not: "REAUTH" },
      OR: [{ links: { some: { eventId } } }, { mirrorOaEvents: true, userId: { in: people } }],
    },
    data: { nextSyncAt: now },
  });
}
