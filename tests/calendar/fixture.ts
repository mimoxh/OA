import { db } from "@/lib/db";
import { loadCalendarUser, type CalendarUser } from "@/lib/calendar/credentials";

/** 建一批成员，返回可直接调用日历服务的身份 */
export async function makeUsers<K extends string>(specs: Record<K, string[]>): Promise<Record<K, CalendarUser>> {
  const out = {} as Record<K, CalendarUser>;
  for (const [key, permissions] of Object.entries(specs) as [K, string[]][]) {
    const role = await db.role.create({ data: { key: `role_${key}`, name: key, permissions: JSON.stringify(permissions), permVersion: 99 } });
    const user = await db.user.create({ data: { email: `${key}@oa.test`, name: key, passwordHash: "x", roleId: role.id } });
    const loaded = await loadCalendarUser(db, user.id);
    if (!loaded) throw new Error(`${key} 没有日历权限`);
    out[key] = loaded;
  }
  return out;
}

export { ics, stampOf, type IcsFields } from "./fixture-ics";
