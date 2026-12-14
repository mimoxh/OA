// Journey: 登录 / 工作台 — anonymous deep link is bounced to /login?next=…, a wrong password is refused,
// the right one lands back on the deep link with an HttpOnly session cookie, and the rail reaches 工作台 (/work).
/** Page expression: the links inside 工作台's 「工作空间应用」 section only (src/app/(app)/work/page.tsx). */
export const WORKBENCH_APPS_EXPR = `(() => {
  const h = [...document.querySelectorAll('h2')].find((el) => el.textContent.trim() === '工作空间应用');
  const section = h && h.closest('section');
  if (!section) return { section: false, hrefs: [] };
  return { section: true, hrefs: [...section.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')) };
})()`;

/** The app tiles admin@demo.com must see: 云文档 plus each module's metric link (metrics in work/page.tsx). */
export const EXPECTED_APPS = ["/docs", "/oa/approvals", "/pms", "/crm/customers", "/erp", "/finance/invoices", "/wms/inventory", "/tms/orders"];

export function workbenchAppsCheck(found) {
  if (!found?.section) return { ok: false, msg: "工作台 has no 「工作空间应用」 section" };
  const missing = EXPECTED_APPS.filter((h) => !found.hrefs.includes(h));
  const modules = [...new Set(found.hrefs.map((h) => h.split(/[/?#]/)[1]).filter(Boolean))];
  const ok = missing.length === 0 && modules.length >= EXPECTED_APPS.length;
  return { ok, missing, modules, msg: `「工作空间应用」 links ${modules.length} distinct modules (${modules.join(", ")})${missing.length ? `; missing ${missing.join(", ")}` : ""}` };
}

export default async function journey({ page, sql, save, fact, assert }) {
  // anonymous deep link → login with next=
  await page.goto("/oa/approvals");
  const bounced = await page.url();
  assert(/\/login\?next=%2Foa%2Fapprovals/.test(bounced), `anonymous /oa/approvals redirects to /login?next=… (got ${bounced})`);
  await page.waitForText("登录协作空间");
  await page.shot("login-page");

  // wrong password: inline error, no session cookie
  await page.fill("css=input[name=email]", "admin@demo.com");
  await page.fill("css=input[name=password]", "wrong-password", { secret: true });
  await page.click("css=form button[type=submit]");
  await page.waitForText("邮箱或密码错误", { timeout: 30_000 });
  await page.shot("login-wrong-password");
  const cookieName = (await page.eval(`fetch('/api/realtime-token').then(r => r.status)`)) === 401 ? null : "unexpected";
  assert(cookieName === null, "still anonymous after a wrong password (/api/realtime-token → 401)");

  // right password: back to the deep link
  await page.fill("css=input[name=password]", "123456", { secret: true });
  await page.click("css=form button[type=submit]");
  await page.waitForUrl(/\/oa\/approvals$/, { timeout: 120_000 });
  await page.shot("after-login-deeplink");
  const session = (await page.cookies()).filter((c) => c.name.startsWith("oa_session"));
  save("session-cookie.json", session.map(({ name, httpOnly, sameSite, secure, expires, path }) => ({ name, httpOnly, sameSite, secure, expires, path })));
  assert(session.length === 1 && session[0].httpOnly, "exactly one HttpOnly oa_session* cookie");
  fact("cookieName", session[0].name);
  const me = await page.eval(`fetch('/api/realtime-token').then(r => r.status)`);
  assert(me === 200, `authenticated API call succeeds (/api/realtime-token → ${me})`);

  // rail → 工作台 (route handle: the OA sidebar also has a 工作台 link, to /oa)
  await page.click("css=a[href='/work']");
  await page.waitForUrl(/\/work$/);
  await page.shot("workbench");
  const tiles = await page.eval(WORKBENCH_APPS_EXPR);
  save("workbench-links.json", tiles);
  const apps = workbenchAppsCheck(tiles);
  assert(apps.ok, apps.msg);
  const admin = sql(`SELECT name FROM "User" WHERE email='admin@demo.com'`)[0];
  fact("adminName", admin.name);
}
