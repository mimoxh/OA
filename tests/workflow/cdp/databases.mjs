// OA 工作流 v2 #304 浏览器走查：外部数据库页签的添加、拦截提示、测试连接、引用与禁删、停用，以及窄窗口。
// 会往 verify-oa 自己的隔离实例的库里写数据，不要对别的实例运行。
//   node .agents/skills/verify-oa/scripts/oa-verify.mjs launch --slot 7
//   node .agents/skills/verify-oa/scripts/oa-verify.mjs drive tests/workflow/cdp/databases.mjs --slot 7
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { waitUntil } from "../../wait.ts";

export default async function journey({ page, login, sql, fact, assert }) {
  const file = sql("PRAGMA database_list").find((d) => d.name === "main").file;
  assert(file.includes(".verify-instances"), "只写隔离实例的库");
  const until = async (what, fn) => {
    const ok = await waitUntil(fn, what, 20_000).then(() => true, () => false);
    assert(ok, what);
  };
  const text = () => page.eval("document.body.innerText");
  const has = (what, pattern) => until(what, async () => pattern.test(await text()));
  // 列表里也会显示上次的失败原因，测试结果要在对话框里找
  const inDialog = (what, pattern) => until(what, async () => pattern.test(await page.eval("document.querySelector('[role=dialog]')?.innerText ?? ''")));
  const choose = (name, value) =>
    page.eval(`(() => { const el = document.querySelector('#workflow-database select[name="${name}"]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event("change", { bubbles: true })); })()`);
  const input = (name) => `css=#workflow-database input[name="${name}"]`;
  const save = () => page.click('css=button[form="workflow-database"]');
  // 直接查 DOM：关闭动画期间对话框已不可见，但还留着刚输入的密码
  const closed = () => until("对话框关闭", async () => !(await page.eval("!!document.querySelector('[role=dialog]')")));
  // 打开动画期间输入框还在移动，点击会落空
  const opened = async () => {
    await page.waitFor("css=#workflow-database");
    await until("对话框打开", () => page.eval("document.querySelector('[role=dialog]').getAnimations().every((a) => a.playState === 'finished')"));
  };
  const rows = () => sql(`SELECT * FROM "WorkflowDatabase" ORDER BY createdAt`);
  const inRow = (id, label) =>
    page.eval(`(() => { const b = [...document.querySelectorAll('[data-workflow-database="${id}"] button')].find((b) => b.textContent.trim() === "${label}"); if (b && !b.disabled) b.click(); return b ? !b.disabled : null; })()`);
  const noOverflow = async (what) => assert(await page.eval("document.documentElement.scrollWidth <= document.documentElement.clientWidth"), what);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-extdb-cdp-"));
  try {
    const external = path.join(dir, "reports.db");
    const db = new Database(external);
    db.exec("CREATE TABLE t (a)");
    db.close();

    await login();
    page.timeout = 30_000;
    await page.goto("/settings/workflow?tab=databases");
    await has("空状态", /还没有外部数据库/);
    await page.shot("empty");

    // 服务器数据库：先被内网规则拦下，换成公网地址后保存
    await page.click("text=添加数据库");
    await opened();
    await page.fill(input("name"), "订单库");
    await page.fill(input("host"), "169.254.169.254");
    await page.fill(input("database"), "orders");
    await page.fill(input("username"), "oa_reader");
    await page.fill(input("secret"), "walkthrough-9XYZ");
    await page.shot("form-postgres");
    await save();
    await has("元数据地址被拦截", /不可放行/);
    await page.fill(input("host"), "127.0.0.1");
    await save();
    await has("内网默认拦截", /指向内网/);
    await page.click("text=允许访问内网");
    await page.fill(input("port"), "1");
    await save();
    await closed();
    await until("保存成功", async () => rows().length === 1);
    const [server] = rows();
    assert(server.accessMode === "READ_ONLY" && !JSON.stringify(server).includes("walkthrough-9XYZ"), "默认只读，密码加密保存");
    await has("只显示末 4 位", /••••9XYZ/);
    assert(!(await page.eval("document.documentElement.outerHTML")).includes("walkthrough-9XYZ"), "页面没有明文密码");
    await inRow(server.id, "测试连接");
    // 能走到连接这一步，说明 PostgreSQL 驱动已随包带上
    await inDialog("测试失败给出原因", /连接失败（ECONNREFUSED）/);
    fact("postgres test", sql(`SELECT lastTestOk, lastError FROM "WorkflowDatabase" WHERE id = '${server.id}'`));
    await page.shot("test-failed");
    await page.press("Escape");
    await closed();

    // MySQL：提示开启 TLS；同样要能加载驱动
    await page.click("text=添加数据库");
    await opened();
    assert(await page.eval("(() => { const f = document.querySelector('#workflow-database'); return !f.querySelector('[type=checkbox]').checked && !f.querySelector('[name=secret]').value && !f.querySelector('[name=host]').value; })()"), "再次添加时表单是空的，不带上次的密码与内网设置");
    await choose("kind", "mysql");
    await has("提示 MySQL 8 建议开启 TLS", /MySQL 8 默认的认证方式建议开启 TLS/);
    await page.fill(input("name"), "库存库");
    await page.fill(input("host"), "127.0.0.1");
    await page.fill(input("port"), "1");
    await page.fill(input("database"), "stock");
    await page.fill(input("username"), "oa_reader");
    await page.fill(input("secret"), "walkthrough-9XYZ");
    await page.click("text=允许访问内网");
    await page.shot("form-mysql");
    await save();
    await closed();
    await until("MySQL 保存成功", async () => rows().length === 2);
    const mysql = rows().find((r) => r.kind === "mysql");
    await until("列表出现 MySQL", () => page.exists(`css=[data-workflow-database="${mysql.id}"]`));
    await inRow(mysql.id, "测试连接");
    await inDialog("MySQL 测试走到连接这一步", /连接失败（ECONNREFUSED）/);
    await page.press("Escape");
    await closed();

    // SQLite 文件：OA 自己的库被拦下
    await page.click("text=添加数据库");
    await opened();
    await choose("kind", "sqlite");
    await page.fill(input("name"), "报表文件");
    await page.fill(input("database"), file);
    await save();
    await has("不能指向 OA 自己的数据库", /不能指向 OA 自己的数据库/);
    await page.shot("form-sqlite");
    await page.fill(input("database"), external);
    await save();
    await closed();
    await until("SQLite 保存成功", async () => rows().length === 3);
    const sqlite = rows().find((r) => r.kind === "sqlite");
    await until("列表出现 SQLite", () => page.exists(`css=[data-workflow-database="${sqlite.id}"]`));
    await inRow(sqlite.id, "测试连接");
    await inDialog("测试成功显示版本", /SQLite 3\./);
    await page.shot("test-ok");
    await page.press("Escape");
    await closed();

    // 流程在用时不能删除，可以查看引用
    const [{ id: admin }] = sql(`SELECT id FROM "User" WHERE email = 'admin@demo.com'`);
    const main = new Database(file, { timeout: 5000 });
    main.prepare(`INSERT INTO "Workflow" (id, name, ownerId, draftJson, updatedAt) VALUES ('extdb-wf', '订单日报', ?, ?, ?)`).run(admin, JSON.stringify({ nodes: [{ config: { databaseId: server.id } }] }), new Date().toISOString());
    main.close();
    await page.goto("/settings/workflow?tab=databases");
    await until("列表加载", () => page.exists(`css=[data-workflow-database="${server.id}"]`));
    assert((await inRow(server.id, "删除")) === false, "有引用时不能删除");
    await inRow(server.id, "引用");
    await has("引用里有流程名称", /订单日报/);
    await page.shot("references");
    await noOverflow("桌面端没有横向溢出");
    assert(await page.eval(`(() => { let el = document.querySelector("[data-workflow-database]"); for (; el; el = el.parentElement) if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return false; return true; })()`), "表格不用左右滚动");

    await page.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await page.goto("/settings/workflow?tab=databases");
    await has("窄屏列表", /报表文件/);
    await noOverflow("窄屏没有横向溢出");
    await page.shot("mobile-list");
    await page.click("text=添加数据库");
    await opened();
    await noOverflow("窄屏表单没有横向溢出");
    await page.shot("mobile-form");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
