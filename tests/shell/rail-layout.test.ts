// OA 工作流 v2 #103：左侧主导航哪些在主栏、哪些收在「更多」，以及移动之后要保存什么
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { moveRailItem, parseRailMore, resolveRailLayout, stepRailItem, type RailPlace } from "@/lib/rail-layout";

const items = ["@messages", "@inbox", "@workflows", "@work", "crm", "@more"].map((id) => ({ id }));
const layout = (order: string[], more: string[] | null) => {
  const r = resolveRailLayout({ items, order, more });
  return [r.main.map((i) => i.id), r.more.map((i) => i.id)];
};
const NO_FLOW = ["@messages", "@inbox", "@work", "crm", "@more"];

describe("resolveRailLayout", () => {
  it("从未设置：工作流在「更多」里，其余按默认顺序", () => {
    assert.deepEqual(layout([], null), [NO_FLOW, ["@workflows"]]);
  });

  it("全部移出：「更多」是空的，不会退回默认", () => {
    assert.deepEqual(layout([], []), [items.map((i) => i.id), []]);
  });

  it("未知项忽略：没有权限或已移除的入口不会凭空出现", () => {
    assert.deepEqual(layout(["gone", "crm"], ["gone", "@inbox"]), [["crm", "@messages", "@workflows", "@work", "@more"], ["@inbox"]]);
    assert.deepEqual(resolveRailLayout({ items: [{ id: "@messages" }], order: [], more: null }).more, []);
  });

  it("重复项只算一次", () => {
    assert.deepEqual(layout(["crm", "crm", "@work"], ["@inbox", "@inbox"]), [["crm", "@work", "@messages", "@workflows", "@more"], ["@inbox"]]);
    assert.equal(resolveRailLayout({ items: [...items, ...items], order: [], more: [] }).main.length, items.length);
  });

  it("消息与「更多」自己被写进 more 也留在主栏", () => {
    assert.deepEqual(layout([], ["@messages", "@more", "crm"]), [["@messages", "@inbox", "@workflows", "@work", "@more"], ["crm"]]);
  });

  it("「更多」里的顺序也按 order", () => {
    assert.deepEqual(layout(["crm", "@inbox"], ["@inbox", "crm"])[1], ["crm", "@inbox"]);
  });
});

describe("parseRailMore", () => {
  it("区分从未设置与全部移出；读不懂的按从未设置", () => {
    assert.equal(parseRailMore(null), null);
    assert.deepEqual(parseRailMore("[]"), []);
    assert.deepEqual(parseRailMore('["crm","crm",1,"有 空格"]'), ["crm"]);
    for (const bad of ["", "{", '"crm"', "null"]) assert.equal(parseRailMore(bad), null, bad);
  });
});

describe("移动", () => {
  const move = (order: string[], more: string[] | null, id: string, to: RailPlace) => moveRailItem({ items, order, more }, id, to);
  const after = (order: string[], more: string[] | null, id: string, to: RailPlace) => {
    const next = move(order, more, id, to);
    assert.ok(next);
    return layout(next.order, next.more);
  };

  it("拖入：放到末尾或指定位置", () => {
    assert.deepEqual(after([], null, "crm", { zone: "more" }), [["@messages", "@inbox", "@work", "@more"], ["@workflows", "crm"]]);
    assert.deepEqual(after([], null, "crm", { zone: "more", target: "@workflows", before: true })[1], ["crm", "@workflows"]);
  });

  it("拖出：放到指定位置；没指定时放在「更多」前面。移出最后一个保存为空数组", () => {
    assert.deepEqual(after([], null, "@workflows", { zone: "main", target: "@messages", before: false }), [["@messages", "@workflows", "@inbox", "@work", "crm", "@more"], []]);
    assert.deepEqual(after([], null, "@workflows", { zone: "main" })[0], ["@messages", "@inbox", "@work", "crm", "@workflows", "@more"]);
    assert.deepEqual(move([], null, "@workflows", { zone: "main" })!.more, []);
  });

  it("只排序不改收纳：从未设置的仍是从未设置", () => {
    const next = move([], null, "crm", { zone: "main", target: "@messages", before: true })!;
    assert.equal(next.more, null);
    assert.equal(layout(next.order, next.more)[0][0], "crm");
  });

  it("拒绝收纳消息与「更多」；它们仍可在主栏里排序", () => {
    for (const id of ["@messages", "@more"]) {
      assert.equal(move([], null, id, { zone: "more" }), null, id);
      assert.equal(after([], null, id, { zone: "main", target: "@work", before: true })[0].indexOf(id) + 1, after([], null, id, { zone: "main", target: "@work", before: true })[0].indexOf("@work"));
    }
    assert.equal(move([], null, "gone", { zone: "more" }), null);
  });

  it("当前看不到的入口保留位置与收纳状态", () => {
    const next = moveRailItem({ items: items.filter((i) => i.id !== "@workflows"), order: ["hidden", "crm"], more: null }, "crm", { zone: "more" })!;
    assert.ok(next.order.includes("hidden"));
    assert.deepEqual(next.more, ["@workflows", "crm"]);
  });

  it("逐格移动：在各自的区域里换位，到头不动", () => {
    const step = (id: string, by: 1 | -1, more: string[] | null = null) => stepRailItem({ items, order: [], more }, id, by);
    assert.deepEqual(layout(step("@inbox", -1)!.order, null)[0].slice(0, 2), ["@inbox", "@messages"]);
    assert.deepEqual(layout(step("@inbox", 1)!.order, null)[0].slice(0, 3), ["@messages", "@work", "@inbox"]);
    assert.equal(step("@messages", -1), null);
    assert.equal(step("@workflows", 1), null);
    assert.deepEqual(layout(step("crm", -1, ["@inbox", "crm"])!.order, ["@inbox", "crm"])[1], ["crm", "@inbox"]);
  });
});
