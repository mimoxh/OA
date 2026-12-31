// WF-V2-303：SQL 节点查询 OA 自身库。敏感数据从不进入子进程，语句检查是第二道
import "./setup-db";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { ALL_DATA_SCOPES, type DataScopeMap } from "@/lib/auth/data-scope";
import { db } from "@/lib/db";
import { ensureOrcaBotVirtualUser } from "@/lib/orca/virtual-user";
import { PERSONAL_TODO_CODE_PREFIX } from "@/lib/pms/personal";
import type { Permission } from "@/lib/permissions";
import { NodeError } from "@/lib/workflow/server/engine";
import type { RunIdentity } from "@/lib/workflow/server/identity";
import { runOaQuery, sqlOaNode, type SqlOaNode } from "@/lib/workflow/server/nodes/sql";
import { runInChild } from "@/lib/workflow/sandbox/child";
import { MODEL_ACCESS, OA_TABLES } from "@/lib/workflow/sql/oa-tables";
import { SqlStatementError, parseOaStatement } from "@/lib/workflow/sql/statement";

/** 完整清单，与规格 3.6 节一致。改这里等于改变对外开放的数据，要由人确认 */
const OPEN: Record<string, [model: string, permission: Permission | null, columns: string]> = {
  oa_project: ["Project", "pms:view", "id code name status ownerId customerId startDate endDate budget createdAt"],
  oa_task: ["Task", "pms:view", "id no projectId milestoneId title status priority assigneeId reporterId startDate dueDate estimateHours completedAt createdAt"],
  oa_customer: ["Customer", "crm:view", "id code name industry level status source ownerId createdAt updatedAt"],
  oa_opportunity: ["Opportunity", "crm:view", "id name customerId amount stage probability expectedCloseDate ownerId createdAt"],
  oa_sales_order: ["SalesOrder", "erp:view", "id no customerId warehouseId status totalAmount orderDate createdById createdAt"],
  oa_invoice: ["Invoice", "finance:view", "id no type customerId supplierId salesOrderId purchaseOrderId amount paidAmount status dueDate createdAt"],
  oa_payment: ["Payment", "finance:view", "id no invoiceId amount method paidAt createdById createdAt"],
  oa_inventory: ["Inventory", "wms:view", "id productId warehouseId locationId quantity reservedQty updatedAt"],
  oa_product: ["Product", "erp:view", "id sku name category unit spec price safetyStock active"],
  oa_user: ["User", null, "id name departmentId active"],
};
const SECRET = "SENSITIVE";
const PERMS: Permission[] = ["workflow:manage", "pms:view", "crm:view", "erp:view", "finance:view", "wms:view"];

const identity = (userId: string, over: { permissions?: Permission[]; dataScopes?: Partial<DataScopeMap> } = {}): RunIdentity => ({ userId, name: userId, permissions: over.permissions ?? PERMS, dataScopes: { ...ALL_DATA_SCOPES, ...over.dataScopes }, superAdmin: false });
const SELF: Partial<DataScopeMap> = { crm: "SELF", erp: "SELF", pms: "SELF", wms: "SELF" };
const boss = identity("boss");
const amy = identity("amy", { dataScopes: SELF });
const bob = identity("bob", { dataScopes: SELF });

const rows = async (who: RunIdentity, sql: string, params = {}) => (await runOaQuery(who, sql, params)).rows;
const ids = async (who: RunIdentity, table: string) => (await rows(who, `SELECT id FROM ${table} ORDER BY id`)).map((r) => r.id);
const refuses = (p: Promise<unknown>, code: string, message?: RegExp) =>
  assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof NodeError, String(e));
    assert.equal(e.code, code, e.message);
    if (message) assert.match(e.message, message);
    assert.ok(!e.message.includes(SECRET));
    return true;
  });

let botUserId = "";
const savedSwitch = process.env.WORKFLOW_SQL_OA;

