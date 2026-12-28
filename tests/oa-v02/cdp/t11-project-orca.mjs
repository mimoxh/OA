// T11 真实浏览器走查之三：项目「代码与 Orca」——管理者的常驻派单列、普通成员只见共享内容、/orca 旧链接跳转。
// 种子库没有主机：launch 之后先跑一次夹具（PowerShell / bash 均可，DATABASE_URL 指向该实例的库）：
//   DATABASE_URL=file:./.verify-instances/slot0/oa.db AUTH_SECRET=<任意 32 位以上> node_modules/.bin/tsx tests/oa-v02/cdp/t11-orca-fixture.ts
import assert from "node:assert/strict";
import { recorder, settle, signIn, visible } from "../../oa-5tasks/cdp/steps.mjs";
import { clickAt, first, noOverflow, pause, rect, viewport } from "./t11-shared.mjs";

const TAB = first("[data-project-orca-tab]");

export default async function journey(ctx) {
  const { page, sql, fact } = ctx;
  const { step, finish } = recorder(ctx);
  const [binding] = sql(`SELECT b.projectId, b.orcaProjectRefId ref FROM "ProjectOrcaBinding" b JOIN "Project" p ON p.id = b.projectId WHERE p.code = 'PRJ0001'`);
  assert.ok(binding, "先跑 t11-orca-fixture.ts");
  const names = [...sql(`SELECT name FROM "OrcaBot"`), ...sql(`SELECT name FROM "OrcaHost"`)].map((r) => r.name).filter(Boolean);
  const url = `/pms/projects/${binding.projectId}?view=orca`;
  const open = async (width) => {
    await viewport(page, width);
    await page.goto(url);
    assert.ok(await settle(page, `!!${TAB}`), "应打开「代码与 Orca」");
  };

  await viewport(page, 1440);
  await signIn(ctx, "admin@demo.com");
  for (const w of [1440, 1920]) {
    await step(`管理者 ${w}：派单列在右侧常驻，滚动后仍可见；任务、会话、工作区都在`, async () => {
      await open(w);
      assert.ok(await settle(page, `${visible("[data-orca-project-task-row]")}.length > 0`, 15000), "派单列应有任务");
      await page.shot(`orca-manager-${w}`);
      await noOverflow(page, `管理者 ${w}`);
      const tab = await rect(page, TAB);
      const aside = await rect(page, first("[data-project-orca-dispatch]"));
      assert.ok(Math.abs(aside.right - tab.right) <= 2 && aside.x > tab.x + tab.w / 2, "派单列应在最右");
      for (const attr of ["data-project-orca-bots", "data-orca-project-sessions", "data-orca-readonly-worktrees"]) assert.ok(await page.eval(`${visible(`[${attr}]`)}.length`), attr);
      await page.eval(`(() => { let e = ${TAB}; while (e && !(e.scrollHeight > e.clientHeight + 40 && /auto|scroll/.test(getComputedStyle(e).overflowY))) e = e.parentElement; (e ?? document.scrollingElement).scrollTop = 700; })()`);
      await pause(page, 300);
      const panel = await rect(page, first("[data-orca-project-tasks]"));
      assert.ok(panel.y >= 0 && panel.y < 400, `滚动后派单列顶部在 ${panel.y}`);
      await page.shot(`orca-manager-${w}-scrolled`);
    });
  }
  await step("管理者：勾两条任务出现「批量交给 Bot」，打开的对话框列出这两条", async () => {
    await open(1440);
    await settle(page, `${visible("[data-orca-project-task-row]")}.length > 1`, 15000);
    const boxes = `${visible("[data-orca-project-task-row]")}.filter((e) => e.querySelector("[data-orca-project-task-handoff]")).map((e) => e.querySelector("input[type=checkbox]"))`;
    for (const i of [0, 1]) await clickAt(page, `(${boxes}[${i}] ?? null)`, `第 ${i + 1} 个任务`);
    await clickAt(page, first("[data-orca-batch-handoff]"), "批量交给 Bot");
    assert.ok(await settle(page, `${visible("[role=dialog]")}.length === 1`), "应打开交给 Bot 的对话框");
    await pause(page, 400);
    await page.shot("orca-batch-handoff");
    await page.press("Escape");
  });
  await step("/orca 里已绑定项目的旧链接跳到项目应用", async () => {
    await page.goto(`/orca?view=projects&project=${binding.ref}`);
    assert.ok(await settle(page, `location.pathname === "/pms/projects/${binding.projectId}" && location.search.includes("view=orca")`, 10000), "应跳到项目的「代码与 Orca」");
  });
  await step("进入项目时打开本人排在第一的视图，不是固定的「全部」或 Orca", async () => {
    await page.goto(`/pms/projects/${binding.projectId}`);
    await settle(page, `${visible("[data-view-tab]")}.length > 0`);
    const tabs = await page.eval(`${visible("[data-view-tab]")}.map((e) => ({ key: e.dataset.viewTab, on: e.classList.contains("text-ink") }))`);
    fact("viewTabs", tabs);
    assert.ok(tabs[0].on && tabs.filter((t) => t.on).length === 1, `第一个视图应是打开的：${JSON.stringify(tabs)}`);
  });

  await signIn(ctx, "dev@demo.com");
  for (const w of [1440, 1920, 390]) {
    await step(`普通成员 ${w}：只有仓库名和共享会话，页面源码里没有任何 Bot / 主机名`, async () => {
      await open(w);
      await pause(page, 500);
      await page.shot(`orca-member-${w}`);
      await noOverflow(page, `普通成员 ${w}`);
      assert.equal(await page.eval(`${TAB}.dataset.projectOrcaTab`), "shared");
      assert.equal(await page.eval(`document.querySelectorAll("[data-project-orca-dispatch],[data-project-orca-bots],[data-orca-project-sessions],[data-orca-readonly-worktrees]").length`), 0);
      assert.equal(await page.eval(`${visible("[data-project-orca-session]")}.length`), 1, "只有共享的那条会话");
      const html = await page.eval(`fetch(location.href, { cache: "no-store" }).then((r) => r.text()).then((t) => t + document.documentElement.outerHTML)`);
      assert.deepEqual(names.filter((n) => html.includes(n)), [], "普通成员收到的页面含有 Bot 或主机名");
      assert.ok(!html.includes("没有共享出来的会话"), "普通成员收到了未共享的会话");
    });
  }
  finish();
}
