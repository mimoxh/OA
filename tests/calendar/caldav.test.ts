import "./setup-db";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { db } from "@/lib/db";
import { issueCredential, type CalendarUser } from "@/lib/calendar/credentials";
import { routeOf } from "@/lib/calendar/caldav-server";
import { createEvent, deleteEvent, updateEvent } from "@/lib/oa/calendar-service";
import { startGateway } from "../../server/desktop/gateway";
import { waitUntil } from "../wait";
import { ics, makeUsers, stampOf } from "./fixture";

type Res = { status: number; headers: http.IncomingHttpHeaders; text: string };
let port = 0;
let gateway: http.Server;
let next: http.Server;
let u: Record<"alice" | "bob" | "admin", CalendarUser>;
const secrets: Record<string, string> = {};
const soon = (h: number) => new Date(Date.now() + h * 3600_000);
const future = stampOf(soon(1000));

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });

/** 用原始路径发请求：fetch 会先把 .. 规范化，测不到真正的路径检查 */
const send = (method: string, path: string, opts: { as?: string | null; headers?: Record<string, string>; body?: string } = {}) =>
  new Promise<Res>((resolve, reject) => {
    const who = opts.as === undefined ? "alice" : opts.as;
    const auth = who ? { Authorization: `Basic ${Buffer.from(`${who}@oa.test:${secrets[who]}`).toString("base64")}` } : undefined;
    const req = http.request({ host: "127.0.0.1", port, method, path, headers: { ...auth, ...opts.headers } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
    });
    req.on("error", reject);
    req.end(opts.body);
  });
const OA = "/caldav/calendars/me/oa/";
const propfind = (path: string, depth = "0", as?: string | null, body?: string) => send("PROPFIND", path, { as, headers: { Depth: depth }, body });
const etagFor = async (name: string, as?: string) => (await send("GET", OA + name, { as })).headers.etag as string;
const make = (user: CalendarUser, title: string, attendeeIds: string[] = []) => createEvent(db, user, { title, startAt: soon(24), endAt: soon(25), allDay: false, attendeeIds });
const uid = (id: string) => db.calendarEvent.findUniqueOrThrow({ where: { id } }).then((e) => e.uid!);

before(async () => {
  u = await makeUsers({ alice: ["oa:view"], bob: ["oa:view"], admin: ["admin"] });
  for (const [k, user] of Object.entries(u)) secrets[k] = (await issueCredential(db, user, "CALDAV", "手机")).secret;
  const caldavPort = await freePort();
  process.env.CALDAV_PORT = String(caldavPort);
  await import("../../server/caldav");
  next = http.createServer((_q, r) => r.writeHead(200, { "X-Next": "1" }).end("next"));
  await new Promise<void>((r) => next.listen(0, "127.0.0.1", r));
  const nextPort = (next.address() as net.AddressInfo).port;
  gateway = await startGateway({ port: 0, host: "127.0.0.1", nextPort, collabPort: nextPort, rtPort: nextPort, caldavPort, enableControl: false });
  port = (gateway.address() as net.AddressInfo).port;
  await waitUntil(async () => (await send("OPTIONS", "/caldav/", { as: null })).status === 200, "CalDAV 服务启动");
});
beforeEach(async () => {
  await db.calendarEvent.deleteMany();
  await db.calendarAccount.deleteMany();
  await db.calendarSyncPreference.deleteMany();
});
after(async () => {
  gateway.closeAllConnections();
  gateway.close();
  next.close();
  await db.$disconnect();
  setTimeout(() => process.exit(process.exitCode ?? 0), 200).unref();
  process.emit("SIGTERM");
});

