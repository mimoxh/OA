// 必须作为测试文件的第一个 import：在 @/lib/db 初始化前指向隔离的测试库
import path from "node:path";
import { provisionTestDb } from "../testdb";

process.env.AUTH_SECRET = "test-secret-for-calendar-tests-0123456789abcdef";
delete process.env.REDIS_URL;
// 测试里没有实时服务：指向会拒绝连接的端口
process.env.REALTIME_INTERNAL_URL = "http://127.0.0.1:59";

provisionTestDb(path.resolve(__dirname, "../.."), "calendar-test");
