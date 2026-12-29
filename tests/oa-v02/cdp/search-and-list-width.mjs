// Seam 4 真实浏览器走查：T08 项目应用统一搜索框（+ 顶部常驻搜索栏，项目页由它过滤任务）、T09 会话行去「…」与会话列表宽度拖拽。
// 只通过 UI 改状态；SQL 只做回读。运行方式见 .agents/skills/verify-oa/SKILL.md。
import assert from "node:assert/strict";
import { recorder, resize, settle, signIn, visible } from "../../oa-5tasks/cdp/steps.mjs";

const TIMEOUT = { timeout: 6000 };
const sleep = (page, ms) => page.eval(`new Promise((resolve) => setTimeout(resolve, ${ms}))`);
const overflowOk = `document.documentElement.scrollWidth <= window.innerWidth`;
const searchBox = `${visible("[data-search-box] input[role=searchbox]")}[0] ?? null`;
const topbarSearch = `${visible("[data-topbar-search] input[role=searchbox]")}[0] ?? null`;
const separator = `document.querySelector("[data-panel-resize]")`;
const paletteOpen = `!!${visible("[cmdk-input]")}[0]`;

function rectExpression(elementExpression) {
  return `(() => {
    const el = (${elementExpression});
    if (!el || !el.checkVisibility?.({ visibilityProperty: true })) return null;
    const r = el.getBoundingClientRect();
    return r.width && r.height ? { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height, left: r.left, right: r.right, top: r.top, bottom: r.bottom } : null;
  })()`;
}

/** 分隔条 aria-controls 指向的 aside（会话列表面板）的宽度；没有分隔条时取第一个 aside */
const listWidthExpr = `(() => {
  const sep = ${separator};
  const aside = sep ? document.getElementById(sep.getAttribute("aria-controls")) : document.querySelector("aside");
  return aside ? Math.round(aside.getBoundingClientRect().width) : null;
})()`;
/** ContextPanel 的 aside（页面上还有图标导航轨也是 aside，靠 data-panel-scroll 认准二级面板） */
const panelAside = `document.querySelector("[data-panel-scroll]")?.closest("aside") ?? null`;
/** aside 右侧兄弟（聊天列）的位置与宽度 */
const rightColExpr = `(() => {
  const sep = ${separator};
  const aside = sep ? document.getElementById(sep.getAttribute("aria-controls")) : document.querySelector("aside");
  const col = aside?.parentElement?.nextElementSibling;
  if (!aside || !col) return null;
  const a = aside.getBoundingClientRect();
  const c = col.getBoundingClientRect();
  return { asideRight: Math.round(a.right), colLeft: Math.round(c.left), colWidth: Math.round(c.width) };
})()`;

async function mouse(page, type, x, y, extra = {}) {
  await page.send("Input.dispatchMouseEvent", { type, x, y, button: "left", ...extra });
}
async function clickPoint(page, point) {
  await mouse(page, "mouseMoved", point.x, point.y);
  await mouse(page, "mousePressed", point.x, point.y, { clickCount: 1, buttons: 1 });
  await mouse(page, "mouseReleased", point.x, point.y, { clickCount: 1, buttons: 0 });
}
async function clickExpression(page, expression, why) {
  const point = await page.eval(rectExpression(expression));
  assert.ok(point, why);
  await clickPoint(page, point);
}

/** 以 trusted 鼠标事件拖动分隔条 dx 像素（多步 mouseMoved，buttons:1），返回拖动前后的列表宽度 */
async function dragSeparator(page, dx, { onDrag } = {}) {
  const before = await page.eval(listWidthExpr);
  const at = await page.eval(rectExpression(separator));
  assert.ok(at, "分隔条应可见");
  const y = at.y;
  await mouse(page, "mouseMoved", at.x, y);
  await mouse(page, "mousePressed", at.x, y, { clickCount: 1, buttons: 1 });
  for (const t of [0.2, 0.45, 0.7, 1]) {
    await mouse(page, "mouseMoved", at.x + dx * t, y, { buttons: 1 });
    await sleep(page, 40);
  }
  if (onDrag) await onDrag();
  await mouse(page, "mouseReleased", at.x + dx, y, { clickCount: 1, buttons: 0 });
  await sleep(page, 120);
  return { before, after: await page.eval(listWidthExpr) };
}

