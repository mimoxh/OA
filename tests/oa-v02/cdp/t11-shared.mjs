// T11 三个走查脚本共用的部分：视口、分隔条拖拽、几何断言。
import assert from "node:assert/strict";
import { settle, visible } from "../../oa-5tasks/cdp/steps.mjs";

const HEIGHT = { 360: 780, 390: 844, 1024: 768, 1280: 800, 1440: 900, 1920: 1080, 2560: 1440 };
export const viewport = (page, width) => page.send("Emulation.setDeviceMetricsOverride", { width, height: HEIGHT[width], deviceScaleFactor: 1, mobile: width < 768 });
export const pause = (page, ms) => page.eval(`new Promise((resolve) => setTimeout(resolve, ${ms}))`);
export const first = (selector) => `(${visible(selector)}[0] ?? null)`;
export const rect = (page, expression) =>
  page.eval(`(() => { const e = ${expression}; if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom }; })()`);
export const rects = (page, selector) =>
  page.eval(`${visible(selector)}.map((e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom, text: e.innerText.slice(0, 30) }; })`);

export async function noOverflow(page, why) {
  const [scroll, inner] = await page.eval(`[document.documentElement.scrollWidth, window.innerWidth]`);
  assert.ok(scroll <= inner, `${why}：页面横向溢出 ${scroll} > ${inner}`);
}

/** 两两不重叠（允许 1px 取整误差） */
export function noOverlap(boxes, why) {
  for (let i = 0; i < boxes.length; i += 1)
    for (let j = i + 1; j < boxes.length; j += 1) {
      const [a, b] = [boxes[i], boxes[j]];
      const x = Math.min(a.right, b.right) - Math.max(a.x, b.x);
      const y = Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y);
      assert.ok(x <= 1 || y <= 1, `${why}：「${a.text}」与「${b.text}」重叠 ${Math.round(x)}×${Math.round(y)}`);
    }
}

const mouse = (page, type, x, y, extra = {}) => page.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1, ...extra });
export async function clickAt(page, expression, why, clicks = 1) {
  const r = await rect(page, expression);
  assert.ok(r, `找不到：${why}`);
  const [x, y] = [r.x + r.w / 2, r.y + r.h / 2];
  await mouse(page, "mouseMoved", x, y);
  for (let n = 1; n <= clicks; n += 1) {
    await mouse(page, "mousePressed", x, y, { buttons: 1, clickCount: n });
    await mouse(page, "mouseReleased", x, y, { clickCount: n });
  }
}

const HANDLE = first("[data-panel-resize]");
export const panelWidth = (page) => page.eval(`(() => { const h = ${HANDLE}; return h ? Math.round(document.getElementById(h.getAttribute("aria-controls")).getBoundingClientRect().width) : null; })()`);
export async function dragPanel(page, dx) {
  assert.ok(await settle(page, `!!${HANDLE}`), "应有宽度分隔条");
  const r = await rect(page, HANDLE);
  const [x, y] = [r.x + r.w / 2, r.y + r.h / 2 + 60];
  await mouse(page, "mouseMoved", x, y);
  await mouse(page, "mousePressed", x, y, { buttons: 1 });
  for (const t of [0.3, 0.7, 1]) await mouse(page, "mouseMoved", x + dx * t, y, { buttons: 1 });
  await mouse(page, "mouseReleased", x + dx, y);
  await pause(page, 150);
  return panelWidth(page);
}
export async function resetPanel(page) {
  await clickAt(page, HANDLE, "宽度分隔条", 2);
  await pause(page, 150);
  return panelWidth(page);
}
