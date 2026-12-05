"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { runAction } from "@/lib/action";
import { audit } from "@/lib/services/notify";
import * as announcementService from "@/lib/oa/announcement-service";
import type { AnnouncementInput } from "@/lib/oa/announcement-service";
import { parseInput } from "@/lib/oa/validate";

export type { AnnouncementInput } from "@/lib/oa/announcement-service";

export async function saveAnnouncement(input: AnnouncementInput) {
  return runAction("oa:announcement", async (user) => {
    const { id } = await db.$transaction((tx) => announcementService.saveAnnouncement(tx, user, input));
    revalidatePath("/oa/announcements");
    revalidatePath(`/oa/announcements/${id}`);
    return { id };
  });
}

export async function setAnnouncementPinned(id: string, pinned: boolean) {
  return runAction("oa:announcement", async () => {
    await db.announcement.update({ where: { id: parseInput(z.string().min(1), id) }, data: { pinned: !!pinned } });
    revalidatePath("/oa/announcements");
  });
}

export async function deleteAnnouncement(id: string) {
  return runAction("oa:announcement", async (user) => {
    const a = await db.announcement.findUnique({ where: { id: parseInput(z.string().min(1), id) } });
    if (!a) throw new Error("公告不存在");
    await db.$transaction(async (tx) => {
      await tx.announcement.delete({ where: { id: a.id } });
      await tx.notification.deleteMany({ where: { type: "announcement", link: `/oa/announcements/${a.id}` } });
      await audit(tx, { entityType: "announcement", entityId: a.id, action: "delete", detail: a.title, userId: user.id });
    });
    revalidatePath("/oa/announcements");
  });
}
