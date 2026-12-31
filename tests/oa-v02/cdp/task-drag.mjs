// 真实浏览器走查：任务拖拽排序（表格、看板、任务中心、我的任务），甘特图与日历拖动改日期（PRJ001-29）。
// 只通过 UI 改状态；SQL 只做回读。运行方式见 .agents/skills/verify-oa/SKILL.md。
import assert from "node:assert/strict";
import { recorder, resize, settle, signIn } from "../../oa-5tasks/cdp/steps.mjs";
import { waitUntil } from "../../wait.ts";

const TIMEOUT = { timeout: 8000 };
const CROSS_PROJECT = "暂不支持跨项目调整顺序，请按项目筛选后或同项目内拖拽";
const css = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
// 表格比视口宽：按标题格定位，不用整行
const rowSel = (id) => `[data-db-row="${id}"] > td:nth-child(2)`;
const handleSel = (id) => `[data-db-row-handle="${id}"]`;
const cardSel = (id) => `[data-board-card="${id}"]`;
const ORDER = `[...document.querySelectorAll("[data-db-row]")].map((e) => e.dataset.dbRow)`;
const column = (key) => `[...document.querySelectorAll('[data-board-col="${key}"] [data-board-card]')].map((e) => e.dataset.boardCard)`;
const overflowOk = `document.documentElement.scrollWidth <= window.innerWidth`;

/** 滚到看得见的位置后的矩形；scroll 为 false 时只量不滚 */
async function rect(page, selector, scroll = true) {
  await settle(page, `!!${css(selector)}`);
  const r = await page.eval(`(() => {
    const el = ${css(selector)};
    if (!el) return null;
    if (${scroll}) el.scrollIntoView({ block: "nearest", inline: "nearest" });
    const { left, top, width, height } = el.getBoundingClientRect();
    return { left, top, width, height, x: left + width / 2, y: top + height / 2 };
  })()`);
  assert.ok(r?.width && r.height, `页面上没有 ${selector}`);
  return r;
}
const mouse = (page, type, x, y, extra = {}) => page.send("Input.dispatchMouseEvent", { type, x, y, button: "left", ...extra });

/** 按下鼠标移动一小段；浏览器开始 HTML5 拖拽时返回它的数据，没有开始返回 null */
async function pickUp(page, from, dragData) {
  await mouse(page, "mouseMoved", from.x, from.y, { button: "none" });
  await mouse(page, "mousePressed", from.x, from.y, { clickCount: 1, buttons: 1 });
  for (let i = 1; i <= 12 && !dragData(); i += 1) await mouse(page, "mouseMoved", from.x + i, from.y + i, { buttons: 1 });
}

/** HTML5 拖放：从 source 的中心拖到 target 的某个高度 / 宽度比例处；over 在放下之前检查指示。draggable 为 false 时断言拖不起来 */
async function dragTo(page, source, target, { fx = 0.5, fy = 0.5, over, draggable = true } = {}) {
  await rect(page, target);
  const from = await rect(page, source);
  const to = await rect(page, target, false);
  const [x, y] = [to.left + to.width * fx, to.top + to.height * fy];
  let data = null;
  const listener = (msg) => {
    if (msg.method === "Input.dragIntercepted") data = msg.params.data;
  };
  page.listeners.add(listener);
  await page.send("Input.setInterceptDrags", { enabled: true });
  try {
    await pickUp(page, from, () => data);
    if (!draggable) {
      await mouse(page, "mouseReleased", from.x, from.y, { clickCount: 1 });
      assert.equal(data, null, "这里不该拖得起来");
      return;
    }
    await waitUntil(() => data, "浏览器开始 HTML5 拖拽");
    for (const type of ["dragEnter", "dragOver"]) await page.send("Input.dispatchDragEvent", { type, x, y, data });
    if (over) await over();
    await page.send("Input.dispatchDragEvent", { type: "drop", x, y, data });
    await mouse(page, "mouseReleased", x, y, { clickCount: 1 });
  } finally {
    page.listeners.delete(listener);
    await page.send("Input.setInterceptDrags", { enabled: false });
  }
}

