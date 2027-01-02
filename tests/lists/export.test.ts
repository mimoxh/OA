import "./setup-db";
import { loadCurrentUser, setSessionUser } from "../oa-5tasks/render";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { GET } from "@/app/api/lists/[listId]/export/route";
import { parseCsv, serializeCsv } from "@/lib/base/core/csv";
import { db } from "@/lib/db";
import { EXPORT_MAX_ROWS, exportList } from "@/lib/lists/export";
import { listById } from "@/lib/lists/registry";
import { ALL_PERMISSIONS, expandRolePermissions } from "@/lib/permissions";
import { ROLE_TEMPLATES } from "@/lib/setup/defaults";
import { COST, ids, seed } from "./fixture";

before(seed);
after(() => db.$disconnect());

const get = (key: string | null, listId: string, query = "") => {
  setSessionUser(key && ids[key]);
  return GET(new NextRequest(`http://oa.test/api/lists/${listId}/export?${query}`), { params: Promise.resolve({ listId }) });
};
const csv = async (key: string, listId: string, query = "") => {
  const res = await get(key, listId, query);
  assert.equal(res.status, 200);
  const bytes = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf], "UTF-8 BOM");
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
};
const table = async (...args: Parameters<typeof csv>) => parseCsv(await csv(...args));

describe("CSV 内容", () => {
  it("六种危险开头的文本都加单引号；数字原样写，负数不加", () => {
    const text = serializeCsv(["=表头", "数"], [["=1+1", -2], ["+1", 1234.5], ["-a", null], ["@a", 0], ["\ta", -0.5], ["\ra", 3]]);
    assert.equal(text, '\uFEFF\'=表头,数\r\n\'=1+1,-2\r\n\'+1,1234.5\r\n\'-a,\r\n\'@a,0\r\n\'\ta,-0.5\r\n"\'\ra",3');
  });

  it("按传入的列与顺序导出，主列总在；逗号、引号、换行能还原", async () => {
    const rows = await table("rep", "crm.customers", "cols=phone,name,remark,address");
    assert.deepEqual(rows, [["电话", "客户名称", "备注", "地址"], ["'+86 13900000002", "星辰网络", '\'=HYPERLINK("x","点我")', "上海, 徐汇\n1 号"]]);
    assert.deepEqual((await table("rep", "crm.customers", "cols=phone"))[0], ["客户名称", "电话"]);
  });

  it("不传列时用本人保存的列；不认识的列忽略", async () => {
    assert.equal((await table("boss", "crm.customers"))[0].length, 9);
    assert.deepEqual((await table("boss", "crm.customers", "cols=name,nope"))[0], ["客户名称"]);
  });

  it("只导出当前筛选与数据范围内的记录", async () => {
    const names = async (key: string, q = "") => (await table(key, "crm.customers", `cols=name${q}`)).slice(1).flat();
    assert.deepEqual(await names("boss"), ["'@远航教育", "星辰网络"]);
    assert.deepEqual(await names("boss", "&status=LEAD"), ["'@远航教育"]);
    assert.deepEqual(await names("boss", `&q=${encodeURIComponent("星辰")}`), ["星辰网络"]);
    assert.deepEqual(await names("rep"), ["星辰网络"]);
    assert.deepEqual((await table("rep", "erp.sales", "cols=no,amount,date,kinds")).slice(1), [["SO1", "1234.5", "2027-01-02", "1"]]);
  });

  it("发票跟随应收 / 应付页签；作废发票的未结为空", async () => {
    const ar = await table("boss", "finance.invoices", "cols=no,party,paid,open,status");
    assert.deepEqual(ar[0], ["发票号", "客户", "已收", "未结", "状态"]);
    assert.deepEqual(ar.slice(1).sort(), [["AR1", "星辰网络", "30", "70", "部分结清"], ["AR2", "星辰网络", "0", "", "已作废"]]);
    assert.deepEqual((await table("boss", "finance.invoices", "type=PAYABLE&cols=no,party")), [["发票号", "供应商"], ["AP1", "华东五金"]]);
    assert.deepEqual((await table("boss", "finance.invoices", "status=overdue&cols=no")).slice(1), [["AR1"]]);
  });

  it("库存：负的可用数量是数字；低库存筛选生效", async () => {
    assert.match(await csv("keeper", "wms.inventory", "cols=sku,avail&low=1"), /\r\nNB-1,-2$/);
  });

  it("没有「查看成本价」：手工要求成本列也拿不到列名和数值", async () => {
    const text = await csv("keeper", "wms.inventory", "cols=sku,cost,value");
    assert.equal(text, "\uFEFFSKU\r\nKB-1\r\nNB-1");
    assert.ok((await csv("boss", "wms.inventory", "cols=sku,cost,value")).includes(`NB-1,${COST},${COST * 3}`));
  });
});

