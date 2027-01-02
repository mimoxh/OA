import "./setup-db";
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { db } from "@/lib/db";
import { removeAccount, savePreference, loadOverview, loadSyncLogs } from "@/lib/calendar/accounts";
import { authenticateCredential, issueCredential, revokeCredential, rotateCredential, type CalendarUser } from "@/lib/calendar/credentials";
import { exposedOaEvents } from "@/lib/calendar/exposure";
import { cleanupCalendar } from "@/lib/calendar/sync-engine";
import { myEventsWhere } from "@/lib/calendar/visibility";
import { createEvent, deleteEvent, respondEvent, saveEvent, updateEvent } from "@/lib/oa/calendar-service";
import { GET as feed } from "@/app/api/calendar/feed/[token]/route";
import { config } from "@/proxy";
import { makeUsers } from "./fixture";

let u: Record<"alice" | "bob" | "admin", CalendarUser>;
const soon = (hours: number) => new Date(Date.now() + hours * 3600_000);
const days = (n: number) => new Date(Date.now() - n * 86_400_000);
const make = (user: CalendarUser, title: string, extra: Partial<Parameters<typeof createEvent>[2]> = {}) => createEvent(db, user, { title, startAt: soon(24), endAt: soon(25), allDay: false, ...extra });
const account = (userId: string, extra = {}) => db.calendarAccount.create({ data: { userId, provider: "QQ", label: "QQ", username: "1@qq.com", serverUrl: "https://dav.qq.com/", calendarHref: "/c/", secretEncrypted: "x", ...extra } });

before(async () => {
  u = await makeUsers({ alice: ["oa:view"], bob: ["oa:view"], admin: ["admin"] });
});
beforeEach(async () => {
  await db.calendarEvent.deleteMany();
  await db.calendarAccount.deleteMany();
  await db.calendarSyncPreference.deleteMany();
});
after(() => db.$disconnect());

describe("软删除与版本号", () => {
  it("删除后保留记录、版本号加一，各处读取都看不到，也不能再改或再删", async () => {
    const ev = await make(u.alice, "周会", { attendeeIds: [u.bob.id] });
    await deleteEvent(db, u.alice, ev.id);
    const row = await db.calendarEvent.findUniqueOrThrow({ where: { id: ev.id } });
    assert.deepEqual([row.status, row.syncVersion, row.deletedById], ["CANCELLED", 2, u.alice.id]);
    assert.ok(row.deletedAt);
    for (const who of [u.alice, u.bob]) assert.equal(await db.calendarEvent.count({ where: myEventsWhere(who.id) }), 0);
    await assert.rejects(deleteEvent(db, u.alice, ev.id), /不存在/);
    await assert.rejects(updateEvent(db, u.alice, ev.id, { title: "x" }), /不存在/);
    await assert.rejects(respondEvent(db, u.bob, ev.id, "accepted"), /不存在/);
  });

  it("只改颜色不升版本号，改内容才升", async () => {
    const ev = await make(u.alice, "周会");
    const input = { id: ev.id, title: ev.title, startAt: ev.startAt.toISOString(), endAt: ev.endAt.toISOString(), allDay: false, attendeeIds: [] };
    await saveEvent(db, u.alice, { ...input, color: "#ff0000" });
    const colored = await db.calendarEvent.findUniqueOrThrow({ where: { id: ev.id } });
    assert.deepEqual([colored.color, colored.syncVersion, colored.updatedAt?.getTime()], ["#ff0000", 1, ev.updatedAt?.getTime()]);
    await saveEvent(db, u.alice, { ...input, title: "周会 2", color: "#ff0000" });
    assert.equal((await db.calendarEvent.findUniqueOrThrow({ where: { id: ev.id } })).syncVersion, 2);
  });
});

describe("D6：管理员不能碰别人导入的日程", () => {
  it("管理员可以改普通日程，但看不到也改不了、删不了导入的日程", async () => {
    const plain = await make(u.alice, "普通会议");
    await updateEvent(db, u.admin, plain.id, { title: "管理员改过" });
    const acc = await account(u.alice.id);
    const imported = await createEvent(db, u.alice, { title: "体检", startAt: soon(1), endAt: soon(2), allDay: false }, { sourceAccountId: acc.id, uid: "x" });
    await assert.rejects(updateEvent(db, u.admin, imported.id, { title: "改" }), /不存在/);
    await assert.rejects(deleteEvent(db, u.admin, imported.id), /不存在/);
    await updateEvent(db, u.alice, imported.id, { title: "体检改期" });
    assert.equal((await db.calendarEvent.findUniqueOrThrow({ where: { id: imported.id } })).title, "体检改期");
  });

  it("导入的日程不能邀请 OA 成员；重复日程的单次只读", async () => {
    const acc = await account(u.alice.id);
    const imported = await createEvent(db, u.alice, { title: "体检", startAt: soon(1), endAt: soon(2), allDay: false }, { sourceAccountId: acc.id });
    await assert.rejects(updateEvent(db, u.alice, imported.id, { addAttendeeIds: [u.bob.id] }), /不能添加 OA 参会人/);
    await db.calendarEvent.update({ where: { id: imported.id }, data: { readOnly: true } });
    await assert.rejects(updateEvent(db, u.alice, imported.id, { title: "改" }), /原日历/);
  });
});

