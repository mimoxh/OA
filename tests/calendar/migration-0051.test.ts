/** 0050 → 0051 存量升级：用真实迁移文件和真实迁移引擎，在临时目录里进行 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../../server/desktop/migrate";

const NAME = "0051_calendar_sync.sql";
const SRC = path.resolve(__dirname, "../../desktop/migrations");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oa-mig-0051-"));
const [old, next, backups, file] = ["old", "new", "backups", "oa.db"].map((n) => path.join(tmp, n));
const open = <T>(f: string, fn: (d: Database.Database) => T): T => {
  const d = new Database(f);
  try {
    return fn(d);
  } finally {
    d.close();
  }
};
const rows = (table: string) => open(file, (d) => d.prepare(`SELECT * FROM "${table}" ORDER BY id`).all() as Record<string, unknown>[]);
let events: Record<string, unknown>[];
let attendees: Record<string, unknown>[];
let upToNow: string[];

before(() => {
  fs.mkdirSync(old);
  fs.mkdirSync(next);
  upToNow = fs.readdirSync(SRC).filter((f) => /^\d{4}_.+\.sql$/.test(f) && f <= NAME).sort();
  for (const f of upToNow) {
    fs.copyFileSync(path.join(SRC, f), path.join(next, f));
    if (f !== NAME) fs.copyFileSync(path.join(SRC, f), path.join(old, f));
  }
  migrate(file, old, backups);
  open(file, (d) => {
    d.exec(`INSERT INTO "Role"(id,key,name,permissions,permVersion,system) VALUES('r','admin','管理员','["admin"]',2,1)`);
    for (const u of ["u1", "u2"]) d.prepare(`INSERT INTO "User"(id,email,name,passwordHash,roleId,updatedAt) VALUES(?,?,?,'h','r',?)`).run(u, `${u}@x.test`, u, "2027-01-01T00:00:00.000+00:00");
    const add = d.prepare(`INSERT INTO "CalendarEvent"(id,title,description,startAt,endAt,allDay,organizerId,createdAt) VALUES(?,?,?,?,?,?,?,?)`);
    // 两种已有的时间写法：Prisma 写入的 ISO，与 SQLite 的 CURRENT_TIMESTAMP
    add.run("e1", "评审会", "带\n换行", "2027-01-05T02:00:00.000+00:00", "2027-01-05T03:00:00.000+00:00", 0, "u1", "2026-12-30T08:00:00.000+00:00");
    add.run("e2", "盘点", null, "2027-01-05T16:00:00.000+00:00", "2027-01-06T15:59:59.999+00:00", 1, "u1", "2026-12-30 08:00:00");
    d.exec(`INSERT INTO "EventAttendee"(id,eventId,userId,status) VALUES('a1','e1','u2','tentative')`);
  });
  events = rows("CalendarEvent");
  attendees = rows("EventAttendee");
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("迁移 0051：日历同步", () => {
  it("基线是 0050；只执行 0051，并先自动备份", () => {
    assert.match(upToNow.at(-2)!, /^0050_/);
    assert.deepEqual(migrate(file, next, backups), [NAME]);
    assert.equal(fs.readdirSync(backups).filter((f) => f.includes("before-0051")).length, 1);
  });

  it("存量日程一条不少，原有字段逐字不变，新列按约定回填", () => {
    assert.equal(events.length, 2);
    assert.deepEqual(
      rows("CalendarEvent"),
      events.map((e) => ({ ...e, uid: `${String(e.id)}@oa-suite`, updatedAt: e.createdAt, status: "CONFIRMED", syncVersion: 1, deletedAt: null, deletedById: null, sourceAccountId: null, timeZone: null, rrule: null, readOnly: 0 })),
    );
  });

  it("参会人与回复状态不变", () => assert.deepEqual(rows("EventAttendee"), attendees));

  it("再次执行是空操作；旧版本的写法仍能插入（可回退）", () => {
    assert.deepEqual(migrate(file, next, backups), []);
    open(file, (d) => {
      d.exec(`INSERT INTO "CalendarEvent"(id,title,startAt,endAt,organizerId) VALUES('e3','旧版写入','2027-01-07','2027-01-07','u1')`);
      assert.deepEqual(d.prepare(`SELECT uid,status,syncVersion FROM "CalendarEvent" WHERE id='e3'`).get(), { uid: null, status: "CONFIRMED", syncVersion: 1 });
    });
  });

  it("删除账户会清掉映射和日志，日程保留；同一外部条目不能重复登记", () =>
    open(file, (d) => {
      d.pragma("foreign_keys=ON");
      d.exec(`INSERT INTO "CalendarAccount"(id,userId,provider,label,updatedAt) VALUES('c1','u1','QQ','QQ','2027-01-01')`);
      const link = d.prepare(`INSERT INTO "CalendarSyncLink"(id,accountId,eventId,externalUid,externalHref,updatedAt) VALUES(?,'c1',?,'x','/a.ics','2027-01-01')`);
      link.run("l1", "e1");
      assert.throws(() => link.run("l2", "e2"), /UNIQUE/);
      d.exec(`INSERT INTO "CalendarSyncLog"(id,accountId,kind,result) VALUES('g1','c1','SYNC','OK')`);
      d.exec(`DELETE FROM "CalendarAccount" WHERE id='c1'`);
      const count = (t: string) => (d.prepare(`SELECT count(*) n FROM "${t}"`).get() as { n: number }).n;
      assert.deepEqual(["CalendarSyncLink", "CalendarSyncLog", "CalendarEvent"].map(count), [0, 0, 3]);
    }));

  it("全新安装可以从头跑完；SQL 不含删除、重建或改名", () => {
    assert.equal(migrate(path.join(tmp, "fresh.db"), next, backups).length, upToNow.length);
    const sql = fs.readFileSync(path.join(SRC, NAME), "utf8").replace(/^--.*$/gm, "");
    assert.doesNotMatch(sql, /\b(DROP|RENAME|DELETE FROM|INSERT INTO)\b|PRAGMA/i);
  });
});