describe("谁能导出", () => {
  it("未登录 401，缺查看或导出权限 403，没有这张表 404，应用停用 403", async () => {
    assert.equal((await get(null, "crm.customers")).status, 401);
    assert.equal((await get("outsider", "crm.customers")).status, 403);
    assert.equal((await get("reader", "crm.customers")).status, 403);
    assert.equal((await get("keeper", "crm.customers")).status, 403);
    assert.equal((await get("boss", "crm.nope")).status, 404);
    await db.appSetting.update({ where: { key: "crm" }, data: { enabled: false } });
    try {
      assert.equal((await get("boss", "crm.customers")).status, 403);
    } finally {
      await db.appSetting.update({ where: { key: "crm" }, data: { enabled: true } });
    }
  });

  it("出厂岗位：总经理四项，财务只有财务，仓库只有仓储，销售等其他岗位没有", () => {
    const granted = Object.fromEntries(ROLE_TEMPLATES.map((r) => [r.key, r.permissions.filter((p) => p.endsWith(":export"))]));
    assert.deepEqual(ALL_PERMISSIONS.filter((p) => p.endsWith(":export")), ["crm:export", "erp:export", "finance:export", "wms:export"]);
    assert.deepEqual(granted.manager.sort(), ["crm:export", "erp:export", "finance:export", "wms:export"]);
    assert.deepEqual(granted.finance, ["finance:export"]);
    assert.deepEqual(granted.warehouse, ["wms:export"]);
    for (const [key, list] of Object.entries(granted)) if (!["manager", "finance", "warehouse"].includes(key)) assert.deepEqual(list, [], key);
  });

  it("旧版 <模块>:edit 升级后自动带上导出；旧版 :view 与已有的新版角色不带", () => {
    for (const m of ["crm", "erp", "finance", "wms"]) {
      const key = `${m}:export` as never;
      assert.ok(expandRolePermissions([`${m}:edit`], 1).includes(key), m);
      assert.ok(!expandRolePermissions([`${m}:view`], 1).includes(key), m);
      assert.ok(!expandRolePermissions([`${m}:view`], 2).includes(key), m);
      // 只勾导出也隐含查看
      assert.ok(expandRolePermissions([key], 2).includes(`${m}:view` as never), m);
    }
  });
});

describe("上限与审计", () => {
  it("超过上限返回 422，不给截断的文件；预检不写审计", async () => {
    const def = listById("crm.customers")!;
    const user = (await loadCurrentUser(ids.boss))!;
    const logs = () => db.auditLog.count({ where: { entityType: "list" } });
    const start = await logs();
    await assert.rejects(exportList(db, user, def, new URLSearchParams(), { maxRows: 1 }), /超过 1 条，请缩小筛选范围/);
    assert.equal(EXPORT_MAX_ROWS, 20_000);
    const check = await get("boss", "crm.customers", "check=1");
    assert.equal(check.status, 204);
    assert.equal(await logs(), start);
  });

  it("每次成功导出记一条：行数、列、筛选，不含数据", async () => {
    await db.auditLog.deleteMany({ where: { entityType: "list" } });
    await csv("boss", "crm.customers", "cols=name,phone&status=CUSTOMER");
    const [log, ...rest] = await db.auditLog.findMany({ where: { entityType: "list" } });
    assert.equal(rest.length, 0);
    assert.deepEqual([log.entityId, log.action, log.userId], ["crm.customers", "export_csv", ids.boss]);
    assert.match(log.detail!, /客户 1 行/);
    assert.match(log.detail!, /客户名称、电话/);
    assert.match(log.detail!, /status=CUSTOMER/);
    assert.ok(!log.detail!.includes("星辰"));
  });

  it("响应头：附件、UTF-8 文件名、不缓存", async () => {
    const res = await get("boss", "crm.customers");
    assert.equal(res.headers.get("content-type"), "text/csv; charset=utf-8");
    assert.match(res.headers.get("content-disposition")!, /^attachment; filename\*=UTF-8''%E5%AE%A2%E6%88%B7-\d{8}\.csv$/);
    assert.equal(res.headers.get("cache-control"), "no-store");
  });
});