describe("D3：移除账户", () => {
  it("导入的日程软删除，OA 日程和手机新建的日程不动，不会留下对外的删除", async () => {
    const acc = await account(u.alice.id);
    const imported = await createEvent(db, u.alice, { title: "体检", startAt: soon(1), endAt: soon(2), allDay: false }, { sourceAccountId: acc.id });
    await db.calendarSyncLink.create({ data: { accountId: acc.id, eventId: imported.id, externalUid: "x", externalHref: "/c/x.ics" } });
    const own = await make(u.alice, "周会");
    await assert.rejects(removeAccount(db, u.bob, acc.id), /不存在/);
    await assert.rejects(removeAccount(db, u.admin, acc.id), /不存在/);
    assert.deepEqual(await removeAccount(db, u.alice, acc.id), { removed: 1 });
    assert.ok((await db.calendarEvent.findUniqueOrThrow({ where: { id: imported.id } })).deletedAt);
    assert.equal((await db.calendarEvent.findUniqueOrThrow({ where: { id: own.id } })).deletedAt, null);
    assert.equal(await db.calendarSyncLink.count(), 0);
  });
});

describe("对外同步偏好", () => {
  it("默认只带出本人组织或已接受的；打开后带出未回复的；已拒绝的始终不带出", async () => {
    await make(u.alice, "我组织的");
    for (const status of ["pending", "accepted", "tentative", "declined"] as const) {
      const ev = await make(u.bob, status, { attendeeIds: [u.alice.id] });
      if (status !== "pending") await respondEvent(db, u.alice, ev.id, status);
    }
    const titles = async () => (await exposedOaEvents(db, u.alice.id)).map((e) => e.title).sort();
    assert.deepEqual(await titles(), ["accepted", "我组织的"].sort());
    await savePreference(db, u.alice, { shareAttendees: false, onlyMineOrAccepted: false });
    assert.deepEqual(await titles(), ["accepted", "pending", "tentative", "我组织的"].sort());
  });

  it("改偏好会让写到外部日历的副本重新生成，导入的日程不受影响", async () => {
    const acc = await account(u.alice.id, { mirrorOaEvents: true });
    const own = await make(u.alice, "周会");
    const imported = await createEvent(db, u.alice, { title: "体检", startAt: soon(1), endAt: soon(2), allDay: false }, { sourceAccountId: acc.id });
    for (const [e, n] of [[own, "a"], [imported, "b"]] as const) await db.calendarSyncLink.create({ data: { accountId: acc.id, eventId: e.id, externalUid: n, externalHref: `/c/${n}.ics` } });
    await savePreference(db, u.alice, { shareAttendees: true, onlyMineOrAccepted: true });
    const states = Object.fromEntries((await db.calendarSyncLink.findMany()).map((l) => [l.externalUid, l.state]));
    assert.deepEqual(states, { a: "PENDING_PUT", b: "SYNCED" });
  });
});

describe("同步密码与订阅令牌", () => {
  it("明文只在创建和轮换时返回，库里只有哈希；轮换与撤销立即生效；登录密码无效", async () => {
    const { id, secret } = await issueCredential(db, u.alice, "CALDAV", "iPhone");
    assert.match(secret, /^([A-HJKMNP-Z2-9]{4}-){4}[A-HJKMNP-Z2-9]{4}$/);
    const row = await db.calendarDeviceCredential.findUniqueOrThrow({ where: { id } });
    assert.equal(JSON.stringify(row).includes(secret), false);
    assert.equal(row.tokenHint, secret.slice(-4));
    const login = (s: string, email = u.alice.email) => authenticateCredential(db, "CALDAV", s, { email });
    assert.equal((await login(secret))?.id, u.alice.id);
    assert.equal((await login(secret.toLowerCase().replace(/-/g, "")))?.id, u.alice.id);
    assert.equal(await login(secret, u.bob.email), null);
    assert.equal(await login("x"), null);
    assert.equal(await authenticateCredential(db, "ICS", secret), null);
    await assert.rejects(rotateCredential(db, u.bob, id), /不存在/);
    const rotated = await rotateCredential(db, u.alice, id);
    assert.equal(await login(secret), null);
    assert.ok(await login(rotated.secret));
    await revokeCredential(db, u.alice, id);
    assert.equal(await login(rotated.secret), null);
    const audits = await db.auditLog.findMany({ where: { entityType: "calendar_device", entityId: id } });
    assert.deepEqual(audits.map((a) => a.action).sort(), ["issue_key", "revoke", "rotate_token"]);
    assert.equal(JSON.stringify(audits).includes(secret), false);
  });

  it("成员停用后立即失效", async () => {
    const { secret } = await issueCredential(db, u.bob, "CALDAV", "Pixel");
    await db.user.update({ where: { id: u.bob.id }, data: { active: false } });
    assert.equal(await authenticateCredential(db, "CALDAV", secret, { email: u.bob.email }), null);
    await db.user.update({ where: { id: u.bob.id }, data: { active: true } });
  });
});

