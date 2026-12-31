import type { Notification, Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { LEGACY_WORKFLOW_BASE, workflowHref } from "@/lib/workflow/href";

/** 按类型筛选。流程的运行失败、停用触发等通知仍是 system 类型，按链接归入 workflow */
export function notificationTypeWhere(type: string | undefined): Prisma.NotificationWhereInput {
  if (!type) return {};
  return type === "workflow" ? { OR: [{ type }, ...[workflowHref(), LEGACY_WORKFLOW_BASE].map((base) => ({ type: "system", link: { startsWith: base } }))] } : { type };
}

export async function listNotifications(client: DbClient, userId: string, opts: { unreadOnly?: boolean; type?: string; limit?: number }): Promise<Notification[]> {
  return client.notification.findMany({
    where: { userId, ...(opts.unreadOnly ? { read: false } : {}), ...notificationTypeWhere(opts.type) },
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
    where: { userId, read: false, ...notificationTypeWhere(type) },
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
