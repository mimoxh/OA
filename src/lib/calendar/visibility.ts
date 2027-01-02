import type { Prisma } from "@/generated/prisma/client";

/** 我组织或参与、且没有取消的日程。读日程的地方都用它，漏掉 deletedAt 会让已取消的日程重新出现 */
export const myEventsWhere = (userId: string): Prisma.CalendarEventWhereInput => ({
  deletedAt: null,
  OR: [{ organizerId: userId }, { attendees: { some: { userId } } }],
});

/** 手机或外部账户带进来的日程只属于本人，超级管理员也不能查看或修改 */
export const isImported = (e: { sourceAccountId: string | null }) => e.sourceAccountId !== null;

export const uidOf = (e: { id: string; uid: string | null }) => e.uid ?? `${e.id}@oa-suite`;
export const modifiedOf = (e: { updatedAt: Date | null; createdAt: Date }) => e.updatedAt ?? e.createdAt;