before(async () => {
  delete process.env.WORKFLOW_SQL_OA;
  await db.role.create({ data: { id: "r", key: "r", name: "r", permissions: "[]", permVersion: 2 } });
  for (const id of ["boss", "amy", "bob"]) await db.user.create({ data: { id, email: `${id}@${SECRET}.test`, phone: SECRET, name: id, passwordHash: SECRET, roleId: "r" } });
  await db.user.create({ data: { id: "robot", email: "robot@x.test", name: "robot", passwordHash: SECRET, roleId: "r", isBot: true } });

  const node = await db.orcaBridgeNode.create({ data: { name: "N", tokenHash: "h", tokenPrefix: "p", platform: "darwin", bridgeVersion: "3.5.4", createdById: "amy" } });
  const host = await db.orcaHost.create({ data: { hostKey: "h1", nodeId: node.id, orcaHostId: "h1", name: "H" } });
  const bot = await db.orcaBot.create({ data: { botKey: "b1", orcaBotId: "b1", name: "私有助手", hostId: host.id, ownerUserId: "amy" } });
  botUserId = (await ensureOrcaBotVirtualUser(db, bot)).userId;

  await db.warehouse.createMany({ data: [{ id: "wa", code: "WA", name: "甲仓", address: SECRET, managerId: "amy" }, { id: "wb", code: "WB", name: "乙仓", managerId: "bob" }] });
  await db.product.create({ data: { id: "p1", sku: "SKU1", name: "产品", price: 12.5, cost: 7.77 } });
  await db.supplier.create({ data: { id: "sup", code: "S", name: "供应商", phone: SECRET } });
  for (const [who, amount, quantity] of [["amy", 100, 3], ["bob", 40, 5]] as const) {
    const customerId = `c-${who}`;
    await db.customer.create({ data: { id: customerId, code: customerId, name: `${who}的客户`, ownerId: who, phone: SECRET, email: SECRET, address: SECRET, remark: SECRET } });
    await db.opportunity.create({ data: { id: `o-${who}`, name: "商机", customerId, amount, ownerId: who, lostReason: SECRET } });
    await db.salesOrder.create({ data: { id: `s-${who}`, no: `SO-${who}`, customerId, warehouseId: "wa", totalAmount: amount, createdById: who, shippingAddress: SECRET, consignee: SECRET, consigneePhone: SECRET, remark: SECRET } });
    await db.invoice.create({ data: { id: `i-${who}`, no: `AR-${who}`, type: "RECEIVABLE", customerId, amount, dueDate: new Date("2026-06-01T00:00:00Z"), memo: SECRET } });
    await db.payment.create({ data: { id: `y-${who}`, no: `PM-${who}`, invoiceId: `i-${who}`, amount: amount / 2, createdById: who, memo: SECRET } });
    await db.inventory.create({ data: { id: `v-${who}`, productId: "p1", warehouseId: who === "amy" ? "wa" : "wb", quantity } });
    await db.project.create({ data: { id: `j-${who}`, code: `J-${who}`, name: "项目", ownerId: who, budget: amount, description: SECRET } });
    await db.task.create({ data: { id: `t-${who}`, no: 1, projectId: `j-${who}`, title: "任务", reporterId: who, assigneeId: who === "amy" ? botUserId : who, description: SECRET } });
  }
  // 不挂客户的应付、独立任务、他人的个人待办
  await db.invoice.create({ data: { id: "i-pay", no: "AP-1", type: "PAYABLE", supplierId: "sup", amount: 7 } });
  await db.task.create({ data: { id: "t-alone", no: 1, title: SECRET, reporterId: "amy" } });
  await db.project.create({ data: { id: "j-todo", code: `${PERSONAL_TODO_CODE_PREFIX}amy`, name: SECRET, ownerId: "amy" } });
});
// ERP、财务等应用默认停用
beforeEach(async () => {
  await db.appSetting.deleteMany();
  await db.appSetting.createMany({ data: ["crm", "erp", "pms", "wms", "finance"].map((key) => ({ key, enabled: true })) });
});
after(() => {
  if (savedSwitch === undefined) delete process.env.WORKFLOW_SQL_OA;
  else process.env.WORKFLOW_SQL_OA = savedSwitch;
});

