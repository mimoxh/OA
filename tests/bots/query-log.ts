/**
 * 记录测试进程里 Prisma 发出的每条 SQL，用来断言「插件关闭时对 Orca 表零查询」。
 * 把带 query 事件的客户端放进 @/lib/db 复用的 globalThis.prisma，因此必须先于任何导入 @/lib/db 的模块加载（support.ts 第一行导入）。
 */
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "@/generated/prisma/client";

const holder = globalThis as unknown as { prisma?: unknown };
if (holder.prisma) throw new Error("query-log 必须先于 @/lib/db 加载（测试文件：先 ./setup-db，再 ./support）");

const client = new PrismaClient({
  adapter: new PrismaBetterSqlite3({ url: process.env.DATABASE_URL!, timeout: 5000 }),
  log: [{ emit: "event", level: "query" }],
});
const queries: string[] = [];
client.$on("query", (e) => queries.push(e.query));
holder.prisma = client;

/** 表名里带 Orca 的表（OrcaBot、ProjectOrcaBot、TaskOrcaRun …）；列名 orcaBranchBotId 之类是小写开头，不会命中 */
const ORCA_TABLE = /`main`\.`(\w*Orca\w*)`/g;

/** 执行 fn，返回其间发出的 SQL */
export async function queriesDuring(fn: () => Promise<unknown>): Promise<string[]> {
  queries.length = 0;
  await fn();
  return [...queries];
}

export function orcaTablesIn(sql: readonly string[]): string[] {
  return [...new Set(sql.flatMap((q) => [...q.matchAll(ORCA_TABLE)].map((m) => m[1])))].sort();
}

/** 执行 fn，返回其间访问过的 Orca 表（去重、按字母序） */
export async function orcaTablesTouchedBy(fn: () => Promise<unknown>): Promise<string[]> {
  return orcaTablesIn(await queriesDuring(fn));
}
