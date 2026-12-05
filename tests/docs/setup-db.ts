// 必须作为测试文件的第一个 import：在 @/lib/db 初始化前指向隔离的测试库与临时附件目录
import { execSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(__dirname, "../..");
const file = "prisma/docs-upload-test.db";

process.env.DATABASE_URL = `file:./${file}`;
process.env.AUTH_SECRET = "test-secret-for-docs-upload-tests-0123456789abcdef";
process.env.ATTACHMENT_DIR = mkdtempSync(path.join(tmpdir(), "oa-docs-upload-test-"));
delete process.env.REDIS_URL;

for (const suffix of ["", "-journal", "-wal", "-shm"]) rmSync(path.join(root, file + suffix), { force: true });
execSync("pnpm exec prisma db push", { cwd: root, env: process.env, stdio: "pipe" });

// server-only 只能在 React Server 环境中导入，测试进程里用空模块替代
const serverOnly = require.resolve("server-only");
require.cache[serverOnly] = { id: serverOnly, filename: serverOnly, loaded: true, exports: {} } as NodeJS.Module;
