// W7 收口：
// 1. 全站搜索闭环——独立任务（TSK-*）与项目任务按任务可见范围命中、展示编号、getTaskHref 跳转；多版本交付物（第一版 → 第三版）
//    按行级 ACL 只出最新一版（历史独有词命中历史版本）、深链 ?deliverable=<版本 id>，对无关成员与超级管理员零泄露；
//    交付物在 /api/docs/search、全站搜索「文档」分组与云文档目录树里完全不可见。真实路由处理函数，只替换登录态。
// 2. pms.task 2 万行服务端分页基准：筛选 + 排序 + 分页（状态 / 优先级按选项顺序分桶下推，不走 5000 行内存扫描），
//    总数精确、顺序与引擎规则逐行一致，并记录毫秒耗时。
import "./setup-db";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { after, before, describe, it } from "node:test";

process.env.ATTACHMENT_DIR = mkdtempSync(path.join(tmpdir(), "oa-base-w7-"));

import { NextRequest } from "next/server";
import type { Prisma } from "@/generated/prisma/client";
import { getEnabledAppKeys } from "@/lib/apps-store";
import { ALL_DATA_SCOPES, DEFAULT_DATA_SCOPES, type DataScopeMap } from "@/lib/auth/data-scope";
import type { CurrentUser } from "@/lib/auth/dal";
import type { RowDTO, RowPage, ViewQuery } from "@/lib/base/core/types";
import { submitDeliverableVersion } from "@/lib/base/server/deliverables";
import { queryRows } from "@/lib/base/server/service";
import { resolveRowSource, type BaseContext, type BaseUser } from "@/lib/base/server/source";
import type { EntityRowSource } from "@/lib/base/server/sources/entity";
import { db } from "@/lib/db";
import { getDocsNav } from "@/lib/docs/queries";
import * as pms from "@/lib/pms/service";
import { taskVisibleWhere } from "@/lib/pms/task-access";
import type { SearchHit } from "@/components/shell/command-palette";

const ids: Record<string, string> = {};
const PERMS: Record<string, string[]> = {
  alice: ["pms:view", "pms:write", "docs:view", "docs:edit", "ai:use"],
  bob: ["pms:view", "pms:write", "docs:view", "ai:use"],
  carol: ["pms:view", "docs:view", "ai:use"],
  dave: ["pms:view", "docs:view", "ai:use"],
  admin: ["admin"],
};
/** 普通成员的项目数据范围为「仅本人」（默认档位是「全部」，那样无关成员也能看到全部项目任务） */
const scopesOf = (key: string): DataScopeMap => (key === "admin" ? ALL_DATA_SCOPES : { ...DEFAULT_DATA_SCOPES, pms: "SELF" });
const actor = (key: string): BaseUser => ({ id: ids[key], name: key, departmentId: null, dataScopes: scopesOf(key), permissions: PERMS[key] });
const ctxOf = (key: string): BaseContext => ({ client: db, user: actor(key) });

// ── 真实路由：只把登录态换成当前测试用户（getEnabledApps / isAppEnabled 照常读库） ──
let routeUser: CurrentUser | null = null;
const dalFile = require.resolve("@/lib/auth/dal");
require.cache[dalFile] = {
  id: dalFile,
  filename: dalFile,
  loaded: true,
  exports: {
    getCurrentUser: async () => routeUser,
    getEnabledApps: () => getEnabledAppKeys(db),
    isAppEnabled: async (key: string) => (await getEnabledAppKeys(db)).has(key as never),
  },
} as NodeJS.Module;

type Handler = (req: NextRequest) => Promise<Response>;
let globalSearch: Handler;
let docsSearch: Handler;

function signIn(key: string) {
  routeUser = {
    id: ids[key],
    name: key,
    email: `${key}@w7.test`,
    avatarColor: "#337ea9",
    title: null,
    roleKey: key === "admin" ? "admin" : "member",
    roleName: key === "admin" ? "超级管理员" : "成员",
    roles: [],
    departmentId: null,
    departmentName: null,
    permissions: PERMS[key],
    dataScopes: scopesOf(key),
    superAdmin: key === "admin",
    railPins: [],
    railOrder: [],
  };
}

