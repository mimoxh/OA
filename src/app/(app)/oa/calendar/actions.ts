"use server";

import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { runAction } from "@/lib/action";
import * as calendarService from "@/lib/oa/calendar-service";

export type { EventInput } from "@/lib/oa/calendar-service";

export async function saveEvent(input: calendarService.EventInput) {
  return runAction("oa:view", async (user) => {
    const result = await db.$transaction((tx) => calendarService.saveEvent(tx, user, input));
    revalidatePath("/oa/calendar");
    return result;
  });
}

export async function deleteEvent(id: string) {
  return runAction("oa:view", async (user) => {
    await db.$transaction((tx) => calendarService.deleteEvent(tx, user, id));
    revalidatePath("/oa/calendar");
  });
}

export async function respondEvent(id: string, status: "accepted" | "tentative" | "declined") {
  return runAction("oa:view", async (user) => {
    await db.$transaction((tx) => calendarService.respondEvent(tx, user, id, status));
    revalidatePath("/oa/calendar");
  });
}
