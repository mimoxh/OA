// 必须作为测试文件的第一个 import：在 @/lib/db 初始化前指向隔离的测试库
import path from "node:path";
import { provisionTestDb } from "../testdb";

const root = path.resolve(__dirname, "../..");

process.env.AUTH_SECRET = "test-secret-for-push-flow-tests-0123456789";
delete process.env.REDIS_URL;
delete process.env.PUSH_DRIVERS;

provisionTestDb(root, "push-test");
