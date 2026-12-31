// WF-V2-305：SQL 节点查询与写入外部数据库（PostgreSQL、MySQL、SQLite）
import "./setup-db";
import assert from "node:assert/strict";
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import Database from "better-sqlite3";
import mysql from "mysql2";
import { db, sqliteFilePathFromUrl } from "@/lib/db";
import { runningChildren } from "@/lib/workflow/sandbox/child";
import { NodeError } from "@/lib/workflow/server/engine";
import { externalSqlNode, runExternalQuery, type ExternalDatabase, type ExternalQueryOptions, type SqlExternalNode } from "@/lib/workflow/server/nodes/sql-external";
import { SqlStatementError, bindStatement, statementEffect, validateExternalStatement, type SqlAccessMode, type SqlDialect } from "@/lib/workflow/sql/statement";

const PASSWORD = "pw-Zx81-secret";
const DIALECTS: SqlDialect[] = ["postgres", "mysql", "sqlite"];
let dir = "";
let file = "";

const code = (want: string, message?: RegExp) => (e: unknown) => {
  assert.ok(e instanceof NodeError, String(e));
  assert.equal(e.code, want, e.message);
  if (message) assert.match(e.message, message);
  for (const secret of [PASSWORD, "db.internal.test", "svc_reader"]) assert.ok(!`${e.message} ${e.stack} ${JSON.stringify(e)}`.includes(secret), e.message);
  return true;
};
const sqlite = (accessMode: SqlAccessMode = "READ_ONLY", f = file): ExternalDatabase => ({ kind: "sqlite", accessMode, file: f });
const read = (sql: string, params = {}, opts: ExternalQueryOptions = {}, target = sqlite()) => runExternalQuery(target, sql, params, opts);
const write = (sql: string, params = {}, opts: ExternalQueryOptions = {}) => runExternalQuery(sqlite("READ_WRITE"), sql, params, opts);
/** 直接看库里的内容 */
function peek(sql: string): unknown[] {
  const d = new Database(file, { readonly: true });
  try {
    return d.prepare(sql).all();
  } finally {
    d.close();
  }
}

before(() => {
  dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "oa-sqlext-")));
  file = path.join(dir, "ext.db");
});
beforeEach(() => {
  rmSync(file, { force: true });
  const d = new Database(file);
  d.exec("CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT UNIQUE, qty INTEGER); INSERT INTO item VALUES (1, '甲', 5), (2, '乙', 7), (3, '丙', 9)");
  d.close();
});
afterEach(() => {
  delete process.env.WORKFLOW_SQL_EXTERNAL;
  assert.deepEqual(runningChildren(), []);
});
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

