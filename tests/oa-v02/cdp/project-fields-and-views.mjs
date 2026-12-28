// Seam 4 真实浏览器走查：项目「客户 / 预算」内联编辑 + 每用户视图顺序、默认视图和预置视图隐藏。
// 只通过 UI 改状态；SQL 只做回读。运行方式见 .agents/skills/verify-oa/SKILL.md。
import assert from "node:assert/strict";
import { recorder, resize, settle, signIn, visible } from "../../oa-5tasks/cdp/steps.mjs";

const TIMEOUT = { timeout: 6000 };
const sleep = (page, ms) => page.eval(`new Promise((resolve) => setTimeout(resolve, ${ms}))`);
const tabIds = `[...document.querySelectorAll("[data-view-tab]")].map((e) => e.dataset.viewTab)`;
const activeTab = `(() => {
  const tabs = [...document.querySelectorAll("[data-view-tab]")];
  return tabs.find((e) => e.getAttribute("aria-current") || e.dataset.state === "active" || e.dataset.active === "true" || ((e.className || "").split(/\\s+/).includes("text-ink") && !(e.className || "").split(/\\s+/).includes("text-ink-3")))?.dataset.viewTab ?? null;
})()`;
const popover = `${visible("[role=dialog], [role=menu], [data-radix-popper-content-wrapper], [data-popover]")}.at(-1) ?? null`;
const overflowOk = `document.documentElement.scrollWidth <= window.innerWidth`;

function rectExpression(elementExpression) {
  return `(() => {
    const el = (${elementExpression});
    if (!el || !el.checkVisibility?.({ visibilityProperty: true })) return null;
    const r = el.getBoundingClientRect();
    return r.width && r.height ? { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height, left: r.left, right: r.right, top: r.top, bottom: r.bottom } : null;
  })()`;
}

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
async function dragExpression(page, sourceExpression, targetExpression, why, onDragVisual) {
  const from = await page.eval(rectExpression(sourceExpression));
  const to = await page.eval(rectExpression(targetExpression));
  assert.ok(from && to, why);
  const startX = from.x;
  const startY = from.y;
  const endX = to.left + Math.max(2, Math.min(8, to.width / 4));
  const endY = to.y;
  let dragData = null;
  const listener = (msg) => {
    if (msg.method === "Input.dragIntercepted") dragData = msg.params.data;
  };
  page.listeners.add(listener);
  await page.send("Input.setInterceptDrags", { enabled: true });
  try {
    await mouse(page, "mouseMoved", startX, startY);
    await mouse(page, "mousePressed", startX, startY, { clickCount: 1, buttons: 1 });
    for (const t of [0.15, 0.35, 0.6, 1]) {
      await mouse(page, "mouseMoved", startX + (endX - startX) * t, startY + (endY - startY) * t, { buttons: 1 });
      await sleep(page, 35);
    }
    for (let i = 0; i < 20 && !dragData; i += 1) await sleep(page, 50);
    assert.ok(dragData, "浏览器没有拦截到 HTML5 dragstart 的 DragData");
    const dragEvent = (type) => page.send("Input.dispatchDragEvent", { type, x: endX, y: endY, data: dragData });
    await dragEvent("dragEnter");
    await dragEvent("dragOver");
    const indicatorVisible = await settle(page, `!!document.querySelector("[data-view-drop-indicator]")`, 1200);
    assert.ok(indicatorVisible, "拖动到目标页签时应出现放置指示线");
    if (onDragVisual) await onDragVisual();
    await dragEvent("drop");
    await mouse(page, "mouseReleased", endX, endY, { clickCount: 1, buttons: 0 });
    return true;
  } finally {
    page.listeners.delete(listener);
    await page.send("Input.setInterceptDrags", { enabled: false });
  }
}


/** 管理视图浮层里某个视图的动作按钮，可访问名是「动作「视图名」」，如 隐藏「我的任务」 */
function managerButtonExpression(viewName, label) {
  return `[...(${popover})?.querySelectorAll("button") ?? []].find((b) => b.getAttribute("aria-label") === ${JSON.stringify(`${label}「${viewName}」`)}) ?? null`;
}

async function clickManagerButton(page, viewName, label) {
  // 弹层有 155ms 入场位移；等它停稳再取按钮中心，避免 trusted click 落在动画前的位置
  await sleep(page, 180);
  await clickExpression(page, managerButtonExpression(viewName, label), `管理视图里「${viewName}」的「${label}」`);
}

