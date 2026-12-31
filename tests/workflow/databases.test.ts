// 工单 304：外部数据库登记的权限、凭据脱敏、默认只读、地址与 SQLite 路径限制、测试连接
import "./setup-db";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import Database from "better-sqlite3";
import { decryptApiKey } from "@/lib/ai/secret";
import { db, sqliteFilePathFromUrl } from "@/lib/db";
import {
  createWorkflowDatabase,
  deleteWorkflowDatabase,
  listWorkflowDatabases,
  loadExternalDatabase,
  setWorkflowDatabaseEnabled,
  testWorkflowDatabase,
  updateWorkflowDatabase,
  type DatabaseServer,
  type DatabaseTestOptions,
} from "@/lib/workflow/connect/databases";
import type { WorkflowDatabaseInput } from "@/lib/workflow/connect/databases-shared";
import { WorkflowAccessError } from "@/lib/workflow/server/access";
import { NodeError } from "@/lib/workflow/server/engine";
import { externalSqlNode, type SqlExternalNode } from "@/lib/workflow/server/nodes/sql-external";
import { findReferences } from "@/lib/workflow/server/references";
import { symlinkDir } from "../orca/platform";

const SECRET = "pw-PLAINTEXT-abcdefWXYZ";
const HOST = "db.example.com";
const PUBLIC_IP = "93.184.216.34";
const INPUT: WorkflowDatabaseInput = {
  name: "报表库",
  kind: "postgres",
  host: HOST,
  port: 5432,
  database: "reports",
  username: "oa_reader",
  secret: SECRET,
  tlsMode: "VERIFY",
  accessMode: "READ_ONLY",
  allowPrivateNetwork: false,
};
const OTHERS = ["workflow:view", "workflow:edit", "workflow:run", "workflow:publish", "settings:ai", "ai:use"];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-extdb-"));
const oaFile = sqliteFilePathFromUrl(process.env.DATABASE_URL!)!;

