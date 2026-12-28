import "../oa-5tasks/setup-db";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseBudget } from "@/lib/pms/budget";

describe("parseBudget 的浮点边界", () => {
  it("大金额与常见两位小数按十进制文本判断，不被二进制浮点误差误伤", () => {
    for (const input of [123456789012.34, "123456789012.34", 99999999999.99, "99999999999.99", 0.1, "0.1", 0.29, "0.29"] as const) {
      const parsed = parseBudget(input);
      assert.equal(parsed.ok, true, JSON.stringify(input));
      if (parsed.ok) assert.equal(parsed.value, Number(input));
    }
  });

  it("三位小数与 number 的指数形态按指定原因拒绝；字符串指数仍是「必须是数字」", () => {
    for (const input of [1.005, "1.005", 1e-7] as const) {
      assert.deepEqual(parseBudget(input), { ok: false, error: "预算最多保留两位小数" }, JSON.stringify(input));
    }
    assert.deepEqual(parseBudget(1e21), { ok: false, error: "预算超出范围" });
    assert.deepEqual(parseBudget("1e21"), { ok: false, error: "预算必须是数字" });
    assert.deepEqual(parseBudget("1e-7"), { ok: false, error: "预算必须是数字" });
  });
});
