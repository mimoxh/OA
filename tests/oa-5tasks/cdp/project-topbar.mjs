// Seam 4（PRJ001-26）真实浏览器走查：首行数据上方的控件数、「新建」只出现一次、「更多」里的操作都能用、「独立任务」只在任务中心。
import assert from "node:assert/strict";
import { recorder, resize, settle, signIn, visible } from "./steps.mjs";

const TIMEOUT = { timeout: 6000 };
/** bbb4c95 上同一口径实测 31 个；收纳后至少少 4 个（含新加的状态筛选条，整条算 1 个） */
// T07 在页签条末尾新增「管理视图」；其余控件数口径不变
const MAX_CONTROLS = 28;

/**
 * 首行数据上方、项目页自己的控件（1440px，表格视图）。
 * 不算：左侧导航、面包屑、顶栏里全站都有的搜索和 AI Studio、表头。状态筛选条是一组，整条算 1 个。
 */
const CONTROLS = `(() => {
  const table = document.querySelector("[data-project-task-table]"), row = table?.querySelector("[data-db-row]");
  if (!row) return null;
  const column = table.closest(".mx-auto").parentElement, top = row.getBoundingClientRect().top;
  const list = ${visible("a[href], button, input, select, textarea, [role=combobox]")}
    .filter((e) => column.contains(e) && !e.closest("nav, table, [data-topbar-search], [data-ai-studio-toggle]") && e.getBoundingClientRect().bottom <= top);
  const filters = list.filter((e) => e.closest("[data-task-status]"));
  const name = (e) => (e.getAttribute("aria-label") || e.innerText || e.title || e.placeholder || "").trim().replace(/\\s+/g, " ") || "（只有图标）";
  return [...list.filter((e) => !filters.includes(e)).map(name), ...(filters.length ? ["状态筛选条"] : [])];
})()`;
const MENU = `${visible("[role=menu] [role=menuitem]")}.map((e) => e.innerText.trim())`;
const MORE = `button[aria-haspopup="menu"][aria-label*="更多"]`;