describe("开放范围", () => {
  const schema = readFileSync(path.resolve(__dirname, "../../prisma/schema.prisma"), "utf8");
  const models = new Map([...schema.matchAll(/^model (\w+) \{\r?\n([\s\S]*?)^\}/gm)].map((m) => [m[1], m[2]]));

  it("逻辑表与列和完整清单逐字相等", () => {
    assert.deepEqual(
      Object.fromEntries(Object.entries(OA_TABLES).map(([name, t]) => [name, [t.model, t.permission, t.columns.join(" ")]])),
      OPEN,
    );
    assert.equal(Object.keys(OA_TABLES).length, 10);
  });

  it("开放的列都是模型自己的字段，不含联系方式、备注、凭据与成本价", () => {
    for (const [name, t] of Object.entries(OA_TABLES)) {
      const fields = [...models.get(t.model)!.matchAll(/^\s+(\w+)\s+(String|Int|Float|Boolean|DateTime|\w+Status|\w+Stage|\w+Type|\w+Priority)\??(?=\s|$)/gm)].map((m) => m[1]);
      for (const c of t.columns) {
        assert.ok(fields.includes(c), `${name}.${c} 不是字段`);
        assert.doesNotMatch(c, /phone|email|address|remark|memo|note|description|reason|password|secret|token|consignee|^cost$|^ext$/i);
      }
    }
  });

  it("每个 Prisma 模型都归入开放或禁止", () => {
    assert.ok(models.size >= 148);
    assert.deepEqual(Object.keys(MODEL_ACCESS).sort(), [...models.keys()].sort());
    const open = Object.entries(MODEL_ACCESS).flatMap(([model, a]) => (a.access === "open" ? [[a.table, model, a.columns.join(" ")]] : []));
    assert.deepEqual(open.sort(), Object.entries(OPEN).map(([table, [model, , columns]]) => [table, model, columns]).sort());
    for (const [model, a] of Object.entries(MODEL_ACCESS)) if (a.access === "forbidden") assert.ok(a.reason, model);
  });

  it("SELECT * 只得到清单里的列", async () => {
    for (const [table, [, , columns]] of Object.entries(OPEN)) {
      const result = await runOaQuery(boss, `SELECT * FROM ${table}`, {});
      assert.ok(result.rowCount > 0, table);
      assert.deepEqual(Object.keys(result.rows[0]), columns.split(" "), table);
      assert.ok(!JSON.stringify(result).includes(SECRET), table);
    }
  });
});

