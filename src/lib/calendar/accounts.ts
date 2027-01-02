/** 外部日历账户与个人同步偏好：本人自己管理，别人（包括管理员）看不到 */
import "server-only";
import { format } from "date-fns";
import { z } from "zod";
import { encryptApiKey } from "@/lib/ai/secret";
import type { db, DbClient } from "@/lib/db";
import { formatEventTime } from "@/lib/format";
import { parseInput } from "@/lib/oa/validate";
import type { ServiceActor } from "@/lib/oa/calendar-service";
import { audit } from "@/lib/services/notify";
import { parseUrlBounded } from "@/lib/url/bounded";
import { adapterFor as defaultAdapterFor } from "./adapters";
import type { CalendarAdapter, RemoteCalendar } from "./adapters/types";
import { exposedOaEvents, loadPreference } from "./exposure";
import { PHONE } from "./outbox";
import { DEFAULT_PREFERENCE, FIELD_LABELS, isProvider, PROVIDER_KEYS, PROVIDERS, syncErrorText, type AccountItem, type DeviceItem, type SyncLogItem, type SyncOverview, type SyncPreference } from "./shared";
import { CalendarSyncError } from "./sync-error";

type RootClient = typeof db;
const MAX_ACCOUNTS = 10;
const LOG_ROWS = 100;

export const connectionSchema = z.object({
  provider: z.enum(PROVIDER_KEYS as [string, ...string[]], "请选择日历服务"),
  username: z.string().trim().min(1, "请填写账号").max(200, "账号过长"),
  secret: z.string().trim().min(1, "请填写授权码").max(500, "授权码过长"),
  serverUrl: z.string().trim().max(500, "服务器地址过长").optional(),
});
export type ConnectionInput = z.input<typeof connectionSchema>;
type Connection = { provider: string; username: string; secret: string; serverUrl: string };

function connectionOf(input: ConnectionInput): Connection {
  const v = parseInput(connectionSchema, input);
  if (!isProvider(v.provider)) throw new Error("请选择日历服务");
  const raw = v.serverUrl || PROVIDERS[v.provider].server;
  if (!raw) throw new Error("请填写服务器地址");
  const url = parseUrlBounded(raw);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.search || url.hash) throw new Error("服务器地址不正确，应以 https:// 开头，且不含账号密码");
  return { provider: v.provider, username: v.username, secret: v.secret, serverUrl: url.href };
}

