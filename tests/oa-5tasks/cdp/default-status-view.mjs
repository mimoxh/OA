// Seam 2（PRJ001-28）真实浏览器走查：默认「进行中」、?status= 深链接、按「项目 × 用户」记住选择、新建时带入当前状态、桌面表格和手机列表是同一批任务。
import assert from "node:assert/strict";
import { recorder, resize, settle, signIn, visible } from "./steps.mjs";

const TIMEOUT = { timeout: 6000 };

export default async function journey(ctx) {
  const { page, sql } = ctx;
  const { step, finish } = recorder(ctx);
  const [main, other] = sql(`SELECT id FROM "Project" WHERE code IN ('PRJ0001', 'PRJ0002') ORDER BY code`);
  const tasks = (project, status) => sql(`SELECT id, title FROM "Task" WHERE projectId = ? AND status = ? ORDER BY id`, [project.id, status]);

  const open = (project, query = "") => page.goto(`/pms/projects/${project.id}${query}`);
  // T07 后项目表默认页签是「我的任务」；本走查断言的是状态筛选的全项目口径，
  // 桌面表格步骤先显式切到「全部任务」，状态断言本身不变。
  const openAll = async (project, query = "") => {
    await open(project, query);
    await page.click(`css=[data-view-tab="preset_all"]`, TIMEOUT);
  };
  const pick = (status) => page.click(`css=[data-task-status="${status}"]`, TIMEOUT);
  const assertCurrent = async (status) => {
    const items = `${visible("[data-task-status][aria-current]")}.map((e) => e.dataset.taskStatus)`;
    await settle(page, `${items}.join() === ${JSON.stringify(status)}`);
    assert.deepEqual(await page.eval(items), [status], "筛选条的当前项");
  };
  const assertTable = async (project, status) => {
    const expected = tasks(project, status).map((t) => t.id);
    const rows = `[...document.querySelectorAll("[data-project-task-table] [data-db-row]")].map((e) => e.dataset.dbRow).sort()`;
    await settle(page, `JSON.stringify(${rows}) === ${JSON.stringify(JSON.stringify(expected))}`);
    assert.deepEqual(await page.eval(rows), expected, `桌面表格里应正好是 ${status} 的任务`);
  };

  await signIn(ctx, "pm@demo.com");

  await step("不带参数打开项目：停在「进行中」，表格里只有进行中的任务（含子任务）", async () => {
    await openAll(main);
    await assertCurrent("IN_PROGRESS");
    await assertTable(main, "IN_PROGRESS");
  });

  await step("点「待验收」：表格跟着换，地址栏带上 status=REVIEW，能直接分享", async () => {
    await pick("REVIEW");
    await assertCurrent("REVIEW");
    await assertTable(main, "REVIEW");
    assert.equal(new URL(await page.url()).searchParams.get("status"), "REVIEW");
  });

  await step("再不带参数打开同一个项目：还是上次选的「待验收」", async () => {
    await openAll(main);
    await assertCurrent("REVIEW");
    await assertTable(main, "REVIEW");
  });

  await step("打开另一个项目：不受影响，仍是默认的「进行中」", async () => {
    await openAll(other);
    await assertCurrent("IN_PROGRESS");
    await assertTable(other, "IN_PROGRESS");
  });

  await step("用别人发来的 ?status=DONE 链接打开：看已完成；之后不带参数打开，记住的仍是自己选的「待验收」", async () => {
    await openAll(main, "?status=DONE");
    await assertCurrent("DONE");
    await assertTable(main, "DONE");
    await open(main);
    await assertCurrent("REVIEW");
  });

  await step("同一台电脑换个人登录：看到的是默认的「进行中」，不是上一个人的选择", async () => {
    await signIn(ctx, "dev@demo.com");
    await open(main);
    await page.waitFor("text=协作平台 2.0 开发", TIMEOUT);
    await assertCurrent("IN_PROGRESS");
  });

  await step("在「进行中」里从顶栏新建任务：状态默认就是进行中，建完在列表里看得到", async () => {
    const title = `顶栏新建 ${Date.now()}`;
    await openAll(main);
    await assertCurrent("IN_PROGRESS");
    await page.click("text=新建任务", TIMEOUT);
    await page.waitFor("text=创建任务", TIMEOUT);
    assert.equal(await page.eval(`[...document.querySelectorAll("[role=dialog] select")].find((s) => [...s.options].some((o) => o.value === "REVIEW"))?.value`), "IN_PROGRESS", "对话框里的状态");
    await page.fill("label=标题", title);
    await page.click("text=创建任务", TIMEOUT);
    await page.waitFor("text=创建任务", { ...TIMEOUT, state: "hidden" });
    await openAll(main);
    await assertTable(main, "IN_PROGRESS");
    assert.ok(tasks(main, "IN_PROGRESS").some((t) => t.title === title));
  });

  await step("在「进行中」里从表格新建一行：新行同样是进行中，不会一建完就消失，旁边的数量跟着加一", async () => {
    await openAll(main);
    await assertCurrent("IN_PROGRESS");
    const before = tasks(main, "IN_PROGRESS").length;
    await page.eval(`${visible("[data-project-task-table] button")}.filter((e) => /^新建(记录|行)?$/.test(e.innerText.trim())).at(-1)?.click()`);
    await page.waitForIdle();
    assert.equal(tasks(main, "IN_PROGRESS").length, before + 1);
    await assertTable(main, "IN_PROGRESS");
    const badge = `Number(${visible('[data-task-status="IN_PROGRESS"] .font-mono')}[0]?.innerText)`;
    await settle(page, `${badge} === ${before + 1}`);
    assert.equal(await page.eval(badge), before + 1, "筛选条上的数量");
  });

  await step("切到「状态看板」：四个状态各有各的任务，不会被筛得只剩一列", async () => {
    await open(main);
    await page.click(`css=[data-view-tab="preset_board"]`, TIMEOUT);
    const filled = `[...document.querySelectorAll("[data-board-col]")].filter((c) => c.querySelector("[data-board-card]")).map((c) => c.dataset.boardCol).sort()`;
    await settle(page, `${filled}.length === 4`);
    assert.deepEqual(await page.eval(filled), ["DONE", "IN_PROGRESS", "REVIEW", "TODO"]);
  });

  await step("手机上：同样默认「进行中」，列表和电脑上是同一批任务，不横向滚动", async () => {
    await resize(page, 390);
    await open(main);
    await assertCurrent("IN_PROGRESS");
    const expected = tasks(main, "IN_PROGRESS");
    const items = await page.eval(`[...document.querySelectorAll("[data-mobile-task-list] li")].map((e) => e.innerText)`);
    assert.equal(items.length, expected.length, "手机列表的行数");
    for (const t of expected.filter((x) => x.title)) assert.ok(items.some((i) => i.includes(t.title)), t.title);
    assert.equal(await page.eval("document.documentElement.scrollWidth"), 390);
  });

  finish();
}
