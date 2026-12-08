// 固定行高虚拟窗口：大表只渲染可视区附近的行，垫片高度与总行高严格守恒
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeVirtualWindow,
  isNearWindowEnd,
  scrollTopToReveal,
  shouldVirtualize,
  VIRTUAL_FALLBACK_VIEWPORT,
  VIRTUAL_ROW_HEIGHT,
  VIRTUAL_THRESHOLD,
} from "@/components/base/lib/virtual-window";

const H = VIRTUAL_ROW_HEIGHT;
const COUNT = 20_000;

function win(scrollTop: number, viewportHeight = 600, count = COUNT) {
  return computeVirtualWindow({ count, rowHeight: H, scrollTop, viewportHeight });
}

describe("computeVirtualWindow", () => {
  it("渲染行数始终很少（600px 视口 / 2 万行），且高度守恒", () => {
    for (const scrollTop of [0, 1, 500, 10_000, 333.7, COUNT * H - 600, COUNT * H, COUNT * H + 9999]) {
      const w = win(scrollTop);
      const rendered = w.end - w.start;
      assert.ok(rendered < 60, `scrollTop=${scrollTop} rendered=${rendered}`);
      assert.equal(w.padTop + rendered * H + w.padBottom, w.totalHeight, `scrollTop=${scrollTop} 高度守恒`);
      assert.equal(w.totalHeight, COUNT * H);
      assert.ok(w.start >= 0 && w.end <= COUNT && w.start < w.end);
    }
  });

  it("顶部：无顶垫片，有底垫片；底部（含越界滚动）：无底垫片", () => {
    const top = win(0);
    assert.equal(top.start, 0);
    assert.equal(top.padTop, 0);
    assert.ok(top.padBottom > 0);

    for (const st of [COUNT * H - 600, COUNT * H + 5000]) {
      const bottom = win(st);
      assert.equal(bottom.end, COUNT);
      assert.equal(bottom.padBottom, 0);
    }
  });

  it("非行边界对齐的 scrollTop 也只多渲染一行以内", () => {
    const aligned = win(H * 100);
    const ragged = win(H * 100 + Math.floor(H / 2));
    assert.ok(ragged.end - ragged.start <= aligned.end - aligned.start + 1);
    assert.equal(ragged.padTop + (ragged.end - ragged.start) * H + ragged.padBottom, ragged.totalHeight);
  });

  it("0 行时全部归零", () => {
    const w = win(0, 600, 0);
    assert.deepEqual(w, { start: 0, end: 0, padTop: 0, padBottom: 0, totalHeight: 0 });
  });

  it("视口高度未测量（0）时使用回退视口", () => {
    const fallback = computeVirtualWindow({ count: COUNT, rowHeight: H, scrollTop: 0, viewportHeight: 0 });
    const explicit = computeVirtualWindow({
      count: COUNT,
      rowHeight: H,
      scrollTop: 0,
      viewportHeight: VIRTUAL_FALLBACK_VIEWPORT,
    });
    assert.equal(fallback.end - fallback.start, explicit.end - explicit.start);
  });

  it("shouldVirtualize：80 行整表渲染，81 行起窗口化", () => {
    assert.equal(shouldVirtualize(VIRTUAL_THRESHOLD), false);
    assert.equal(shouldVirtualize(VIRTUAL_THRESHOLD + 1), true);
    assert.equal(shouldVirtualize(80), false);
    assert.equal(shouldVirtualize(81), true);
  });

  it("isNearWindowEnd：窗口末尾接近已加载末尾时触发", () => {
    const near = win(COUNT * H - 600);
    assert.equal(isNearWindowEnd(near, COUNT), true);
    const far = win(0);
    assert.equal(isNearWindowEnd(far, COUNT), false);
  });

  it("scrollTopToReveal：已可见返回 null，否则给出刚好露出整行的位置", () => {
    assert.equal(scrollTopToReveal(5, H, 0, 600), null);
    // 目标在视口下方：对齐到视口底
    assert.equal(scrollTopToReveal(100, H, 0, 600), 100 * H + H - 600);
    // 目标在视口上方：对齐到顶
    assert.equal(scrollTopToReveal(2, H, 50 * H, 600), 2 * H);
    assert.equal(scrollTopToReveal(-1, H, 0, 600), null);
    assert.equal(scrollTopToReveal(3, 0, 0, 600), null);
  });
});