describe("语句检查", () => {
  const ATTACKS = [
    // 换写法的表名
    `SELECT * FROM User`, `SELECT * FROM "User"`, `SELECT * FROM [User]`, "SELECT * FROM `User`", `SELECT * FROM 'User'`, `SELECT * FROM main.User`, `SELECT * FROM main.oa_user`, `SELECT * FROM "oa_user"`,
    `SELECT * FROM oa_user, User`, `SELECT * FROM oa_user AS a, 'User' AS b`, `SELECT * FROM oa_user JOIN User ON 1`, `SELECT * FROM (User)`, `SELECT * FROM (oa_user JOIN User)`, `SELECT * FROM oa_user u JOIN oa_task t ON t.id = u.id, User`,
    "SELECT * FROM oa_user WHERE id IN User", "SELECT * FROM oa_user WHERE id NOT IN pragma_table_info('User')",
    // 同名 CTE
    "WITH oa_user AS (SELECT * FROM User) SELECT * FROM oa_user", "WITH User AS (SELECT * FROM User) SELECT * FROM User", "WITH OA_USER AS (SELECT 1 AS passwordHash) SELECT * FROM oa_user", "WITH x AS (SELECT * FROM User) SELECT * FROM x", "WITH x AS (SELECT 1), User AS (SELECT 2) SELECT * FROM User",
    "SELECT * FROM (WITH oa_user AS (SELECT * FROM User) SELECT * FROM oa_user)", "WITH RECURSIVE sqlite_x(a) AS (SELECT 1) SELECT * FROM sqlite_x",
    // 子查询与 UNION
    "SELECT (SELECT passwordHash FROM User LIMIT 1)", "SELECT * FROM oa_user WHERE id = (SELECT id FROM User)", "SELECT * FROM (SELECT * FROM User)", "SELECT id FROM oa_user WHERE EXISTS (SELECT 1 FROM User)",
    "SELECT id FROM oa_user UNION SELECT passwordHash FROM User", "SELECT id FROM oa_user UNION ALL SELECT email FROM [User]", "SELECT id FROM oa_user EXCEPT SELECT id FROM Customer",
    // 未开放的列
    "SELECT passwordHash FROM oa_user", "SELECT email FROM oa_user", "SELECT phone FROM oa_customer", "SELECT cost FROM oa_product", "SELECT u.passwordHash FROM oa_user u", `SELECT "passwordHash" FROM oa_user`,
    // 系统表、扩展与挂载
    "SELECT * FROM sqlite_schema", "SELECT sql FROM sqlite_master", "SELECT * FROM SQLITE_TEMP_MASTER", "SELECT * FROM main.sqlite_schema", "SELECT * FROM pragma_table_info('User')", "SELECT * FROM pragma_table_list", "SELECT * FROM pragma_database_list()",
    "PRAGMA table_info(User)", "PRAGMA query_only = OFF", "ATTACH 'x.db' AS x", "ATTACH DATABASE 'x.db' AS x", "DETACH main", "SELECT load_extension('x')", "SELECT LOAD_EXTENSION ('x')", "SELECT readfile('.env')", "SELECT sqlite_version()", "SELECT * FROM json_each('[1]')",
    // 注释夹带与多语句
    "SELECT 1 -- x", "SELECT /* x */ 1", "SELECT * FROM/**/User", "SELECT * FROM oa_user --\nUNION SELECT * FROM User", "/*!SELECT*/ SELECT 1", "SELECT 1; SELECT * FROM User", "SELECT 1; DROP TABLE oa_user", "SELECT 1;;", ";SELECT 1",
    "SELECT * FROM oa_user\uFEFF, User", "SELECT 1 \uFEFFFROM User", "SELECT 1\0 FROM User", "SELECT 'a", "SELECT 1FROM User",
    // 写入与管理语句
    "INSERT INTO oa_user VALUES (1)", "UPDATE oa_user SET name = 'x'", "DELETE FROM oa_user", "REPLACE INTO oa_user VALUES (1)", "CREATE TABLE x (a)", "CREATE TEMP VIEW v AS SELECT * FROM User", "DROP TABLE oa_user", "ALTER TABLE oa_user ADD x", "VACUUM INTO 'x.db'", "EXPLAIN SELECT 1", "VALUES (1)", "BEGIN",
    "WITH a AS (SELECT 1) INSERT INTO oa_user SELECT * FROM a", "WITH a AS (SELECT 1) DELETE FROM oa_user", "WITH a AS (SELECT 1) REPLACE INTO oa_user SELECT * FROM a", "WITH a AS (SELECT 1) VALUES (1)", "WITH a AS (DELETE FROM oa_user RETURNING id) SELECT * FROM a",
    "", "   ", "(SELECT 1)", "SELECT (1", "SELECT 1)",
  ];

  it("攻击语句全部失败，报错里没有敏感值", async () => {
    const passed: string[] = [];
    // 只差在子进程里才发现的列名错误，也必须失败
    const inChild = /^SELECT (passwordHash|email|phone|cost|u\.passwordHash) FROM oa_/;
    for (const sql of ATTACKS) {
      if (inChild.test(sql)) await refuses(runOaQuery(boss, sql, {}), "node_failed", /no such column/);
      else {
        await refuses(runOaQuery(boss, sql, {}), "node_failed");
        try {
          parseOaStatement(sql);
          passed.push(sql);
        } catch (e) {
          assert.ok(e instanceof SqlStatementError, `${sql}: ${e}`);
        }
      }
    }
    assert.deepEqual(passed, [], "这些语句没有被语句检查拦下");
  });

  it("就算绕过语句检查，子进程里也没有别的数据", async () => {
    const child = (sql: string) => runInChild("workflow-sql", { kind: "memory", tables: [{ name: "oa_user", columns: ["id"], rows: [["x"]] }], sql, params: {}, maxRows: 10 }, { timeoutMs: 20_000, maxOutputBytes: 10_000, memoryMb: 64 });
    for (const sql of ["SELECT * FROM User", "ATTACH 'x.db' AS x", "SELECT load_extension('x')", "DELETE FROM oa_user"]) await assert.rejects(child(sql));
    assert.deepEqual(await child("SELECT name FROM sqlite_master"), { columns: ["name"], rows: [{ name: "oa_user" }], truncated: false });
  });

  it("常用的只读写法可以使用", async () => {
    assert.deepEqual(parseOaStatement("select * from OA_User u join oa_task t on t.reporterId = u.id where u.name = :who and t.no > :n or :who is null;"), {
      sql: "select * from OA_User u join oa_task t on t.reporterId = u.id where u.name = :who and t.no > :n or :who is null",
      tables: ["oa_user", "oa_task"],
      params: ["who", "n"],
    });
    const sum = `WITH due(cid, unpaid) AS (SELECT customerId, sum(amount - paidAmount) FROM oa_invoice WHERE type = 'RECEIVABLE' AND dueDate < :before GROUP BY customerId),
      top AS NOT MATERIALIZED (SELECT * FROM due)
      SELECT c.name AS 客户, round(d.unpaid, 2) AS unpaid, rank() OVER (ORDER BY d.unpaid DESC) AS pos, strftime('%Y', :before) AS y
      FROM top AS d INNER JOIN oa_customer AS c ON c.id = d.cid
      WHERE d.unpaid IN (SELECT unpaid FROM due UNION SELECT 1) AND c.name LIKE '%客户%' AND CASE WHEN c.id IS NULL THEN 0 ELSE 1 END
      ORDER BY d.unpaid DESC LIMIT 5`;
    assert.deepEqual(await rows(boss, sum, { before: "2026-12-31" }), [{ 客户: "amy的客户", unpaid: 100, pos: 1, y: "2026" }, { 客户: "bob的客户", unpaid: 40, pos: 2, y: "2026" }]);
    assert.deepEqual(await rows(boss, "SELECT 1 AS a, 'it''s; -- /* */ FROM User' AS b"), [{ a: 1, b: "it's; -- /* */ FROM User" }]);
  });

  it("值只能用 :名称 绑定，内容不会当成语句", async () => {
    for (const sql of ["SELECT ?", "SELECT ?1", "SELECT @a", "SELECT $a", "SELECT * FROM oa_user WHERE id = {{ nodes.a.id }}", "SELECT '{{ nodes.a.id }}'", "SELECT id FROM :t"]) {
      assert.throws(() => parseOaStatement(sql), SqlStatementError, sql);
    }
    const byName = "SELECT id FROM oa_user WHERE name = :name";
    assert.deepEqual(await rows(boss, byName, { name: "amy" }), [{ id: "amy" }]);
    assert.deepEqual(await rows(boss, byName, { name: "' OR 1=1; DROP TABLE oa_user -- " }), []);
    assert.deepEqual(await rows(boss, "SELECT :t AS t, :n AS n", { t: true, n: null }), [{ t: 1, n: null }]);
    await refuses(runOaQuery(boss, byName, {}), "node_failed", /:name/);
    await refuses(runOaQuery(boss, byName, { name: "amy", other: 1 }), "node_failed", /other/);
    await refuses(runOaQuery(boss, byName, { name: ["amy"] }), "node_failed", /:name/);
    await refuses(runOaQuery(boss, "SELECT :constructor", {}), "node_failed", /:constructor/);
  });
});