describe("路径与认证", () => {
  it("只认原样书写的路径", () => {
    for (const p of ["/caldav/../health", "/caldav/%2e%2e/health", "/caldav//calendars/me/", "/caldav/calendars/me/oa/%2fetc", "/caldav/calendars/me/oa/a%5cb.ics", "/caldav\\x", "/caldav/health", "/caldav/calendars/you/oa/", `${OA}a.ics/`, `${OA}%00`, "/caldav/calendars/me/oa/a/b.ics"]) assert.equal(routeOf(p), null, p);
    assert.deepEqual(routeOf(`${OA}a%40b.ics?x=1`), { kind: "resource", collection: "oa", name: "a@b.ics" });
  });

  it("经网关访问：异常路径 404，/health 不外露，发现地址跳转", async () => {
    for (const p of ["/caldav/../health", "/caldav/%2e%2e/health", "/caldav//", "/caldav/health"]) assert.equal((await send("GET", p)).status, 404, p);
    assert.equal((await send("GET", "/health")).headers["x-next"], "1");
    const r = await send("PROPFIND", "/.well-known/caldav", { as: null });
    assert.deepEqual([r.status, r.headers.location], [301, "/caldav/"]);
    const o = await send("OPTIONS", OA, { as: null });
    assert.match(String(o.headers.dav), /calendar-access/);
    assert.match(String(o.headers.allow), /PROPFIND.*REPORT/);
  });

  it("没有或错误的密码返回 401 且带质询；连续猜错被限流，正确的密码不受影响", async () => {
    const none = await propfind("/caldav/", "0", null);
    assert.equal(none.status, 401);
    assert.match(String(none.headers["www-authenticate"]), /^Basic /);
    secrets.mallory = "AAAA-AAAA-AAAA-AAAA-AAAA";
    const codes: number[] = [];
    for (let i = 0; i < 32; i++) codes.push((await propfind("/caldav/", "0", "mallory")).status);
    assert.equal(codes[0], 401);
    assert.equal(codes.at(-1), 429);
    assert.equal((await propfind("/caldav/")).status, 207);
  });
});

