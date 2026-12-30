// 拖拽排序的前端纯函数：移动、按手动顺序归位、原位判断、能否互相排序、上移 / 下移的落点与菜单
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildDatabaseRowMenuItems } from "@/components/docs/database/db-menu-helpers";
import { isInPlace, moveRowTo, placeByManualOrder, reorderBlocker, settleMove, stepPosition } from "@/components/base/lib/row-ops";
import type { RowDTO } from "@/lib/base/core/types";

const row = (id: string, sortOrder: number, extra: { project?: string | null; canEdit?: boolean; createdAt?: string } = {}): RowDTO => ({
  id, title: id, icon: null, cover: null, sortOrder, properties: {}, createdAt: extra.createdAt ?? "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  relations: { sys_project: { items: extra.project ? [{ id: extra.project, title: extra.project, icon: null }] : [], total: extra.project ? 1 : 0 } },
  perms: { canEdit: extra.canEdit ?? true, canDelete: true },
});
const ids = (rows: readonly RowDTO[]) => rows.map((r) => r.id).join("");
const list = () => [row("a", 1, { project: "p" }), row("b", 2, { project: "p" }), row("c", 3, { project: "p" }), row("d", 4, { project: "p" })];

describe("moveRowTo / isInPlace", () => {
  it("往上往下移到紧前紧后；目标不在时原样返回；不改输入", () => {
    const rows = list();
    assert.equal(ids(moveRowTo(rows, "a", { anchorId: "c", place: "after" })), "bcad");
    assert.equal(ids(moveRowTo(rows, "d", { anchorId: "b", place: "before" })), "adbc");
    assert.equal(moveRowTo(rows, "a", { anchorId: "x", place: "after" }), rows);
    assert.equal(ids(rows), "abcd");
  });
  it("落在原位：相邻的上半 / 下半与自身", () => {
    const rows = list();
    for (const position of [{ anchorId: "a", place: "after" }, { anchorId: "c", place: "before" }, { anchorId: "b", place: "after" }] as const) assert.equal(isInPlace(rows, "b", position), true);
    assert.equal(isInPlace(rows, "b", { anchorId: "c", place: "after" }), false);
  });
});

describe("按手动顺序归位", () => {
  it("顺序值变了就回到该在的位置；同值看创建时间再看 id", () => {
    const rows = list();
    rows[0] = row("a", 3.5, { project: "p" });
    assert.equal(ids(placeByManualOrder(rows, "a")), "bcad");
    rows[0] = row("a", 3, { project: "p", createdAt: "2026-01-02T00:00:00.000Z" });
    assert.equal(ids(placeByManualOrder(rows, "a")), "bcad");
    rows[0] = row("a", 3, { project: "p" });
    assert.equal(ids(placeByManualOrder(rows, "a")), "bacd");
  });
  it("看板：只和同一列的行比较", () => {
    const rows = [row("a", 9), row("b", 10), row("x", 1), row("y", 5)];
    const right = new Set(["a", "x", "y"]);
    assert.equal(ids(placeByManualOrder(rows, "a", (r) => right.has(r.id))), "bxya");
  });
  it("移动确认：顺序值可信时按值归位，其他行已重编号时停在锚点旁", () => {
    assert.equal(ids(settleMove([row("a", 1), row("d", 1.5), row("b", 2)], "d", { anchorId: "a", place: "after" })), "adb");
    assert.equal(ids(settleMove([row("a", 1), row("d", 1500), row("b", 1)], "d", { anchorId: "a", place: "after" })), "adb");
    // 混排：真实位置在别的项目的行之后
    const mixed = [row("a", 100, { project: "p" }), row("d", 550, { project: "p" }), row("z", 200, { project: "q" }), row("b", 1000, { project: "p" })];
    assert.equal(ids(settleMove(mixed, "d", { anchorId: "a", place: "after" })), "azdb");
  });
});

describe("能否互相排序", () => {
  it("同项目、同为可编辑独立任务可以；跨项目和只读不行", () => {
    const p = row("a", 1, { project: "p" });
    assert.equal(reorderBlocker(p, row("b", 2, { project: "p", canEdit: false })), null);
    assert.equal(reorderBlocker(row("s", 1), row("t", 2)), null);
    for (const other of [row("b", 2, { project: "q" }), row("s", 2)]) assert.equal(reorderBlocker(p, other), "暂不支持跨项目调整顺序，请按项目筛选后或同项目内拖拽");
    assert.match(reorderBlocker(row("s", 1), row("t", 2, { canEdit: false })) ?? "", /独立任务/);
    assert.match(reorderBlocker(row("a", 1, { project: "p", canEdit: false }), p) ?? "", /没有/);
  });
  it("上移 / 下移跳过别的项目，到头返回 null", () => {
    const rows = [row("a", 1, { project: "p" }), row("x", 2, { project: "q" }), row("b", 3, { project: "p" })];
    assert.deepEqual(stepPosition(rows, "b", -1), { anchorId: "a", place: "before" });
    assert.deepEqual(stepPosition(rows, "a", 1), { anchorId: "b", place: "after" });
    assert.equal(stepPosition(rows, "a", -1), null);
    assert.equal(stepPosition(rows, "x", 1), null);
  });
});

describe("右键菜单「上移」「下移」", () => {
  const build = (reorder?: { up: boolean; down: boolean }, canWrite = true) => {
    const moved: number[] = [];
    const noop = () => {};
    const items = buildDatabaseRowMenuItems({ row: row("a", 1), canWrite, reorder }, { onOpenDrawer: noop, onOpenNewTab: noop, onCopyLink: noop, onMoveBy: (d) => void moved.push(d) });
    return { moved, get: (key: string) => items.find((i) => "key" in i && i.key === key) as { label: string; disabled?: boolean; onSelect: () => void } | undefined };
  };
  it("到头的方向禁用；不能排序或只读时不出现", () => {
    const m = build({ up: false, down: true });
    assert.deepEqual([m.get("move-up")?.label, m.get("move-up")?.disabled, m.get("move-down")?.label, m.get("move-down")?.disabled], ["上移", true, "下移", false]);
    m.get("move-down")!.onSelect();
    assert.deepEqual(m.moved, [1]);
    assert.equal(build().get("move-up"), undefined);
    assert.equal(build({ up: true, down: true }, false).get("move-up"), undefined);
  });
});