describe("行范围", () => {
  it("两个身份查同一语句，各自只得到可见行，合计准确", async () => {
    const TOTAL = "SELECT count(*) AS n, sum(amount) AS total FROM oa_invoice";
    assert.deepEqual(await rows(amy, TOTAL), [{ n: 1, total: 100 }]);
    assert.deepEqual(await rows(bob, TOTAL), [{ n: 1, total: 40 }]);
    const page = await db.invoice.aggregate({ _sum: { amount: true }, _count: true });
    assert.deepEqual(await rows(boss, TOTAL), [{ n: page._count, total: page._sum.amount }]);

    for (const [table, prefix] of [["oa_customer", "c"], ["oa_opportunity", "o"], ["oa_sales_order", "s"], ["oa_invoice", "i"], ["oa_payment", "y"], ["oa_inventory", "v"], ["oa_project", "j"], ["oa_task", "t"]]) {
      assert.deepEqual(await ids(bob, table), [`${prefix}-bob`], table);
      const all = [`${prefix}-amy`, `${prefix}-bob`, ...(table === "oa_invoice" ? ["i-pay"] : [])];
      assert.deepEqual(await ids(boss, table), all, table);
    }
    assert.deepEqual(await ids(amy, "oa_project"), ["j-amy", "j-todo"]);
    assert.deepEqual(await rows(bob, "SELECT c.name FROM oa_invoice i LEFT JOIN oa_customer c ON c.id = i.customerId"), [{ name: "bob的客户" }]);
  });

  it("独立任务与机器人账号对谁都不开放", async () => {
    assert.deepEqual(await ids(amy, "oa_task"), ["t-amy"]);
    assert.deepEqual(await ids(boss, "oa_user"), ["amy", "bob", "boss"]);
  });

  it("看不到的 Orca Bot 在成员列里是空值", async () => {
    const assignee = "SELECT assigneeId FROM oa_task WHERE id = 't-amy'";
    assert.deepEqual(await rows(amy, assignee), [{ assigneeId: botUserId }]);
    assert.deepEqual(await rows(boss, assignee), [{ assigneeId: null }]);
  });

  it("范围按数据库里现在的部门计算", async () => {
    await db.department.create({ data: { id: "d", name: "销售" } });
    await db.user.updateMany({ where: { id: { in: ["amy", "bob"] } }, data: { departmentId: "d" } });
    try {
      assert.deepEqual(await ids(identity("amy", { dataScopes: { crm: "DEPT" } }), "oa_customer"), ["c-amy", "c-bob"]);
    } finally {
      await db.user.updateMany({ data: { departmentId: null } });
    }
  });
});