describe(".ics 只读订阅", () => {
  const get = (token: string) => feed(new Request("http://oa.test/"), { params: Promise.resolve({ token }) });

  it("带出本人日程与最近取消的，默认不含参会人；响应不缓存", async () => {
    await make(u.alice, "评审", { attendeeIds: [u.bob.id] });
    const gone = await make(u.alice, "取消的会");
    await deleteEvent(db, u.alice, gone.id);
    const { secret } = await issueCredential(db, u.alice, "ICS", "订阅");
    const res = await get(`${secret}.ics`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    const text = await res.text();
    assert.match(text, /SUMMARY:评审/);
    assert.match(text, /STATUS:CANCELLED/);
    assert.doesNotMatch(text, /ATTENDEE|ORGANIZER|@oa\.test/);
    await savePreference(db, u.alice, { shareAttendees: true, onlyMineOrAccepted: true });
    assert.match((await (await get(secret)).text()).replace(/\r\n /g, ""), /ATTENDEE;.*mailto:bob@oa\.test/);
  });

  it("重置后旧地址立即 404；错误令牌 404；登录代理不拦这个地址", async () => {
    const first = await issueCredential(db, u.alice, "ICS", "订阅");
    const second = await issueCredential(db, u.alice, "ICS", "订阅");
    assert.equal((await get(first.secret)).status, 404);
    assert.equal((await get(second.secret)).status, 200);
    assert.equal((await get("nope")).status, 404);
    const matcher = new RegExp(`^${config.matcher[0]}$`);
    assert.equal(matcher.test(`/api/calendar/feed/${second.secret}.ics`), false);
    assert.equal(matcher.test("/api/calendar/feed/x/y"), true);
    assert.equal(matcher.test("/oa/calendar"), true);
  });
});

describe("清理与读取", () => {
  it("映射墓碑 90 天、已删除日程 180 天后清除；还没写回的删除留着", async () => {
    const acc = await account(u.alice.id);
    const put = async (name: string, deletedDays: number, state: string, tombDays?: number) => {
      const ev = await make(u.alice, name);
      await db.calendarEvent.update({ where: { id: ev.id }, data: { deletedAt: days(deletedDays), status: "CANCELLED" } });
      await db.calendarSyncLink.create({ data: { accountId: acc.id, eventId: ev.id, externalUid: name, externalHref: `/c/${name}`, state, tombstoneAt: tombDays ? days(tombDays) : null } });
    };
    await put("89", 89, "DELETED", 89);
    await put("91", 91, "DELETED", 91);
    await put("179", 179, "DELETED", 10);
    await put("181", 181, "DELETED", 10);
    await put("pending", 181, "PENDING_DELETE");
    await make(u.alice, "正常");
    assert.deepEqual(await cleanupCalendar(db), { links: 1, events: 1, logs: 0 });
    assert.deepEqual((await db.calendarEvent.findMany({ select: { title: true } })).map((e) => e.title).sort(), ["179", "89", "91", "pending", "正常"].sort());
    assert.deepEqual((await db.calendarSyncLink.findMany()).map((l) => l.externalUid).sort(), ["179", "89", "pending"]);
  });

  it("总览与记录只含本人数据，不含密文", async () => {
    const acc = await account(u.alice.id, { secretEncrypted: "cipher-text", secretHint: "9f3c" });
    await db.calendarSyncLog.create({ data: { accountId: acc.id, kind: "SYNC", result: "ERROR", errorCode: "AUTH" } });
    const mine = await loadOverview(db, u.alice);
    assert.equal(mine.accounts[0].secretHint, "9f3c");
    assert.equal(JSON.stringify(mine).includes("cipher-text"), false);
    assert.equal((await loadSyncLogs(db, u.alice.id)).length, 1);
    assert.equal((await loadOverview(db, u.admin)).accounts.length, 0);
    assert.equal((await loadSyncLogs(db, u.admin.id)).length, 0);
  });
});