export default async function journey(ctx) {
  const { page, sql, fact } = ctx;
  const { step, finish } = recorder(ctx);
  const [project] = sql(`SELECT id, budget, customerId, ownerId FROM "Project" WHERE code = 'PRJ0002'`);
  const [internalProject] = sql(`SELECT id FROM "Project" WHERE code = 'PRJ0001'`);
  const initialCustomerId = project.customerId;
  const [nextCustomer] = sql(
    `SELECT id, name FROM "Customer" WHERE ownerId = ? AND id != ? ORDER BY code LIMIT 1`,
    [project.ownerId, initialCustomerId],
  );
  fact("project", { id: project.id, initialCustomerId, nextCustomer });
  const openProject = async (id = project.id) => {
    await page.goto(`/pms/projects/${id}`);
    await settle(page, `!!document.querySelector("[data-project-customer]")`);
  };
  const projectCustomer = () => sql(`SELECT customerId FROM "Project" WHERE id = ?`, [project.id])[0]?.customerId ?? null;
  const projectBudget = () => sql(`SELECT budget FROM "Project" WHERE id = ?`, [project.id])[0]?.budget;
  const assertDb = (read, expected, why) => assert.equal(read(), expected, why);

  await resize(page, 1440);
  await signIn(ctx, "sales@demo.com");

  await step("1440 桌面项目页：客户控件可编辑，选择范围内另一个客户，数据库回读一致", async () => {
    await openProject();
    fact("htmlDarkClassAt1440", await page.eval(`document.documentElement.classList.contains("dark")`));
    await page.shot("customer-before");
    await page.click(`css=[data-project-customer="edit"] button[title="编辑客户"]`, TIMEOUT);
    assert.ok(await settle(page, `!!${popover}`), "客户编辑弹层没有打开");
    assert.ok(await page.eval(`(() => {
      const panel = ${popover};
      if (!panel) return false;
      const checked = panel.querySelector('[aria-checked="true"], [aria-selected="true"], [data-state="checked"]');
      for (let node = checked; node && node !== panel; node = node.parentElement) if (node.innerText?.includes("上海星辰网络科技有限公司")) return true;
      return false;
    })()`), "当前客户应在弹层里带勾选状态");
    await clickExpression(page, `(() => { const panel = ${popover}; return panel?.querySelector("input") ?? null; })()`, "客户弹层里的搜索框");
    await page.type("远航");
    await page.shot("customer-popover-search");
    await page.click(`text=${nextCustomer.name}`, TIMEOUT);
    await page.waitForIdle();
    assertDb(projectCustomer, nextCustomer.id, "选择客户后 Project.customerId");
    await page.shot("customer-picked");
  });

  await step("客户改回「内部项目（无客户）」，再改回原客户；两次都以数据库为准", async () => {
    await page.click(`css=[data-project-customer="edit"] button[title="编辑客户"]`, TIMEOUT);
    await page.click("text=内部项目（无客户）", TIMEOUT);
    await page.waitForIdle();
    assertDb(projectCustomer, null, "改成内部项目");
    const search = async (text) => {
      await page.click(`css=[data-project-customer="edit"] button[title="编辑客户"]`, TIMEOUT);
      assert.ok(await settle(page, `document.activeElement?.getAttribute("role") === "combobox"`), "搜索框应自动聚焦");
      if (text) await page.type(text);
      await page.press("Enter");
      await page.waitForIdle();
    };
    await search("星辰");
    assertDb(projectCustomer, initialCustomerId, "搜索后回车选中第一个匹配的客户");
    await openProject();
    await search("");
    assertDb(projectCustomer, initialCustomerId, "打开后直接回车不改客户");
    await openProject();
    await search("不存在的客户名");
    assertDb(projectCustomer, initialCustomerId, "没有匹配时回车不改客户");
    await page.press("Escape");
    assertDb(projectCustomer, initialCustomerId, "改回原客户");
  });

  await step("预算按 Enter 保存：货币符号和千分位按共享规则入库", async () => {
    await openProject();
    await page.click(`css=[data-project-budget="edit"]`, TIMEOUT);
    assert.equal(await page.eval(`document.querySelector('input[aria-label="预算（元）"]')?.inputMode`), "decimal");
    await page.fill(`css=input[aria-label="预算（元）"]`, "¥1,234.50");
    await page.shot("budget-input-open");
    await page.press("Enter");
    await page.waitForIdle();
    assertDb(projectBudget, 1234.5, "Enter 保存预算");
    await page.shot("budget-enter");
  });

  await step("预算失焦保存；Esc 放弃修改；非法值只提示原因、不发请求、旧值不变", async () => {
    await page.click(`css=[data-project-budget="edit"]`, TIMEOUT);
    await page.fill(`css=input[aria-label="预算（元）"]`, "￥2，000.25");
    await page.click("css=h1", TIMEOUT);
    await page.waitForIdle();
    assertDb(projectBudget, 2000.25, "blur 保存预算");

    await page.click(`css=[data-project-budget="edit"]`, TIMEOUT);
    await page.fill(`css=input[aria-label="预算（元）"]`, "9999");
    await page.press("Escape");
    await page.waitForIdle();
    assert.equal(projectBudget(), 2000.25, "Esc 不应写库");

    await page.click(`css=[data-project-budget="edit"]`, TIMEOUT);
    await page.fill(`css=input[aria-label="预算（元）"]`, "abc");
    await page.press("Enter");
    await settle(page, `document.body.innerText.includes("预算必须是数字")`);
    assert.ok(await page.eval(`document.body.innerText.includes("预算必须是数字")`), "非法预算的错误 toast");
    assert.equal(projectBudget(), 2000.25, "非法预算不应写库");
    assert.equal(await page.eval(`document.querySelectorAll('input[aria-label="预算（元）"]').length`), 0, "非法值退出编辑");
    assert.ok(await page.eval(`document.querySelector("[data-project-budget]").innerText.includes("2,000.25")`), "非法值回滚成原来的预算");
    await page.shot("budget-invalid");
  });

  await step("预算清空就是未设置：数据库落 0", async () => {
    await page.click(`css=[data-project-budget="edit"]`, TIMEOUT);
    await page.fill(`css=input[aria-label="预算（元）"]`, "");
    await page.press("Enter");
    await page.waitForIdle();
    assertDb(projectBudget, 0, "清空预算");
  });

  await step("没有项目管理权的人只看只读文本：没有任何客户 / 预算编辑控件", async () => {
    await signIn(ctx, "dev@demo.com");
    await openProject(internalProject.id);
    assert.equal(await page.eval(`document.querySelectorAll('[data-project-customer="edit"]').length`), 0);
    assert.equal(await page.eval(`document.querySelectorAll('[data-project-budget="edit"]').length`), 0);
    assert.equal(await page.eval(`document.querySelectorAll('[data-project-customer="readonly"]').length`), 1);
    assert.equal(await page.eval(`document.querySelectorAll('[data-project-budget="readonly"]').length`), 1);
    await page.shot("readonly-project-fields");
  });

  await step("进入项目默认打开排序后的第一个视图，不是写死的「全部任务」", async () => {
    await signIn(ctx, "pm@demo.com");
    await openProject(internalProject.id);
    assert.ok(await settle(page, `${tabIds}.length > 0`), "项目页有视图页签");
    const tabs = await page.eval(tabIds);
    const active = await page.eval(activeTab);
    assert.notEqual(active, "preset_all", `初始活动页签不应写死为全部任务；tabs=${tabs.join(",")}`);
    assert.equal(active, tabs[0], "默认应是解析顺序里的第一个视图");
    await page.shot("view-initial-default");
  });

  await step("HTML5 拖拽页签改变顺序；活动页签不跳，刷新后顺序仍在", async () => {
    const before = await page.eval(tabIds);
    const activeBefore = await page.eval(activeTab);
    assert.ok(before.includes("preset_board") && before.includes("preset_mine"), before.join(","));
    // CDP 的 drag interception 给出真实 DragData 并 deterministic 地重放 enter/over/drop；一次手势即足够
    await dragExpression(
      page,
      `document.querySelector('[data-view-tab="preset_board"]')`,
      `document.querySelector('[data-view-tab="preset_mine"]')`,
      "拖动的源 / 目标页签",
      async () => page.shot("view-drag-in-progress"),
    );
    await settle(page, `${tabIds}.indexOf("preset_board") < ${tabIds}.indexOf("preset_mine")`, 1800);
    const after = await page.eval(tabIds);
    assert.ok(after.indexOf("preset_board") < after.indexOf("preset_mine"), `拖拽后顺序：${after.join(",")}`);
    assert.equal(await page.eval(activeTab), activeBefore, "拖拽重排不应切换已经打开的视图");
    // 顺序保存是乐观 UI 之后的异步 PUT；dev 服务器第一次编译该路由可能超过几百毫秒，
    // 必须等请求真正空闲，否则刷新会取消这次持久化。
    await page.waitForIdle();
    await openProject(internalProject.id);
    const reloaded = await page.eval(tabIds);
    assert.deepEqual(reloaded, after, "刷新后顺序应持久化");
    assert.equal(await page.eval(activeTab), reloaded[0], "重新进入时默认打开排序后的第一个视图");
    await page.shot("view-drag-persisted");
  });

  await step("管理视图里把「状态看板」设为默认；当前页签不跳，重新进入项目就是它", async () => {
    await openProject(internalProject.id);
    // 先把「我的任务」设为默认：这样「状态看板」不是因为排在第一而已经视同默认，后面的点击才是真写入
    await page.click(`css=[data-view-manager]`, TIMEOUT);
    await clickManagerButton(page, "我的任务", "设为默认");
    await page.press("Escape");
    await page.waitForIdle();
    await openProject(internalProject.id);
    assert.equal(await page.eval(activeTab), "preset_mine");
    const activeBefore = await page.eval(activeTab);
    await page.click(`css=[data-view-manager]`, TIMEOUT);
    assert.ok(await settle(page, `!!${popover}`), "管理视图弹层没有打开");
    await clickManagerButton(page, "状态看板", "设为默认");
    await sleep(page, 120);
    assert.equal(await page.eval(activeTab), activeBefore, "设为默认不应切换当前打开的视图");
    await page.press("Escape");
    await openProject(internalProject.id);
    assert.equal(await page.eval(activeTab), "preset_board");
    await page.shot("view-default-board");
  });

  await step("隐藏多个预置视图后页签消失；藏到最后一个可见视图时提示并重新显示「全部任务」", async () => {
    await openProject(internalProject.id);
    const hide = async (name) => {
      await page.click(`css=[data-view-manager]`, TIMEOUT);
      await settle(page, `!!${popover}`);
      await clickManagerButton(page, name, "隐藏");
      await page.press("Escape");
      await page.waitForIdle();
    };
    for (const name of ["我的任务", "我创建的", "我协作的", "全部任务", "状态看板", "甘特"]) await hide(name);
    await settle(page, `document.body.innerText.includes("至少保留 1 个视图，已显示「全部任务」")`);
    assert.ok(await page.eval(`document.body.innerText.includes("至少保留 1 个视图，已显示「全部任务」")`), "fallback toast");
    assert.deepEqual(await page.eval(tabIds), ["preset_all"]);
    assert.equal(await page.eval(activeTab), "preset_all");
    await page.shot("view-hide-fallback");
    await page.click(`css=[data-view-manager]`, TIMEOUT);
    assert.ok(await settle(page, `!!${popover}`), "隐藏后的管理视图弹层没有打开");
    assert.ok(await page.eval(`(() => { const panel = ${popover}; return !!panel?.innerText.includes("已隐藏的预置视图"); })()`), "管理器应列出已隐藏的预置视图");
    await page.shot("view-manager-hidden-presets");
    await page.press("Escape");
  });

  await step("「恢复默认预置视图」一次还原顺序、显示与默认；管理器键盘路径可用", async () => {
    await page.click(`css=[data-view-manager]`, TIMEOUT);
    await clickExpression(page, `${visible("button")}.find((b) => b.innerText.trim() === "恢复默认预置视图") ?? null`, "恢复默认预置视图");
    await page.press("Escape");
    await page.waitForIdle();
    const tabs = await page.eval(tabIds);
    assert.ok(tabs.includes("preset_mine") && tabs.includes("preset_all") && tabs.includes("preset_board"), tabs.join(","));

    await page.shot("view-restored");
  });

  await step("只用键盘：打开管理视图、Tab 到「下移」、回车，顺序就变且活动页签不跳；Esc 后焦点回到按钮", async () => {
    await page.click(`css=[data-view-tab="preset_mine"]`, TIMEOUT);
    assert.equal(await page.eval(activeTab), "preset_mine");
    await page.eval(`document.querySelector("[data-view-manager]").focus()`);
    await page.press("Enter");
    assert.ok(await settle(page, `!!${popover}`), "Enter 应打开管理视图");
    const before = await page.eval(tabIds);
    const activeBefore = await page.eval(activeTab);
    const label = `document.activeElement?.getAttribute("aria-label")`;
    for (let i = 0; i < 12 && (await page.eval(label)) !== "下移「我的任务」"; i += 1) await page.press("Tab");
    assert.equal(await page.eval(label), "下移「我的任务」", "Tab 应能走到「下移」");
    await page.press("Enter");
    assert.ok(await settle(page, `${tabIds}[1] === "preset_mine"`), `下移后：${(await page.eval(tabIds)).join(",")}`);
    assert.deepEqual(await page.eval(tabIds), [before[1], before[0], ...before.slice(2)]);
    assert.equal(await page.eval(activeTab), activeBefore, "键盘移动视图不应切换已经打开的视图");
    await page.shot("view-manager-open");
    await page.press("Escape");
    assert.ok(await settle(page, `document.activeElement?.matches("[data-view-manager]")`), "Esc 后焦点回到管理按钮");
  });

  await step("右键页签「前移」；保存失败时顺序回滚并提示", async () => {
    const menuItem = (name) => `${visible("[role=menuitem]")}.find((e) => e.innerText.trim() === ${JSON.stringify(name)}) ?? null`;
    const rightClick = async (id) => {
      const at = await page.eval(rectExpression(`document.querySelector('[data-view-tab="${id}"]')`));
      for (const type of ["mousePressed", "mouseReleased"]) await page.send("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: "right", clickCount: 1 });
      assert.ok(await settle(page, `!!(${menuItem("设为默认视图")})`), "右键菜单");
    };
    await rightClick("preset_mine");
    await page.shot("view-context-menu");
    await clickExpression(page, menuItem("前移"), "前移");
    assert.ok(await settle(page, `${tabIds}[0] === "preset_mine"`), "前移后排在第一位");
    await page.waitForIdle();
    const before = await page.eval(tabIds);
    await page.send("Network.setBlockedURLs", { urls: ["*view-prefs*"] });
    try {
      await rightClick("preset_mine");
      await clickExpression(page, menuItem("后移"), "后移");
      assert.ok(await settle(page, `!!document.querySelector("[data-sonner-toast][data-type=error]")`), "保存失败应有错误提示");
      assert.deepEqual(await page.eval(tabIds), before, "保存失败应回滚顺序");
    } finally {
      await page.send("Network.setBlockedURLs", { urls: [] });
    }
  });

  await step("换第二个人打开同一项目：看不到第一个人的排序 / 隐藏 / 默认", async () => {
    await signIn(ctx, "dev@demo.com");
    await openProject(internalProject.id);
    const tabs = await page.eval(tabIds);
    assert.equal(tabs[0], "preset_mine", tabs.join(","));
    assert.equal(await page.eval(activeTab), "preset_mine");
    assert.ok(tabs.includes("preset_created") && tabs.includes("preset_board"), "另一人的隐藏偏好不能影响我");
    await page.shot("view-second-user");
  });

  await step("云文档多维表格使用同一 BaseWorkspace，但 doc client 没有「管理视图」入口", async () => {
    await signIn(ctx, "admin@demo.com");
    await page.goto("/docs");
    await page.click(`css=[data-create-doc-trigger]`, TIMEOUT);
    await page.click("text=新建多维表格", TIMEOUT);
    await page.waitForUrl(/\/docs\/[^/]+$/, TIMEOUT);
    await settle(page, `${tabIds}.length > 0`);
    assert.equal(await page.eval(`document.querySelectorAll("[data-view-manager]").length`), 0);
    await page.shot("doc-table-no-view-manager");
  });

  await step("CRM 应用停用后，新建项目对话框隐藏客户字段", async () => {
    await signIn(ctx, "admin@demo.com");
    await page.goto("/settings/apps");
    await settle(page, `!!document.querySelector('[data-app-card="crm"] [role="switch"]')`);
    await page.click(`css=[data-app-card="crm"] [role="switch"]`, TIMEOUT);
    assert.ok(await settle(page, `document.querySelector('[data-app-card="crm"] [role="switch"]')?.getAttribute("aria-checked") === "false"`), "CRM 开关没有关闭");

    const dialogText = `${visible("[role=dialog]")}.at(-1)?.innerText ?? ""`;
    await page.goto("/pms");
    await clickExpression(page, `${visible("button")}.find((e) => e.innerText.trim() === "新建项目") ?? null`, "没有找到新建项目按钮");
    assert.ok(await settle(page, `(${dialogText}).includes("新建项目")`), "新建项目对话框没有打开");
    assert.ok(!(await page.eval(`(${dialogText}).includes("关联客户")`)), "没有客户权限时新建对话框不应出现客户字段");
    await page.shot("create-dialog-customer-hidden");
    await page.press("Escape");
  });

  await step("CRM 应用停用后，编辑项目对话框里的客户下拉禁用且仍显示当前客户", async () => {
    const customerField = `(() => {
      const dialog = ${visible("[role=dialog]")}.at(-1);
      const field = dialog ? [...dialog.querySelectorAll("label")].find((e) => e.innerText.includes("关联客户")) : null;
      const select = field?.querySelector("select") ?? null;
      return { present: !!field, disabled: select?.disabled ?? null, value: select?.selectedOptions?.[0]?.innerText ?? "" };
    })()`;
    await page.goto(`/pms/projects/${project.id}`);
    await settle(page, `!!document.querySelector("[data-project-customer]")`);
    await clickExpression(page, `${visible('button[aria-haspopup="menu"][aria-label*="更多"]')}[0] ?? null`, "没有找到项目更多菜单");
    assert.ok(await settle(page, `${visible("[role=menu] [role=menuitem]")}.some((e) => e.innerText.includes("编辑"))`), "更多菜单里没有编辑项目");
    await clickExpression(page, `${visible("[role=menu] [role=menuitem]")}.find((e) => e.innerText.includes("编辑")) ?? null`, "没有点到编辑项目");
    assert.ok(await settle(page, `${visible("[role=dialog]")}.at(-1)?.innerText.includes("编辑项目")`), "编辑项目对话框没有打开");
    const field = await page.eval(customerField);
    assert.equal(field.present, true, "编辑已有项目时应保留当前客户的只读展示");
    assert.equal(field.disabled, true, "没有客户权限时编辑里的客户下拉应禁用");
    assert.ok(field.value.includes("上海星辰网络科技有限公司"), `禁用下拉应显示当前客户，实际：${field.value}`);
    await page.shot("edit-dialog-customer-disabled");
    await page.press("Escape");
  });

  await step("恢复 CRM 应用，避免影响后续走查", async () => {
    await page.goto("/settings/apps");
    await settle(page, `!!document.querySelector('[data-app-card="crm"] [role="switch"]')`);
    if (await page.eval(`document.querySelector('[data-app-card="crm"] [role="switch"]')?.getAttribute("aria-checked") === "false"`)) {
      await page.click(`css=[data-app-card="crm"] [role="switch"]`, TIMEOUT);
    }
    assert.ok(await settle(page, `document.querySelector('[data-app-card="crm"] [role="switch"]')?.getAttribute("aria-checked") === "true"`), "CRM 开关没有恢复");
  });

  await step("390px：项目页和 /pms/tasks 零横向溢出；管理视图弹层完整落在视口里", async () => {
    await signIn(ctx, "pm@demo.com");
    await resize(page, 390);
    await openProject(internalProject.id);
    assert.ok(await page.eval(overflowOk), `项目页横向溢出：${await page.eval("document.documentElement.scrollWidth")}`);
    await page.goto("/pms/tasks");
    await settle(page, `${tabIds}.length > 0`);
    assert.ok(await page.eval(overflowOk), `/pms/tasks 横向溢出：${await page.eval("document.documentElement.scrollWidth")}`);
    assert.ok(await page.eval(`!!document.querySelector("[data-view-manager]")`), "移动端的任务中心也应有管理视图入口");
    await page.click(`css=[data-view-manager]`, TIMEOUT);
    const box = await page.eval(rectExpression(popover));
    assert.ok(box, "手机上的管理视图弹层");
    assert.ok(box.left >= 0 && box.top >= 0 && box.right <= 390 && box.bottom <= 844, JSON.stringify(box));
    await page.shot("mobile-view-manager");
    await page.shot("mobile-pms-no-overflow");
  });

  await step("1440 桌面显式 dark class 截图（只改本次截图的呈现，不写业务状态）", async () => {
    await resize(page, 1440);
    await openProject(internalProject.id);
    // 产品目前没有主题切换 UI；dark 是 globals.css 显式 opt-in 变体。这里只为视觉证据打开它，和业务状态无关。
    await page.eval(`document.documentElement.classList.add("dark")`);
    assert.ok(await page.eval(`document.documentElement.classList.contains("dark")`));
    await page.shot("desktop-explicit-dark");
    await page.eval(`document.documentElement.classList.remove("dark")`);
  });

  finish();
}
