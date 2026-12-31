// OA 工作流 v2 #103 浏览器走查：左侧导航「更多」的拖入、拖出、排序、拒收、刷新后保留、键盘操作、恢复默认，以及 390px 手机布局。
//   node .agents/skills/verify-oa/scripts/oa-verify.mjs launch --slot 3
//   node .agents/skills/verify-oa/scripts/oa-verify.mjs drive tests/shell/cdp/rail-more.mjs --slot 3
import { waitUntil } from "../../wait.ts";

// 只认打开着的面板，正在收起的不算
const PANEL = '[data-rail-more-panel][data-state="open"]';
const ALT = 1;

export default async function journey({ page, login, actor, sql, fact, assert }) {
  const ids = (p, root) => p.eval(`[...document.querySelectorAll(${JSON.stringify(root + " [data-rail-item]")})].map((el) => el.dataset.railItem)`);
  const main = () => ids(page, ".oa-rail");
  const more = () => ids(page, PANEL);
  const panelOpen = () => page.eval(`!!document.querySelector(${JSON.stringify(PANEL)})`);
  const settled = (selector) =>
    page.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      return !!el && el.getAnimations({ subtree: true }).every((a) => a.playState !== "running" || a.effect.getTiming().iterations === Infinity);
    })()`);
  const focused = () => page.eval(`document.activeElement?.closest('[data-rail-item]')?.dataset.railItem ?? null`);
  const saved = () => sql(`SELECT railOrder, railMore FROM "User" WHERE email = 'admin@demo.com'`)[0];
  const until = async (what, fn) => {
    const ok = await waitUntil(fn, what, 15_000).then(() => true, () => false);
    assert(ok, ok ? what : `${what}（主栏 ${await main()}；更多 ${await more()}；库 ${JSON.stringify(saved())}）`);
  };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const point = (id, at = 0.5) =>
    page.eval(`(() => { const r = document.querySelector('[data-rail-item="${id}"]').getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height * ${at}) }; })()`);

  /** 用真实的鼠标与拖放输入拖动；to 逐个经过，在每一处停到 ready 成立，最后一个是落点 */
  const drag = async (id, to, shot) => {
    const from = await point(id);
    await page.send("Input.setInterceptDrags", { enabled: true });
    let data;
    const onDrag = (m) => {
      if (m.method === "Input.dragIntercepted") data = m.params.data;
    };
    page.listeners.add(onDrag);
    try {
      const mouse = (type, x, y) => page.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 });
      await mouse("mousePressed", from.x, from.y);
      for (const d of [4, 10, 16]) await mouse("mouseMoved", from.x, from.y + d);
      await waitUntil(() => data, `开始拖动 ${id}`, 5000);
      let p;
      const dragOver = () => page.send("Input.dispatchDragEvent", { type: "dragOver", ...p, data });
      for (const [target, at, ready = () => true] of to) {
        p = await point(target, at);
        await page.send("Input.dispatchDragEvent", { type: "dragEnter", ...p, data });
        const over = async () => {
          await dragOver();
          return ready();
        };
        await waitUntil(over, `拖到 ${target}`, 5000);
      }
      if (shot) await page.shot(shot);
      // 真实拖动时 dragover 一直在发；截图期间停了，放下前补一次
      await dragOver();
      await page.send("Input.dispatchDragEvent", { type: "drop", ...p, data });
      await mouse("mouseReleased", p.x, p.y);
    } finally {
      page.listeners.delete(onDrag);
      await page.send("Input.setInterceptDrags", { enabled: false });
    }
  };
  const openMore = async () => {
    if (!(await panelOpen())) await page.click(`css=[data-rail-item="@more"] button`);
    await page.waitFor(`css=${PANEL}`);
  };

  // 默认
  await login();
  page.timeout = 20_000;
  await page.goto("/work");
  await page.waitFor(`css=[data-rail-item="@more"]`);
  // 同一个实例上重跑时先回到默认
  await openMore();
  if (await page.eval(`!document.querySelector('[data-rail-reset]').disabled`)) await page.click("css=[data-rail-reset]");
  await until("从未设置时库里是 NULL", async () => saved().railMore === null);
  const initial = await main();
  assert(!initial.includes("@workflows") && initial.at(-1) === "@more", `工作流默认不在主栏，「更多」在最后（${initial}）`);
  await openMore();
  assert(same(await more(), ["@workflows"]), "工作流默认在「更多」里");
  await page.shot("01-default-more");
  await page.click(`css=${PANEL} a[href="/workflows"]`);
  await page.waitForUrl(/\/workflows$/);
  assert(!(await panelOpen()), "点击入口后面板关闭");
  assert(await page.eval(`!!document.querySelector('[data-rail-item="@more"] .oa-nav-selected') && !document.querySelector('[data-rail-item="@studio"] .oa-nav-selected')`), "在工作流页面时高亮「更多」，不高亮「AI 协作」");
  await page.shot("02-workflows-active");

  // 拖入：直接放在按钮上
  await drag("@contacts", [["@more", 0.5]], "03-drag-onto-more");
  await until("通讯录拖进「更多」并保存", async () => !(await main()).includes("@contacts") && same(JSON.parse(saved().railMore ?? "null"), ["@workflows", "@contacts"]));
  // 拖入：停留后面板打开，放到指定位置
  await drag("@calendar", [["@more", 0.5, () => settled(PANEL)], ["@workflows", 0.2]], "04-drag-into-panel");
  await until("停留后面板打开，日历放在工作流前面", async () => same(await more(), ["@calendar", "@workflows", "@contacts"]));

  // 「更多」里排序、拖出到指定位置
  await openMore();
  await drag("@contacts", [["@calendar", 0.2]]);
  await until("「更多」里排序", async () => same(await more(), ["@contacts", "@calendar", "@workflows"]));
  await drag("@workflows", [["@work", 0.2]], "05-drag-out");
  await until("工作流拖到工作台前面", async () => {
    const m = await main();
    return m.includes("@workflows") && m[m.indexOf("@workflows") + 1] === "@work";
  });
  // 主栏排序
  await drag("@docs", [["@inbox", 0.2]]);
  await until("主栏排序并保存", async () => {
    const order = JSON.parse(saved().railOrder);
    return (await main()).indexOf("@docs") === (await main()).indexOf("@inbox") - 1 && order.indexOf("@docs") === order.indexOf("@inbox") - 1;
  });

  // 拒收
  const beforeRefuse = [await main(), saved()];
  await drag("@messages", [["@more", 0.5]]);
  await page.waitForText("「消息」固定在主栏");
  await page.shot("06-refuse-messages");
  assert(same([await main(), saved()], beforeRefuse), "消息被拒收，布局与库都不变");

  // 刷新后保留
  const kept = await main();
  await page.goto("/work");
  await page.waitFor(`css=[data-rail-item="@more"]`);
  assert(same(await main(), kept), "刷新后主栏顺序不变");
  await openMore();
  assert(same(await more(), ["@contacts", "@calendar"]), "刷新后「更多」不变");
  await page.shot("07-after-reload");
  await page.press("Escape");
  await until("Esc 关闭面板", async () => !(await panelOpen()));

  // 键盘
  const focus = (id) => page.eval(`document.querySelector('[data-rail-item="${id}"] :is(a, button)').focus()`);
  await focus("@work");
  await page.press("ArrowUp", { modifiers: ALT });
  await until("Alt+↑ 上移，焦点跟着走", async () => (await main()).indexOf("@work") === kept.indexOf("@work") - 1 && (await focused()) === "@work");
  await page.press("ArrowDown", { modifiers: ALT });
  await until("Alt+↓ 移回原位", async () => same(await main(), kept) && (await focused()) === "@work");
  await page.press("m", { modifiers: ALT });
  await until("Alt+M 收进「更多」，焦点到「更多」按钮", async () => !(await main()).includes("@work") && (await focused()) === "@more");
  await page.press("Enter");
  await page.waitFor(`css=${PANEL}`);
  await focus("@work");
  await page.press("ArrowUp", { modifiers: ALT });
  await until("面板里 Alt+↑ 排序", async () => same(await more(), ["@contacts", "@work", "@calendar"]) && (await focused()) === "@work");
  await page.shot("08-keyboard-panel");
  await page.press("m", { modifiers: ALT });
  await until("面板里 Alt+M 移到主栏，焦点跟到主栏", async () => (await main()).includes("@work") && (await focused()) === "@work");
  await focus("@messages");
  await page.press("m", { modifiers: ALT });
  assert((await main()).includes("@messages"), "键盘也不能收起消息");

  // 全部移出 → []，刷新后仍为空
  for (const id of ["@contacts", "@calendar"]) {
    await openMore();
    await focus(id);
    await page.press("m", { modifiers: ALT });
    await until(`移出 ${id}`, async () => (await main()).includes(id));
  }
  await until("全部移出保存为空数组", async () => saved().railMore === "[]");
  await page.goto("/work");
  await openMore();
  assert(same(await more(), []), "刷新后「更多」仍是空的，没有退回默认");
  await page.shot("09-empty");

  // 恢复默认
  await page.click("css=[data-rail-reset]");
  await until("恢复默认：库里回到 NULL 与空顺序", async () => saved().railMore === null && saved().railOrder === "[]" && same(await more(), ["@workflows"]));
  assert(same(await main(), initial), "主栏回到最初的样子");
  await page.shot("10-reset");
  await page.press("Escape");
  await until("收起面板", async () => !(await panelOpen()));

  // 展开的侧边栏
  // next dev 的调试按钮盖住了它，用键盘按
  await page.eval(`document.querySelector("[data-rail-toggle]").focus()`);
  await page.press("Enter");
  await openMore();
  await until("展开的侧边栏里面板打开，动画结束", async () => (await page.eval(`document.querySelector(".oa-floating-rail").getBoundingClientRect().width >= 248`)) && (await settled(PANEL)));
  await page.shot("11-expanded");
  await page.press("Escape");

  // 没有权限的成员看不到工作流
  const sales = await actor("sales", "sales@demo.com");
  await sales.goto("/work");
  await sales.waitFor(`css=[data-rail-item="@more"]`);
  await sales.click(`css=[data-rail-item="@more"] button`);
  await sales.waitFor(`css=${PANEL}`);
  assert(!(await sales.eval(`!!document.querySelector('[data-rail-item="@workflows"], .oa-rail a[href="/workflows"]')`)), "没有 workflow:view 的成员看不到工作流");
  await sales.shot("12-no-permission");

  // 手机布局
  await page.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await page.goto("/work");
  await page.waitFor(`css=nav[aria-label="主导航"]`);
  const phone = await page.eval(`(() => {
    const nav = document.querySelector('nav[aria-label="主导航"]');
    const box = nav.getBoundingClientRect();
    return { tabs: [...nav.querySelectorAll('a')].map((a) => a.getAttribute('href')), bottom: Math.round(box.bottom), width: Math.round(box.width), scroll: document.documentElement.scrollWidth, rail: document.querySelector('.oa-floating-rail').getBoundingClientRect().width };
  })()`);
  fact("phone", phone);
  assert(same(phone, { tabs: ["/messages", "/contacts", "/work", "/me"], bottom: 844, width: 390, scroll: 390, rail: 0 }), `390px：四个标签贴底、左侧栏隐藏、没有横向溢出（${JSON.stringify(phone)}）`);
  await page.shot("13-phone");
}
