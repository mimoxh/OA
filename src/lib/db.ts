import "server-only";
import path from "node:path";
import Database from "better-sqlite3";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient, type Prisma } from "@/generated/prisma/client";

const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
  walInitialized?: Set<string>;
};

export function sqliteFilePathFromUrl(url: string, cwd: string = process.cwd()): string | null {
  if (!url.startsWith("file:")) return null;
  const raw = url.slice("file:".length).split("?")[0]?.trim() ?? "";
  if (!raw || raw === ":memory:") return null;
  return path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);
}

/** SQLite 文件库统一进入 WAL，并把 better-sqlite3 busy timeout 交给同一条 Prisma 连接。 */
export function ensureSqliteWalMode(url: string): void {
  const file = sqliteFilePathFromUrl(url);
  if (!file) return;
  const seen = (globalForPrisma.walInitialized ??= new Set<string>());
  if (seen.has(file)) return;
  const sqlite = new Database(file);
  try {
    sqlite.pragma("busy_timeout = 5000");
    const mode = String(sqlite.pragma("journal_mode", { simple: true }) ?? "").toLowerCase();
    if (mode !== "wal") {
      sqlite.pragma("journal_mode = WAL");
    }
    seen.add(file);
  } finally {
    sqlite.close();
  }
}

function createClient() {
  const url = process.env.DATABASE_URL ?? "file:./prisma/dev.db";
  ensureSqliteWalMode(url);
  const adapter = new PrismaBetterSqlite3({
    url,
    timeout: 5000,
  });
  return new PrismaClient({ adapter });
}

export const db = globalForPrisma.prisma ?? createClient();
globalForPrisma.prisma = db;

export type Tx = Prisma.TransactionClient;
export type DbClient = Tx | typeof db;
