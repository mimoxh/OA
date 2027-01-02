import "./setup-db";
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { db } from "@/lib/db";
import { addAccount, removeAccount, setMirror, testConnection, updateSecret } from "@/lib/calendar/accounts";
import { createCaldavAdapter } from "@/lib/calendar/adapters/caldav";
import type { CalendarUser } from "@/lib/calendar/credentials";
import { startCalendarSync, syncAccount, type SyncOutcome } from "@/lib/calendar/sync-engine";
import { createEvent, deleteEvent, updateEvent } from "@/lib/oa/calendar-service";
import { FakeCaldav } from "./fake-caldav";
import { waitUntil } from "../wait";
import { ics, makeUsers, stampOf } from "./fixture";

const remote = new FakeCaldav();
const adapter = createCaldavAdapter();
let u: Record<"alice" | "bob", CalendarUser>;
let accountId = "";
const at = (h: number) => new Date(Date.now() + h * 3600_000);
const item = (uid: string, extra: Partial<Parameters<typeof ics>[0]> = {}) => ics({ uid, title: uid, start: stampOf(at(24)), end: stampOf(at(25)), modified: stampOf(at(-48)), ...extra });
const connect = () => ({ provider: "CALDAV", username: "me@qq.com", secret: remote.password, serverUrl: remote.url });
const sync = (id = accountId): Promise<SyncOutcome> => syncAccount({ client: db, adapterFor: () => adapter }, id, { manual: true });
const ok = async () => {
  const r = await sync();
  assert.equal(r.state, "done", JSON.stringify(r));
  return r as Extract<SyncOutcome, { state: "done" }>;
};
const events = () => db.calendarEvent.findMany({ where: { deletedAt: null }, orderBy: { title: "asc" } });
const byUid = (uid: string) => db.calendarEvent.findFirstOrThrow({ where: { uid } });
const linkOf = (eventId: string) => db.calendarSyncLink.findFirstOrThrow({ where: { accountId, eventId } });
const own = (title: string, attendeeIds: string[] = [], who = u.alice) => createEvent(db, who, { title, startAt: at(30), endAt: at(31), allDay: false, attendeeIds });
const body = (uid: string) => [...remote.items.values()].find((b) => b.replace(/\r\n /g, "").includes(`UID:${uid}`))?.replace(/\r\n /g, "");

before(async () => {
  process.env.CALENDAR_ALLOWED_HOSTS = "127.0.0.1";
  await remote.start();
  u = await makeUsers({ alice: ["oa:view"], bob: ["oa:view"] });
});
beforeEach(async () => {
  remote.reset();
  await db.calendarEvent.deleteMany();
  await db.calendarAccount.deleteMany();
  ({ id: accountId } = await addAccount(db, u.alice, { ...connect(), calendarHref: remote.calendar }, () => adapter));
  remote.requests = [];
});
after(async () => {
  remote.stop();
  await db.$disconnect();
});

describe("连接账户", () => {
  it("自动发现日历，只列能放日程的；凭据加密保存，只留末 4 位；首次默认不写入 OA 日程", async () => {
    assert.deepEqual(await testConnection(connect(), () => adapter), [{ href: remote.calendar, name: "我的日历" }]);
    const row = await db.calendarAccount.findUniqueOrThrow({ where: { id: accountId } });
    assert.equal(JSON.stringify(row).includes(remote.password), false);
    assert.deepEqual([row.secretHint, row.mirrorOaEvents, row.calendarName], ["1234", false, "我的日历"]);
    await own("OA 内部会");
    await ok();
    assert.equal(remote.items.size, 0);
  });

  it("授权码错误说明原因且不保存；同一日历不能加两次", async () => {
    await assert.rejects(testConnection({ ...connect(), secret: "wrong" }, () => adapter), /账号或授权码不正确/);
    await assert.rejects(addAccount(db, u.alice, { ...connect(), calendarHref: remote.calendar }, () => adapter), /已经添加过/);
    await assert.rejects(addAccount(db, u.alice, { ...connect(), calendarHref: "/other/" }, () => adapter), /没有找到所选的日历/);
  });
});

