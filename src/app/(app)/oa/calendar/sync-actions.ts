"use server";

import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { runAction } from "@/lib/action";
import { hitRateLimit } from "@/lib/ai/rate-limit";
import * as accounts from "@/lib/calendar/accounts";
import { issueCredential, revokeCredential, rotateCredential } from "@/lib/calendar/credentials";
import { syncErrorText, type SyncPreference } from "@/lib/calendar/shared";
import { syncAccount } from "@/lib/calendar/sync-engine";

const PERMISSION = "oa:view";

/** 测试连接会由服务器向用户填写的地址发请求，限制次数，免得被用来探测 */
function limitOutbound(userId: string) {
  if (hitRateLimit(`calendar-connect:${userId}`, 20, 10 * 60_000)) throw new Error("操作太频繁，请过几分钟再试");
}

export async function loadSyncOverview() {
  return runAction(PERMISSION, (user) => accounts.loadOverview(db, user));
}

export async function loadSyncLogs() {
  return runAction(PERMISSION, (user) => accounts.loadSyncLogs(db, user.id));
}

/** 明文只在这一次返回 */
export async function createDevicePassword(label: string) {
  return runAction(PERMISSION, (user) => db.$transaction((tx) => issueCredential(tx, user, "CALDAV", label)));
}

export async function rotateDevicePassword(id: string) {
  return runAction(PERMISSION, (user) => db.$transaction((tx) => rotateCredential(tx, user, id)));
}

export async function createFeedToken() {
  return runAction(PERMISSION, (user) => db.$transaction((tx) => issueCredential(tx, user, "ICS", "日历订阅链接")));
}

export async function revokeDevice(id: string) {
  return runAction(PERMISSION, (user) => db.$transaction((tx) => revokeCredential(tx, user, id)));
}

export async function testCalendarAccount(input: accounts.ConnectionInput) {
  return runAction(PERMISSION, (user) => {
    limitOutbound(user.id);
    return accounts.testConnection(input);
  });
}

export async function addCalendarAccount(input: accounts.ConnectionInput & { calendarHref: string }) {
  return runAction(PERMISSION, async (user) => {
    limitOutbound(user.id);
    const { id } = await accounts.addAccount(db, user, input);
    const first = await syncAccount({ client: db }, id, { manual: true });
    revalidatePath("/oa/calendar");
    return { id, pulled: first.state === "done" ? first.pulled : 0 };
  });
}

export async function updateAccountSecret(id: string, secret: string) {
  return runAction(PERMISSION, async (user) => {
    limitOutbound(user.id);
    await accounts.updateSecret(db, user, id, secret);
  });
}

export async function setAccountMirror(id: string, on: boolean) {
  return runAction(PERMISSION, (user) => db.$transaction((tx) => accounts.setMirror(tx, user, id, on)));
}

export async function removeCalendarAccount(id: string) {
  return runAction(PERMISSION, async (user) => {
    const result = await db.$transaction((tx) => accounts.removeAccount(tx, user, id), { timeout: 20_000 });
    revalidatePath("/oa/calendar");
    return result;
  });
}

export async function syncAccountNow(id: string) {
  return runAction(PERMISSION, async (user) => {
    await accounts.assertOwnAccount(db, user, id);
    limitOutbound(user.id);
    const r = await syncAccount({ client: db }, id, { manual: true });
    revalidatePath("/oa/calendar");
    if (r.state === "error") throw new Error(syncErrorText(r.code));
    if (r.state === "busy") throw new Error("正在同步，请稍后再看");
    if (r.state === "skipped") throw new Error("这个账户暂时不能同步");
    return { pulled: r.pulled, pushed: r.pushed, removed: r.removed, failed: r.failed };
  });
}

export async function saveSyncPreference(input: SyncPreference) {
  return runAction(PERMISSION, (user) => db.$transaction((tx) => accounts.savePreference(tx, user, input)));
}
