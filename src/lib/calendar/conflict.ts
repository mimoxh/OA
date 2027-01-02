import "server-only";
import type { CalendarEvent } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import type { ParsedVevent } from "./ics";

/** 对方时钟比服务器快时按收到的时间算，免得一直赢 */
export const clampModified = (at: Date | null, now: Date): Date | null => (at && at > now ? now : at);

/** 两边都改过时留最后修改的一边；时间相同或对方没有可信时间时取 OA */
export const remoteWins = (local: Date, remote: Date | null): boolean => !!remote && remote.getTime() > local.getTime();

type Content = Pick<CalendarEvent, "title" | "description" | "location" | "startAt" | "endAt" | "allDay" | "status">;

/** 不一致的字段名。只记名字，不记内容 */
export function changedFields(a: Content, b: Pick<ParsedVevent, "title" | "description" | "location" | "startAt" | "endAt" | "allDay" | "status">): string[] {
  const out: string[] = [];
  for (const k of ["title", "description", "location", "allDay", "status"] as const) if ((a[k] ?? null) !== (b[k] ?? null)) out.push(k);
  for (const k of ["startAt", "endAt"] as const) if (a[k].getTime() !== b[k].getTime()) out.push(k);
  return out;
}

/** 同一次冲突只记一条：手机收到 412 后可能反复重试 */
export async function logConflict(client: DbClient, c: { accountId: string; eventId: string; winner: "OA" | "REMOTE"; fields: string[]; localModifiedAt: Date; remoteModifiedAt: Date | null }): Promise<void> {
  const same = { accountId: c.accountId, eventId: c.eventId, kind: "CONFLICT", winner: c.winner, localModifiedAt: c.localModifiedAt, remoteModifiedAt: c.remoteModifiedAt };
  if (await client.calendarSyncLog.findFirst({ where: same, select: { id: true } })) return;
  await client.calendarSyncLog.create({ data: { ...same, result: "OK", fieldsJson: JSON.stringify(c.fields) } });
}