describe("语句检查", () => {
  const ok = (sql: string, mode: SqlAccessMode = "READ_WRITE", dialects = DIALECTS) => dialects.map((d) => validateExternalStatement(sql, mode, d));
  function blocked(list: readonly string[], mode: SqlAccessMode, dialects = DIALECTS) {
    const passed = list.flatMap((sql) =>
      dialects.filter((d) => {
        try {
          validateExternalStatement(sql, mode, d);
          return true;
        } catch (e) {
          assert.ok(e instanceof SqlStatementError, `${sql}: ${e}`);
          return false;
        }
      }).map((d) => `${d}: ${sql}`),
    );
    assert.deepEqual(passed, []);
  }

  it("只读连接只接受单条查询", () => {
    for (const sql of ["SELECT 1", "select a.b, count(*) from t a join u on a.id = u.id where a.x > :x group by 1", "WITH x AS (SELECT 1 AS a) SELECT * FROM x;", 'SELECT "Name" FROM "Order Items"', "SELECT replace(a, 'x', 'y') FROM t", "SELECT 'drop table; delete -- x' AS s"]) {
      for (const s of ok(sql, "READ_ONLY")) assert.equal(s.write, false);
    }
    blocked(
      ["INSERT INTO t VALUES (1)", "UPDATE t SET a = 1 WHERE id = 1", "DELETE FROM t WHERE id = 1", "WITH x AS (DELETE FROM t WHERE a = 1 RETURNING *) SELECT * FROM x", "WITH x AS (SELECT 1) DELETE FROM t WHERE a = 1", "SELECT * FROM t FOR UPDATE", "SELECT * INTO t2 FROM t", "MERGE INTO t USING u ON 1 = 1", "REPLACE INTO t VALUES (1)", "VALUES (1)", "TABLE t"],
      "READ_ONLY",
    );
  });

  it("读写连接另外接受 INSERT、UPDATE、DELETE", () => {
    for (const sql of ["INSERT INTO t (a) VALUES (:a)", "INSERT INTO t SELECT * FROM u", "UPDATE t SET a = :a WHERE id = :id", "DELETE FROM t WHERE id IN (SELECT id FROM u)", "WITH x AS (SELECT 1 AS id) UPDATE t SET a = 1 WHERE id IN (SELECT id FROM x)", "INSERT INTO t (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET a = 2", "WITH gone AS (DELETE FROM t WHERE a = 1 RETURNING *) SELECT * FROM gone"]) {
      for (const s of ok(sql)) assert.equal(s.write, true, sql);
    }
    assert.equal(ok("SELECT 1")[0].write, false);
    blocked(["UPDATE t SET a = 1", "DELETE FROM t", "UPDATE t SET a = (SELECT 1 WHERE 1 = 1)", "WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x WHERE 1 = 1"], "READ_WRITE");
    assert.throws(() => validateExternalStatement("DELETE FROM t", "READ_WRITE"), /WHERE/);
  });

  it("两种模式都拦截多语句、DDL、危险关键字与注释", () => {
    const always = [
      "SELECT 1; SELECT 2", "SELECT 1; DROP TABLE t", "SELECT 1;;", "INSERT INTO t VALUES (1); DELETE FROM t WHERE 1 = 1", ";", "",
      "DROP TABLE t", "ALTER TABLE t ADD a int", "CREATE TABLE t (a int)", "TRUNCATE t", "TRUNCATE TABLE t", "RENAME TABLE t TO u", "GRANT ALL ON t TO u", "REVOKE ALL ON t FROM u", "WITH x AS (SELECT 1) DROP TABLE t",
      "ATTACH 'x.db' AS x", "DETACH x", "PRAGMA user_version", "PRAGMA writable_schema = 1", "SELECT * FROM pragma_table_info('t')", "VACUUM INTO 'x.db'", "EXPLAIN SELECT 1",
      "COPY t TO '/tmp/x'", "COPY t FROM PROGRAM 'id'", "LOAD DATA INFILE 'x' INTO TABLE t", "SELECT LOAD_FILE('/etc/passwd')", "SELECT load_file ('/etc/passwd')", "SELECT * FROM t INTO OUTFILE '/tmp/x'", "SELECT * INTO DUMPFILE '/tmp/x' FROM t", "SELECT a INTO x FROM t", "SELECT load_extension('x')",
      "SELECT pg_read_file('/etc/passwd')", `SELECT "pg_read_file"('/etc/passwd')`, "SELECT pg_catalog.pg_ls_dir('/')", "SELECT lo_export(1, '/tmp/x')", "SELECT * FROM dblink('host=x', 'SELECT 1') AS t(a int)", "SELECT query_to_xml('DROP TABLE t', true, true, '')", "SELECT set_config('transaction_read_only', 'off', false)",
      "CALL p()", "DO 1", "EXEC p", "EXECUTE p", "PREPARE p AS SELECT 1", "SET x = 1", "SHOW TABLES", "BEGIN", "COMMIT", "LOCK TABLE t", "HANDLER t OPEN", "KILL 1", "USE x",
      "SELECT 1 -- x", "SELECT 1 --", "SELECT /* x */ 1", "SELECT /*!50000 1 */", "/*!DROP TABLE t*/", "SELECT 1 # x", "SELECT/**/1", "SELECT 1 /* 没有结尾",
      // 各数据库对引号的理解不同，会让后半句变成语句的写法
      "SELECT 'a\\' ; DROP TABLE t -- '", `SELECT "a\\" ; DROP TABLE t -- "`, "SELECT $$ ' $$ ; DROP TABLE t -- '", "SELECT $x$a$x$", "SELECT 'a", `SELECT "a`,
      "SELECT 1\0", "SELECT 1\uFEFF", "SELECT 1FROM t",
      // 占位符只能是 :名称，不能拼接
      "SELECT ?", "SELECT $1", "SELECT @a", "SELECT @@version", "SELECT {{ nodes.a }}", "SELECT '{{ nodes.a }}'",
    ];
    blocked(always, "READ_WRITE");
    blocked(always, "READ_ONLY");
  });

  it("引号与方括号按数据库区分", () => {
    ok("SELECT `a b` FROM `t`", "READ_ONLY", ["mysql", "sqlite"]);
    blocked(["SELECT `a` FROM t"], "READ_ONLY", ["postgres"]);
    ok("SELECT a[1], b::text, c @> d FROM t WHERE id = ANY(:ids)", "READ_ONLY", ["postgres"]);
    blocked(["SELECT [x'y] ; DROP TABLE t; SELECT 'a'", "SELECT [a] FROM t", "SELECT 1::text"], "READ_ONLY", ["mysql", "sqlite"]);
  });

  it("从语句判断读写；看不懂的按写处理", () => {
    assert.equal(statementEffect("SELECT 'update' AS s"), "read");
    assert.equal(statementEffect("SELECT a::text FROM t"), "read");
    assert.equal(statementEffect("UPDATE t SET a = 1 WHERE id = 1"), "write");
    assert.equal(statementEffect("DROP TABLE t"), "write");
  });
});

