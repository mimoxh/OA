import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { synthesizeWorkers } from "@/lib/orca/v3/worker-synth";

describe("v3 synthesizeWorkers", () => {
  it("同一 dispatchId 的 origin/executor 报告按职责字段合并", () => {
    const out = synthesizeWorkers([
      {
        dispatchId: "d1",
        instanceId: "origin-inst",
        observedAt: 10,
        orcaRunId: "run-1",
        objective: "修复登录页",
        title: "登录修复 Worker",
        state: "working",
        dispatchStatus: "running",
        projection: { host: "192.168.233.101" },
      },
      {
        dispatchId: "d1",
        instanceId: "executor-inst",
        observedAt: 20,
        objective: "Coordinated from origin-inst: 修复登录页",
        coordinatedFrom: "origin-inst",
        workspaceKey: "wt-1",
        liveness: "alive",
        activity: "editing",
        state: "working",
        orcaSessionId: "sess-1",
        lastSaid: "正在修改",
      },
    ]);
    assert.equal(out.length, 1);
    assert.deepEqual(out[0], {
      dispatchId: "d1",
      orcaTaskId: null,
      orcaRunId: "run-1",
      objective: "修复登录页",
      title: "登录修复 Worker",
      originInstanceId: "origin-inst",
      executorInstanceId: "executor-inst",
      executorHostLabel: null,
      coordinatedFrom: "origin-inst",
      workspaceKey: "wt-1",
      hostSetupId: null,
      orcaRepoId: null,
      agent: null,
      state: "working",
      dispatchStatus: "running",
      stage: null,
      liveness: "alive",
      activity: "editing",
      waitingOnHuman: false,
      retryOfDispatchId: null,
      orcaSessionId: "sess-1",
      lastSaid: "正在修改",
      outputCursor: null,
      startedAt: null,
      settledAt: null,
      originSeenAt: 10,
      executorSeenAt: 20,
      isContainer: true,
    });
  });

  it("executor instance 未知时用 origin projection.host 补 executorHostLabel", () => {
    const out = synthesizeWorkers([
      { dispatchId: "d", instanceId: "origin", observedAt: 1, projection: { host: "192.168.233.101" }, title: "任务" },
      { dispatchId: "d", observedAt: 2, coordinatedFrom: "origin", workspaceKey: "w", liveness: "alive" },
    ]);
    assert.equal(out[0].executorInstanceId, null);
    assert.equal(out[0].executorHostLabel, "192.168.233.101");
  });

  it("settled 状态不被更新的非 settled 状态覆盖；更新的 settled 状态可胜出", () => {
    const out = synthesizeWorkers([
      { dispatchId: "d", instanceId: "origin", observedAt: 30, state: "working" },
      { dispatchId: "d", instanceId: "exec", observedAt: 20, coordinatedFrom: "origin", state: "succeeded", settledAt: 20 },
    ]);
    assert.equal(out[0].state, "succeeded");

    const failedLater = synthesizeWorkers([
      { dispatchId: "d", instanceId: "origin", observedAt: 10, state: "succeeded" },
      { dispatchId: "d", instanceId: "exec", observedAt: 20, coordinatedFrom: "origin", state: "failed", settledAt: 20 },
    ]);
    assert.equal(failedLater[0].state, "failed");
  });

  it("同一侧多次上报按字段合并：新报告不丢更早报告的 title/objective", () => {
    const out = synthesizeWorkers([
      { dispatchId: "d", instanceId: "origin", observedAt: 1, objective: "目标", title: "标题", orcaRunId: "run" },
      { dispatchId: "d", instanceId: "origin", observedAt: 2, state: "working" },
    ]);
    assert.equal(out[0].objective, "目标");
    assert.equal(out[0].title, "标题");
    assert.equal(out[0].orcaRunId, "run");
    assert.equal(out[0].state, "working");
    assert.equal(out[0].originSeenAt, 2);
  });

  it("不同 dispatchId 不合并，输出按 dispatchId 稳定排序", () => {
    const out = synthesizeWorkers([
      { dispatchId: "z", instanceId: "a", observedAt: 1 },
      { dispatchId: "a", instanceId: "a", observedAt: 1 },
    ]);
    assert.deepEqual(out.map((x) => x.dispatchId), ["a", "z"]);
  });
});
