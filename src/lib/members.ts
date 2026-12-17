import "server-only";
import { db } from "@/lib/db";

export type UserOption = { id: string; name: string; avatarColor: string; orcaBot?: true };

export function getActiveUsers(): Promise<UserOption[]> {
  return db.user.findMany({
    where: { active: true, isBot: false },
    select: { id: true, name: true, avatarColor: true },
    orderBy: { createdAt: "asc" },
  });
}
