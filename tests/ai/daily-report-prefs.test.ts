import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  DAILY_REPORT_COLLAPSED_COOKIE,
  dailyReportCollapsedCookie,
  isDailyReportCollapsed,
  readDailyReportCollapsed,
  showLegacyTodos,
} from "@/lib/ai/daily-report-prefs";

const root = path.resolve(__dirname, "../..");

describe("智能日报收起状态（Cookie）", () => {
  it("只有值为 1 才算收起", () => {
    assert.equal(isDailyReportCollapsed("1"), true);
    for (const v of [undefined, null, "", "0", "true", " 1"]) assert.equal(isDailyReportCollapsed(v), false, String(v));
  });

  it("从 document.cookie 字符串读取，忽略其他 Cookie 和同名前缀", () => {
    assert.equal(readDailyReportCollapsed(""), false);
    assert.equal(readDailyReportCollapsed(undefined), false);
    assert.equal(readDailyReportCollapsed(`oa_session=abc; ${DAILY_REPORT_COLLAPSED_COOKIE}=1; theme=x`), true);
    assert.equal(readDailyReportCollapsed(`${DAILY_REPORT_COLLAPSED_COOKIE}=1`), true);
    assert.equal(readDailyReportCollapsed(`${DAILY_REPORT_COLLAPSED_COOKIE}=`), false);
    assert.equal(readDailyReportCollapsed(`x${DAILY_REPORT_COLLAPSED_COOKIE}=1; a=b`), false);
    assert.equal(readDailyReportCollapsed(`${DAILY_REPORT_COLLAPSED_COOKIE}_old=1`), false);
  });

  it("写入的 Cookie 全站有效；收起保留一年，展开直接删除", () => {
    const on = dailyReportCollapsedCookie(true);
    assert.match(on, new RegExp(`^${DAILY_REPORT_COLLAPSED_COOKIE}=1;`));
    assert.match(on, /Path=\//);
    assert.match(on, /SameSite=Lax/);
    assert.match(on, /Max-Age=31536000/);
    const off = dailyReportCollapsedCookie(false);
    assert.match(off, new RegExp(`^${DAILY_REPORT_COLLAPSED_COOKIE}=;`));
    assert.match(off, /Max-Age=0/);
    // 写入后再读回，结果与写入的状态一致
    assert.equal(readDailyReportCollapsed(on.split(";")[0]), true);
    assert.equal(readDailyReportCollapsed(off.split(";")[0]), false);
  });
});

describe("工作台原有「待办」区的显隐", () => {
  it("日报展开时隐藏，收起时显示；工作台没有日报时照常显示", () => {
    assert.equal(showLegacyTodos({ hasDailyReport: true, collapsed: false }), false);
    assert.equal(showLegacyTodos({ hasDailyReport: true, collapsed: true }), true);
    assert.equal(showLegacyTodos({ hasDailyReport: false, collapsed: false }), true);
    assert.equal(showLegacyTodos({ hasDailyReport: false, collapsed: true }), true);
  });

  it("工作台用服务端读到的 Cookie 渲染日报和待办区，桌面与手机的待办区都受控", () => {
    const page = fs.readFileSync(path.join(root, "src/app/(app)/work/page.tsx"), "utf8");
    assert.match(page, /cookies\(\)\)\.get\(DAILY_REPORT_COLLAPSED_COOKIE\)/);
    assert.match(page, /<DailyReportCard[^>]*initialCollapsed=\{reportCollapsed\}/);
    assert.match(page, /dailyReport \? <LegacyTodos initialCollapsed=\{reportCollapsed\}>/);
    assert.match(page, /legacyTodos\(\s*<div className="mt-5 md:hidden" data-mobile-todos>/);
    assert.match(page, /legacyTodos\(\s*<div data-legacy-todos>/);
    const card = fs.readFileSync(path.join(root, "src/app/(app)/work/daily-report-card.tsx"), "utf8");
    assert.doesNotMatch(card, /localStorage/);
    assert.match(card, /useDailyReportCollapsed\(initialCollapsed\)/);
  });
});
