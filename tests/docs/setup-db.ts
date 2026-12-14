// 必须作为测试文件的第一个 import：在 @/lib/db 初始化前指向隔离的测试库与临时附件目录
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { provisionTestDb, stubServerOnly } from "../testdb";

const root = path.resolve(__dirname, "../..");

process.env.AUTH_SECRET = "test-secret-for-docs-upload-tests-0123456789abcdef";
process.env.ATTACHMENT_DIR = mkdtempSync(path.join(tmpdir(), "oa-docs-upload-test-"));
delete process.env.REDIS_URL;

provisionTestDb(root, "docs-upload-test");

stubServerOnly();