async function searchAs(key: string, q: string): Promise<SearchHit[]> {
  signIn(key);
  const res = await globalSearch(new NextRequest(`http://oa.test/api/search?q=${encodeURIComponent(q)}`));
  assert.equal(res.status, 200);
  return ((await res.json()) as { results: SearchHit[] }).results;
}

async function docsSearchAs(key: string, q: string): Promise<{ id: string; title: string }[]> {
  signIn(key);
  const res = await docsSearch(new NextRequest(`http://oa.test/api/docs/search?q=${encodeURIComponent(q)}`));
  assert.equal(res.status, 200);
  return ((await res.json()) as { results: { id: string; title: string }[] }).results;
}

const group = (hits: SearchHit[], name: string) => hits.filter((h) => h.group === name);
const md = (text: string) => new TextEncoder().encode(text);
const submit = (key: string, rowId: string, name: string, text: string, note: string) =>
  submitDeliverableVersion({ client: db, user: actor(key), tableKind: "base", tableRef: "pms.task", rowId, fieldId: "sys_deliverable", file: { name, bytes: md(text) }, note });

const realFetch = globalThis.fetch;
const fx: Record<string, string> = {};
let docCountBefore = 0;

before(async () => {
  // 实时推送 / 通知打到假的服务
  globalThis.fetch = (async () => new Response("{}")) as typeof fetch;
  for (const key of Object.keys(PERMS)) {
    const role = await db.role.create({
      data: { key: key === "admin" ? "admin" : `w7-${key}`, name: key, permissions: JSON.stringify(PERMS[key]), permVersion: 2, system: key === "admin" },
    });
    ids[key] = (await db.user.create({ data: { email: `${key}@w7.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  const project = await db.project.create({
    data: {
      code: "W7P",
      name: "W7 发布会项目",
      ownerId: ids.alice,
      status: "ACTIVE",
      taskTypesReady: true,
      members: { create: [{ userId: ids.alice, role: "owner" }, { userId: ids.bob, role: "member" }] },
    },
  });
  fx.project = project.id;
  fx.standalone = (await pms.createTask(db, actor("alice"), null, { title: "W7 发布会筹备（独立任务）", collaboratorIds: [ids.carol] })).id;
  fx.projectTask = (await pms.createTask(db, actor("alice"), project.id, { title: "W7 发布会场地（项目任务）" })).id;

  // 一篇真正的云文档：证明文档检索本身是通的，交付物不混进来
  const space = await db.space.create({ data: { name: "W7 空间", visibility: "PUBLIC", createdById: ids.alice, members: { create: [{ userId: ids.alice, role: "owner" }] } } });
  fx.doc = (await db.document.create({ data: { spaceId: space.id, title: "W7 会议纪要", text: "W7DOCKEY 发布会会议纪要", createdById: ids.alice } })).id;
  docCountBefore = await db.document.count();

  // 独立任务上依次提交第一版 / 第二版 / 第三版交付物：W7DELIVKEY 三版都有，W7OLDKEY 只在第一版
  fx.v1 = (await submit("alice", fx.standalone, "W7方案.md", "W7DELIVKEY 初版 W7OLDKEY 只在第一版", "初稿")).version.id;
  fx.v2 = (await submit("alice", fx.standalone, "W7方案-二稿.md", "W7DELIVKEY 第二版", "二稿")).version.id;
  fx.v3 = (await submit("carol", fx.standalone, "W7方案-终稿.md", "W7DELIVKEY 第三版 终稿", "终稿")).version.id;
  fx.site = (await submit("bob", fx.projectTask, "W7场地.md", "W7SITEKEY 场地方案", "场地")).version.id;

  globalSearch = (await import("@/app/api/search/route")).GET as unknown as Handler;
  docsSearch = (await import("@/app/api/docs/search/route")).GET as unknown as Handler;
});

after(async () => {
  globalThis.fetch = realFetch;
  await db.$disconnect();
  rmSync(process.env.ATTACHMENT_DIR!, { recursive: true, force: true });
});

describe("全站搜索：独立任务与项目任务", () => {
  it("参与人搜到独立任务（TSK 编号、/pms/tasks/<id>）与项目任务（项目编号、项目页抽屉）", async () => {
    const tasks = group(await searchAs("alice", "W7 发布会"), "任务");
    const solo = tasks.find((h) => h.id === fx.standalone);
    const inProject = tasks.find((h) => h.id === fx.projectTask);
    assert.ok(solo && inProject, JSON.stringify(tasks));
    assert.deepEqual([solo.badge, solo.subtitle, solo.href], ["TSK-1", "独立任务", `/pms/tasks/${fx.standalone}`]);
    assert.deepEqual([inProject.badge, inProject.subtitle, inProject.href], ["W7P-1", "W7 发布会项目", `/pms/projects/${fx.project}?task=${fx.projectTask}`]);
    // 编号精确命中（不区分大小写）
    assert.deepEqual(group(await searchAs("alice", "tsk-1"), "任务").map((h) => h.id), [fx.standalone]);
    assert.deepEqual(group(await searchAs("alice", "W7P-1"), "任务").map((h) => h.id), [fx.projectTask]);
  });

  it("独立任务的协作人能搜到；项目成员、超级管理员只看到项目任务；无关成员两者都看不到", async () => {
    assert.deepEqual(group(await searchAs("carol", "W7 发布会"), "任务").map((h) => h.id), [fx.standalone]);
    for (const key of ["bob", "admin"]) {
      assert.deepEqual(group(await searchAs(key, "W7 发布会"), "任务").map((h) => h.id), [fx.projectTask], key);
      assert.deepEqual(group(await searchAs(key, "TSK-1"), "任务"), [], `${key} 不能按编号探测私密独立任务`);
    }
    assert.deepEqual(group(await searchAs("dave", "W7 发布会"), "任务"), []);
  });
});

describe("全站搜索：多版本交付物", () => {
  it("三版都含关键词时只出最新的第三版：版本徽标、文件名 · 所属任务、深链直接预览", async () => {
    const hits = group(await searchAs("alice", "W7DELIVKEY"), "交付物");
    assert.equal(hits.length, 1, JSON.stringify(hits));
    const [hit] = hits;
    assert.equal(hit.id, fx.v3);
    assert.equal(hit.badge, "第三版");
    assert.equal(hit.title, "W7方案-终稿.md · TSK-1 W7 发布会筹备（独立任务）");
    assert.match(hit.subtitle ?? "", /^任务 · .*W7DELIVKEY 第三版/);
    assert.equal(hit.href, `/pms/tasks/${fx.standalone}?deliverable=${fx.v3}`);
    assert.equal(hit.icon, "📎");
  });

  it("只在第一版出现的词命中第一版，并标明是历史版本", async () => {
    const [hit, ...rest] = group(await searchAs("alice", "W7OLDKEY"), "交付物");
    assert.equal(rest.length, 0);
    assert.deepEqual([hit.id, hit.badge, hit.href], [fx.v1, "第一版", `/pms/tasks/${fx.standalone}?deliverable=${fx.v1}`]);
    assert.match(hit.subtitle ?? "", /历史版本命中/);
  });

  it("行级 ACL：协作人可见；项目成员 / 超级管理员 / 无关成员对独立任务的交付物零泄露", async () => {
    assert.deepEqual(group(await searchAs("carol", "W7DELIVKEY"), "交付物").map((h) => h.id), [fx.v3]);
    for (const key of ["bob", "admin", "dave"]) {
      for (const q of ["W7DELIVKEY", "W7OLDKEY", "W7方案"]) assert.deepEqual(group(await searchAs(key, q), "交付物"), [], `${key} / ${q}`);
    }
    // 项目任务的交付物按项目可见范围：项目成员与全部数据范围的管理员可见，无关成员不可见
    for (const key of ["alice", "bob", "admin"]) {
      const [hit] = group(await searchAs(key, "W7SITEKEY"), "交付物");
      assert.equal(hit?.id, fx.site, key);
      assert.equal(hit.title, "W7场地.md · W7P-1 W7 发布会场地（项目任务）");
    }
    assert.deepEqual(group(await searchAs("dave", "W7SITEKEY"), "交付物"), []);
  });

  it("云文档零污染：/api/docs/search、全站搜索「文档」分组、云文档目录树都没有交付物", async () => {
    assert.equal(await db.document.count(), docCountBefore, "提交交付物不新建任何云文档");
    for (const q of ["W7DELIVKEY", "W7OLDKEY", "W7方案", "终稿"]) {
      assert.deepEqual(await docsSearchAs("alice", q), [], q);
      assert.deepEqual(group(await searchAs("alice", q), "文档"), [], q);
    }
    // 文档检索本身正常
    assert.deepEqual((await docsSearchAs("alice", "W7DOCKEY")).map((d) => d.id), [fx.doc]);
    assert.deepEqual(group(await searchAs("alice", "W7DOCKEY"), "文档").map((h) => h.id), [fx.doc]);
    const nav = await getDocsNav({ id: ids.alice, permissions: PERMS.alice });
    assert.ok(nav.docs.some((d) => d.id === fx.doc));
    assert.ok(!nav.docs.some((d) => /W7方案|W7场地/.test(d.title)), JSON.stringify(nav.docs.map((d) => d.title)));
  });
});

// ── 2 万行基准 ──

const STATUS = ["TODO", "IN_PROGRESS", "REVIEW", "DONE"] as const;
const PRIORITY = ["LOW", "MEDIUM", "HIGH", "URGENT"] as const;
const BASE_TIME = Date.UTC(2026, 0, 1);
const BULK = 20_000;
const PROJECT_TASKS = 12_000;
/** 每展示 1 行最多从库里取回几行：主键页、整行、关联与计数加起来约 2.5 行。 */
const READ_PER_SHOWN_ROW = 4;

type Slim = { id: string; status: string; priority: string; dueDate: Date | null; sortOrder: number; createdAt: Date };
type Cmp = (a: Slim, b: Slim) => number;
const statusIdx = new Map<string, number>(STATUS.map((v, i) => [v, i]));
const priorityIdx = new Map<string, number>(PRIORITY.map((v, i) => [v, i]));
const byStatus = (dir: 1 | -1): Cmp => (a, b) => (statusIdx.get(a.status)! - statusIdx.get(b.status)!) * dir;
const byPriority = (dir: 1 | -1): Cmp => (a, b) => (priorityIdx.get(a.priority)! - priorityIdx.get(b.priority)!) * dir;
/** 日期：空值总在最后 */
const byDue = (dir: 1 | -1): Cmp => (a, b) => (!a.dueDate || !b.dueDate ? Number(!a.dueDate) - Number(!b.dueDate) : (a.dueDate.getTime() - b.dueDate.getTime()) * dir);
const byCreated = (dir: 1 | -1): Cmp => (a, b) => (a.createdAt.getTime() - b.createdAt.getTime()) * dir;
/** 引擎的平局规则：视图排序之后按手动顺序、创建时间 */
const tieBreak: Cmp[] = [(a, b) => a.sortOrder - b.sortOrder, byCreated(1)];

/** 独立于查询实现的期望结果：按可见范围取出全部匹配行，在内存里按引擎规则排好 */
async function expected(key: string, where: Prisma.TaskWhereInput, sorts: Cmp[]): Promise<string[]> {
  const rows = await db.task.findMany({
    where: { AND: [await taskVisibleWhere(db, actor(key)), where] },
    select: { id: true, status: true, priority: true, dueDate: true, sortOrder: true, createdAt: true },
  });
  const chain = [...sorts, ...tieBreak];
  return rows
    .sort((a, b) => {
      for (const c of chain) {
        const d = c(a, b);
        if (d) return d;
      }
      return 0;
    })
    .map((r) => r.id);
}

const timings: { label: string; median: number; runs: number[]; rows: number }[] = [];

// 一次查询里 SQLite 交给 JS 的总行数（含计数与关联查询；Prisma 的 better-sqlite3 适配器统一用 Statement#all 取结果）。
// 下推分页只取当前页附近的行，与表里的 2 万行无关；退化成内存评估要先取 5000 行。行数与机器快慢无关，毫秒耗时只记录。
const SqliteStatement = (() => {
  const Sqlite = createRequire(require.resolve("@prisma/adapter-better-sqlite3"))("better-sqlite3") as new (file: string) => { prepare(sql: string): object; close(): void };
  const probe = new Sqlite(":memory:");
  try {
    return Object.getPrototypeOf(probe.prepare("select 1")) as { all: (this: unknown, ...params: unknown[]) => unknown[] };
  } finally {
    probe.close();
  }
})();

async function rowsRead<T>(run: () => Promise<T>): Promise<{ result: T; rows: number }> {
  const all = SqliteStatement.all;
  let rows = 0;
  SqliteStatement.all = function (...params) {
    const out = all.apply(this, params);
    rows += out.length;
    return out;
  };
  try {
    return { result: await run(), rows };
  } finally {
    SqliteStatement.all = all;
  }
}

/** 下限说明计数确实看到了这次查询；上限说明没有为一页结果读整表或先取 5000 行再在内存里筛。 */
function assertRowsRead(rows: number, shown: number) {
  assert.ok(shown > 0, "这一页应有数据");
  assert.ok(rows >= shown, `计数没有看到查询：取回 ${rows} 行，展示 ${shown} 行`);
  assert.ok(rows <= shown * READ_PER_SHOWN_ROW, `展示 ${shown} 行却从库里取回 ${rows} 行（上限 ${READ_PER_SHOWN_ROW} 倍）`);
}

async function bench<T>(label: string, run: () => Promise<T>): Promise<{ result: T; median: number; rows: number }> {
  const { result, rows } = await rowsRead(run); // 兼作预热：Prisma 查询计划与 SQLite 页缓存
  const runs: number[] = [];
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    await run();
    runs.push(Math.round((performance.now() - t0) * 100) / 100);
  }
  const median = [...runs].sort((a, b) => a - b)[2];
  timings.push({ label, median, runs, rows });
  return { result, median, rows };
}

async function planOf(key: string, q: ViewQuery) {
  const source = (await resolveRowSource(db, { tableKind: "base", tableRef: "pms.task" })) as EntityRowSource;
  return source.planOf(ctxOf(key), "pms.task", q);
}

const pageIds = (page: RowPage) => page.rows.map((r: RowDTO) => r.id);
const pageRowCount = (page: RowPage) => page.rows.length + (page.groups ?? []).reduce((sum, g) => sum + g.rows.length, 0);

describe(`pms.task ${BULK} 行服务端分页基准（取回行数只随页大小增长，与表大小无关）`, () => {
  before(async () => {
    const projects: string[] = [];
    for (let p = 0; p < 4; p++) {
      const created = await db.project.create({
        data: {
          code: `BP${p}`,
          name: `基准项目 ${p}`,
          ownerId: ids.alice,
          status: "ACTIVE",
          taskTypesReady: true,
          members: { create: [{ userId: ids.alice, role: "owner" }, { userId: ids.bob, role: "member" }] },
        },
      });
      projects.push(created.id);
    }
    const rows: Prisma.TaskCreateManyInput[] = [];
    const collaborators: Prisma.TaskCollaboratorCreateManyInput[] = [];
    for (let i = 0; i < BULK; i++) {
      const projectId = i < PROJECT_TASKS ? projects[i % 4] : null;
      const s = i - PROJECT_TASKS; // 独立任务序号：[0, 6000) alice 创建；[6000, 7000) 指派给 alice；[7000, 7500) alice 协作；[7500, 8000) 与 alice 无关
      const id = `bench-${String(i).padStart(5, "0")}`;
      rows.push({
        id,
        projectId,
        no: projectId ? Math.floor(i / 4) + 1 : 1000 + s,
        title: `基准任务 ${i}${i % 10 === 0 ? " 压测关键字" : ""}`,
        status: STATUS[i % 4],
        priority: PRIORITY[Math.floor(i / 4) % 4],
        reporterId: projectId || s < 6000 ? ids.alice : ids.bob,
        assigneeId: projectId ? [ids.alice, ids.bob, null][i % 3] : s >= 6000 && s < 7000 ? ids.alice : null,
        dueDate: i % 5 === 0 ? null : new Date(BASE_TIME + (i % 90) * 86_400_000),
        sortOrder: (i % 50) * 1000,
        createdAt: new Date(BASE_TIME + i * 1000),
      });
      if (!projectId && s >= 7000 && s < 7500) collaborators.push({ taskId: id, userId: ids.alice });
    }
    for (let i = 0; i < rows.length; i += 2000) await db.task.createMany({ data: rows.slice(i, i + 2000) });
    await db.taskCollaborator.createMany({ data: collaborators });
    assert.equal(await db.task.count({ where: { id: { startsWith: "bench-" } } }), BULK);
  });

  after(() => {
    console.log(`\n[pms.task ${BULK} 行基准] 预热 1 次后连续 5 次，取中位数（毫秒）`);
    for (const t of timings) console.log(`  ${t.label.padEnd(36)} 取回 ${String(t.rows).padStart(5)} 行   中位 ${t.median.toFixed(2).padStart(8)} ms   [${t.runs.join(", ")}]`);
  });

  it("筛选（状态≠已完成）+ 优先级降序 + 截止日期升序 + 第 3 页：分桶下推、总数精确、逐行同序", async (t) => {
    const q: ViewQuery = {
      filters: [{ propertyId: "sys_status", operator: "not_equals", value: "DONE" }],
      sorts: [
        { propertyId: "sys_priority", direction: "desc" },
        { propertyId: "sys_dueDate", direction: "asc" },
      ],
      cursor: "100",
      limit: 50,
    };
    const plan = await planOf("alice", q);
    assert.equal(plan.pushedDown, true, "不能退化为 5000 行内存评估");
    assert.deepEqual(plan.rankSorts.map((r) => [r.column, r.direction]), [["priority", -1]]);
    const { result: page, median, rows } = await bench("筛选+优先级/截止日期排序+第3页", () => queryRows(ctxOf("alice"), "pms", "task", q));
    assertRowsRead(rows, pageRowCount(page));
    const all = await expected("alice", { status: { not: "DONE" } }, [byPriority(-1), byDue(1)]);
    assert.ok(all.length > 14_000, `alice 可见的未完成任务应超过 1.4 万行，实际 ${all.length}`);
    assert.equal(page.total, all.length, "总数精确（旧路径会被截断在 5000）");
    assert.deepEqual(pageIds(page), all.slice(100, 150));
    assert.equal(page.nextCursor, "150");
    t.diagnostic(`median ${median}ms, ${rows} rows read, total ${page.total}`);
  });

  it("「我的任务」预置视图（负责人 = @me、未完成、截止日期升序）首页", async (t) => {
    const q: ViewQuery = { viewId: "preset_mine", limit: 50 };
    assert.equal((await planOf("alice", q)).pushedDown, true);
    const { result: page, median, rows } = await bench("我的任务预置视图首页", () => queryRows(ctxOf("alice"), "pms", "task", q));
    assertRowsRead(rows, pageRowCount(page));
    const all = await expected("alice", { assigneeId: ids.alice, status: { not: "DONE" } }, [byDue(1)]);
    assert.equal(page.total, all.length);
    assert.deepEqual(pageIds(page), all.slice(0, 50));
    t.diagnostic(`median ${median}ms, ${rows} rows read, total ${page.total}`);
  });

  it("全部任务 + 关键词搜索 + 状态升序 + 深分页（第 21 页）", async (t) => {
    const q: ViewQuery = { search: "压测关键字", sorts: [{ propertyId: "sys_status", direction: "asc" }], cursor: "1000", limit: 50 };
    assert.equal((await planOf("alice", q)).pushedDown, true);
    const { result: page, median, rows } = await bench("搜索+状态排序+深分页", () => queryRows(ctxOf("alice"), "pms", "task", q));
    assertRowsRead(rows, pageRowCount(page));
    const all = await expected("alice", { title: { contains: "压测关键字" } }, [byStatus(1)]);
    assert.equal(page.total, all.length);
    assert.deepEqual(pageIds(page), all.slice(1000, 1050));
    t.diagnostic(`median ${median}ms, ${rows} rows read, total ${page.total}`);
  });

  it("状态看板（按状态分组，组内优先级降序）：各组总数精确、组内首屏同序", async (t) => {
    const q: ViewQuery = { groupPropertyId: "sys_status", sorts: [{ propertyId: "sys_priority", direction: "desc" }], limit: 50 };
    const { result: page, median, rows } = await bench("状态看板分组+组内优先级排序", () => queryRows(ctxOf("alice"), "pms", "task", q));
    assertRowsRead(rows, pageRowCount(page));
    assert.deepEqual(page.groups?.map((g) => g.key), [...STATUS]);
    let overall = 0;
    for (const g of page.groups ?? []) {
      const all = await expected("alice", { status: g.key as (typeof STATUS)[number] }, [byPriority(-1)]);
      assert.equal(g.total, all.length, String(g.key));
      assert.deepEqual(g.rows.map((r) => r.id), all.slice(0, 50), String(g.key));
      overall += all.length;
    }
    assert.equal(page.total, overall);
    t.diagnostic(`median ${median}ms, ${rows} rows read, total ${page.total}`);
  });

  it("独立任务预置视图 + 创建时间倒序 + 第 101 页：只含 alice 参与的独立任务", async (t) => {
    const q: ViewQuery = { viewId: "preset_standalone", sorts: [{ propertyId: "sys_createdAt", direction: "desc" }], cursor: "5000", limit: 50 };
    assert.equal((await planOf("alice", q)).pushedDown, true);
    const { result: page, median, rows } = await bench("独立任务视图+创建时间倒序+深分页", () => queryRows(ctxOf("alice"), "pms", "task", q));
    assertRowsRead(rows, pageRowCount(page));
    const all = await expected("alice", { projectId: null }, [byCreated(-1)]);
    assert.equal(page.total, 7_500 + 1, "7500 条参与的基准独立任务 + 搜索用例里的 TSK-1；与 alice 无关的 500 条不可见");
    assert.equal(page.total, all.length);
    assert.deepEqual(pageIds(page), all.slice(5000, 5050));
    t.diagnostic(`median ${median}ms, ${rows} rows read, total ${page.total}`);
  });

  it("全站搜索在 2 万行下仍按可见范围命中（无关成员 dave 零命中）", async (t) => {
    const { result: hits, median, rows } = await bench("全站搜索 /api/search（任务+交付物）", () => searchAs("alice", "压测关键字"));
    assertRowsRead(rows, hits.length);
    assert.equal(group(hits, "任务").length, 6, "任务分组取前 6 条");
    assert.deepEqual(group(await searchAs("dave", "压测关键字"), "任务"), []);
    t.diagnostic(`median ${median}ms, ${rows} rows read`);
  });
});
