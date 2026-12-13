// Journey: 登录 / 工作台 — anonymous deep link is bounced to /login?next=…, a wrong password is refused,
// the right one lands back on the deep link with an HttpOnly session cookie, and the rail reaches 工作台 (/work).
export default async function ({ page, sql, save, fact, assert }) {
  // anonymous deep link → login with next=
  await page.goto("/oa/approvals");
  const bounced = await page.url();
  assert(/\/login\?next=%2Foa%2Fapprovals/.test(bounced), `anonymous /oa/approvals redirects to /login?next=… (got ${bounced})`);
  await page.waitForText("登录协作空间");
  await page.shot("login-page");

  // wrong password: inline error, no session cookie
  await page.fill("css=input[name=email]", "admin@demo.com");
  await page.fill("css=input[name=password]", "wrong-password");
  await page.click("css=form button[type=submit]");
  await page.waitForText("邮箱或密码错误", { timeout: 30_000 });
  await page.shot("login-wrong-password");
  const cookieName = (await page.eval(`fetch('/api/realtime-token').then(r => r.status)`)) === 401 ? null : "unexpected";
  assert(cookieName === null, "still anonymous after a wrong password (/api/realtime-token → 401)");

  // right password: back to the deep link
  await page.fill("css=input[name=password]", "123456");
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
  const tiles = await page.eval(`[...document.querySelectorAll('a[href]')].map(a => a.getAttribute('href')).filter(h => /^\\/(oa|pms|crm|erp|finance|wms|tms|docs)(\\/|$)/.test(h))`);
  save("workbench-links.json", tiles);
  assert(tiles.length >= 5, `工作台 lists module entries (${tiles.length} links)`);
  const admin = sql(`SELECT name FROM "User" WHERE email='admin@demo.com'`)[0];
  fact("adminName", admin.name);
}