/** 行数稳定后再读：虚拟列表分批渲染，settle(行数>0) 抓到的是中间批次；连续两次采样相同才算数 */
async function stableRowCount(page) {
  let prev = -1;
  for (let i = 0; i < 20; i += 1) {
    const n = await page.eval(`${visible("[data-db-row]")}.length`);
    if (n > 0 && n === prev) return n;
    prev = n;
    await sleep(page, 250);
  }
  return prev;
}

export default async function journey(ctx) {
  const { page, sql, fact } = ctx;
  const { step, finish } = recorder(ctx);
  const [project] = sql(`SELECT id, name FROM "Project" WHERE code = 'PRJ0001'`);
  assert.ok(project, "种子应有 PRJ0001");
  const [task] = sql(`SELECT title FROM "Task" WHERE projectId = ? AND parentId IS NULL AND status != 'DONE' ORDER BY no LIMIT 1`, [project.id]);
  assert.ok(task, "PRJ0001 应有任务");
  const [me] = sql(`SELECT id FROM "User" WHERE email = 'pm@demo.com'`);
  fact("project", project);

  const storedWidth = `localStorage.getItem("oa.im.listWidth")`;
  const openProject = async () => {
    await page.goto(`/pms/projects/${project.id}?status=all`);
    await settle(page, `${visible("[data-view-tab]")}.length > 0`);
  };

  await resize(page, 1440);
  await signIn(ctx, "pm@demo.com");

  // ── T08：/pms 列表搜索 ──
  await step("1440 /pms：搜索框和顶部搜索栏都在；输入项目名过滤且 URL 带 q；清空恢复、焦点不丢", async () => {
    await page.goto("/pms");
    assert.ok(await settle(page, `!!(${searchBox})`), "项目列表应有搜索框");
    assert.equal(await page.eval(`document.querySelectorAll("[data-topbar-search]").length`), 1, "/pms 应有一条顶部搜索栏");
    const total = await page.eval(`${visible("[data-project-card]")}.length`);
    assert.ok(total >= 2, `种子项目数：${total}`);
    await page.shot("pms-search-before");
    const fragment = project.name.slice(0, 4);
    await clickExpression(page, searchBox, "搜索框可点");
    await page.type(fragment);
    assert.ok(await settle(page, `location.search.includes("q=")`, 4000), "输入后 URL 应带 q");
    await settle(page, `${visible("[data-project-card]")}.length < ${total}`, 4000);
    const filtered = await page.eval(`${visible("[data-project-card]")}.length`);
    assert.ok(filtered >= 1 && filtered < total, `过滤后 ${filtered} / ${total}`);
    await page.shot("pms-search-filtered");
    await clickExpression(page, `${visible('[data-search-box] button[aria-label="清空搜索"]')}[0] ?? null`, "清空按钮");
    assert.ok(await settle(page, `!location.search.includes("q=")`, 4000), "清空后 q 应从 URL 去掉");
    assert.equal(await page.eval(`${visible("[data-project-card]")}.length`), total, "清空后列表应恢复");
    assert.ok(await page.eval(`document.activeElement?.closest("[data-search-box]") !== null`), "清空后焦点应留在搜索框");
    await page.shot("pms-search-cleared");
  });

  await step("1440 /pms：防抖中点状态丸参数不丢；侧栏全部项目清空 q、history.back 后框与列表一致", async () => {
    await page.goto("/pms");
    assert.ok(await settle(page, `!!(${searchBox})`), "搜索框在");
    const total = await page.eval(`${visible("[data-project-card]")}.length`);
    assert.ok(total >= 2, `种子项目数：${total}`);
    const fragment = project.name.slice(0, 4);
    // 输入后 300ms 防抖还没发火就点状态丸：最终 URL 应同时带 status 与 q（apply 读触发当下的地址栏）
    await clickExpression(page, searchBox, "搜索框");
    await page.type(fragment);
    await clickExpression(
      page,
      `${visible("button")}.find((e) => e.innerText.includes("进行中")) ?? null`,
      "进行中状态丸",
    );
    assert.ok(await settle(page, `location.search.includes("q=")`, 4000), "防抖落地后 URL 应带 q");
    assert.ok(await page.eval(`location.search.includes("status=ACTIVE")`), `状态丸的参数应保住：${await page.eval("location.search")}`);
    assert.equal(await page.eval(`(${searchBox})?.value`), fragment, "输入文字不应被状态丸的导航冲掉");
    await page.shot("pms-pill-during-debounce");

    // 侧栏「全部项目」→ q 掉了框要空；history.back → q 回来框也要回来，且和列表一致
    await clickExpression(page, `${visible('[data-panel-scroll] a[href="/pms"]')}[0] ?? null`, "侧栏全部项目");
    assert.ok(await settle(page, `!location.search.includes("q=")`, 4000), "全部项目应去掉 q");
    assert.equal(await page.eval(`(${searchBox})?.value`), "", "框应跟着空");
    assert.equal(await page.eval(`${visible("[data-project-card]")}.length`), total, "列表应恢复全量");
    await page.eval("history.back()");
    assert.ok(await settle(page, `location.search.includes("q=")`, 4000), "后退应带回 q");
    assert.ok(
      await settle(page, `(${searchBox})?.value === ${JSON.stringify(fragment)}`, 3000),
      `后退后框应回「${fragment}」（stale written 不应吞掉外部 q）`,
    );
    // 框随地址立即更新，列表随后一帧才换
    await settle(page, `${visible("[data-project-card]")}.length < ${total}`, 3000);
    const backCount = await page.eval(`${visible("[data-project-card]")}.length`);
    assert.ok(backCount >= 1 && backCount < total, `后退后列表应过滤：${backCount} / ${total}`);
    await page.shot("pms-history-back-adopted");
    await page.goto("/pms");
  });

  // ── T08：项目任务表搜索 ──
  await step("1440 项目页 preset_all + status=all：顶部搜索栏默认「当前项目」，输入任务标题过滤表格；Enter 带关键词打开全局面板；Esc 恢复行数；不溢出不相叠", async () => {
    await openProject();
    await page.click(`css=[data-view-tab="preset_all"]`, TIMEOUT);
    assert.ok(await settle(page, `${visible("[data-db-row]")}.length > 0`), "任务表应有行");
    assert.ok(await settle(page, `!!(${topbarSearch})`), "顶部应有搜索栏");
    assert.ok(!(await page.eval(`!!(${searchBox})`)), "任务工具栏不再有第二个搜索框");
    assert.match(await page.eval(`document.querySelector("[data-topbar-search] [data-search-scope]")?.innerText ?? ""`), /当前项目/);
    const rows = await stableRowCount(page);
    const boxRect = await page.eval(rectExpression(topbarSearch));
    assert.ok(boxRect, "搜索框有尺寸");
    const overlap = await page.eval(`(() => {
      const box = (${topbarSearch}).closest("[data-topbar-search]");
      const br = box.getBoundingClientRect();
      return [...box.parentElement.querySelectorAll("button, a, select")].filter((e) => !box.contains(e) && e.checkVisibility?.({ visibilityProperty: true })).some((e) => {
        const r = e.getBoundingClientRect();
        return r.width && r.height && r.left < br.right - 1 && r.right > br.left + 1 && r.top < br.bottom - 1 && r.bottom > br.top + 1;
      });
    })()`);
    assert.ok(!overlap, "搜索栏不应与顶栏其他控件相叠");
    await clickExpression(page, topbarSearch, "顶部搜索栏");
    await page.type(task.title.slice(0, 4));
    await settle(page, `${visible("[data-db-row]")}.length !== ${rows}`, 3000);
    const filteredRows = await page.eval(`${visible("[data-db-row]")}.length`);
    assert.ok(filteredRows < rows, `过滤后 ${filteredRows} / ${rows}`);
    await page.shot("project-task-search-filtered");
    await page.press("Enter");
    assert.ok(await settle(page, paletteOpen, 3000), "Enter 应打开全局搜索面板");
    assert.equal(await page.eval(`document.querySelector("[cmdk-input]").value`), task.title.slice(0, 4), "面板带入关键词");
    await page.press("Escape");
    assert.ok(await settle(page, `!(${paletteOpen})`, 3000), "Escape 关闭面板");
    await clickExpression(page, topbarSearch, "顶部搜索栏");
    await page.press("Escape");
    assert.ok(await settle(page, `${visible("[data-db-row]")}.length === ${rows}`, 3000), "Esc 后行数应恢复");
    assert.equal(await page.eval(`(${topbarSearch})?.value ?? null`), "", "Esc 应清空输入");
    assert.ok(await page.eval(overflowOk), `项目页横向溢出：${await page.eval("document.documentElement.scrollWidth")}`);
    await page.shot("project-task-search-esc");
  });

  await step("1440 /pms/tasks：搜索框过滤与清空；/pms/my-tasks 有搜索框和顶部搜索栏", async () => {
    await page.goto("/pms/tasks?view=preset_all");
    assert.ok(await settle(page, `${visible("[data-db-row]")}.length > 0`), "任务中心应有行");
    assert.ok(await settle(page, `!!(${searchBox})`), "任务中心应有搜索框");
    const rows = await stableRowCount(page);
    await clickExpression(page, searchBox, "任务中心搜索框");
    await page.type(task.title.slice(0, 4));
    await settle(page, `${visible("[data-db-row]")}.length !== ${rows}`, 3000);
    assert.ok((await page.eval(`${visible("[data-db-row]")}.length`)) < rows, "任务中心过滤生效");
    await page.shot("tasks-center-filtered");
    await clickExpression(page, `${visible('[data-search-box] button[aria-label="清空搜索"]')}[0] ?? null`, "清空按钮");
    assert.ok(await settle(page, `${visible("[data-db-row]")}.length === ${rows}`, 3000), "清空后行数恢复");
    assert.equal(await page.eval(`document.querySelectorAll("[data-topbar-search]").length`), 1, "/pms/tasks 应有一条顶部搜索栏");

    await page.goto("/pms/my-tasks");
    assert.ok(await settle(page, `!!(${searchBox})`), "我的任务应有搜索框");
    assert.equal(await page.eval(`document.querySelectorAll("[data-topbar-search]").length`), 1, "/pms/my-tasks 应有一条顶部搜索栏");
    await page.shot("my-tasks-search-box");
  });

  await step("项目应用里 Ctrl+K 仍能打开全局搜索面板，Escape 关闭", async () => {
    await page.goto("/pms/tasks");
    await settle(page, `!!document.querySelector("[data-task-center]")`);
    await page.press("k", { modifiers: 2 });
    assert.ok(await settle(page, paletteOpen, 3000), "Ctrl+K 应打开全局搜索面板");
    await page.shot("palette-in-pms");
    await page.press("Escape");
    assert.ok(await settle(page, `!(${paletteOpen})`, 3000), "Escape 应关闭面板");
  });

  await step("/work 与 /crm/customers：顶部搜索栏在，输入后回车打开全局搜索面板", async () => {
    for (const path of ["/work", "/crm/customers"]) {
      await page.goto(path);
      assert.ok(await settle(page, `!!(${topbarSearch})`), `${path} 应有顶部搜索栏`);
      await page.shot(`topbar-trigger-${path.split("/")[1]}`);
    }
    await clickExpression(page, topbarSearch, "顶部搜索栏");
    await page.type("协作");
    await page.press("Enter");
    assert.ok(await settle(page, paletteOpen, 3000), "回车应打开面板");
    assert.equal(await page.eval(`document.querySelector("[cmdk-input]").value`), "协作", "面板带入关键词");
    await page.shot("palette-from-trigger");
    await page.press("Escape");
  });

  await step("390 手机：/pms、项目页、/pms/tasks 搜索框可见且宽于 300，过滤生效，零横向溢出", async () => {
    try {
      await resize(page, 390);
      for (const [name, open] of [
        ["pms", async () => page.goto("/pms")],
        ["project", openProject],
        ["tasks", async () => page.goto("/pms/tasks")],
      ]) {
        await open();
        assert.ok(await settle(page, `!!(${searchBox})`, 6000), `${name} 手机布局应有搜索框`);
        const rect = await page.eval(rectExpression(searchBox));
        assert.ok(rect, `${name} 搜索框尺寸`);
        assert.ok(rect.width > 300, `${name} 搜索框宽 ${rect.width} 应 > 300`);
        assert.ok(rect.left >= 0 && rect.right <= 390 + 1, `${name} 搜索框应落在视口内`);
        assert.ok(await page.eval(overflowOk), `${name} 横向溢出：${await page.eval("document.documentElement.scrollWidth")}`);
        await page.shot(`mobile-search-${name}`);
      }
      await openProject();
      assert.ok(await settle(page, `!!(${searchBox}) && ${visible("[data-mobile-task-list]")}.some((e) => e.innerText.includes(${JSON.stringify(task.title)}))`), "手机任务列表应有这条任务");
      const listed = `(${visible("[data-mobile-task-list]")}[0]?.innerText ?? "").split("\\n").filter(Boolean).length`;
      const full = await page.eval(listed);
      await clickExpression(page, searchBox, "手机搜索框");
      await page.type(task.title);
      assert.ok(await settle(page, `${listed} < ${full}`, 3000), "手机上输入后列表应变短");
      assert.ok(await page.eval(`${visible("[data-mobile-task-list]")}[0].innerText.includes(${JSON.stringify(task.title)})`), "匹配的任务还在");
      await page.shot("mobile-search-typing");
      await clickExpression(page, `${visible('[data-search-box] button[aria-label="清空搜索"]')}[0] ?? null`, "手机清空按钮");
      assert.ok(await settle(page, `${listed} === ${full}`, 3000), "清空后列表应恢复");
    } finally {
      await resize(page, 1440);
    }
  });

  // ── T09：会话行与右键菜单 ──
  await step("1440 /messages：悬停行没有「…」按钮；右键菜单置顶/取消置顶以数据库为准", async () => {
    await page.goto("/messages");
    assert.ok(await settle(page, `${visible("[data-conv-row]")}.length > 0`), "应有会话行");
    const [unpinned] = sql(
      `SELECT m.conversationId AS id FROM "ConversationMember" m JOIN "Conversation" c ON c.id = m.conversationId WHERE m.userId = ? AND m.pinned = 0 AND c.type = 'GROUP' LIMIT 1`,
      [me.id],
    );
    assert.ok(unpinned, "应有一个未置顶的群聊");
    const convId = unpinned.id;
    // 置顶后行会换位置，始终按会话 id 找它
    const rowExpr = `document.querySelector('[data-conv-row="${convId}"]')`;
    fact("convId", convId);
    const at = await page.eval(rectExpression(rowExpr));
    assert.ok(at, "会话行位置");
    await mouse(page, "mouseMoved", at.x, at.y);
    await sleep(page, 350);
    const hoverButtons = await page.eval(`(() => {
      const row = ${rowExpr};
      return [...row.querySelectorAll("button")].filter((b) => b.checkVisibility?.({ visibilityProperty: true })).length;
    })()`);
    assert.equal(hoverButtons, 0, "悬停后行内不应出现任何按钮");
    assert.equal(await page.eval(`${rowExpr}.querySelectorAll('[aria-label="会话操作"], [aria-haspopup="menu"]').length`), 0, "不应有「…」菜单触发器");
    await page.shot("messages-row-hover");

    const pinnedOf = () => sql(`SELECT pinned FROM "ConversationMember" WHERE conversationId = ? AND userId = ?`, [convId, me.id])[0]?.pinned;
    const rightClickRow = async () => {
      const point = await page.eval(rectExpression(rowExpr));
      await mouse(page, "mouseMoved", point.x, point.y);
      for (const type of ["mousePressed", "mouseReleased"]) await page.send("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, button: "right", clickCount: 1 });
      assert.ok(await settle(page, `${visible("[role=menuitem]")}.length > 0`, 3000), "右键应打开菜单");
    };
    await rightClickRow();
    const menuText = await page.eval(`${visible("[role=menuitem]")}.map((e) => e.innerText.trim()).join("|")`);
    for (const label of ["置顶会话", "免打扰", "标记为", "从列表移除"]) assert.ok(menuText.includes(label), `菜单应有「${label}」：${menuText}`);
    await sleep(page, 250);
    await page.shot("messages-context-menu");
    await clickExpression(page, `${visible("[role=menuitem]")}.find((e) => e.innerText.trim() === "置顶会话") ?? null`, "置顶会话");
    await sleep(page, 300);
    assert.equal(Number(pinnedOf()), 1, "置顶后数据库 pinned 应为 1");

    await rightClickRow();
    await clickExpression(page, `${visible("[role=menuitem]")}.find((e) => e.innerText.trim() === "取消置顶") ?? null`, "取消置顶");
    await sleep(page, 300);
    assert.equal(Number(pinnedOf()), 0, "取消置顶后数据库 pinned 应为 0（状态复原）");
  });

  // ── T09：拖拽调宽 ──
  await step("默认 256；拖 +120 到 376，localStorage 落「376」；刷新与进入会话后保持，右列贴着列表", async () => {
    await page.goto("/messages");
    assert.ok(await settle(page, `!!(${separator})`, 4000), "桌面应有宽度分隔条");
    assert.equal(await page.eval(listWidthExpr), 256, "默认宽度 256");
    await page.shot("list-width-default");
    let during = null;
    const { after } = await dragSeparator(page, 120, { onDrag: async () => (during = true) && page.shot("list-width-dragging") });
    assert.ok(during, "拖动过程截图");
    assert.ok(Math.abs(after - 376) <= 1, `拖后宽度 ${after} 应为 376±1`);
    assert.equal(await page.eval(storedWidth), "376", "localStorage 应落 376");
    await page.shot("list-width-376");

    await page.goto("/messages");
    await settle(page, `!!(${separator})`);
    assert.equal(await page.eval(listWidthExpr), 376, "刷新后宽度应保持");
    await page.shot("list-width-after-reload");

    await clickExpression(page, `${visible("[data-conv-row] a")}[0]`, "进入第一个会话");
    await settle(page, `location.pathname.startsWith("/messages/") && location.pathname !== "/messages"`);
    assert.equal(await page.eval(listWidthExpr), 376, "会话里宽度应保持");
    const cols = await page.eval(rightColExpr);
    assert.ok(cols, "左右两栏的位置");
    assert.ok(Math.abs(cols.colLeft - cols.asideRight) <= 2, `右列应从列表右缘开始：${JSON.stringify(cols)}`);
    await page.shot("list-width-in-conversation");
    await page.goto("/messages");
  });

  await step("拖到极右 480、极左 220（夹紧）；双击恢复 256 并移除存储键", async () => {
    assert.ok(await settle(page, `!!(${separator})`), "分隔条在");
    let midRight = null;
    const right = await dragSeparator(page, 1000, { onDrag: async () => { midRight = await page.eval(listWidthExpr); } });
    assert.equal(midRight, 480, "拖到极右的中途就应夹在 480（不能先冲出去再弹回）");
    assert.equal(right.after, 480, "极右应夹到 480");
    let midLeft = null;
    const left = await dragSeparator(page, -1000, { onDrag: async () => { midLeft = await page.eval(listWidthExpr); } });
    assert.equal(midLeft, 220, "拖到极左的中途就应夹在 220");
    assert.equal(left.after, 220, "极左应夹到 220");
    await page.shot("list-width-clamped-220");
    const at = await page.eval(rectExpression(separator));
    assert.ok(at, "分隔条位置");
    for (const clickCount of [1, 2]) {
      await mouse(page, "mousePressed", at.x, at.y, { clickCount, buttons: 1 });
      await mouse(page, "mouseReleased", at.x, at.y, { clickCount, buttons: 0 });
    }
    await sleep(page, 200);
    assert.equal(await page.eval(listWidthExpr), 256, "双击应恢复默认 256");
    assert.equal(await page.eval(storedWidth), null, "双击后存储键应移除");
    await page.shot("list-width-dblclick-reset");
  });

  await step("键盘调宽：ArrowRight +16、Shift+ArrowLeft -48 并夹紧、Home/End 到端点，aria-valuenow 跟随", async () => {
    await clickExpression(page, separator, "点击聚焦分隔条");
    assert.ok(await page.eval(`document.activeElement?.matches("[data-panel-resize]")`), "分隔条应获得焦点");
    const widthAndNow = `(() => ({ w: ${listWidthExpr}, now: ${separator}?.getAttribute("aria-valuenow") }))()`;
    const expectWidth = async (w, why) => {
      const state = await page.eval(widthAndNow);
      assert.equal(state.w, w, why);
      assert.equal(Number(state.now), w, `aria-valuenow 应跟随：${why}`);
    };
    await expectWidth(256, "起点是默认宽度");
    await page.press("ArrowRight");
    await expectWidth(272, "ArrowRight +16");
    await page.press("ArrowLeft", { modifiers: 8 });
    await expectWidth(224, "Shift+ArrowLeft -48");
    await page.press("ArrowLeft", { modifiers: 8 });
    await expectWidth(220, "再 Shift+ArrowLeft 夹到 220");
    await page.press("End");
    await expectWidth(480, "End 到最大");
    await page.press("Home");
    await expectWidth(220, "Home 到最小");
    assert.equal(await page.eval(storedWidth), "220", "键盘调整也应持久化");
    await page.shot("list-width-keyboard");
  });

  await step("820px 视口 + 已存 480：面板压缩、右列 ≥ 400 不溢出；回到 1440 恢复 480", async () => {
    await page.press("End");
    await sleep(page, 150);
    assert.equal(await page.eval(storedWidth), "480", "先存到 480");
    await clickExpression(page, `${visible("[data-conv-row] a")}[0]`, "进入一个会话");
    await settle(page, `location.pathname !== "/messages"`);
    await page.send("Emulation.setDeviceMetricsOverride", { width: 820, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(page, 300);
    const cols = await page.eval(rightColExpr);
    assert.ok(cols, "820 下两栏位置");
    assert.ok(cols.colWidth >= 400, `820 下右列 ${cols.colWidth} 应 ≥ 400`);
    assert.ok((await page.eval(listWidthExpr)) < 480, "820 下面板应被压缩");
    assert.ok(await page.eval(overflowOk), "820 下不应横向溢出");
    await page.shot("list-width-820-compressed");
    assert.equal(await page.eval(storedWidth), "480", "压缩不能改写已存的偏好");
    await resize(page, 1440);
    await sleep(page, 300);
    assert.equal(await page.eval(listWidthExpr), 480, "回到 1440 应恢复 480");
    assert.ok(cols.colWidth >= 400);
    await page.goto("/messages");
  });

  await step("收起面板隐藏分隔条；展开带回已存宽度", async () => {
    assert.ok(await settle(page, `!!(${separator})`), "分隔条在");
    const asideRect = await page.eval(rectExpression(panelAside));
    assert.ok(asideRect, "面板位置");
    await mouse(page, "mouseMoved", asideRect.x, asideRect.top + 30);
    await sleep(page, 300);
    await clickExpression(page, `${visible('button[aria-label="收起面板"]')}[0] ?? null`, "收起面板按钮");
    await sleep(page, 300);
    assert.equal(await page.eval(`document.querySelectorAll("[data-panel-resize]").length`), 0, "收起后不应有分隔条");
    await page.shot("list-width-collapsed");
    await clickExpression(page, `${visible('button[aria-label="展开面板"]')}[0] ?? null`, "展开面板按钮");
    await sleep(page, 300);
    assert.equal(await page.eval(listWidthExpr), 480, "展开后应带回已存的 480");
    assert.ok(await settle(page, `!!(${separator})`), "展开后分隔条回来");
    await page.shot("list-width-expanded");
  });

  await step("/contacts：有自己的分隔条，宽度不受消息列表影响", async () => {
    await page.goto("/contacts");
    assert.ok(await settle(page, `!!document.querySelector("[data-panel-resize='oa.panel.contacts.width']")`), "通讯录有自己的分隔条");
    assert.notEqual(await page.eval(`Math.round((${panelAside})?.getBoundingClientRect().width ?? 0)`), 480, "没有沿用消息列表存下的 480");
    await page.shot("contacts-own-separator");
  });

  await step("390 /messages：分隔条隐藏、列表满宽 390、无「…」；长按出 ActionSheet；点进会话满宽", async () => {
    try {
      await resize(page, 390);
      await page.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
      await page.goto("/messages");
      assert.ok(await settle(page, `${visible("[data-conv-row]")}.length > 0`), "手机上应有会话列表");
      assert.ok(!(await page.eval(`(${separator})?.checkVisibility?.({ visibilityProperty: true }) ?? false`)), "手机上分隔条不可见");
      assert.equal(await page.eval(`Math.round((${panelAside})?.getBoundingClientRect().width ?? 0)`), 390, "列表应满宽");
      assert.ok(await page.eval(overflowOk), "手机 /messages 不应横向溢出");
      assert.equal(await page.eval(`${visible("[data-conv-row]")}[0].querySelectorAll("button").length`), 0, "手机上也没有「…」按钮");
      await page.shot("mobile-messages-list");

      const rowExpr = `${visible("[data-conv-row]")}[0]`;
      const at = await page.eval(rectExpression(rowExpr));
      assert.ok(at, "会话行位置");
      await page.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: at.x, y: at.y, id: 1 }] });
      await sleep(page, 600);
      await page.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      assert.ok(await settle(page, `${visible("[role=dialog]")}.some((e) => e.innerText.includes("置顶会话"))`, 3000), "长按应打开 ActionSheet");
      const sheetText = await page.eval(`${visible("[role=dialog]")}.at(-1)?.innerText ?? ""`);
      for (const label of ["置顶会话", "免打扰", "标记为", "从列表移除"]) assert.ok(sheetText.includes(label), `ActionSheet 应有「${label}」`);
      await page.shot("mobile-longpress-sheet");
      await page.press("Escape");
      assert.ok(await settle(page, `!${visible("[role=dialog]")}.length`, 3000), "Escape 应关掉 ActionSheet");
      await sleep(page, 250);

      await page.send("Emulation.setTouchEmulationEnabled", { enabled: false });
      // 长按过的那一行还挂着 useLongPress 的吞点击标记（合成 click 落在 ActionSheet 遮罩上没被消耗），换一行点
      await clickExpression(page, `${visible("[data-conv-row] a")}[1]`, "点进会话");
      assert.ok(await settle(page, `location.pathname.startsWith("/messages/") && location.pathname !== "/messages"`), "点击应进入会话");
      await sleep(page, 300);
      assert.ok(await page.eval(overflowOk), "手机会话页不应横向溢出");
      assert.equal(await page.eval(`(${panelAside})?.checkVisibility?.({ visibilityProperty: true }) ?? false`), false, "会话里列表应隐藏");
      await page.shot("mobile-conversation-fullwidth");
    } finally {
      await resize(page, 1440);
    }
  });

  await step("收尾：宽度偏好还原成默认（移除存储键）", async () => {
    await page.goto("/messages");
    assert.ok(await settle(page, `!!(${separator})`), "分隔条在");
    const at = await page.eval(rectExpression(separator));
    assert.ok(at, "分隔条位置");
    for (const clickCount of [1, 2]) {
      await mouse(page, "mousePressed", at.x, at.y, { clickCount, buttons: 1 });
      await mouse(page, "mouseReleased", at.x, at.y, { clickCount, buttons: 0 });
    }
    await sleep(page, 200);
    assert.equal(await page.eval(storedWidth), null, "存储键已移除");
  });

  finish();
}
