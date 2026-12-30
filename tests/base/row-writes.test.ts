// 多值单元格（协作人、多选）的行写入队列：先显示后确认、同一行按序提交、失败退回。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { waitUntil } from "../wait";
import { RowWriteQueue } from "@/components/base/lib/row-writes";
import type { FieldDefinition, RowDTO } from "@/lib/base/core/types";

const FIELDS = [
  { id: "people", name: "协作人", type: "person", person: { multiple: true } },
  { id: "tags", name: "标签", type: "multi_select" },
  { id: "status", name: "状态", type: "select" },
] as FieldDefinition[];
const row = (properties: Record<string, unknown>) => ({ id: "r1", title: "任务", properties }) as unknown as RowDTO;

function setup(initial: Record<string, unknown>) {
  const queue = new RowWriteQueue();
  let shown = row(initial);
  const sent: { patch: Record<string, unknown>; resolve: (r: RowDTO) => void; reject: (e: Error) => void }[] = [];
  const write = (properties: Record<string, unknown>) =>
    queue.write("r1", { properties } as never, {
      current: shown,
      fields: FIELDS,
      show: (r) => void (shown = r),
      write: () => new Promise<RowDTO>((resolve, reject) => sent.push({ patch: properties, resolve, reject })),
    });
  const sentCount = (n: number) => waitUntil(() => sent.length >= n, `第 ${n} 次写入发出`);
  return { queue, write, sent, sentCount, props: () => shown.properties as Record<string, unknown> };
}

describe("多值单元格的行写入", () => {
  it("移除最后一位：不等接口返回就清空", async () => {
    const t = setup({ people: ["a"] });
    const done = t.write({ people: null });
    assert.equal(t.props().people, undefined);
    await t.sentCount(1);
    t.sent[0].resolve(row({}));
    await done;
    assert.equal(t.props().people, undefined);
  });

  it("连续点掉两个：先回来的响应不会把已移除的带回来，第二次写入等第一次完成才发出", async () => {
    const t = setup({ people: ["a", "b", "c"] });
    const first = t.write({ people: ["b", "c"] });
    const second = t.write({ people: ["c"] });
    assert.deepEqual(t.props().people, ["c"]);
    await t.sentCount(1);
    assert.equal(t.sent.length, 1, "同一行按序提交");
    t.sent[0].resolve(row({ people: ["b", "c"] }));
    await first;
    assert.deepEqual(t.props().people, ["c"]);
    await t.sentCount(2);
    t.sent[1].resolve(row({ people: ["c"] }));
    await second;
    assert.deepEqual(t.props().people, ["c"]);
  });

  it("写入失败：退回最近一次确认的值并抛出原因，后续写入照常", async () => {
    const t = setup({ tags: ["x", "y"] });
    const failed = t.write({ tags: ["x"] });
    await t.sentCount(1);
    t.sent[0].reject(new Error("没有权限"));
    await assert.rejects(failed, /没有权限/);
    assert.deepEqual(t.props().tags, ["x", "y"]);
    const next = t.write({ tags: null });
    await t.sentCount(2);
    t.sent[1].resolve(row({}));
    await next;
    assert.equal(t.props().tags, undefined);
  });

  it("移动：不同行也按发出顺序逐个提交；待确认的移动可以重放；失败退回期间实时更新过的行", async () => {
    const queue = new RowWriteQueue();
    const shows: string[] = [];
    const sent: { id: string; resolve: (r: RowDTO) => void; reject: (e: Error) => void }[] = [];
    const move = (id: string, anchorId: string, properties?: Record<string, unknown>) =>
      queue.write(id, { ...(properties ? { properties } : {}), position: { anchorId, place: "after" } } as never, {
        current: { ...row({ status: "TODO" }), id, sortOrder: 1 },
        fields: FIELDS,
        show: (r, stage) => void shows.push(`${stage}:${r.id}:${r.properties.status}:${r.sortOrder}`),
        write: () => new Promise<RowDTO>((resolve, reject) => sent.push({ id, resolve, reject })),
      });
    const first = move("a", "x", { status: "DONE" });
    const second = move("b", "a");
    assert.deepEqual(shows, ["pending:a:DONE:1", "pending:b:TODO:1"], "状态随移动一起先显示");
    assert.deepEqual(queue.pendingMoves().map((m) => m.rowId), ["a", "b"]);
    await waitUntil(() => sent.length === 1, "第一次移动发出");
    queue.reconcile({ ...row({ status: "REVIEW" }), id: "a", sortOrder: 7 });
    sent[0].reject(new Error("目标任务已被删除"));
    await assert.rejects(first, /已被删除/);
    assert.equal(shows[2], "reverted:a:REVIEW:7");
    await waitUntil(() => sent.length === 2, "前一次失败不影响下一次");
    assert.deepEqual(queue.pendingMoves().map((m) => m.rowId), ["b"]);
    sent[1].resolve({ ...row({ status: "TODO" }), id: "b", sortOrder: 5 });
    await second;
    assert.equal(shows[3], "confirmed:b:TODO:5");
    assert.equal(queue.pendingMoves().length, 0);
  });

  it("optimistic：日期等单值字段也先显示，失败退回", async () => {
    const queue = new RowWriteQueue();
    let shown = row({ due: "2026-01-01" });
    const done = queue.write("r1", { properties: { due: "2026-01-03" } }, { current: shown, fields: FIELDS, optimistic: true, show: (r) => void (shown = r), write: () => Promise.reject(new Error("没有权限")) });
    assert.equal(shown.properties.due, "2026-01-03");
    await assert.rejects(done, /没有权限/);
    assert.equal(shown.properties.due, "2026-01-01");
  });

  it("提交期间的实时回读不会盖掉本地改动；状态等单值字段仍等服务端确认", async () => {
    const t = setup({ people: ["a", "b"], status: "TODO" });
    const done = t.write({ people: ["b"], status: "DONE" });
    assert.equal(t.props().status, "TODO");
    assert.deepEqual(t.queue.reconcile(row({ people: ["a", "b"], status: "TODO" })).properties.people, ["b"]);
    await t.sentCount(1);
    t.sent[0].resolve(row({ people: ["b"], status: "DONE" }));
    await done;
    assert.equal(t.props().status, "DONE");
    assert.deepEqual(t.queue.reconcile(row({ people: ["a"] })).properties.people, ["a"], "没有待确认的改动时以服务端为准");
  });
});
