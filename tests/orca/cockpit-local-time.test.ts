// 协同舱及同源组件的时间按本地时区显示：接口给的是 UTC ISO 串，直接切字符串会少 8 小时。
// 时区由 tests/setup-tz.mjs 固定为 Asia/Shanghai。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fmtShort, type CockpitCtx } from "@/components/orca/cockpit/cockpit-context";
import { EventsTimeline } from "@/components/orca/cockpit/events-timeline";

const ROOT = path.resolve(__dirname, "../..");

describe("fmtShort：UTC 时刻按本地时区显示", () => {
  it("换算到东八区", () => {
    assert.equal(fmtShort("2026-12-30T06:55:40.177Z"), "2026-12-30 14:55");
  });

  it("换算后跨日、跨年", () => {
    assert.equal(fmtShort("2026-12-31T16:30:00.000Z"), "2027-01-01 00:30");
  });

  it("空值和非法值显示占位符", () => {
    for (const value of [null, undefined, "", "not-a-date"]) assert.equal(fmtShort(value), "—");
  });
});

describe("EventsTimeline", () => {
  it("事件时间显示本地时间，不显示 UTC 时间", () => {
    const ctx = {
      runData: { events: [{ id: "ev-1", title: "方案已提交", actorUserName: null, createdAt: "2026-12-30T06:55:40.177Z" }] },
      eventsOpen: true,
      setEventsOpen: () => {},
    } as unknown as CockpitCtx;
    const html = renderToStaticMarkup(createElement(EventsTimeline, { ctx }));
    assert.ok(html.includes("2026-12-30 14:55"), html);
    assert.ok(!html.includes("2026-12-30 06:55"), html);
  });
});

describe("同源组件不再切 UTC 字符串，统一用 formatDateTime", () => {
  for (const file of [
    "src/components/orca/cockpit/cockpit-context.ts",
    "src/components/orca/orca-member-hub.tsx",
    "src/components/orca/session-reader.tsx",
    "src/components/pms/project-orca-tab.tsx",
  ]) {
    it(file, () => {
      const source = fs.readFileSync(path.join(ROOT, file), "utf8");
      assert.ok(!source.includes('.replace("T", " ").slice(0, 16)'), `${file} 仍在切 UTC 字符串`);
      assert.match(source, /import \{[^}]*\bformatDateTime\b[^}]*\} from "@\/lib\/format"/);
    });
  }
});
