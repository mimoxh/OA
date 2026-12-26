// CDP 走查脚本的共用部分（规格：.scratch/oa-5tasks/spec.md）。每一步单独记录通过与否和原因，全部走完再一起报错：一次运行就能看到所有红灯。
// 用法：oa-verify.mjs launch → doctor → drive tests/oa-5tasks/cdp/<脚本>.mjs → cleanup（见 .agents/skills/verify-oa/SKILL.md）；结果在证据目录的 steps.json。

const HEIGHT = { 390: 844, 1280: 800, 1440: 900, 1920: 1080, 2560: 1440 };
export const WIDTHS = Object.keys(HEIGHT).map(Number);
export const DESKTOP_WIDTHS = WIDTHS.filter((w) => w >= 768);

/** 切换视口；390 按手机模拟 */
export const resize = (page, width) => page.send("Emulation.setDeviceMetricsOverride", { width, height: HEIGHT[width], deviceScaleFactor: 1, mobile: width < 768 });

/** 等页面里的表达式为真并返回它的值；等不到时返回最后一次的值，由后面的断言说明原因。用定时器轮询：页面在后台时 requestAnimationFrame 不会触发 */
export const settle = (page, expression, timeoutMs = 6000) =>
  page.eval(`new Promise((resolve) => {
    const until = performance.now() + ${timeoutMs};
    const look = () => {
      const value = (() => (${expression}))();
      if (value || performance.now() > until) resolve(value);
      else setTimeout(look, 50);
    };
    look();
  })`);

/**
 * 在主页面以 email 登录，也用来在同一台电脑上换人：先在隔离的浏览器上下文里登录，再把会话 Cookie 换过来，主页面的 localStorage 留着。
 * 不直接用 ctx.login：演示密码 123456 在已泄露密码库里，Chrome 会弹出改密码的窗口，挡住之后所有的点击；隔离上下文不做这项检查。
 */
export async function signIn({ page, actor }, email) {
  const other = await actor(email.split("@")[0], email);
  for (const { name, value, domain, path, httpOnly, secure, sameSite, expires } of await other.cookies()) {
    await page.send("Network.setCookie", { name, value, domain, path, httpOnly, secure, sameSite, expires });
  }
  await page.send("Page.bringToFront");
}

/** 页面里能看见的元素（可点、可读），供表达式使用 */
export const visible = (selector) => `[...document.querySelectorAll(${JSON.stringify(selector)})].filter((e) => e.checkVisibility({ visibilityProperty: true }) && e.getBoundingClientRect().width > 0)`;

export function recorder({ page, save, fact }) {
  const results = [];
  return {
    /** 走一步；失败时截图并接着走下一步 */
    async step(name, run) {
      try {
        await run();
        results.push({ name, ok: true });
      } catch (e) {
        results.push({ name, ok: false, why: String(e.message ?? e).slice(0, 600) });
        await page.shot(`fail-${results.length}`);
      }
    },
    finish() {
      save("steps.json", results);
      const failed = results.filter((r) => !r.ok);
      fact("steps", { total: results.length, failed: failed.length });
      if (failed.length) throw new Error(`${failed.length}/${results.length} 步没通过：${failed.map((r) => `「${r.name}」`).join("")}`);
    },
  };
}