/** 读对方的日历列表，同时验证账号与授权码。网络请求在事务外进行 */
export async function testConnection(input: ConnectionInput, adapterFor: (provider: string) => CalendarAdapter = defaultAdapterFor): Promise<RemoteCalendar[]> {
  const c = connectionOf(input);
  try {
    return await adapterFor(c.provider).listCalendars({ ...c, signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    throw new Error(readable(e));
  }
}

function readable(e: unknown): string {
  if (!(e instanceof CalendarSyncError)) return syncErrorText("INTERNAL");
  if (e.code === "AUTH") return "账号或授权码不正确";
  return e.code === "NETWORK" ? "连不上对方服务器，请检查地址和网络" : syncErrorText(e.code);
}

/** 添加账户：先连通并确认所选日历确实存在，再保存 */
export async function addAccount(client: RootClient, user: ServiceActor, input: ConnectionInput & { calendarHref: string }, adapterFor?: (provider: string) => CalendarAdapter): Promise<{ id: string }> {
  const c = connectionOf(input);
  const calendar = (await testConnection(input, adapterFor)).find((x) => x.href === input.calendarHref);
  if (!calendar) throw new Error("没有找到所选的日历，请重新测试连接");
  return client.$transaction(async (tx) => {
    const mine = await tx.calendarAccount.findMany({ where: { userId: user.id, provider: { not: PHONE } }, select: { serverUrl: true, username: true, calendarHref: true } });
    if (mine.length >= MAX_ACCOUNTS) throw new Error(`最多添加 ${MAX_ACCOUNTS} 个外部日历`);
    if (mine.some((a) => a.serverUrl === c.serverUrl && a.username === c.username && a.calendarHref === calendar.href)) throw new Error("这个日历已经添加过");
    const row = await tx.calendarAccount.create({
      data: {
        userId: user.id,
        provider: c.provider,
        label: c.username,
        serverUrl: c.serverUrl,
        username: c.username,
        secretEncrypted: encryptApiKey(c.secret),
        secretHint: c.secret.length > 8 ? c.secret.slice(-4) : null,
        calendarHref: calendar.href,
        calendarName: calendar.name,
        nextSyncAt: new Date(),
      },
    });
    await audit(tx, { entityType: "calendar_account", entityId: row.id, action: "create", detail: `连接外部日历：${providerLabel(c.provider)}`, userId: user.id });
    return { id: row.id };
  });
}

const providerLabel = (p: string) => (isProvider(p) ? PROVIDERS[p].label : "外部日历");

async function ownAccount(client: DbClient, user: ServiceActor, id: string) {
  const row = await client.calendarAccount.findFirst({ where: { id, userId: user.id, provider: { not: PHONE } } });
  if (!row) throw new Error("外部日历不存在或已移除");
  return row;
}

/** 更新授权码：验证通过才保存，并恢复同步 */
export async function updateSecret(client: RootClient, user: ServiceActor, id: string, secret: string, adapterFor?: (provider: string) => CalendarAdapter): Promise<void> {
  const row = await ownAccount(client, user, id);
  const input = { provider: row.provider, username: row.username ?? "", serverUrl: row.serverUrl ?? undefined, secret };
  const c = connectionOf(input);
  await testConnection(input, adapterFor);
  await client.$transaction(async (tx) => {
    await tx.calendarAccount.update({ where: { id }, data: { secretEncrypted: encryptApiKey(c.secret), secretHint: c.secret.length > 8 ? c.secret.slice(-4) : null, status: "IDLE", failureCount: 0, lastErrorCode: null, nextSyncAt: new Date() } });
    await audit(tx, { entityType: "calendar_account", entityId: id, action: "update", detail: `更新授权码：${providerLabel(row.provider)}`, userId: user.id });
  });
}

/** 是否把 OA 日程也写入该日历。关闭后，以前写进去的副本会在下次同步时撤回 */
export async function setMirror(client: DbClient, user: ServiceActor, id: string, on: boolean): Promise<void> {
  const row = await ownAccount(client, user, id);
  if (row.mirrorOaEvents === on) return;
  await client.calendarAccount.update({ where: { id }, data: { mirrorOaEvents: on, ...(row.status !== "REAUTH" && { nextSyncAt: new Date() }) } });
  await audit(client, { entityType: "calendar_account", entityId: id, action: "update", detail: `${on ? "打开" : "关闭"}「把 OA 日程也写入该日历」：${providerLabel(row.provider)}`, userId: user.id });
}

/** 移除账户：OA 里已导入的日程一并删除，外部日历里的内容不动 */
export async function removeAccount(client: DbClient, user: ServiceActor, id: string): Promise<{ removed: number }> {
  const row = await ownAccount(client, user, id);
  const now = new Date();
  // 先删账户：映射随之清除，后面的软删除就不会再变成对外的删除
  await client.calendarAccount.delete({ where: { id } });
  const { count } = await client.calendarEvent.updateMany({ where: { sourceAccountId: id, organizerId: user.id, deletedAt: null }, data: { status: "CANCELLED", deletedAt: now, deletedById: user.id, updatedAt: now, syncVersion: { increment: 1 } } });
  await audit(client, { entityType: "calendar_account", entityId: id, action: "delete", detail: `移除外部日历：${providerLabel(row.provider)}，同时删除 OA 里导入的 ${count} 条日程`, userId: user.id });
  return { removed: count };
}

export async function assertOwnAccount(client: DbClient, user: ServiceActor, id: string): Promise<void> {
  await ownAccount(client, user, id);
}

/** 保存对外同步偏好。手机靠版本号发现变化；已写到外部日历的副本重新生成 */
export async function savePreference(client: DbClient, user: ServiceActor, input: SyncPreference): Promise<void> {
  const v = parseInput(z.object({ shareAttendees: z.boolean(), onlyMineOrAccepted: z.boolean() }), input);
  const before = await loadPreference(client, user.id);
  if (before.shareAttendees === v.shareAttendees && before.onlyMineOrAccepted === v.onlyMineOrAccepted) return;
  await client.calendarSyncPreference.upsert({ where: { userId: user.id }, create: { userId: user.id, ...v }, update: { ...v, version: { increment: 1 } } });
  const accounts = await client.calendarAccount.findMany({ where: { userId: user.id, provider: { not: PHONE }, mirrorOaEvents: true }, select: { id: true } });
  for (const { id } of accounts) {
    await client.calendarSyncLink.updateMany({ where: { accountId: id, state: "SYNCED", event: { OR: [{ sourceAccountId: null }, { sourceAccountId: { not: id } }] } }, data: { state: "PENDING_PUT", attempts: 0, nextAttemptAt: null } });
    await client.calendarAccount.updateMany({ where: { id, failureCount: 0, status: { not: "REAUTH" } }, data: { nextSyncAt: new Date() } });
  }
  await audit(client, { entityType: "calendar_account", entityId: user.id, action: "update", detail: `对外同步设置：${v.shareAttendees ? "带出" : "不带出"}参会人，${v.onlyMineOrAccepted ? "只带出我组织或已接受的日程" : "带出待定和未回复的日程"}`, userId: user.id });
}

// ───────────── 读取 ─────────────

const stamp = (d: Date) => format(d, "MM-dd HH:mm");

export async function loadOverview(client: DbClient, user: ServiceActor & { email: string }): Promise<SyncOverview> {
  const [devices, accounts, { shareAttendees, onlyMineOrAccepted }, exposed] = await Promise.all([
    client.calendarDeviceCredential.findMany({ where: { userId: user.id, revokedAt: null }, orderBy: { createdAt: "desc" } }),
    client.calendarAccount.findMany({ where: { userId: user.id, provider: { not: PHONE } }, orderBy: { createdAt: "asc" } }),
    loadPreference(client, user.id),
    exposedOaEvents(client, user.id, { from: new Date() }),
  ]);
  const sample = exposed.find((e) => e.attendees.length) ?? exposed[0];
  return {
    username: user.email,
    devices: devices.map((d): DeviceItem => ({ id: d.id, kind: d.kind === "ICS" ? "ICS" : "CALDAV", label: d.label, hint: d.tokenHint, lastUsedAt: d.lastUsedAt && stamp(d.lastUsedAt), lastClient: d.lastClient, createdAt: stamp(d.createdAt) })),
    accounts: accounts.map((a): AccountItem => ({
      id: a.id,
      provider: isProvider(a.provider) ? a.provider : "CALDAV",
      username: a.username ?? "",
      secretHint: a.secretHint,
      calendarName: a.calendarName,
      mirror: a.mirrorOaEvents,
      status: a.status,
      error: a.lastErrorCode && syncErrorText(a.lastErrorCode),
      lastSyncAt: a.lastSyncAt && stamp(a.lastSyncAt),
      serverUrl: a.serverUrl,
    })),
    preference: { ...DEFAULT_PREFERENCE, shareAttendees, onlyMineOrAccepted },
    exposedCount: exposed.length,
    sample: sample ? { title: sample.title, when: formatEventTime(sample.startAt, sample.endAt, sample.allDay), location: sample.location, attendees: sample.attendees.map((a) => a.user.name) } : null,
  };
}

/** 本人的同步与冲突记录，最近的在前 */
export async function loadSyncLogs(client: DbClient, userId: string): Promise<SyncLogItem[]> {
  const rows = await client.calendarSyncLog.findMany({ where: { account: { userId } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: LOG_ROWS, include: { account: { select: { provider: true, username: true } } } });
  const ids = [...new Set(rows.flatMap((r) => (r.eventId ? [r.eventId] : [])))];
  // 标题现查现用，不存进日志；只查本人看得到的
  const events = ids.length ? await client.calendarEvent.findMany({ where: { id: { in: ids }, OR: [{ organizerId: userId }, { attendees: { some: { userId } } }] }, select: { id: true, title: true } }) : [];
  const titles = new Map(events.map((e) => [e.id, e.title]));
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind === "CONFLICT" ? "CONFLICT" : "SYNC",
    result: r.result,
    source: r.account.provider === PHONE ? "手机" : `${providerLabel(r.account.provider)} ${r.account.username ?? ""}`.trim(),
    title: r.eventId ? (titles.get(r.eventId) ?? "已清除的日程") : null,
    text: r.kind === "CONFLICT" ? conflictText(r) : r.result === "ERROR" ? syncErrorText(r.errorCode) : `读入 ${r.pulled} · 写出 ${r.pushed} · 删除 ${r.removed}${r.result === "PARTIAL" ? "，部分日程没有成功" : ""}`,
    at: stamp(r.createdAt),
  }));
}

function conflictText(r: { winner: string | null; fieldsJson: string | null; localModifiedAt: Date | null; remoteModifiedAt: Date | null }): string {
  let fields: string[] = [];
  try {
    fields = (JSON.parse(r.fieldsJson ?? "[]") as unknown[]).flatMap((f) => (typeof f === "string" && FIELD_LABELS[f] ? [FIELD_LABELS[f]] : []));
  } catch {}
  const side = r.winner === "REMOTE" ? "保留了对方的修改" : "保留了 OA 的修改";
  const times = [r.localModifiedAt && `OA ${stamp(r.localModifiedAt)}`, r.remoteModifiedAt && `对方 ${stamp(r.remoteModifiedAt)}`].filter(Boolean).join(" · ");
  return [fields.length ? `${fields.join("、")}不一致，${side}` : side, times].filter(Boolean).join("；");
}