describe("参数绑定", () => {
  const bind = (sql: string, d: SqlDialect, values: Record<string, unknown>) => bindStatement(validateExternalStatement(sql, "READ_WRITE", d), d, values);

  it("转换成各数据库的占位符，重复的参数也对得上", () => {
    const sql = "SELECT ':a', x FROM t WHERE a = :a AND b = :b OR c = :a;";
    const values = { a: 1, b: "二" };
    assert.deepEqual(bind(sql, "postgres", values), { sql: "SELECT ':a', x FROM t WHERE a = $1 AND b = $2 OR c = $1", values: [1, "二"] });
    for (const d of ["mysql", "sqlite"] as const) assert.deepEqual(bind(sql, d, values), { sql: "SELECT ':a', x FROM t WHERE a = ? AND b = ? OR c = ?", values: [1, "二", 1] });
    assert.equal(bind("SELECT :a::int, :b", "postgres", values).sql, "SELECT $1::int, $2");
  });

  it("参数内容不会进入语句", () => {
    const evil = "'; DROP TABLE item; -- $1 ? :a";
    for (const d of DIALECTS) {
      const out = bind("SELECT * FROM t WHERE a = :a", d, { a: evil });
      assert.ok(!out.sql.includes("DROP"));
      assert.deepEqual(out.values, [evil]);
    }
  });

  it("缺少、多余与不支持的参数报错；只有 PostgreSQL 接受数组", () => {
    assert.throws(() => bind("SELECT :a", "mysql", {}), /:a/);
    assert.throws(() => bind("SELECT :toString", "mysql", {}), /:toString/);
    assert.throws(() => bind("SELECT :a", "mysql", { a: 1, z: 2 }), /:z/);
    for (const bad of [{ x: 1 }, undefined, NaN, Infinity, BigInt(1), [[1]], [{}]]) assert.throws(() => bind("SELECT :a", "postgres", { a: bad }), /:a/, String(bad));
    assert.deepEqual(bind("SELECT :a", "postgres", { a: [1, 2] }).values, [[1, 2]]);
    assert.throws(() => bind("SELECT :a", "sqlite", { a: [1] }), /:a/);
  });
});

