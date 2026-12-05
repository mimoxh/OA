"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { runAction } from "@/lib/action";
import { parseInput } from "@/lib/oa/validate";
import * as inboxService from "@/lib/inbox/service";

export async function setNotificationRead(id: string, read: boolean) {
  return runAction(null, async (user) => {
    await inboxService.setNotificationsRead(db, user.id, [parseInput(z.string().min(1), id)], !!read);
    revalidatePath("/inbox");
  });
}

export async function markAllNotificationsRead(type?: string) {
  return runAction(null, async (user) => {
    const t = parseInput(z.string().max(30).optional(), type || undefined);
    const r = await inboxService.markAllNotificationsRead(db, user.id, t);
    revalidatePath("/inbox");
    return { count: r.ids.length };
  });
}

export async function deleteNotification(id: string) {
  return runAction(null, async (user) => {
    await inboxService.deleteNotification(db, user.id, parseInput(z.string().min(1), id));
    revalidatePath("/inbox");
  });
}

export async function clearReadNotifications() {
  return runAction(null, async (user) => {
    const count = await inboxService.clearReadNotifications(db, user.id);
    revalidatePath("/inbox");
    return { count };
  });
}
