// verify-oa journey：简化原型的核心页面冒烟。只读，不改任何数据。
// 用法（在被测工作树根目录）：node .agents/skills/verify-oa/scripts/oa-verify.mjs drive <本文件绝对路径> --slot N
// 记录：核心路由与业务套件路由的最终 URL / 状态码、工作台应用磁贴、客户详情页签、项目页签，并截图。
const CORE = ["/work", "/messages", "/docs", "/oa", "/oa/approvals", "/oa/calendar", "/crm", "/crm/customers", "/pms", "/pms/tasks", "/pms/my-tasks", "/inbox", "/contacts", "/studio", "/settings/apps", "/settings/roles"];
const SUITE = ["/erp", "/erp/sales", "/finance", "/finance/invoices", "/wms", "/wms/inventory", "/tms", "/tms/orders"];

const probe = (paths) => `Promise.all(${JSON.stringify(paths)}.map(async (p) => {
  const r = await fetch(p, { redirect: "follow", cache: "no-store" });
  const t = await r.text();
  return { path: p, status: r.status, url: new URL(r.url).pathname + new URL(r.url).search, notFound: t.includes("NEXT_HTTP_ERROR_FALLBACK;404") || t.includes("页面不存在"), disabled: new URL(r.url).pathname === "/app-disabled" };
}))`;

const TABS = `[...document.querySelectorAll('a[href*="tab="], a[href*="view="]')].map((a) => a.textContent.trim()).filter(Boolean)`;

export default async function journey({ page, login, sql, save, fact, assert }) {
  await login();
  await page.goto("/work");
  await page.shot("work");
  const tiles = await page.eval(`(() => { const h = [...document.querySelectorAll('h2')].find((el) => el.textContent.trim() === '工作空间应用'); const s = h && h.closest('section'); return s ? [...s.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')) : []; })()`);
  fact("workbenchApps", tiles);

  const core = await page.eval(probe(CORE));
  save("core-routes.json", core);
  const bad = core.filter((r) => r.status >= 400 || r.notFound || r.disabled);
  fact("coreRoutesOk", core.length - bad.length);
  assert(bad.length === 0, `core routes all load: ${JSON.stringify(bad)}`);

  const suite = await page.eval(probe(SUITE));
  save("suite-routes.json", suite);
  fact("suiteRoutes", suite.map((r) => `${r.path}→${r.disabled ? "app-disabled" : r.notFound ? "404" : r.status}`));

  const customer = sql(`SELECT id, name FROM "Customer" ORDER BY code LIMIT 1`)[0];
  assert(customer, "seed has a customer");
  await page.goto(`/crm/customers/${customer.id}`);
  await page.waitForText(customer.name);
  await page.shot("customer-detail");
  fact("customerTabs", await page.eval(TABS));

  const project = sql(`SELECT id, name FROM "Project" WHERE name='协作平台 2.0 开发'`)[0];
  assert(project, "seed has project 协作平台 2.0 开发");
  await page.goto(`/pms/projects/${project.id}`);
  await page.waitForText(project.name);
  await page.shot("project-default-view");
  fact("projectTabs", await page.eval(TABS));
  const baseTable = await page.eval(`!!document.querySelector('[data-base-workspace], [data-base-table], table')`);
  fact("projectShowsTable", baseTable);

  await page.goto("/settings/apps");
  await page.shot("settings-apps");
  fact("errorsOnPage", await page.eval(`document.body.innerText.includes('Application error') || document.body.innerText.includes('Unhandled Runtime Error')`));
}