describe("外部 SQLite", () => {
  it("查询并绑定参数，大整数、二进制与空值按固定规则转换", async () => {
    assert.deepEqual(await read("SELECT id, name FROM item WHERE qty > :q ORDER BY id", { q: 6 }), { rows: [{ id: 2, name: "乙" }, { id: 3, name: "丙" }], rowCount: 2, truncated: false });
    assert.deepEqual((await read("SELECT 9007199254740993 AS big, 9007199254740991 AS safe, x'0102' AS bin, NULL AS none, 1.5 AS f, 1e999 AS inf")) as unknown, { rows: [{ big: "9007199254740993", safe: 9007199254740991, bin: "AQI=", none: null, f: 1.5, inf: "Infinity" }], rowCount: 1, truncated: false });
    assert.deepEqual(await read("SELECT id FROM item WHERE name = :n", { n: "' OR 1=1; DROP TABLE item; --" }), { rows: [], rowCount: 0, truncated: false });
    assert.equal(peek("SELECT * FROM item").length, 3);
  });

  it("读写连接可以增改删，返回影响的行数与 RETURNING 的行", async () => {
    assert.deepEqual(await write("INSERT INTO item (name, qty) VALUES (:n, :q)", { n: "丁", q: 1 }), { rows: [], rowCount: 0, truncated: false, affectedRows: 1 });
    assert.deepEqual(await write("UPDATE item SET qty = qty + :d WHERE qty > :min", { d: 10, min: 6 }), { rows: [], rowCount: 0, truncated: false, affectedRows: 2 });
    assert.deepEqual(await write("DELETE FROM item WHERE id = :id RETURNING id, name", { id: 1 }), { rows: [{ id: 1, name: "甲" }], rowCount: 1, truncated: false, affectedRows: 1 });
    assert.deepEqual(await write("DELETE FROM item WHERE id = 999"), { rows: [], rowCount: 0, truncated: false, affectedRows: 0 });
    assert.deepEqual(await write("SELECT count(*) AS n FROM item"), { rows: [{ n: 3 }], rowCount: 1, truncated: false });
    assert.deepEqual(peek("SELECT name, qty FROM item ORDER BY id"), [{ name: "乙", qty: 17 }, { name: "丙", qty: 19 }, { name: "丁", qty: 1 }]);
  });

  it("只读连接不能写；数据库报错时没有写入，也不算结果不明", async () => {
    await assert.rejects(read("DELETE FROM item WHERE id = 1"), code("node_failed", /只读|READ|DELETE/i));
    await assert.rejects(write("INSERT INTO item (name, qty) SELECT name, qty FROM item"), code("node_failed", /UNIQUE/));
    await assert.rejects(write("UPDATE nope SET a = 1 WHERE a = 2"), code("node_failed", /no such table/));
    await assert.rejects(write("UPDATE item SET qty = 0 WHERE id > 0 RETURNING id", {}, { maxRows: 1 }), code("node_failed", /行/));
    await assert.rejects(write("UPDATE item SET qty = 0 WHERE id > 0 RETURNING printf('%070000d', 1) AS x"), code("payload_too_large"));
    assert.deepEqual(peek("SELECT sum(qty) AS s, count(*) AS n FROM item"), [{ s: 21, n: 3 }]);
  });

  it("试运行只检查写语句，不执行；查询照常执行", async () => {
    assert.deepEqual(await write("DELETE FROM item WHERE id = :id", { id: 1 }, { dryRun: true }), { simulated: true, rows: [], rowCount: 0, truncated: false, affectedRows: 0 });
    await assert.rejects(write("DELETE FROM item WHERE id = :id", {}, { dryRun: true }), code("node_failed", /:id/));
    await assert.rejects(write("DROP TABLE item", {}, { dryRun: true }), code("node_failed"));
    await assert.rejects(runExternalQuery(sqlite("READ_WRITE", path.join(dir, "none.db")), "DELETE FROM item WHERE id = 1", {}, { dryRun: true }), code("node_failed"));
    assert.equal(peek("SELECT * FROM item").length, 3);
    assert.equal((await read("SELECT 1 AS a", {}, { dryRun: true })).rowCount, 1);
  });

  it("行数、大小与时间上限", async () => {
    assert.deepEqual(await read("SELECT id FROM item ORDER BY id", {}, { maxRows: 2 }), { rows: [{ id: 1 }, { id: 2 }], rowCount: 2, truncated: true });
    const many = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 5000) SELECT x FROM c";
    assert.deepEqual(((r) => [r.rowCount, r.truncated])(await read(many)), [200, true]);
    assert.deepEqual(((r) => [r.rowCount, r.truncated])(await read(many, {}, { maxRows: 1_000 })), [1_000, true]);
    await assert.rejects(read("SELECT printf('%070000d', 1) AS x"), code("payload_too_large"));
    await assert.rejects(read("SELECT printf('%0300000d', 1) AS x"), code("payload_too_large"));
    await assert.rejects(read("SELECT id, name AS id FROM item"), code("node_failed", /重名/));
    for (const opts of [{ maxRows: 0 }, { maxRows: 1_001 }, { timeoutMs: 99 }, { timeoutMs: 30_001 }]) await assert.rejects(read("SELECT 1", {}, opts), code("node_failed"));
    const forever = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c";
    await assert.rejects(read(forever, {}, { timeoutMs: 300 }), code("node_failed", /时间/));
    // 写入执行到一半被结束，没有拿到结果
    await assert.rejects(write(`UPDATE item SET qty = (${forever}) WHERE id = 1`, {}, { timeoutMs: 300 }), code("outcome_unknown", /核对/));
    assert.deepEqual(peek("SELECT qty FROM item WHERE id = 1"), [{ qty: 5 }]);
    // 没有开始执行就停止的，肯定没有写入
    await assert.rejects(write("DELETE FROM item WHERE id = 1", {}, { signal: AbortSignal.abort() }), code("node_failed", /停止/));
  });

  it("路径只能是 OA 以外的数据库文件", async () => {
    const oa = realpathSync.native(sqliteFilePathFromUrl(process.env.DATABASE_URL!)!);
    await db.user.count();
    const hard = path.join(dir, "hard.db");
    try {
      linkSync(oa, hard);
    } catch {
      // 不在同一个盘上时不能建硬链接
      copyFileSync(oa, hard);
    }
    const backup = path.join(dir, "backup.db");
    copyFileSync(oa, backup);
    mkdirSync(path.join(dir, "sub"), { recursive: true });
    const text = path.join(dir, "text.db");
    writeFileSync(text, "not a database ".repeat(100));
    const bad = [oa, `${oa}-wal`, `${oa}-shm`, path.join(path.dirname(oa), "other.db"), hard, backup, `${dir}${path.sep}sub${path.sep}..${path.sep}ext.db`, `${dir}/sub/../ext.db`, path.relative(process.cwd(), file), "ext.db", "", ":memory:", `file:${file}`, "\\\\server\\share\\x.db", "//server/share/x.db", "\\\\.\\C:\\x.db", `${file}\0`, path.join(dir, "missing.db"), dir, text];
    if (process.platform === "win32") bad.push(oa.toUpperCase(), `${file}:stream`);
    for (const f of bad) {
      for (const mode of ["READ_ONLY", "READ_WRITE"] as const) await assert.rejects(runExternalQuery(sqlite(mode, f), "SELECT * FROM sqlite_schema", {}), (e) => code("node_failed")(e) && !(e as Error).message.includes(dir), f);
    }
    process.env.OA_DATA_DIR = dir;
    try {
      await assert.rejects(read("SELECT 1"), code("node_failed", /OA/));
    } finally {
      delete process.env.OA_DATA_DIR;
    }
    assert.equal((await read("SELECT 1 AS a")).rowCount, 1);
  });
});

// ───────────── 模拟服务器 ─────────────