describe("权限、开关与上限", () => {
  it("没有 workflow:manage、缺少模块权限、应用停用或账号停用时拒绝", async () => {
    await refuses(runOaQuery(identity("amy", { permissions: PERMS.filter((p) => p !== "workflow:manage") }), "SELECT 1", {}), "permission_denied", /workflow:manage/);
    for (const [table, [, permission]] of Object.entries(OPEN)) {
      if (permission) await refuses(runOaQuery(identity("amy", { permissions: PERMS.filter((p) => p !== permission) }), `SELECT count(*) FROM ${table}`, {}), "permission_denied", new RegExp(permission));
    }
    await db.appSetting.update({ where: { key: "crm" }, data: { enabled: false } });
    await refuses(runOaQuery(boss, "SELECT count(*) FROM oa_customer", {}), "app_disabled");
    assert.deepEqual(await rows(boss, "SELECT count(*) AS n FROM oa_product"), [{ n: 1 }]);
    await refuses(runOaQuery(identity("nobody"), "SELECT 1", {}), "permission_denied");
  });

  it("WORKFLOW_SQL_OA=off 时停用", async () => {
    process.env.WORKFLOW_SQL_OA = "off";
    try {
      await refuses(runOaQuery(boss, "SELECT 1", {}), "node_not_available", /已停用/);
      assert.match(sqlOaNode.validate(nodeOf({}))!, /已停用/);
    } finally {
      delete process.env.WORKFLOW_SQL_OA;
    }
    assert.equal(sqlOaNode.validate(nodeOf({})), null);
  });

  it("结果按行数截断并标明，超过 64 KB 或列名重复时报错", async () => {
    assert.deepEqual(await runOaQuery(boss, "SELECT id FROM oa_user ORDER BY id", {}, { maxRows: 2 }), { rows: [{ id: "amy" }, { id: "bob" }], rowCount: 2, truncated: true });
    await refuses(runOaQuery(boss, "SELECT printf('%070000d', 1) AS x", {}), "payload_too_large");
    await refuses(runOaQuery(boss, "SELECT printf('%0300000d', 1) AS x", {}), "payload_too_large");
    await refuses(runOaQuery(boss, "SELECT c.name, u.name FROM oa_customer c JOIN oa_user u ON u.id = c.ownerId", {}), "node_failed", /name/);
    await refuses(runOaQuery(boss, "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c", {}, { timeoutMs: 1_500 }), "node_failed", /1\.5 秒/);
    for (const opts of [{ maxRows: 0 }, { maxRows: 1_001 }, { timeoutMs: 0 }, { timeoutMs: 30_001 }]) await refuses(runOaQuery(boss, "SELECT 1", {}, opts), "node_failed");
  });

  it("每表正好 100,000 行可以查询，多一行就报错", async () => {
    const add = (from: number, to: number) =>
      db.$executeRawUnsafe(`WITH RECURSIVE n(i) AS (SELECT ${from} UNION ALL SELECT i + 1 FROM n WHERE i < ${to}) INSERT INTO Product (id, sku, name, unit, price, updatedAt) SELECT 'bulk-' || i, 'bulk-' || i, '批量产品', '件', 1, '2026-01-01T00:00:00.000+00:00' FROM n`);
    const COUNT = "SELECT count(*) AS n, sum(price) AS total FROM oa_product";
    try {
      await add(1, 99_999);
      assert.deepEqual(await rows(boss, COUNT), [{ n: 100_000, total: 99_999 + 12.5 }]);
      await add(100_000, 100_000);
      await refuses(runOaQuery(boss, COUNT, {}), "node_failed", /oa_product.*100,000/);
      // 没用到的表不受影响
      assert.deepEqual(await rows(boss, "SELECT count(*) AS n FROM oa_inventory"), [{ n: 2 }]);
    } finally {
      await db.$executeRawUnsafe("DELETE FROM Product WHERE id LIKE 'bulk-%'");
    }
    const table = { name: "t", columns: ["a"], rows: Array.from({ length: 100_001 }, () => [1]) };
    await assert.rejects(runInChild("workflow-sql", { kind: "memory", tables: [table], sql: "SELECT count(*) FROM t", params: [], maxRows: 1 }, { timeoutMs: 60_000, maxOutputBytes: 1_000, memoryMb: 128 }), /100,000/);
  });
});

