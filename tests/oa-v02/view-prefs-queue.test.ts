import "../oa-5tasks/setup-db";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createViewPrefsQueue, type ViewPrefsWrite } from "@/components/base/lib/prefs-queue";
import { hidePreset, moveView, type ViewPrefs } from "@/lib/base/core/view-prefs";
import { createBaseTableClient, type WorkspaceView } from "@/components/base/lib/table-client";

const prefs = (id: string): ViewPrefs => ({ order: [id], hiddenPresetIds: [], defaultViewId: null });
const flush = async () => {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("view-prefs latest-wins 写入队列", () => {
  it("A/B/C 快速连续点击只发 in-flight 的 A 和最新的 C；中间成功响应不作为最终本地态落回", async () => {
    const first = deferred<ViewPrefs>();
    const writes: string[] = [];
    const confirmed: { id: string; final: boolean }[] = [];
    const queue = createViewPrefsQueue({
      writer: (target) => {
        writes.push(target.prefs.order[0]);
        return target.prefs.order[0] === "A" ? first.promise : Promise.resolve(target.prefs);
      },
      onConfirmed: (saved, meta) => confirmed.push({ id: saved.order[0] ?? "", final: meta.final }),
    });
    queue.enqueue({ prefs: prefs("A") });
    queue.enqueue({ prefs: prefs("B") });
    queue.enqueue({ prefs: prefs("C") });
    first.resolve(prefs("A"));
    await flush();
    assert.deepEqual(writes, ["A", "C"]);
    assert.deepEqual(confirmed, [
      { id: "A", final: false },
      { id: "C", final: true },
    ]);
    assert.equal(queue.confirmed().order[0], "C");
  });

  it("旧目标失败时已有 pending：不回滚、不报错，直接尝试 pending", async () => {
    const first = deferred<ViewPrefs>();
    const writes: string[] = [];
    const failures: unknown[] = [];
    const queue = createViewPrefsQueue({
      writer: (target) => {
        writes.push(target.prefs.order[0]);
        return target.prefs.order[0] === "A" ? first.promise : Promise.resolve(target.prefs);
      },
      onFailure: (error) => failures.push(error),
    });
    queue.enqueue({ prefs: prefs("A") });
    queue.enqueue({ prefs: prefs("B") });
    first.reject(new Error("offline"));
    await flush();
    assert.deepEqual(writes, ["A", "B"]);
    assert.equal(failures.length, 0);
    assert.equal(queue.confirmed().order[0], "B");
  });

  it("最后一个目标失败才回滚到确认基线；reset 作为 pending 会按 reset 写入", async () => {
    const base = prefs("base");
    const failing = deferred<ViewPrefs>();
    const failures: { confirmed: ViewPrefs }[] = [];
    const writes: ViewPrefsWrite[] = [];
    const queue = createViewPrefsQueue({
      writer: (target) => {
        writes.push(target);
        return target.prefs.order[0] === "bad" ? failing.promise : Promise.resolve(target.reset ? { order: [], hiddenPresetIds: [], defaultViewId: null } : target.prefs);
      },
      onFailure: (_error, confirmed) => failures.push({ confirmed }),
    });
    queue.adoptConfirmed(base);
    queue.enqueue({ prefs: prefs("bad") });
    failing.reject(new Error("offline"));
    await flush();
    assert.deepEqual(failures.map((x) => x.confirmed), [base]);

    writes.length = 0;
    queue.enqueue({ prefs: prefs("next") });
    queue.enqueue({ prefs: { order: [], hiddenPresetIds: [], defaultViewId: null }, reset: true });
    // next 已成功但 reset 已在等待；reset 是最新完整目标，必须真正发 DELETE，而不是被旧成功覆盖
    await flush();
    assert.equal(writes[1]?.reset, true);
    assert.deepEqual(queue.confirmed(), { order: [], hiddenPresetIds: [], defaultViewId: null });
  });
});


describe("hidePreset 的兜底可见视图", () => {
  it("一个预置视图只因 fallback 可见时，再次隐藏它返回 fellBack，让调用方提示而不是无事发生", () => {
    const views = [{ id: "preset_all", preset: true }, { id: "preset_mine", preset: true }];
    const result = hidePreset(views, { order: ["preset_all", "preset_mine"], hiddenPresetIds: ["preset_all", "preset_mine"], defaultViewId: null }, "preset_all");
    assert.equal(result.fellBack, true);
    assert.deepEqual(result.prefs.hiddenPresetIds, ["preset_all", "preset_mine"]);
  });
});

describe("项目范围客户端的 view-prefs 保真", () => {
  const view = (id: string, preset = true): WorkspaceView => ({
    id,
    name: id,
    type: "table",
    preset,
    scope: "shared",
    filters: id === "preset_standalone" ? [{ propertyId: "sys_project", operator: "is_empty" }] : [],
    sorts: [],
    hiddenPropertyIds: [],
    propertyOrder: [],
    widths: {},
  });

  it("{projectId} 客户端过滤独立任务视图后，移动并保存仍保留它在 order 的第一位", async () => {
    const ids = ["preset_mine", "preset_created", "preset_standalone", "preset_all"];
    const initialPrefs: ViewPrefs = { order: ["preset_standalone", "preset_mine", "preset_created", "preset_all"], hiddenPresetIds: [], defaultViewId: null };
    const payload = {
      table: {
        tableKind: "base",
        tableRef: "pms.task",
        name: "任务",
        icon: null,
        source: "entity",
        entityKey: "pms.task",
        appKey: "pms",
        fields: [{ id: "sys_project", name: "所属项目", type: "relation", system: { key: "projectId", lock: "schema" } }],
        revision: 1,
        rowAcl: {},
        canWrite: true,
        canManage: true,
      },
      views: ids.map((id) => view(id)),
      viewPrefs: initialPrefs,
      members: [],
      page: { rows: [], total: 0, nextCursor: null },
      currentUserId: "u1",
    };
    const putBodies: ViewPrefs[] = [];
    const fetchStub = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET").toUpperCase() === "PUT") {
        const body = JSON.parse(String(init?.body)) as ViewPrefs;
        putBodies.push(body);
        return Response.json({ viewPrefs: body });
      }
      return Response.json(payload);
    }) as typeof fetch;
    const client = createBaseTableClient("pms", "task", { projectId: "p1" }, { fetch: fetchStub });
    const loaded = await client.load();
    assert.ok(!loaded.views.some((item) => item.id === "preset_standalone"), "项目页不显示独立任务视图");
    assert.equal(loaded.viewPrefs?.order[0], "preset_standalone", "客户端不能用过滤后的视图重规范化掉 absent id");
    const moved = moveView(loaded.views, loaded.viewPrefs!, "preset_mine", "preset_all", "after");
    await client.saveViewPrefs!(moved);
    assert.equal(putBodies[0]?.order[0], "preset_standalone");
  });
});