type Mock = { port: number; seen: string[]; close: () => Promise<void> };
const remote = (kind: "postgres" | "mysql", port: number, over: object = {}): ExternalDatabase => ({ kind, accessMode: "READ_WRITE", host: "127.0.0.1", port, database: "d", username: "svc_reader", password: PASSWORD, tls: false, allowPrivateNetwork: true, ...over });

const listen = (server: net.Server, sockets: Set<net.Socket>, seen: string[]): Promise<Mock> =>
  new Promise((resolve) => {
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("error", () => {}).on("close", () => sockets.delete(s));
    });
    server.listen(0, "127.0.0.1", () =>
      resolve({
        port: (server.address() as net.AddressInfo).port,
        seen,
        close: () => {
          for (const s of sockets) s.destroy();
          return new Promise((r) => server.close(() => r()));
        },
      }),
    );
  });

const message = (type: string, ...parts: (string | Buffer)[]) => {
  const body = Buffer.concat(parts.map((p) => Buffer.from(p as string)));
  const head = Buffer.alloc(5);
  head.write(type);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};
const int32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
};
const READY = message("Z", "T");

/** 只懂够用的 PostgreSQL 协议。on 按语句决定怎么答复：错误码、"hang" 不答、"drop" 断开 */
function mockPostgres(on: (sql: string) => { error: [state: string, text: string] } | "hang" | "drop" | void): Promise<Mock> {
  const seen: string[] = [];
  const answer = (s: net.Socket, sql: string, extended: boolean) => {
    seen.push(sql);
    const how = on(sql);
    if (how === "hang") return;
    if (how === "drop") return void s.destroy();
    if (how) return void s.write(Buffer.concat([message("E", `SERROR\0VERROR\0C${how.error[0]}\0M${how.error[1]}\0\0`), READY]));
    s.write(Buffer.concat([...(extended ? [message("1"), message("2"), message("n")] : []), message("C", `${/^(insert|update|delete)/i.test(sql) ? "UPDATE 3" : "OK"}\0`), READY]));
  };
  const server = net.createServer((s) => {
    let buffer = Buffer.alloc(0);
    let started = false;
    s.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk as Buffer]);
      for (;;) {
        const head = started ? 1 : 0;
        if (buffer.length < head + 4) return;
        const size = buffer.readInt32BE(head) + head;
        if (buffer.length < size) return;
        const type = started ? String.fromCharCode(buffer[0]) : "start";
        const body = buffer.subarray(head + 4, size);
        buffer = buffer.subarray(size);
        if (type === "start") {
          started = true;
          s.write(message("R", int32(3)));
        } else if (type === "p") s.write(Buffer.concat([message("R", int32(0)), READY]));
        else if (type === "Q") answer(s, body.toString("utf8").slice(0, -1), false);
        else if (type === "P") answer(s, body.toString("utf8").split("\0")[1], true);
      }
    });
  });
  return listen(server, new Set(), seen);
}