/** 指针拖动（甘特条） */
async function pull(page, from, dx, during) {
  await mouse(page, "mouseMoved", from.x, from.y, { button: "none" });
  await mouse(page, "mousePressed", from.x, from.y, { clickCount: 1, buttons: 1 });
  for (const t of [0.25, 0.5, 0.75, 1]) await mouse(page, "mouseMoved", from.x + dx * t, from.y, { buttons: 1 });
  if (during) await during();
  await mouse(page, "mouseReleased", from.x + dx, from.y, { clickCount: 1 });
}

export default async function journey(ctx) {
  const { page, sql, fact, actor } = ctx;
  const { step, finish } = recorder(ctx);
  const [project] = sql(`SELECT id FROM "Project" WHERE code = 'PRJ0001'`);
  const [otherProject] = sql(`SELECT id FROM "Project" WHERE code = 'PRJ0002'`);
  const task = (id) => sql(`SELECT id, title, status, projectId, sortOrder, startDate, dueDate FROM "Task" WHERE id = ?`, [id])[0];
  const taskByTitle = (title) => sql(`SELECT id FROM "Task" WHERE title = ?`, [title])[0].id;
  // 库里的日期可能是毫秒数或 ISO 文本；界面按本机时区显示，这里按同一时区取日期
  const day = (value) => {
    if (value == null) return null;
    const d = new Date(value);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const days = (id) => {
    const t = task(id);
    return [day(t.startDate), day(t.dueDate)];
  };
  const plus = (iso, n) => {
    const [y, m, d] = iso.split("-").map(Number);
    return day(new Date(y, m - 1, d + n));
  };
  /** 接口写库是异步的：等回读到期望值 */
  const eventually = async (read, expected, why) => {
    await waitUntil(() => JSON.stringify(read()) === JSON.stringify(expected), why).catch(() => assert.deepEqual(read(), expected, why));
  };
  const orderInDb = (ids) => [...ids].sort((a, b) => task(a).sortOrder - task(b).sortOrder);
  const shows = async (p, expression, expected, why) => {
    await settle(p, `JSON.stringify(${expression}) === ${JSON.stringify(JSON.stringify(expected))}`, 8000);
    assert.deepEqual(await p.eval(expression), expected, why);
  };
  /** 拖动产生的行写入次数 */
  const patches = [];
  page.listeners.add((msg) => {
    if (msg.method === "Network.requestWillBeSent" && msg.params.request.method === "PATCH" && msg.params.request.url.includes("/api/base/")) patches.push(msg.params.request.url);
  });
  const openTable = async (p, path) => {
    await p.goto(path);
    await settle(p, `document.querySelectorAll("[data-db-row]").length > 0`, 60_000);
  };
  const projectPath = `/pms/projects/${project.id}`;
  /** 项目页默认打开「我的任务」：切到「全部任务」 */
  const openProject = async (p) => {
    await openTable(p, projectPath);
    await p.click('css=[data-view-tab="preset_all"]', TIMEOUT);
    await settle(p, `!document.querySelector("[data-reorder-hint]") && document.querySelectorAll("[data-db-row]").length >= 4`, 20_000);
    await p.waitForIdle();
  };

  await resize(page, 1440);
  await signIn(ctx, "pm@demo.com");
  const second = await actor("viewer", "dev@demo.com");
  let order = [];

  await step("项目表格：向下拖，指示线在目标行下沿，放下后排到它后面并写库", async () => {
    await openProject(page);
    await openProject(second);
    order = await page.eval(ORDER);
    assert.ok(order.length >= 4, `进行中的任务至少 4 个，实际 ${order.length}`);
    await page.shot("table-before");
    const [a, b, c, ...rest] = order;
    await dragTo(page, handleSel(a), rowSel(c), {
      fy: 0.8,
      over: async () => {
        await shows(page, `[...document.querySelectorAll("[data-db-drop]")].map((e) => [e.dataset.dbRow, e.dataset.dbDrop])`, [[c, "after"]], "指示线");
        await page.shot("table-drag-down-indicator");
      },
    });
    order = [b, c, a, ...rest];
    await shows(page, ORDER, order, "放下后的顺序");
    await eventually(() => orderInDb(order), order, "库里的顺序");
    await page.shot("table-dragged-down");
  });

  await step("第二个用户不刷新就看到新顺序", async () => {
    await shows(second, ORDER, order, "实时顺序");
    await second.shot("realtime-order");
  });

  await step("项目表格：向上拖，指示线在目标行上沿；刷新后顺序保持", async () => {
    const last = order.at(-1);
    await dragTo(page, handleSel(last), rowSel(order[0]), {
      fy: 0.2,
      over: async () => {
        await shows(page, `[...document.querySelectorAll("[data-db-drop]")].map((e) => [e.dataset.dbRow, e.dataset.dbDrop])`, [[order[0], "before"]], "指示线");
        await page.shot("table-drag-up-indicator");
      },
    });
    order = [last, ...order.slice(0, -1)];
    await shows(page, ORDER, order, "放下后的顺序");
    await eventually(() => orderInDb(order), order, "库里的顺序");
    await openProject(page);
    await shows(page, ORDER, order, "刷新后的顺序");
    await page.shot("table-after-reload");
  });

  await step("键盘：手柄上 Alt+↓ 下移一位，焦点还在手柄上，读屏有播报", async () => {
    const at = await rect(page, handleSel(order[0]));
    await mouse(page, "mouseMoved", at.x, at.y, { button: "none" });
    await mouse(page, "mousePressed", at.x, at.y, { clickCount: 1, buttons: 1 });
    await mouse(page, "mouseReleased", at.x, at.y, { clickCount: 1 });
    await page.press("ArrowDown", { modifiers: 1 });
    const [a, b, ...rest] = order;
    order = [b, a, ...rest];
    await shows(page, ORDER, order, "下移后的顺序");
    await shows(page, `document.activeElement?.dataset.dbRowHandle ?? null`, a, "焦点");
    assert.ok(await settle(page, `[...document.querySelectorAll("[role=status]")].some((e) => /移到第 2 位/.test(e.textContent))`), "播报新位置");
    await eventually(() => orderInDb(order), order, "库里的顺序");
  });

  await step("看板：列内拖动排序，跨列拖到指定卡片前面并改状态", async () => {
    await page.click('css=[data-view-tab="preset_board"]', TIMEOUT);
    await settle(page, `${column("TODO")}.length > 2 && ${column("REVIEW")}.length > 1`, 20_000);
    const todo = await page.eval(column("TODO"));
    await dragTo(page, cardSel(todo[0]), cardSel(todo[1]), {
      fy: 0.85,
      over: async () => {
        await shows(page, `[...document.querySelectorAll("[data-board-drop]")].map((e) => [e.dataset.boardCard, e.dataset.boardDrop])`, [[todo[2], "before"]], "指示线画在两张卡片之间");
        await page.shot("board-in-column-indicator");
      },
    });
    const moved = [todo[1], todo[0], ...todo.slice(2)];
    await shows(page, column("TODO"), moved, "列内顺序");
    await eventually(() => orderInDb(moved), moved, "库里的列内顺序");

    const review = await page.eval(column("REVIEW"));
    await dragTo(page, cardSel(moved[0]), cardSel(review[1]), { fy: 0.15 });
    const target = [review[0], moved[0], ...review.slice(1)];
    await shows(page, column("REVIEW"), target, "目标列顺序");
    await eventually(() => [task(moved[0]).status, orderInDb(target)], ["REVIEW", target], "库里的状态与顺序");
    assert.ok(!(await page.eval("location.search")).includes("task="), "拖动没有误开详情");
    await page.shot("board-cross-column");
  });

  await step("甘特图：整条拖动平移起止，左右边缘只改一端，点一下仍打开详情", async () => {
    const id = taskByTitle("审批移动端适配");
    const bar = `[data-gantt-bar="${id}"]`;
    await openTable(page, projectPath);
    await page.click('css=[data-view-tab="preset_gantt"]', TIMEOUT);
    await settle(page, `!!${css(bar)}`, 20_000);
    const [start, due] = days(id);
    const length = Math.round((Date.parse(due) - Date.parse(start)) / 86_400_000) + 1;
    let r = await rect(page, bar);
    const width = Math.round(r.width / length);
    fact("gantt", { start, due, dayWidth: r.width / length });
    const barShows = async (s, m, d, n) => assert.ok(await settle(page, `${css(bar)}?.title.includes("${plus(s, m)} → ${plus(d, n)}")`), "条的位置已更新");
    // 条可能比视口宽或被侧栏遮住一段：从靠左的可见处抓
    const grab = (b) => ({ x: b.left + Math.min(40, b.width / 2), y: b.y });
    await pull(page, grab(r), width * 2, async () => {
      assert.ok(await settle(page, `${css("[data-gantt-preview]")}?.textContent.includes("${plus(start, 2)}")`), "拖动中显示预览日期");
      await page.shot("gantt-moving");
    });
    await eventually(() => days(id), [plus(start, 2), plus(due, 2)], "平移 2 天");
    assert.ok(!(await page.eval("location.search")).includes("task="), "拖动没有误开详情");

    await barShows(start, 2, due, 2);
    r = await rect(page, `${bar} [data-gantt-edge="end"]`);
    await pull(page, r, width);
    await eventually(() => days(id), [plus(start, 2), plus(due, 3)], "右边缘只改截止日期");
    await barShows(start, 2, due, 3);
    r = await rect(page, `${bar} [data-gantt-edge="start"]`);
    await pull(page, r, -width);
    await eventually(() => days(id), [plus(start, 1), plus(due, 3)], "左边缘只改开始日期");
    await barShows(start, 1, due, 3);
    await page.shot("gantt-resized");
    r = await rect(page, bar);
    const click = grab(r);
    await mouse(page, "mousePressed", click.x, click.y, { clickCount: 1, buttons: 1 });
    await mouse(page, "mouseReleased", click.x, click.y, { clickCount: 1 });
    assert.ok(await settle(page, `location.href.includes("${id}")`, 20_000), "点一下打开详情");
    await openTable(page, projectPath);
    assert.deepEqual(days(id), [plus(start, 1), plus(due, 3)], "刷新后保持");
  });

  await step("任务中心：同项目可拖；跨项目只提示，不改数据也不发请求", async () => {
    await openTable(page, "/pms/tasks?view=preset_all");
    const ids = await page.eval(ORDER);
    const info = new Map(ids.map((id) => [id, task(id)]));
    const editable = new Set(await page.eval(`[...document.querySelectorAll("[data-db-row-handle]")].map((e) => e.dataset.dbRowHandle)`));
    const mine = ids.find((id) => info.get(id).projectId === project.id && editable.has(id));
    const foreign = ids.find((id) => info.get(id).projectId === otherProject.id);
    assert.ok(mine && foreign, "两个项目的任务都在第一页");
    const before = patches.length;
    await dragTo(page, handleSel(mine), rowSel(foreign), {
      fy: 0.8,
      over: async () => assert.equal(await page.eval(`document.querySelectorAll("[data-db-drop]").length`), 0, "不能排的行没有指示线"),
    });
    assert.ok(await settle(page, `document.body.innerText.includes(${JSON.stringify(CROSS_PROJECT)})`), "跨项目提示");
    await page.shot("task-center-cross-project");
    assert.deepEqual(await page.eval(ORDER), ids, "顺序没变");
    assert.equal(task(mine).sortOrder, info.get(mine).sortOrder);

    const [a, b] = ids.filter((id) => info.get(id).projectId === info.get(mine).projectId && editable.has(id));
    await dragTo(page, handleSel(a), rowSel(b), { fy: 0.8 });
    await settle(page, `${ORDER}.indexOf(${JSON.stringify(a)}) > ${ORDER}.indexOf(${JSON.stringify(b)})`);
    const now = await page.eval(ORDER);
    assert.equal(now.indexOf(a), now.indexOf(b) + 1, "同项目排到后面");
    await eventually(() => task(a).sortOrder > task(b).sortOrder, true, "库里的顺序");
    assert.equal(patches.length, before + 1, "只有同项目那次拖动发了写请求");
    await page.shot("task-center-same-project");
  });

  await step("我的任务：按截止日期排序时手柄禁用并说明原因，一键清除排序后可拖", async () => {
    await openTable(page, "/pms/tasks?view=preset_mine");
    const ids = await page.eval(ORDER);
    assert.ok(await settle(page, `!!document.querySelector("[data-reorder-hint]")`), "有提示条");
    assert.ok((await page.text("css=[data-reorder-hint]")).includes("当前按「截止日期」排序，清除排序后可手动调整"));
    assert.ok(await page.eval(`[...document.querySelectorAll("[data-db-row-handle]")].every((e) => e.getAttribute("aria-disabled") === "true" && !e.draggable)`), "手柄全部禁用");
    await dragTo(page, handleSel(ids[0]), rowSel(ids[1]), { draggable: false });
    await page.shot("mine-sorted-disabled");
    await page.click("text=清除排序", TIMEOUT);
    assert.ok(await settle(page, `!document.querySelector("[data-reorder-hint]") && !!document.querySelector('[data-db-row-handle][draggable="true"]')`), "清除后手柄可用");
    await page.waitForIdle();
    const now = await page.eval(ORDER);
    const byProject = Map.groupBy(now, (id) => task(id).projectId);
    const [a, b] = [...byProject.values()].find((group) => group.length > 1);
    await dragTo(page, handleSel(a), rowSel(b), { fy: 0.8 });
    await eventually(() => task(a).sortOrder > task(b).sortOrder, true, "清除排序后拖动写库");
    await page.shot("mine-after-clear-sort");
  });

  await step("日历：拖到另一天，截止日期改到那天，开始日期同步平移，刷新后保持", async () => {
    await openTable(page, "/pms/tasks?view=preset_all");
    await page.click("aria=新建视图", TIMEOUT);
    await page.click("text=日历视图", TIMEOUT);
    await settle(page, `document.querySelectorAll("[data-calendar-event]").length > 0`, 20_000);
    await page.waitForIdle();
    await page.shot("calendar-before");
    // 选一条中点落在某个日期格里（不压在分隔线上）的任务，拖到相邻的一天；跨周任务只看它的第一段
    const pick = await page.eval(`(() => {
      for (const week of document.querySelectorAll("[data-calendar-week]")) {
        const days = [...week.querySelectorAll("[data-calendar-day]")].map((e) => [e.dataset.calendarDay, e.getBoundingClientRect()]);
        for (const event of week.querySelectorAll('[data-calendar-event][draggable="true"]')) {
          const r = event.getBoundingClientRect();
          const x = r.left + r.width / 2;
          const at = days.findIndex(([, d]) => x > d.left + d.width * 0.2 && x < d.right - d.width * 0.2);
          if (at >= 0 && document.querySelector('[data-calendar-event="' + event.dataset.calendarEvent + '"]') === event) return { id: event.dataset.calendarEvent, from: days[at][0], to: days[at < 6 ? at + 1 : at - 1][0] };
        }
      }
      return null;
    })()`);
    assert.ok(pick, "日历上有可拖的任务");
    const [start, due] = days(pick.id);
    const shift = Math.round((Date.parse(pick.to) - Date.parse(pick.from)) / 86_400_000);
    fact("calendar", { ...pick, start, due });
    await dragTo(page, `[data-calendar-event="${pick.id}"]`, `[data-calendar-day="${pick.to}"]`, { fy: 0.9, over: () => page.shot("calendar-dragging") });
    const expected = [start && plus(start, shift), due && plus(due, shift)];
    await eventually(() => days(pick.id), expected, "起止日期一起平移");
    await page.shot("calendar-after");
    await page.goto(await page.eval("location.pathname + location.search"));
    await settle(page, `!!${css(`[data-calendar-event="${pick.id}"]`)}`, 20_000);
    assert.deepEqual(days(pick.id), expected, "刷新后保持");
  });

  await step("手机宽度：没有拖拽手柄，也没有横向溢出", async () => {
    await resize(page, 390);
    await openTable(page, "/pms/tasks?view=preset_all");
    assert.equal(await page.eval(`[...document.querySelectorAll("[data-db-row-handle]")].filter((e) => e.checkVisibility()).length`), 0);
    assert.ok(await page.eval(overflowOk), "任务中心没有横向溢出");
    await page.shot("mobile-task-center");
    await page.goto(projectPath);
    assert.ok(await page.eval(overflowOk), "项目页没有横向溢出");
    await page.shot("mobile-project");
    await resize(page, 1440);
  });

  finish();
}