describe("拉取", () => {
  it("导入、更新、删除；没有变化时不再下载", async () => {
    remote.items.set(remote.href("a"), item("a"));
    assert.equal((await ok()).pulled, 1);
    const ev = await byUid("a");
    assert.deepEqual([ev.organizerId, ev.sourceAccountId, ev.readOnly], [u.alice.id, accountId, false]);
    remote.requests = [];
    assert.deepEqual(await ok(), { state: "done", pulled: 0, pushed: 0, removed: 0, failed: 0 });
    assert.deepEqual([remote.count("REPORT"), remote.count("GET"), remote.count("PUT")], [0, 0, 0]);
    remote.items.set(remote.href("a"), item("a", { title: "a2", modified: stampOf(at(-1)) }));
    assert.equal((await ok()).pulled, 1);
    assert.equal((await byUid("a")).title, "a2");
    remote.items.delete(remote.href("a"));
    assert.equal((await ok()).removed, 1);
    assert.ok((await byUid("a")).deletedAt);
    assert.equal(remote.count("PUT") + remote.count("DELETE"), 0);
  });

  it("列表突然为空但条目还在时不删；服务器出错时不删，按次退避且不存原文", async () => {
    remote.items.set(remote.href("a"), item("a"));
    await ok();
    remote.listEmpty = true;
    remote.items.set(remote.href("b"), item("b"));
    await ok();
    assert.equal((await events()).length, 1);
    remote.failWith = 500;
    assert.deepEqual(await sync(), { state: "error", code: "NETWORK" });
    await sync();
    const row = await db.calendarAccount.findUniqueOrThrow({ where: { id: accountId } });
    assert.deepEqual([row.status, row.failureCount], ["ERROR", 2]);
    assert.ok(row.nextSyncAt! > at(0));
    assert.equal((await events()).length, 1);
    assert.doesNotMatch(JSON.stringify(await db.calendarSyncLog.findMany()), /敏感/);
  });

  it("一条内容损坏不影响其余；不支持按时间查询的服务也能用", async () => {
    remote.noQuery = true;
    remote.items.set(remote.href("bad"), "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:bad\r\nEND:VEVENT\r\nEND:VCALENDAR");
    remote.items.set(remote.href("good"), item("good"));
    const r = await ok();
    assert.deepEqual([r.pulled, r.failed], [1, 1]);
  });

  it("重复日程展开成只读的多次；改一次、停掉后续都能跟上", async () => {
    const series = (...extra: string[]) => item("r", { extra: ["RRULE:FREQ=DAILY;COUNT=3", ...extra] });
    remote.items.set(remote.href("r"), series());
    await ok();
    const list = await db.calendarEvent.findMany({ where: { deletedAt: null }, orderBy: { startAt: "asc" } });
    assert.deepEqual([list.length, list.every((e) => e.readOnly)], [3, true]);
    remote.items.set(remote.href("r"), series(`EXDATE:${stampOf(list[1].startAt)}`));
    await ok();
    assert.deepEqual((await events()).map((e) => e.id).sort(), [list[0].id, list[2].id].sort());
    remote.items.set(remote.href("r"), item("r", { title: "只剩一次" }));
    await ok();
    assert.deepEqual((await events()).map((e) => [e.title, e.readOnly]), [["只剩一次", false]]);
  });
});