describe("发现与读取", () => {
  it("从根路径一路找到日历", async () => {
    assert.match((await propfind("/caldav/")).text, /current-user-principal>.*\/caldav\/principals\/me\//);
    assert.match((await propfind("/caldav/principals/me/")).text, /calendar-home-set>.*\/caldav\/calendars\/me\//);
    const home = await propfind("/caldav/calendars/me/", "1");
    assert.equal(home.status, 207);
    assert.match(home.text, /\/caldav\/calendars\/me\/oa\//);
    assert.match(home.text, /OA 日程/);
    assert.equal((await propfind("/caldav/calendars/me/", "infinity")).status, 403);
  });

  it("列表、按时间查询、批量读取一致；默认不带参会人", async () => {
    const ev = await make(u.alice, "评审 & <方案>", [u.bob.id]);
    const before = (await propfind(OA)).text;
    const list = await propfind(OA, "1");
    assert.match(list.text, new RegExp(`${ev.id}\\.ics`));
    const query = (range: string) => send("REPORT", OA, { headers: { Depth: "1" }, body: `<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop><D:getetag/><C:calendar-data/></D:prop><C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT">${range}</C:comp-filter></C:comp-filter></C:filter></C:calendar-query>` });
    const hit = await query(`<C:time-range start="${stampOf(soon(0))}" end="${stampOf(soon(48))}"/>`);
    assert.match(hit.text, /SUMMARY:评审 &amp; &lt;方案&gt;/);
    assert.doesNotMatch(hit.text, /ATTENDEE|bob@/);
    assert.doesNotMatch((await query(`<C:time-range start="${stampOf(soon(100))}" end="${stampOf(soon(200))}"/>`)).text, /SUMMARY/);
    const multi = (hrefs: string[]) => send("REPORT", OA, { body: `<C:calendar-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop><D:getetag/><C:calendar-data/></D:prop>${hrefs.map((h) => `<D:href>${h}</D:href>`).join("")}</C:calendar-multiget>` });
    const got = await multi([`${OA}${ev.id}.ics`, `${OA}missing.ics`]);
    assert.match(got.text, /SUMMARY/);
    assert.match(got.text, /404 Not Found/);
    assert.equal((await multi(Array.from({ length: 201 }, (_, i) => `${OA}${i}.ics`))).status, 403);
    await updateEvent(db, u.alice, ev.id, { title: "改名" });
    assert.notEqual(/getctag>([^<]+)/.exec((await propfind(OA)).text)![1], /getctag>([^<]+)/.exec(before)![1]);
  });

  it("别人的日程读不到，管理员也不行", async () => {
    const ev = await make(u.alice, "私事");
    for (const as of ["bob", "admin"]) {
      assert.equal((await send("GET", `${OA}${ev.id}.ics`, { as })).status, 404);
      assert.equal((await send("DELETE", `${OA}${ev.id}.ics`, { as })).status, 404);
    }
  });
});

describe("手机写入", () => {
  it("新建、修改、删除；文件名沿用手机起的", async () => {
    const put = await send("PUT", `${OA}phone-1.ics`, { headers: { "If-None-Match": "*" }, body: ics({ uid: "phone-1", title: "牙医", modified: stampOf(new Date()) }) });
    assert.equal(put.status, 201);
    const ev = await db.calendarEvent.findFirstOrThrow({ where: { uid: "phone-1" } });
    assert.deepEqual([ev.title, ev.organizerId, ev.sourceAccountId], ["牙医", u.alice.id, `phone:${u.alice.id}`]);
    assert.equal((await send("PUT", `${OA}phone-1.ics`, { headers: { "If-None-Match": "*" }, body: ics({ uid: "phone-1" }) })).status, 412);
    assert.equal((await send("PUT", `${OA}phone-1.ics`, { headers: { "If-Match": await etagFor("phone-1.ics") }, body: ics({ uid: "phone-1", title: "牙医复诊", modified: stampOf(new Date()) }) })).status, 204);
    assert.equal((await db.calendarEvent.findUniqueOrThrow({ where: { id: ev.id } })).title, "牙医复诊");
    assert.equal(await db.calendarSyncLog.count(), 0);
    assert.equal((await send("DELETE", `${OA}phone-1.ics`, { headers: { "If-Match": await etagFor("phone-1.ics") } })).status, 204);
    assert.ok((await db.calendarEvent.findUniqueOrThrow({ where: { id: ev.id } })).deletedAt);
    assert.equal((await send("GET", `${OA}phone-1.ics`)).status, 404);
  });

  it("D1：旧版本号但修改时间更晚，接受并记一条冲突；更早或没有时间返回 412", async () => {
    const ev = await make(u.alice, "周会");
    const name = `${ev.id}.ics`;
    const stale = await etagFor(name);
    await updateEvent(db, u.alice, ev.id, { title: "OA 改的" });
    const put = (modified: string | null, title: string) => send("PUT", OA + name, { headers: { "If-Match": stale }, body: ics({ uid: ev.uid!, title, modified }) });
    assert.equal((await put("20200101T000000Z", "早的")).status, 412);
    assert.equal((await put(null, "没时间")).status, 412);
    assert.equal((await db.calendarEvent.findUniqueOrThrow({ where: { id: ev.id } })).title, "OA 改的");
    await db.calendarEvent.update({ where: { id: ev.id }, data: { updatedAt: new Date(Date.now() - 60_000) } });
    await db.calendarSyncLog.deleteMany();
    assert.equal((await put(stampOf(new Date()), "手机改的")).status, 204);
    assert.equal((await db.calendarEvent.findUniqueOrThrow({ where: { id: ev.id } })).title, "手机改的");
    const logs = await db.calendarSyncLog.findMany();
    assert.deepEqual(logs.map((l) => [l.kind, l.winner]), [["CONFLICT", "REMOTE"]]);
    assert.ok((JSON.parse(logs[0].fieldsJson!) as string[]).includes("title"));
    assert.doesNotMatch(JSON.stringify(logs), /手机改的|OA 改的/);
  });

  it("D1：手机时钟快也不会一直赢，按收到的时间算", async () => {
    const ev = await make(u.alice, "周会");
    await send("PUT", `${OA}${ev.id}.ics`, { headers: { "If-Match": await etagFor(`${ev.id}.ics`) }, body: ics({ uid: ev.uid!, title: "来自未来", modified: future }) });
    const row = await db.calendarEvent.findUniqueOrThrow({ where: { id: ev.id } });
    assert.equal(row.title, "来自未来");
    assert.ok(row.updatedAt! <= new Date());
  });

  it("D5：参会人删除别人的会议只算本人拒绝；参会人改标题无效", async () => {
    const ev = await make(u.alice, "例会", [u.bob.id]);
    await db.eventAttendee.updateMany({ where: { eventId: ev.id }, data: { status: "accepted" } });
    const name = `${ev.id}.ics`;
    assert.equal((await send("PUT", OA + name, { as: "bob", headers: { "If-Match": await etagFor(name, "bob") }, body: ics({ uid: ev.uid!, title: "篡改", modified: stampOf(new Date()), extra: ["ATTENDEE;PARTSTAT=TENTATIVE:mailto:bob@oa.test"] }) })).status, 204);
    assert.equal((await db.eventAttendee.findFirstOrThrow({ where: { eventId: ev.id } })).status, "tentative");
    await db.eventAttendee.updateMany({ where: { eventId: ev.id }, data: { status: "accepted" } });
    assert.equal((await send("DELETE", OA + name, { as: "bob" })).status, 204);
    const row = await db.calendarEvent.findUniqueOrThrow({ where: { id: ev.id }, include: { attendees: true } });
    assert.deepEqual([row.title, row.deletedAt, row.attendees[0].status], ["例会", null, "declined"]);
    assert.equal((await send("GET", OA + name, { as: "bob" })).status, 404);
  });

  it("组织者改标题不会清空参会人", async () => {
    const ev = await make(u.alice, "例会", [u.bob.id]);
    await send("PUT", `${OA}${ev.id}.ics`, { headers: { "If-Match": await etagFor(`${ev.id}.ics`) }, body: ics({ uid: ev.uid!, title: "新标题", modified: stampOf(new Date()) }) });
    const row = await db.calendarEvent.findUniqueOrThrow({ where: { id: ev.id }, include: { attendees: true } });
    assert.deepEqual([row.title, row.attendees.length], ["新标题", 1]);
  });

  it("OA 已删除的：手机修改更晚就恢复，更早返回 412", async () => {
    const ev = await make(u.alice, "会");
    await deleteEvent(db, u.alice, ev.id);
    const put = (modified: string) => send("PUT", `${OA}${ev.id}.ics`, { headers: { "If-Match": '"old"' }, body: ics({ uid: ev.uid!, title: "恢复", modified }) });
    assert.equal((await put("20200101T000000Z")).status, 412);
    await db.calendarEvent.update({ where: { id: ev.id }, data: { deletedAt: new Date(Date.now() - 60_000) } });
    assert.equal((await put(stampOf(new Date()))).status, 204);
    assert.deepEqual(await db.calendarEvent.findUniqueOrThrow({ where: { id: ev.id } }).then((e) => [e.title, e.deletedAt, e.status]), ["恢复", null, "CONFIRMED"]);
  });

  it("重复日程、换 UID、过大、内容损坏都明确拒绝，不落库", async () => {
    const ev = await make(u.alice, "会");
    const put = (name: string, body: string) => send("PUT", OA + name, { body });
    assert.equal((await put("r.ics", ics({ uid: "r", extra: ["RRULE:FREQ=DAILY"] }))).status, 403);
    assert.equal((await put(`${ev.id}.ics`, ics({ uid: "other" }))).status, 403);
    assert.equal((await put("dup.ics", ics({ uid: await uid(ev.id) }))).status, 403);
    assert.equal((await put("bad.ics", "not a calendar")).status, 403);
    assert.equal((await put("big.ics", ics({ uid: "big", title: "x".repeat(300_000) }))).status, 413);
    assert.equal(await db.calendarEvent.count(), 1);
  });
});
