// 必须作为测试文件的第一个 import：在 @/lib/db 初始化前指向隔离的测试库
import path from "node:path";
import { provisionTestDb } from "../testdb";

process.env.AUTH_SECRET = "test-secret-for-lists-tests-0123456789abcd";
delete process.env.REDIS_URL;

provisionTestDb(path.resolve(__dirname, "../.."), "lists-test");