describe("写回导入的日程", () => {
  it("OA 里修改后写回，保留对方的提醒和自定义属性；删除也写回", async () => {
    remote.items.set(remote.href("a"), item("a", { extra: ["X-CUSTOM:keep", "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT10M", "END:VALARM"] }));
    await ok();
    const ev = await byUid("a");
    await updateEvent(db, u.alice, ev.id, { title: "OA 改名" });
    assert.equal((await linkOf(ev.id)).state, "PENDING_PUT");
    assert.ok((await db.calendarAccount.findUniqueOrThrow({ where: { id: accountId } })).nextSyncAt! <= new Date());
    assert.equal((await ok()).pushed, 1);
    assert.match(body("a")!, /SUMMARY:OA 改名[\s\S]*X-CUSTOM:keep[\s\S]*TRIGGER:-PT10M/);
    assert.equal((await linkOf(ev.id)).state, "SYNCED");
    assert.equal((await ok()).pulled, 0);
    await deleteEvent(db, u.alice, ev.id);
    await ok();
    assert.equal(remote.items.size, 0);
    assert.deepEqual(await linkOf(ev.id).then((l) => [l.state, l.remoteIcs, !!l.tombstoneAt]), ["DELETED", null, true]);
  });

  it("冲突：最后修改的一边生效并记录，另一边跟上", async () => {
    remote.items.set(remote.href("a"), item("a"));
    await ok();
    const ev = await byUid("a");
    await updateEvent(db, u.alice, ev.id, { title: "OA 较早" }, { modifiedAt: at(-2) });
    remote.items.set(remote.href("a"), item("a", { title: "对方较晚", modified: stampOf(at(-1)) }));
    await ok();
    assert.equal((await byUid("a")).title, "对方较晚");
    await updateEvent(db, u.alice, ev.id, { title: "OA 较晚" });
    remote.items.set(remote.href("a"), item("a", { title: "对方较早", modified: stampOf(at(-0.5)) }));
    await ok();
    assert.equal((await byUid("a")).title, "OA 较晚");
    assert.match(body("a")!, /SUMMARY:OA 较晚/);
    const logs = await db.calendarSyncLog.findMany({ where: { kind: "CONFLICT" }, orderBy: { createdAt: "asc" } });
    assert.deepEqual(logs.map((l) => l.winner), ["REMOTE", "OA"]);
  });

  it("写入瞬间对方又被改过（412）：重新读取并判断，不覆盖更晚的修改", async () => {
    remote.items.set(remote.href("a"), item("a"));
    await ok();
    const ev = await byUid("a");
    await updateEvent(db, u.alice, ev.id, { title: "OA" }, { modifiedAt: at(-2) });
    remote.beforePut = () => remote.items.set(remote.href("a"), item("a", { title: "抢先", modified: stampOf(at(-1)) }));
    await ok();
    assert.equal((await byUid("a")).title, "抢先");
    assert.match(body("a")!, /SUMMARY:抢先/);
  });

  it("OA 删除后对方又改过：更晚则恢复，更早则继续删除", async () => {
    for (const [uid, modified, kept] of [["late", at(0), true], ["early", at(-30), false]] as const) {
      remote.items.set(remote.href(uid), item(uid));
      await ok();
      const ev = await byUid(uid);
      await deleteEvent(db, u.alice, ev.id);
      await db.calendarEvent.update({ where: { id: ev.id }, data: { deletedAt: at(-1) } });
      remote.items.set(remote.href(uid), item(uid, { title: `${uid}2`, modified: stampOf(modified) }));
      await ok();
      assert.equal((await byUid(uid)).deletedAt === null, kept, uid);
      assert.equal(remote.items.has(remote.href(uid)), kept, uid);
    }
  });

  it("对方拒绝写入：标为失败并说明，不无限重试；授权失效：停下等用户更新", async () => {
    remote.items.set(remote.href("a"), item("a"));
    await ok();
    const ev = await byUid("a");
    remote.readOnly = true;
    await updateEvent(db, u.alice, ev.id, { title: "改" });
    assert.equal((await ok()).failed, 1);
    assert.deepEqual(await linkOf(ev.id).then((l) => [l.state, l.lastErrorCode]), ["FAILED", "DENIED"]);
    remote.requests = [];
    await ok();
    assert.equal(remote.count("PUT"), 0);
    remote.password = "changed-5678";
    assert.deepEqual(await sync(), { state: "error", code: "AUTH" });
    assert.deepEqual(await db.calendarAccount.findUniqueOrThrow({ where: { id: accountId } }).then((a) => [a.status, a.nextSyncAt]), ["REAUTH", null]);
    await assert.rejects(updateSecret(db, u.alice, accountId, "nope", () => adapter), /不正确/);
    await updateSecret(db, u.alice, accountId, "changed-5678", () => adapter);
    await ok();
  });
});

