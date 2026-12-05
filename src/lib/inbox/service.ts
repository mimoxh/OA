import type { Notification } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";

export async function listNotifications(client: DbClient, userId: string, opts: { unreadOnly?: boolean; type?: string; limit?: number }): Promise<Notification[]> {
  return client.notification.findMany({
    where: { userId, ...(opts.unreadOnly ? { read: false } : {}), ...(opts.type ? { type: opts.type } : {}) },
    orderBy: { createdAt: "desc" },
    ...(opts.limit ? { take: opts.limit } : {}),
  });
}

export async function setNotificationsRead(client: DbClient, userId: string, ids: string[], read: boolean): Promise<number> {
  const r = await client.notification.updateMany({ where: { id: { in: ids }, userId }, data: { read } });
  return r.count;
}

export async function markAllNotificationsRead(client: DbClient, userId: string, type?: string): Promise<{ ids: string[] }> {
  const rows = await client.notification.findMany({
    where: { userId, read: false, ...(type ? { type } : {}) },
    select: { id: true },
  });
  const ids = rows.map((r) => r.id);
  if (ids.length) await client.notification.updateMany({ where: { id: { in: ids }, userId }, data: { read: true } });
  return { ids };
}

export async function deleteNotification(client: DbClient, userId: string, id: string): Promise<void> {
  await client.notification.deleteMany({ where: { id, userId } });
}

export async function clearReadNotifications(client: DbClient, userId: string): Promise<number> {
  const r = await client.notification.deleteMany({ where: { userId, read: true } });
  return r.count;
}