export default async function journey(ctx) {
  const { page, sql, fact } = ctx;
  const { step, finish } = recorder(ctx);
  const [project] = sql(`SELECT id, name FROM "Project" WHERE code = 'PRJ0001'`);
  const open = async () => {
    await page.goto(`/pms/projects/${project.id}?status=all`);
    return settle(page, CONTROLS);
  };
  const more = async () => {
    await page.click(`css=${MORE}`, TIMEOUT);
    await settle(page, `${MENU}.length > 0`);
  };
  const choose = async (item) => {
    await open();
    await more();
    const index = await page.eval(`${MENU}.findIndex((name) => name.includes(${JSON.stringify(item)}))`);
    assert.ok(index >= 0, `「更多」里没有「${item}」`);
    await page.click(`css=[role=menu] [role=menuitem] >> nth=${index}`, TIMEOUT);
  };
  const dialog = (title) => settle(page, `${visible("[role=dialog]")}.some((e) => e.innerText.includes(${JSON.stringify(title)}))`);
  const focusInDialog = () => page.eval(`!!document.activeElement?.closest("[role=dialog]")`);

  await signIn(ctx, "admin@demo.com");

  let controls = [];
  await step(`首行数据上方的控件不超过 ${MAX_CONTROLS} 个`, async () => {
    controls = await open();
    assert.ok(controls, "表格里有任务");
    fact("controls", { count: controls.length, list: controls });
    assert.ok(controls.length <= MAX_CONTROLS, `现在 ${controls.length} 个：${controls.join("、")}`);
  });

  await step("「新建」入口只有一个", () => {
    const create = controls.filter((name) => /^新建(任务|记录)?$/.test(name));
    assert.deepEqual(create.length, 1, create.join("、"));
  });

  await step("「更多」里收着项目群、分享、固定、编辑、删除，一个不少", async () => {
    await open();
    await more();
    const items = await page.eval(MENU);
    for (const want of [/项目群/, /分享到会话/, /固定/, /编辑/, /删除项目/]) assert.equal(items.filter((i) => want.test(i)).length, 1, `${want}：${items.join("、")}`);
  });

  for (const [item, title] of [["编辑", "编辑项目"], ["分享到会话", "分享到会话"], ["删除项目", "确定删除项目"]]) {
    await step(`从「更多」点「${item}」：对话框打开后留在屏幕上，不会随菜单一起消失`, async () => {
      await choose(item);
      assert.ok(await dialog(title), `没有出现「${title}」`);
      await page.waitForIdle();
      assert.ok(await dialog(title), `「${title}」又消失了`);
      assert.ok(await focusInDialog(), "焦点应该在对话框里");
      assert.equal(sql(`SELECT COUNT(*) AS n FROM "Project" WHERE id = ?`, [project.id])[0].n, 1, "只是打开确认框，项目还在");
    });
  }

  await step("「更多」用键盘也能操作：回车打开、方向键选、回车执行；按 Esc 关掉菜单或对话框，焦点都回到「更多」", async () => {
    const backOnMore = () => settle(page, `document.activeElement?.matches(${JSON.stringify(MORE)})`);
    await open();
    await page.eval(`${visible(MORE)}[0].focus()`);
    await page.press("Enter");
    await settle(page, `${MENU}.length > 0`);
    await page.press("Escape");
    assert.ok(await backOnMore(), "关掉菜单以后");
    await page.press("Enter");
    await settle(page, `${MENU}.length > 0`);
    for (let at = ""; !at.includes("编辑"); ) {
      if (at) await page.press("ArrowDown");
      const next = await settle(page, `(() => { const text = document.querySelector("[role=menuitem][data-highlighted]")?.innerText.trim(); return text !== ${JSON.stringify(at)} && text; })()`);
      assert.ok(next, `「${at}」下面没有选中别的`);
      at = next;
    }
    await page.press("Enter");
    assert.ok(await dialog("编辑项目"), "没有出现「编辑项目」");
    await page.waitForIdle();
    await page.press("Tab");
    assert.ok(await focusInDialog(), "按 Tab 焦点跑出了对话框");
    await page.press("Escape");
    assert.ok(await backOnMore(), "关掉对话框以后");
  });

  await step("从「更多」固定到侧边栏（或取消固定）：马上生效", async () => {
    const pinned = () => sql(`SELECT railPins FROM "User" WHERE email = 'admin@demo.com'`)[0].railPins.includes(project.id);
    const before = pinned();
    await choose(before ? "取消固定" : "固定到侧边栏");
    await page.waitForIdle();
    assert.equal(pinned(), !before);
  });

  await step("项目页没有「独立任务」视图，任务中心还有", async () => {
    await open();
    const tabs = `${visible("[data-view-tab]")}.map((e) => e.innerText.trim())`;
    const inProject = await page.eval(tabs);
    await page.goto("/pms/tasks");
    await settle(page, `${tabs}.length > 0`);
    assert.ok((await page.eval(tabs)).includes("独立任务"), "任务中心应保留");
    assert.ok(!inProject.includes("独立任务"), inProject.join("、"));
  });

  await step("手机上「更多操作」面板里还是这些操作", async () => {
    await resize(page, 390);
    await page.goto(`/pms/projects/${project.id}`);
    await page.click("aria=更多操作", TIMEOUT);
    await settle(page, `${visible("[role=dialog] button")}.length > 0`);
    const actions = await page.eval(`${visible("[role=dialog] button")}.map((e) => e.innerText.trim())`);
    for (const want of [/项目群/, /分享到会话/, /固定/, /编辑/, /删除项目/]) assert.ok(actions.some((a) => want.test(a)), `${want}：${actions.join("、")}`);
    assert.equal(await page.eval("document.documentElement.scrollWidth"), 390);
  });

  await step("只读的人（看得到项目、不能编辑任务）：没有任何新建入口，「更多」里没有编辑和删除", async () => {
    await signIn(ctx, "sales2@demo.com");
    await resize(page, 1440);
    // 行和卡片里的按钮是任务自己的标题，标题里可能也有「新建」
    const create = `${visible("[data-project-task-table] button")}.filter((e) => !e.closest("[data-db-row], [data-board-card]")).map((e) => e.innerText.trim() || e.title).filter((name) => /新建(?!视图)/.test(name))`;
    // T07 后默认页签是「我的任务」；这个只读账号没有分到任务，先切到「全部任务」再检查创建入口
    await page.goto(`/pms/projects/${project.id}?status=all`);
    await page.click(`css=[data-view-tab="preset_all"]`, TIMEOUT);
    const list = await settle(page, CONTROLS);
    assert.ok(list, "表格里有任务");
    assert.deepEqual([...list.filter((name) => name.startsWith("新建")), ...(await page.eval(create))], [], "顶栏、工具栏、表格末尾");
    await more();
    const items = await page.eval(MENU);
    for (const want of [/项目群/, /分享到会话/, /固定/]) assert.equal(items.filter((i) => want.test(i)).length, 1, `${want}：${items.join("、")}`);
    assert.deepEqual(items.filter((i) => /编辑|删除/.test(i)), []);
    await page.press("Escape");
    await page.click(`css=[data-view-tab="preset_board"]`, TIMEOUT);
    assert.ok(await settle(page, `document.querySelectorAll("[data-board-card]").length`), "看板里有任务");
    assert.deepEqual(await page.eval(create), [], "看板");
  });

  finish();
}