async function addUser(id: string, perms: readonly string[]) {
  await db.role.create({ data: { id: `role-${id}`, key: `k-${id}`, name: id, permissions: JSON.stringify(perms), permVersion: 2 } });
  await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}` } });
}
const create = (over: Partial<WorkflowDatabaseInput> = {}) => createWorkflowDatabase(db, "manager", { ...INPUT, ...over });
const update = (id: string, over: Partial<WorkflowDatabaseInput> = {}) => updateWorkflowDatabase(db, "manager", id, { ...INPUT, secret: "", ...over });
const sqlite = (file: string): Partial<WorkflowDatabaseInput> => ({ kind: "sqlite", host: "", port: 0, database: file, username: "", secret: "" });
/** 建一个真的 SQLite 文件 */
function sqliteFile(name: string): string {
  const file = path.join(dir, name);
  new Database(file).exec("CREATE TABLE IF NOT EXISTS t (a)").close();
  return file;
}
const row = (id: string) => db.workflowDatabase.findUniqueOrThrow({ where: { id } });
const forbidden = (e: unknown) => e instanceof WorkflowAccessError && e.code === "forbidden";

/** 假驱动：记下收到的连接参数 */
function fakeDriver(result: string | Error = "PostgreSQL 17.2") {
  const calls: DatabaseServer[] = [];
  const driver = async (server: DatabaseServer) => {
    calls.push(server);
    if (result instanceof Error) throw result;
    return result;
  };
  return { calls, options: { drivers: { postgres: driver, mysql: driver }, resolve: async () => [{ address: PUBLIC_IP, family: 4 }] } satisfies DatabaseTestOptions };
}
const fail = (code: string, message = "") => Object.assign(new Error(message), { code });

before(async () => {
  await addUser("manager", ["workflow:manage"]);
  await addUser("root", ["admin"]);
  await addUser("others", OTHERS);
});
beforeEach(async () => {
  await db.workflow.deleteMany();
  await db.workflowDatabase.deleteMany();
  await db.auditLog.deleteMany();
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("权限", () => {
  it("只有 workflow:manage 与超级管理员可用；其余权限全有也拒绝，不产生改动，也不发起连接", async () => {
    const { id } = await create();
    const { calls: connected, options } = fakeDriver();
    const calls = (userId: string) => [
      () => listWorkflowDatabases(db, userId),
      () => createWorkflowDatabase(db, userId, INPUT),
      () => updateWorkflowDatabase(db, userId, id, INPUT),
      () => setWorkflowDatabaseEnabled(db, userId, id, false),
      () => testWorkflowDatabase(db, userId, id, options),
      () => findReferences(db, userId, "database", id),
      () => deleteWorkflowDatabase(db, userId, id),
    ];
    const saved = await row(id);
    for (const call of calls("others")) await assert.rejects(call, forbidden);
    assert.deepEqual(await row(id), saved);
    assert.equal(await db.workflowDatabase.count(), 1);
    assert.equal(connected.length, 0);
    for (const call of calls("root")) await call();
  });
});

describe("凭据", () => {
  it("加密保存；返回值与审计没有明文，只有「已配置」和末 4 位", async () => {
    const { id } = await create();
    const saved = await row(id);
    assert.ok(!saved.secretEncrypted!.includes(SECRET));
    assert.equal(decryptApiKey(saved.secretEncrypted), SECRET);
    const [view] = await listWorkflowDatabases(db, "manager");
    assert.equal(view.secretMask, "已配置 (••••WXYZ)");
    assert.ok(!("secret" in view) && !("secretEncrypted" in view));

    await update(id, { secret: `${SECRET}2` });
    await testWorkflowDatabase(db, "manager", id, fakeDriver().options);
    await testWorkflowDatabase(db, "manager", id, fakeDriver(fail("28P01", `password ${SECRET}2 rejected`)).options);
    await setWorkflowDatabaseEnabled(db, "manager", id, false);
    await deleteWorkflowDatabase(db, "manager", id);
    const audits = await db.auditLog.findMany({ where: { entityType: "workflow_database" } });
    assert.deepEqual(audits.map((a) => a.action).sort(), ["create", "delete", "disable", "test_connection", "test_connection", "update"]);
    const text = JSON.stringify([audits, view]);
    for (const secret of [SECRET, saved.secretEncrypted!]) assert.ok(!text.includes(secret));
    assert.ok(!JSON.stringify(audits).includes(HOST), "审计不写地址");
  });

  it("留空沿用原密码；更换类型、主机、端口、用户名或关闭 TLS 时必须重填", async () => {
    const { id } = await create();
    const { secretEncrypted } = await row(id);
    await update(id, { name: "改名", database: "other", host: ` ${HOST.toUpperCase()}. ` });
    assert.deepEqual([(await row(id)).secretEncrypted, (await row(id)).host], [secretEncrypted, HOST]);
    const changes: Partial<WorkflowDatabaseInput>[] = [{ kind: "mysql" }, { host: "evil.example.com" }, { port: 5433 }, { username: "postgres" }, { tlsMode: "DISABLE" }];
    for (const change of changes) {
      const before = await row(id);
      await assert.rejects(update(id, change), /重新填写密码/, JSON.stringify(change));
      assert.deepEqual(await row(id), before);
      await update(id, { ...change, secret: "new-password-1" });
      await update(id, { secret: SECRET });
    }
    await assert.rejects(create({ secret: "" }), /填写密码/);
  });

  it("从 SQLite 改成服务器数据库要填密码，改成 SQLite 时清掉地址和密码", async () => {
    const { id } = await create();
    await update(id, sqlite(sqliteFile("a.db")));
    const saved = await row(id);
    assert.deepEqual([saved.host, saved.port, saved.username, saved.secretEncrypted], [null, null, null, null]);
    await assert.rejects(update(id), /填写密码/);
  });
});

describe("默认值", () => {
  it("默认只读、不放行内网、校验 TLS；允许写入与放行内网记入审计", async () => {
    const bare = await db.workflowDatabase.create({ data: { name: "x", kind: "postgres", database: "d", createdById: "manager" } });
    assert.deepEqual([bare.accessMode, bare.allowPrivateNetwork, bare.tlsMode, bare.enabled, bare.lastTestOk], ["READ_ONLY", false, "VERIFY", true, null]);
    const { id } = await create();
    await update(id, { accessMode: "READ_WRITE", allowPrivateNetwork: true });
    const { detail } = await db.auditLog.findFirstOrThrow({ where: { entityId: id, action: "update" } });
    assert.match(detail!, /允许访问内网.*允许写入/);
    await assert.rejects(create({ accessMode: "ADMIN" as never }), /访问方式/);
  });
});

describe("地址", () => {
  it("元数据与链路本地地址永不放行，各种写法都一样", async () => {
    for (const host of ["169.254.169.254", "169.254.1.1", "metadata.google.internal", "2852039166", "0xa9fea9fe", "::ffff:169.254.169.254", "[fe80::1]", "fd00:ec2::254"])
      for (const allowPrivateNetwork of [false, true]) await assert.rejects(create({ host, allowPrivateNetwork }), /不可放行/, host);
    assert.equal(await db.workflowDatabase.count(), 0);
  });

  it("默认拦截内网与环回，放行后可以保存", async () => {
    for (const host of ["127.0.0.1", "10.0.0.8", "192.168.1.5", "localhost", "db.internal", "::1", "2130706433", "127.1"]) {
      await assert.rejects(create({ host }), /内网/, host);
      await create({ host, allowPrivateNetwork: true });
    }
  });

  it("主机只能是主机名或 IP，端口与数据库名要合法", async () => {
    for (const host of ["", "/var/run/postgresql", "a.com:5432", "user@a.com", "postgres://a.com", "a.com/x", "a.com?x=1", "a b", "a\\b", "a.com,b.com"]) await assert.rejects(create({ host }), /主机/, host);
    for (const port of [0, 65536, 1.5, Number.NaN]) await assert.rejects(create({ port }), /端口/, String(port));
    await assert.rejects(create({ database: " " }), /数据库名/);
    await assert.rejects(create({ username: "" }), /用户名/);
  });

  it("测试连接时再查解析结果：有一个被拦截就不连接；连接固定到校验过的地址", async () => {
    const { id } = await create();
    const { calls, options } = fakeDriver();
    for (const address of ["10.1.2.3", "169.254.169.254"]) {
      const r = await testWorkflowDatabase(db, "manager", id, { ...options, resolve: async () => [{ address: PUBLIC_IP, family: 4 }, { address, family: 4 }] });
      assert.ok(!r.ok && /已拦截/.test(r.error), JSON.stringify(r));
    }
    assert.equal(calls.length, 0);

    let lookups = 0;
    const r = await testWorkflowDatabase(db, "manager", id, { ...options, resolve: async () => (lookups++, [{ address: PUBLIC_IP, family: 4 }]) });
    assert.ok(r.ok && r.version === "PostgreSQL 17.2");
    const [server] = calls;
    assert.deepEqual([server.host, server.port, server.database, server.username, server.password, server.tls], [HOST, 5432, "reports", "oa_reader", SECRET, true]);
    const pinned = await new Promise((resolve, reject) => server.lookup(HOST, { all: true }, (e, found) => (e ? reject(e) : resolve(found))));
    assert.deepEqual([pinned, lookups], [[{ address: PUBLIC_IP, family: 4 }], 1]);
  });
});

describe("测试连接", () => {
  it("记下结果；改了连接信息就清空，只改名称保留", async () => {
    const { id } = await create();
    assert.equal((await listWorkflowDatabases(db, "manager"))[0].status, "untested");
    await testWorkflowDatabase(db, "manager", id, fakeDriver().options);
    assert.deepEqual([(await row(id)).lastTestOk, (await listWorkflowDatabases(db, "manager"))[0].status], [true, "enabled"]);
    await update(id, { name: "改名" });
    assert.equal((await row(id)).lastTestOk, true);
    await update(id, { database: "other" });
    assert.deepEqual([(await row(id)).lastTestOk, (await row(id)).lastTestAt], [null, null]);
  });

  it("失败原因只有分类和错误码，不带驱动的原文", async () => {
    const { id } = await create();
    const cases: [Error, RegExp][] = [
      [fail("28P01"), /用户名或密码/],
      [fail("ER_ACCESS_DENIED_ERROR"), /用户名或密码/],
      [fail("3D000"), /数据库不存在/],
      [fail("ER_BAD_DB_ERROR"), /数据库不存在/],
      [fail("SELF_SIGNED_CERT_IN_CHAIN"), /TLS 证书/],
      [fail("HANDSHAKE_NO_SSL_SUPPORT"), /不支持 TLS/],
      [fail("ECONNREFUSED"), /ECONNREFUSED/],
      [fail("PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED"), /MySQL 8.*开启 TLS/],
      [fail("ERR_MODULE_NOT_FOUND"), /没有安装 PostgreSQL 驱动/],
      [new Error("boom"), /连接失败/],
    ];
    for (const [error, expected] of cases) {
      error.message = `leak ${SECRET}`;
      const r = await testWorkflowDatabase(db, "manager", id, fakeDriver(error).options);
      assert.ok(!r.ok && expected.test(r.error), JSON.stringify(r));
      const saved = await row(id);
      assert.deepEqual([saved.lastTestOk, saved.lastError], [false, r.error]);
      assert.ok(!r.error.includes("leak"));
    }
    assert.equal((await listWorkflowDatabases(db, "manager"))[0].status, "test_failed");
  });

  it("迟迟没有响应时按超时处理", async () => {
    const { id } = await create();
    const { options } = fakeDriver();
    const r = await testWorkflowDatabase(db, "manager", id, { ...options, drivers: { postgres: () => new Promise(() => {}) }, timeoutMs: 20 });
    assert.ok(!r.ok && /超时/.test(r.error));
  });

  it("测试期间配置被改，不把结果记到新配置上", async () => {
    const { id } = await create();
    const { options } = fakeDriver();
    const postgres = async () => (await update(id, { database: "other" }), "v");
    await assert.rejects(testWorkflowDatabase(db, "manager", id, { ...options, drivers: { postgres } }), /重新测试/);
    assert.equal((await row(id)).lastTestOk, null);
  });
});

describe("SQLite", () => {
  it("可以测试真实文件，且不改动它；不存在、不是数据库时给出原因", async () => {
    const file = sqliteFile("外部.db");
    const before = fs.readFileSync(file);
    const { id } = await create(sqlite(file));
    const r = await testWorkflowDatabase(db, "manager", id);
    assert.ok(r.ok && /^SQLite 3\./.test(r.version), JSON.stringify(r));
    assert.deepEqual(fs.readFileSync(file), before);

    const text = path.join(dir, "text.db");
    fs.writeFileSync(text, "不是数据库".repeat(200));
    await update(id, sqlite(text));
    const failed = await testWorkflowDatabase(db, "manager", id);
    assert.ok(!failed.ok && /不是 SQLite/.test(failed.error), JSON.stringify(failed));
    // 保存时文件必须存在；保存后被删掉的，测试时给出原因
    for (const [target, expected] of [[path.join(dir, "none.db"), /不存在/], [dir, /不是文件/]] as const) await assert.rejects(create(sqlite(target)), expected);
    fs.rmSync(text);
    const gone = await testWorkflowDatabase(db, "manager", id);
    assert.ok(!gone.ok && /不存在/.test(gone.error), JSON.stringify(gone));
    assert.ok(!fs.existsSync(path.join(dir, "none.db")), "测试不会新建文件");
  });

  it("只接受本机绝对路径，不能含 ..，也不能是网络路径", async () => {
    for (const file of ["", "data/a.db", "./a.db", "file:/data/a.db", ":memory:"]) await assert.rejects(create(sqlite(file)), /绝对路径/, file);
    for (const file of [`${dir}/../a.db`, `${dir}\\..\\a.db`, `${dir}/x/../../a.db`]) await assert.rejects(create(sqlite(file)), /\.\./, file);
    for (const file of ["\\\\server\\share\\a.db", "//server/share/a.db", "\\\\?\\C:\\a.db", "/\\server/a.db"]) await assert.rejects(create(sqlite(file)), /网络路径|绝对路径/, file);
    // Windows 上这些写法打开的是 a.db 本身
    if (process.platform === "win32") for (const suffix of [":stream", ".", " .", "::$DATA"]) await assert.rejects(create(sqlite(`${path.join(dir, "a.db")}${suffix}`)), /路径不正确/, suffix);
    assert.equal(await db.workflowDatabase.count(), 0);
  });

  it("不能指向 OA 自己的数据库：同一路径、附属文件、大小写、硬链接、目录链接都拦截", async () => {
    const hard = path.join(dir, "hard.db");
    fs.linkSync(oaFile, hard);
    const linked = path.join(dir, "linked");
    symlinkDir(path.dirname(oaFile), linked);
    const files = [oaFile, `${oaFile}-wal`, `${oaFile}-shm`, `${oaFile}-journal`, hard, path.join(linked, path.basename(oaFile)), path.join(linked, `${path.basename(oaFile)}-journal`)];
    if (process.platform === "win32") files.push(oaFile.toUpperCase(), oaFile.replaceAll("\\", "/"));
    for (const file of files) await assert.rejects(create(sqlite(file)), /OA 自己的数据库/, file);
  });

  it("OA 数据目录里的文件、-wal 等附属文件都不能登记", async () => {
    const file = sqliteFile("data.db");
    const beside = path.join(path.dirname(oaFile), "beside.db");
    fs.copyFileSync(file, beside);
    try {
      await assert.rejects(create(sqlite(beside)), /数据目录/);
    } finally {
      fs.rmSync(beside);
    }
    process.env.OA_DATA_DIR = dir;
    try {
      await assert.rejects(create(sqlite(file)), /数据目录/);
    } finally {
      delete process.env.OA_DATA_DIR;
    }
    fs.copyFileSync(file, `${file}-wal`);
    await assert.rejects(create(sqlite(`${file}-wal`)), /数据库文件本身/);
    await create(sqlite(file));
  });

  it("保存之后才换成链接的，测试时同样拦截", async () => {
    const file = sqliteFile("later.db");
    const { id } = await create(sqlite(file));
    fs.rmSync(file);
    fs.linkSync(oaFile, file);
    const r = await testWorkflowDatabase(db, "manager", id);
    assert.ok(!r.ok && /OA 自己的数据库/.test(r.error), JSON.stringify(r));
  });
});

describe("供执行读取", () => {
  it("不存在或已停用时返回 null，重新启用后可以读取", async () => {
    assert.equal(await loadExternalDatabase(db, "none"), null);
    const { id } = await create();
    await setWorkflowDatabaseEnabled(db, "manager", id, false);
    assert.equal(await loadExternalDatabase(db, id), null);
    await setWorkflowDatabaseEnabled(db, "manager", id, true);
    assert.ok(await loadExternalDatabase(db, id));
  });

  it("字段与登记一致，密码已解密，访问方式、TLS 与内网设置原样传递", async () => {
    const { id } = await create();
    const server = { kind: "postgres", accessMode: "READ_ONLY", host: HOST, port: 5432, database: "reports", username: "oa_reader", password: SECRET, tls: true, allowPrivateNetwork: false };
    assert.deepEqual(await loadExternalDatabase(db, id), server);
    await update(id, { kind: "mysql", port: 3306, accessMode: "READ_WRITE", tlsMode: "DISABLE", allowPrivateNetwork: true, secret: "other-password" });
    assert.deepEqual(await loadExternalDatabase(db, id), { ...server, kind: "mysql", port: 3306, accessMode: "READ_WRITE", tls: false, allowPrivateNetwork: true, password: "other-password" });
    const file = sqliteFile("load.db");
    for (const accessMode of ["READ_ONLY", "READ_WRITE"] as const) {
      await update(id, { ...sqlite(file), accessMode });
      assert.deepEqual(await loadExternalDatabase(db, id), { kind: "sqlite", accessMode, file });
    }
  });

  it("密码解不开或配置损坏时报错，不带连接信息；认不出的访问方式按只读", async () => {
    const { id } = await create();
    await db.workflowDatabase.update({ where: { id }, data: { accessMode: "ADMIN" } });
    assert.equal((await loadExternalDatabase(db, id))?.accessMode, "READ_ONLY");
    for (const data of [{ secretEncrypted: "broken" }, { secretEncrypted: null }, { kind: "oracle" }]) {
      await db.workflowDatabase.update({ where: { id }, data });
      await assert.rejects(loadExternalDatabase(db, id), (e: Error) => /重新/.test(e.message) && ![SECRET, HOST, "oa_reader"].some((s) => e.message.includes(s)));
    }
  });

  it("登记的数据库可以直接交给 SQL 节点执行", async () => {
    const node = externalSqlNode(loadExternalDatabase);
    const { id } = await create(sqlite(sqliteFile("run.db")));
    const sql: SqlExternalNode = { id: "q", type: "sql", config: { source: "external", databaseId: id, statement: "SELECT count(*) AS n FROM t", params: [], maxRows: 10, timeoutMs: 5_000 } };
    const x = { client: db, node: sql, input: node.resolveInput(sql, { nodes: {} } as never), run: { id: "r", workflowId: "wf", workflowName: "w", versionId: null, mode: "LIVE" as const, triggerKind: "MANUAL" }, signal: new AbortController().signal };
    assert.deepEqual(await node.execute(x), { status: "done", output: { rows: [{ n: 0 }], rowCount: 1, truncated: false } });
    await db.workflowDatabase.update({ where: { id }, data: { kind: "oracle" } });
    await assert.rejects(node.execute(x), (e) => e instanceof NodeError && e.code === "node_failed");
    await setWorkflowDatabaseEnabled(db, "manager", id, false);
    await assert.rejects(node.execute(x), /不存在或已停用/);
  });
});

describe("引用", () => {
  it("流程在用时不能删除，可以停用；不再使用后可以删除", async () => {
    const { id } = await create();
    const other = await create({ name: "没人用" });
    const draftJson = JSON.stringify({ nodes: [{ id: "n", type: "sql", config: { databaseId: id } }] });
    await db.workflow.create({ data: { id: "wf", name: "周报", ownerId: "others", draftJson } });
    assert.deepEqual(await findReferences(db, "manager", "database", id), { workflows: [], hidden: 1, skills: [] });
    const views = await listWorkflowDatabases(db, "manager");
    assert.deepEqual(new Map(views.map((v) => [v.id, v.usedBy.workflows])), new Map([[id, 1], [other.id, 0]]));
    await assert.rejects(deleteWorkflowDatabase(db, "manager", id), /1 个流程.*不能删除.*停用/);
    assert.equal((await row(id)).enabled, true, "删除失败不会顺带停用");
    await setWorkflowDatabaseEnabled(db, "manager", id, false);
    await deleteWorkflowDatabase(db, "manager", other.id);
    await db.workflow.deleteMany();
    await deleteWorkflowDatabase(db, "manager", id);
    assert.equal(await db.workflowDatabase.count(), 0);
  });
});