describe("外部 PostgreSQL 与 MySQL（模拟服务器）", () => {
  const mocks: Mock[] = [];
  const track = async (m: Promise<Mock>) => {
    mocks.push(await m);
    return mocks.at(-1)!;
  };
  afterEach(async () => {
    for (const m of mocks.splice(0)) await m.close();
  });
  const UPDATE = "UPDATE t SET a = :a WHERE id = :id";

  it("PostgreSQL：写入在事务里执行，占位符是 $n", async () => {
    const m = await track(mockPostgres(() => {}));
    assert.deepEqual(await runExternalQuery(remote("postgres", m.port), UPDATE, { a: "x", id: 1 }), { rows: [], rowCount: 0, truncated: false, affectedRows: 3 });
    assert.deepEqual(m.seen, ["BEGIN", "UPDATE t SET a = $1 WHERE id = $2", "COMMIT"]);
  });

  it("PostgreSQL：明确报错是失败，中断是结果不明", async () => {
    const at = async (how: Parameters<typeof mockPostgres>[0], want: string, text: RegExp, sql = UPDATE, opts = {}) => {
      const m = await track(mockPostgres(how));
      await assert.rejects(runExternalQuery(remote("postgres", m.port), sql, sql === UPDATE ? { a: 1, id: 1 } : {}, opts), code(want, text));
      return m.seen;
    };
    await at((s) => (s.startsWith("UPDATE") ? { error: ["23505", "duplicate key"] } : undefined), "node_failed", /duplicate key/);
    await at((s) => (s === "COMMIT" ? { error: ["23503", "deferred fk"] } : undefined), "node_failed", /deferred fk/);
    await at((s) => (s.startsWith("UPDATE") ? "drop" : undefined), "outcome_unknown", /核对/);
    await at((s) => (s === "COMMIT" ? "drop" : undefined), "outcome_unknown", /核对/);
    await at((s) => (s === "BEGIN" ? "drop" : undefined), "node_failed", /连接/);
    await at((s) => (s === "COMMIT" ? "hang" : undefined), "outcome_unknown", /核对/, UPDATE, { timeoutMs: 300 });
    // 不自动重试
    assert.equal((await at((s) => (s.startsWith("DECLARE") ? "drop" : undefined), "node_failed", /连接/, "SELECT 1")).filter((s) => s.startsWith("DECLARE")).length, 1);
    await at((s) => (s.startsWith("DECLARE") ? "hang" : undefined), "node_failed", /时间/, "SELECT 1", { timeoutMs: 300 });
  });

  it("报错里没有密码、账号与地址", async () => {
    const leak = `password authentication failed for user "svc_reader" using ${PASSWORD} at db.internal.test`;
    const m = await track(mockPostgres(() => ({ error: ["28P01", leak] })));
    await assert.rejects(runExternalQuery(remote("postgres", m.port, { host: "db.internal.test" }), "SELECT 1", {}, { resolve: async () => [{ address: "127.0.0.1", family: 4 }] }), code("node_failed"));
    await assert.rejects(runExternalQuery(remote("postgres", m.port, { host: "db.internal.test" }), UPDATE, { a: 1, id: 1 }, { resolve: async () => [{ address: "127.0.0.1", family: 4 }] }), code("node_failed"));

    const server = (mysql.createServer as () => ReturnType<typeof mysql.createServer>)();
    server.on("connection", (c) => {
      c.on("error", () => {});
      c.serverHandshake({ protocolVersion: 10, serverVersion: "8.0.0", connectionId: 1, statusFlags: 2, characterSet: 33, capabilityFlags: 0xffffff ^ 2048, authCallback: (_: unknown, done: (e: Error | null, packet: object) => void) => done(null, { message: leak, code: 1045 }) } as never);
    });
    const inner = (server as unknown as { _server: net.Server })._server;
    await new Promise<void>((r) => inner.listen(0, "127.0.0.1", r));
    const { port } = inner.address() as net.AddressInfo;
    try {
      await assert.rejects(runExternalQuery(remote("mysql", port), "SELECT 1", {}), code("node_failed", /1045|ACCESS_DENIED/));
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("连不上、不应答时按时结束，说明里没有凭据", async () => {
    const silent = await track(listen(net.createServer(), new Set(), []));
    for (const kind of ["postgres", "mysql"] as const) {
      await assert.rejects(runExternalQuery(remote(kind, 1), "SELECT 1", {}), code("node_failed", /连接.*ECONNREFUSED/));
      await assert.rejects(runExternalQuery(remote(kind, 1), UPDATE, { a: 1, id: 1 }), code("node_failed", /连接/));
      await assert.rejects(runExternalQuery(remote(kind, silent.port), "SELECT 1", {}, { timeoutMs: 300 }), code("node_failed", /时间|超时/));
      await assert.rejects(runExternalQuery(remote(kind, silent.port), UPDATE, { a: 1, id: 1 }, { timeoutMs: 300 }), code("node_failed", /时间|超时/));
    }
  });

  it("只连已检查过的地址：内网要放行，云元数据始终拦截，解析结果固定下来", async () => {
    const m = await track(mockPostgres(() => ({ error: ["42P01", "reached"] })));
    const to = (host: string, address: string, allowPrivateNetwork: boolean) => runExternalQuery(remote("postgres", m.port, { host, allowPrivateNetwork }), "SELECT 1", {}, { resolve: async () => [{ address, family: 4 }] });
    await assert.rejects(to("db.example.com", "10.0.0.5", false), code("node_failed", /内网/));
    await assert.rejects(to("127.0.0.1", "8.8.8.8", false), code("node_failed", /内网/));
    await assert.rejects(to("localhost", "8.8.8.8", false), code("node_failed", /内网/));
    for (const [host, address] of [["169.254.169.254", ""], ["metadata.google.internal", "8.8.8.8"], ["db.example.com", "169.254.169.254"]]) await assert.rejects(to(host, address, true), code("node_failed", /元数据/));
    assert.deepEqual(m.seen, []);
    // 这个域名并不存在，能连上说明用的是检查过的地址
    await assert.rejects(to("db.example.invalid", "127.0.0.1", true), code("node_failed", /reached/));
    for (const port of [0, 70_000, 1.5]) await assert.rejects(runExternalQuery(remote("postgres", port), "SELECT 1", {}), code("node_failed", /端口/));
    for (const host of ["", "a b", "/var/run/postgresql", "a,b", "user@host"]) await assert.rejects(runExternalQuery(remote("postgres", m.port, { host }), "SELECT 1", {}), code("node_failed", /主机/));
  });
});

describe("节点适配", () => {
  const nodeOf = (config: Partial<SqlExternalNode["config"]> = {}): SqlExternalNode => ({ id: "q", type: "sql", config: { source: "external", databaseId: "x", statement: "SELECT name FROM item WHERE id = :id", params: [{ key: "id", value: "nodes.start.id" }], maxRows: 200, timeoutMs: 5_000, ...config } });
  let target: ExternalDatabase | null = null;
  const node = externalSqlNode(async (_client, id) => (id === "x" ? target : null));
  const UPDATE = "UPDATE item SET qty = 0 WHERE id = :id";
  const x = (n: SqlExternalNode, versionId: string | null = null) => ({ client: db, node: n, input: node.resolveInput(n, { nodes: { start: { id: 1 } } } as never), run: { id: "r", workflowId: "wf", workflowName: "w", versionId, mode: "LIVE" as const, triggerKind: "MANUAL" }, signal: new AbortController().signal });

  it("按语句区分读写，检查配置", () => {
    assert.equal(node.effect(nodeOf()), "read");
    assert.equal(node.effect(nodeOf({ statement: UPDATE })), "write");
    assert.equal(node.validate(nodeOf()), null);
    for (const bad of [{ databaseId: null }, { statement: "" }, { statement: "DROP TABLE t" }, { statement: "DELETE FROM t", params: [] }, { params: [] }, { params: [...nodeOf().config.params, ...nodeOf().config.params] }, { maxRows: 0 }, { timeoutMs: 1 }]) assert.ok(node.validate(nodeOf(bad)), JSON.stringify(bad));
  });

  it("查询直接执行；写入要有审批通过的版本；试运行不写库", async () => {
    target = sqlite("READ_WRITE");
    assert.deepEqual(await node.execute(x(nodeOf())), { status: "done", output: { rows: [{ name: "甲" }], rowCount: 1, truncated: false } });
    const w = nodeOf({ statement: UPDATE });
    await assert.rejects(node.execute(x(w)), code("permission_denied", /审批/));
    assert.deepEqual(await node.dryRun(x(w)), { status: "done", output: { simulated: true, rows: [], rowCount: 0, truncated: false, affectedRows: 0 } });
    assert.deepEqual(peek("SELECT qty FROM item WHERE id = 1"), [{ qty: 5 }]);

    await db.role.create({ data: { id: "r", key: "r", name: "r", permissions: "[]" } });
    await db.user.create({ data: { id: "u", email: "u@x.test", name: "u", passwordHash: "h", roleId: "r" } });
    await db.workflow.create({ data: { id: "wf", name: "w", ownerId: "u", draftJson: "{}" } });
    await db.workflowVersion.create({ data: { id: "v", workflowId: "wf", version: 1, status: "APPROVED", definitionJson: "{}", contentHash: "h", dependenciesJson: "{}", runAsUserId: "u", submittedById: "u" } });
    assert.deepEqual(await node.execute(x(w, "v")), { status: "done", output: { rows: [], rowCount: 0, truncated: false, affectedRows: 1 } });
    assert.deepEqual(peek("SELECT qty FROM item WHERE id = 1"), [{ qty: 0 }]);

    // 审批后连接改成只读，写入随即失败
    target = sqlite("READ_ONLY");
    await assert.rejects(node.execute(x(w, "v")), code("node_failed"));
    target = null;
    await assert.rejects(node.execute(x(nodeOf())), code("node_failed", /不存在|停用/));
  });

  it("WORKFLOW_SQL_EXTERNAL=off 时停用", async () => {
    process.env.WORKFLOW_SQL_EXTERNAL = "off";
    target = sqlite();
    assert.match(node.validate(nodeOf())!, /已停用/);
    await assert.rejects(node.execute(x(nodeOf())), code("node_not_available", /已停用/));
    await assert.rejects(read("SELECT 1"), code("node_not_available", /已停用/));
  });
});

// ───────────── 真实服务器 ─────────────

/**
 * 设 OA_TEST_POSTGRES / OA_TEST_MYSQL 为 用户:密码@端口/库 时，对本机的真实数据库再跑一遍。
 * OA_TEST_DB_CA 是 CA 证书的路径，服务器证书要签给 db.example.test；MySQL 8 默认的认证方式必须用 TLS。
 */
const REAL_CA = process.env.OA_TEST_DB_CA && readFileSync(process.env.OA_TEST_DB_CA, "utf8");
const toLocal = async () => [{ address: "127.0.0.1", family: 4 }];
function realTarget(kind: "postgres" | "mysql", accessMode: SqlAccessMode): ExternalDatabase | null {
  const m = /^(.+?):(.*)@(\d+)\/(.+)$/.exec(process.env[kind === "postgres" ? "OA_TEST_POSTGRES" : "OA_TEST_MYSQL"] ?? "");
  return m && { kind, accessMode, host: "db.example.test", username: m[1], password: m[2], port: Number(m[3]), database: m[4], tls: !!REAL_CA, ca: REAL_CA, allowPrivateNetwork: true };
}
for (const kind of ["postgres", "mysql"] as const) {
  describe(`真实的 ${kind}`, { skip: !realTarget(kind, "READ_ONLY") }, () => {
    const run = (sql: string, params = {}, opts: ExternalQueryOptions = {}) => runExternalQuery(realTarget(kind, "READ_WRITE")!, sql, params, { resolve: toLocal, ...opts });
    const sleep = kind === "postgres" ? "pg_sleep" : "SLEEP";

    // 库里要先有：CREATE TABLE oa_item (id INT PRIMARY KEY, name VARCHAR(50) UNIQUE, qty BIGINT, price DECIMAL(10,2), at TIMESTAMP NULL, day DATE)
    beforeEach(async () => {
      await run("DELETE FROM oa_item WHERE id >= 0");
      await run("INSERT INTO oa_item (id, name, qty, price, day) VALUES (1, :a, 5, 1.50, '2026-01-02'), (2, :b, 9007199254740993, NULL, NULL)", { a: "甲'; --", b: "乙" });
    });

    it("查询、绑定与类型转换", async () => {
      assert.deepEqual(await run("SELECT id, name, qty, price, day FROM oa_item WHERE id > :min ORDER BY id", { min: 0 }), {
        rows: [{ id: 1, name: "甲'; --", qty: 5, price: "1.50", day: "2026-01-02" }, { id: 2, name: "乙", qty: "9007199254740993", price: null, day: null }],
        rowCount: 2,
        truncated: false,
      });
      assert.deepEqual((await run("SELECT count(*) AS n FROM oa_item WHERE name = :n OR name = :n", { n: "甲'; --" })).rows, [{ n: 1 }]);
      assert.deepEqual((await run("SELECT id FROM oa_item ORDER BY id LIMIT :l", { l: 1 })).rows, [{ id: 1 }]);
      assert.deepEqual(((r) => [r.rowCount, r.truncated])(await run("SELECT id FROM oa_item", {}, { maxRows: 1 })), [1, true]);
      if (kind === "postgres") assert.deepEqual((await run("SELECT id FROM oa_item WHERE id = ANY(:ids)", { ids: [2, 3] })).rows, [{ id: 2 }]);
      await assert.rejects(run("SELECT nope FROM oa_item"), code("node_failed", /nope/));
    });

    it("写入提交；报错时整条回滚；只读连接写不进去", async () => {
      assert.equal((await run("UPDATE oa_item SET qty = :q WHERE id = :id", { q: 8, id: 1 })).affectedRows, 1);
      await assert.rejects(run("INSERT INTO oa_item (id, name) VALUES (7, 'x'), (1, 'y')"), code("node_failed"));
      assert.deepEqual((await run("SELECT id, qty FROM oa_item WHERE id IN (1, 7)")).rows, [{ id: 1, qty: 8 }]);
      await assert.rejects(runExternalQuery(realTarget(kind, "READ_ONLY")!, "DELETE FROM oa_item WHERE id = 1", {}, { resolve: toLocal }), code("node_failed", /只允许查询/));
      if (kind === "postgres") assert.deepEqual((await run("DELETE FROM oa_item WHERE id = 1 RETURNING id")).rows, [{ id: 1 }]);
    });

    it("超时后数据库端的语句也停下，写入已回滚", async () => {
      await assert.rejects(run(`SELECT ${sleep}(20)`, {}, { timeoutMs: 2_000 }), code("node_failed", /时间/));
      await assert.rejects(run(`UPDATE oa_item SET qty = 0 WHERE id = 1 AND ${kind === "postgres" ? "pg_sleep(20) IS NOT NULL" : "SLEEP(20) = 0"}`, {}, { timeoutMs: 2_000 }), code("node_failed", /时间.*回滚|回滚/));
      const running = kind === "postgres" ? "SELECT count(*) AS n FROM pg_stat_activity WHERE state = 'active' AND query LIKE '%sleep(20)%' AND pid <> pg_backend_pid()" : "SELECT count(*) AS n FROM information_schema.processlist WHERE info LIKE '%SLEEP(20)%' AND id <> connection_id()";
      assert.deepEqual((await run(running)).rows, [{ n: 0 }]);
      assert.deepEqual((await run("SELECT qty FROM oa_item WHERE id = 1")).rows, [{ qty: 5 }]);
    });

    it("密码错误时不带出账号", async () => {
      await assert.rejects(runExternalQuery({ ...realTarget(kind, "READ_ONLY")!, username: "svc_reader", password: PASSWORD } as ExternalDatabase, "SELECT 1", {}, { resolve: toLocal }), code("node_failed", /连接/));
    });

    it("TLS 核对证书与主机名", { skip: !REAL_CA }, async () => {
      const at = (over: object) => runExternalQuery({ ...realTarget(kind, "READ_ONLY")!, ...over } as ExternalDatabase, "SELECT 1 AS a", {}, { resolve: toLocal });
      assert.deepEqual((await at({})).rows, [{ a: 1 }]);
      await assert.rejects(at({ host: "other.example.test" }), code("node_failed", /ALTNAME|SSL/));
      await assert.rejects(at({ ca: undefined }), code("node_failed", /连接/));
    });
  });
}