describe("把 OA 日程写入外部日历", () => {
  it("打开后写入，改删跟随，关闭后撤回副本；OA 日程本身不变，也不会被当成外部日程导回", async () => {
    remote.omitPutEtag = true;
    const ev = await own("项目会", [u.bob.id]);
    await setMirror(db, u.alice, accountId, true);
    await ok();
    assert.match(body(ev.uid!)!, /SUMMARY:项目会/);
    assert.doesNotMatch(body(ev.uid!)!, /ATTENDEE|bob/);
    await updateEvent(db, u.alice, ev.id, { title: "项目会 2" });
    await ok();
    assert.match(body(ev.uid!)!, /SUMMARY:项目会 2/);
    assert.equal(await db.calendarEvent.count(), 1);
    await setMirror(db, u.alice, accountId, false);
    await ok();
    assert.equal(remote.items.size, 0);
    assert.equal((await byUid(ev.uid!)).deletedAt, null);
  });

  it("对方改写了写入的内容（丢掉描述）不算用户修改，不会反过来删掉 OA 里的描述", async () => {
    remote.rewrite = (s) => s.replace(/DESCRIPTION:.*\r\n/, "");
    const ev = await createEvent(db, u.alice, { title: "会", description: "重要议程", startAt: at(30), endAt: at(31), allDay: false });
    await setMirror(db, u.alice, accountId, true);
    await ok();
    await ok();
    const href = [...remote.items.keys()][0];
    remote.items.set(href, remote.items.get(href)!.replace("SUMMARY:会", "SUMMARY:会改名").replace(/LAST-MODIFIED:\w+/, `LAST-MODIFIED:${stampOf(at(0.001))}`));
    await ok();
    assert.deepEqual(await byUid(ev.uid!).then((e) => [e.title, e.description]), ["会改名", "重要议程"]);
  });

  it("从外部日历删除别人组织的会议：只算本人拒绝", async () => {
    const ev = await own("别人的会", [u.alice.id], u.bob);
    await db.eventAttendee.updateMany({ where: { eventId: ev.id }, data: { status: "accepted" } });
    await setMirror(db, u.alice, accountId, true);
    await ok();
    assert.equal(remote.items.size, 1);
    remote.items.clear();
    await ok();
    const row = await db.calendarEvent.findUniqueOrThrow({ where: { id: ev.id }, include: { attendees: true } });
    assert.deepEqual([row.deletedAt, row.attendees[0].status], [null, "declined"]);
    await ok();
    assert.equal(remote.items.size, 0);
  });

  it("D3：移除账户后外部内容不动；重新添加不会把 OA 日程再导入一份", async () => {
    remote.items.set(remote.href("a"), item("a"));
    await own("项目会");
    await setMirror(db, u.alice, accountId, true);
    await ok();
    await db.$transaction((tx) => removeAccount(tx, u.alice, accountId));
    assert.equal(remote.items.size, 2);
    assert.deepEqual((await events()).map((e) => e.title), ["项目会"]);
    ({ id: accountId } = await addAccount(db, u.alice, { ...connect(), calendarHref: remote.calendar }, () => adapter));
    await ok();
    assert.deepEqual((await events()).map((e) => e.title).sort(), ["a", "项目会"].sort());
    await setMirror(db, u.alice, accountId, true);
    await ok();
    assert.equal(remote.items.size, 2);
    assert.equal((await events()).length, 2);
  });
});

describe("调度", () => {
  it("同一账户不会同时同步两次；占用过期后可以接管", async () => {
    remote.items.set(remote.href("a"), item("a"));
    const both = await Promise.all([sync(), sync()]);
    assert.deepEqual(both.map((r) => r.state).sort(), ["busy", "done"]);
    assert.equal((await events()).length, 1);
    await db.calendarAccount.update({ where: { id: accountId }, data: { lockedUntil: at(0.1) } });
    assert.equal((await sync()).state, "busy");
    await db.calendarAccount.update({ where: { id: accountId }, data: { lockedUntil: at(-0.1) } });
    assert.equal((await sync()).state, "done");
  });

  it("定时器只处理到期的账户，成员停用后不再同步", async () => {
    remote.items.set(remote.href("a"), item("a"));
    const stop = startCalendarSync({ client: db, adapterFor: () => adapter, intervalMs: 20 });
    const done = async () => (await db.calendarAccount.findUniqueOrThrow({ where: { id: accountId } })).lastSyncAt;
    await waitUntil(done, "定时器完成首次同步");
    stop();
    assert.equal((await events()).length, 1);
    assert.ok((await db.calendarAccount.findUniqueOrThrow({ where: { id: accountId } })).nextSyncAt! > at(0.05));
    await db.user.update({ where: { id: u.alice.id }, data: { active: false } });
    remote.requests = [];
    assert.equal((await sync()).state, "skipped");
    assert.equal(remote.requests.length, 0);
    await db.user.update({ where: { id: u.alice.id }, data: { active: true } });
  });
});