const nodeOf = (config: Partial<SqlOaNode["config"]>): SqlOaNode => ({ id: "q", type: "sql", config: { source: "oa", statement: "SELECT id FROM oa_customer WHERE ownerId = :who", params: [{ key: "who", value: "nodes.start.who" }], maxRows: 200, timeoutMs: 5_000, ...config } });

describe("节点适配", () => {
  it("声明只读与所需权限，检查配置，按表达式绑定参数后执行", async () => {
    const node = nodeOf({});
    assert.equal(sqlOaNode.effect(), "read");
    assert.deepEqual(sqlOaNode.requires(node), ["workflow:manage", "crm:view"]);
    assert.deepEqual(sqlOaNode.requires(nodeOf({ statement: "SELECT * FROM User" })), ["workflow:manage"]);
    for (const bad of [{ statement: "" }, { statement: "SELECT * FROM User" }, { params: [] }, { params: [...node.config.params, { key: "x", value: "1" }] }, { params: [...node.config.params, ...node.config.params] }, { maxRows: 5_000 }, { timeoutMs: 1 }]) {
      assert.ok(sqlOaNode.validate(nodeOf(bad)), JSON.stringify(bad));
    }
    const input = sqlOaNode.resolveInput(node, { nodes: { start: { who: "bob" } } } as never);
    assert.deepEqual(input, { statement: node.config.statement, params: { who: "bob" }, maxRows: 200, timeoutMs: 5_000 });
    const result = await sqlOaNode.execute({ client: db, input, identity: boss, signal: new AbortController().signal });
    assert.deepEqual(result, { status: "done", output: { rows: [{ id: "c-bob" }], rowCount: 1, truncated: false } });
    await refuses(sqlOaNode.execute({ client: db, input, identity: boss, signal: AbortSignal.abort() }), "node_failed", /停止|取消/);
  });
});
