// 测试库隔离助手：node 测试运行器会并行执行多个测试文件（即便 --test-concurrency=1 在本机
// node v22 上实测仍有 2 个文件进程并发），同目录下共享同一个 sqlite 文件的测试文件会互相
// 删库重建导致随机失败。这里按测试文件路径派生唯一库文件名，并在进程退出时清理。
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import path from "node:path";

/** 按当前进程运行的测试文件派生唯一库文件路径（同文件多次运行复用同一名称，开头先清后建）。 */
export function testDbFile(base: string): string {
  const testFile = process.argv.find((a) => a.endsWith(".test.ts"));
  const hash = createHash("sha1")
    .update(testFile ?? `pid-${process.pid}`)
    .digest("hex")
    .slice(0, 10);
  return `prisma/${base}-${hash}.db`;
}

/** 指向并重建隔离库：设置 DATABASE_URL、删除旧库、prisma db push 建 schema；进程退出时自动清理库文件。 */
export function provisionTestDb(root: string, base: string): string {
  const file = testDbFile(base);
  process.env.DATABASE_URL = `file:./${file}`;
  for (const suffix of ["", "-journal", "-wal", "-shm"]) rmSync(path.join(root, file + suffix), { force: true });
  execSync("pnpm exec prisma db push", { cwd: root, env: process.env, stdio: "pipe" });
  process.on("exit", () => {
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      try {
        rmSync(path.join(root, file + suffix), { force: true });
      } catch (err) {
        // Windows 不允许删除仍被本进程打开的 sqlite 文件（EPERM / EBUSY）：留到下次运行时由开头的清理删除。
        const code = (err as NodeJS.ErrnoException).code;
        if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY")) continue;
        throw err;
      }
    }
  });
  return file;
}

/** server-only 只能在 React Server 环境中导入，测试进程里用空模块替代。 */
export function stubServerOnly(): void {
  const serverOnly = require.resolve("server-only");
  require.cache[serverOnly] = { id: serverOnly, filename: serverOnly, loaded: true, exports: {} } as NodeJS.Module;
}
