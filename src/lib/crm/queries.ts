import "server-only";
import { db } from "@/lib/db";
import type { UserOption } from "@/lib/crm/types";

export type { UserOption };

export function getActiveUsers(): Promise<UserOption[]> {
  return db.user.findMany({
    where: { active: true, isBot: false },
    select: { id: true, name: true, avatarColor: true },
    orderBy: { createdAt: "asc" },
  });
}
