import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildOrcaHref,
  foldToolEntries,
  fmtDuration,
  fmtRelative,
  parseOrcaNav,
  projectMatchesFilter,
  workerStateMeta,
} from "@/lib/orca/v3/ui-shared";

describe("orca v3 ui-shared 纯 helper", () => {
  it("parseOrcaNav/buildOrcaHref round-trip；未知 tab → overview；legacy tab=repos → projects", () => {
    const nav = parseOrcaNav({ tab: "bots", bot: "b1", item: "uid x", q: "货运" });
    assert.equal(nav.tab, "bots");
    assert.equal(nav.bot, "b1");
    const href = buildOrcaHref(nav);
    assert.equal(href, `/orca?tab=bots&bot=b1&item=uid+x&q=${encodeURIComponent("货运")}`);
    const back = parseOrcaNav(new URLSearchParams(href.split("?")[1]));
    assert.deepEqual(back, nav);

    assert.equal(parseOrcaNav({ tab: "nonsense" }).tab, "overview");
    assert.equal(parseOrcaNav({ tab: "repos" }).tab, "projects");
    assert.equal(parseOrcaNav({}).tab, "overview");

    // 不属于该 tab 的对象参数被丢弃
    assert.equal(buildOrcaHref({ tab: "projects", project: "p1", bot: "b1", item: "i1", worker: "w" }), "/orca?tab=projects&project=p1");
    assert.equal(buildOrcaHref({ tab: "runs", worker: "d1", session: "s1" }), "/orca?tab=runs&worker=d1");
    assert.equal(buildOrcaHref({ tab: "sessions", session: "s1", bot: "b" }), "/orca?tab=sessions&session=s1");
    assert.equal(buildOrcaHref({ tab: "overview", project: "p1" }), "/orca?tab=overview");
    assert.equal(buildOrcaHref({ tab: "hosts" }), "/orca?tab=hosts");
  });

  it("projectMatchesFilter：别名/远端标签大小写不敏感命中；category/bound/agent 过滤", () => {
    const row = {
      displayName: "货运识别",
      aliases: ["freight", "huoyun"],
      category: "cross_git",
      remote: { summary: "主远端 GitHub", primary: { label: "org/freight-ocr" }, mirrors: [] },
      remoteKeys: ["github:org/freight-ocr"],
      boundProjects: [{ projectId: "p" }],
      activeAgentCount: 2,
      instances: [{ id: "inst-1" }],
    };
    assert.equal(projectMatchesFilter(row, { q: "Freight" }), true, "别名命中");
    assert.equal(projectMatchesFilter(row, { q: "货运" }), true, "中文名命中");
    assert.equal(projectMatchesFilter(row, { q: "FREIGHT-OCR" }), true, "远端标签命中");
    assert.equal(projectMatchesFilter(row, { q: "不存在" }), false);
    assert.equal(projectMatchesFilter(row, { category: "cross_git" }), true);
    assert.equal(projectMatchesFilter(row, { category: "folder" }), false);
    assert.equal(projectMatchesFilter(row, { bound: "bound" }), true);
    assert.equal(projectMatchesFilter(row, { bound: "unbound" }), false);
    assert.equal(projectMatchesFilter(row, { hasActiveAgent: true }), true);
    assert.equal(projectMatchesFilter(row, { instanceId: "inst-1" }), true);
    assert.equal(projectMatchesFilter(row, { instanceId: "inst-x" }), false);
    assert.equal(projectMatchesFilter({ ...row, activeAgentCount: 0 }, { hasActiveAgent: true }), false);
  });

  it("foldToolEntries：连续工具条目折叠、连续重复合并、消息不折叠", () => {
    const msg = (id: string, content: string) => ({ id, seq: 0, kind: "message", role: "assistant", content });
    const tool = (id: string, name: string, extra = "") => ({ id, seq: 0, kind: "tool_group", content: JSON.stringify({ name, extra }), toolGroup: { name } });
    const entries = [
      msg("m1", "开始"),
      tool("t1", "Read"), tool("t2", "Read"), tool("t3", "Bash"),
      msg("m2", "中间"),
      tool("t4", "Edit"),
    ];
    const folded = foldToolEntries(entries);
    assert.equal(folded.length, 4);
    assert.equal(folded[0].type, "entry");
    assert.equal(folded[1].type, "tools");
    if (folded[1].type === "tools") {
      assert.equal(folded[1].count, 3);
      assert.match(folded[1].summary, /Read ×2/);
      assert.match(folded[1].summary, /Bash ×1/);
    }
    // 单个工具条目不折叠成组
    assert.equal(folded[3].type, "entry");
    // 20 个连续工具调用只产生一个折叠组
    const many = Array.from({ length: 20 }, (_, i) => tool(`x${i}`, "Read"));
    const foldedMany = foldToolEntries(many);
    assert.equal(foldedMany.length, 1);
    assert.equal(foldedMany[0].type, "tools");
    if (foldedMany[0].type === "tools") assert.equal(foldedMany[0].count, 20);
  });

  it("fmtRelative / fmtDuration 中文格式化", () => {
    const now = new Date("2026-01-01T12:00:00Z");
    assert.equal(fmtRelative(null, now), "—");
    assert.equal(fmtRelative("2026-01-01T11:59:40Z", now), "刚刚");
    assert.equal(fmtRelative("2026-01-01T11:30:00Z", now), "30 分钟前");
    assert.equal(fmtRelative("2026-01-01T09:00:00Z", now), "3 小时前");
    assert.equal(fmtRelative("2025-12-30T12:00:00Z", now), "2 天前");
    assert.equal(fmtRelative("2026-01-01T13:00:00Z", now), "1 小时后");
    assert.match(fmtRelative("2025-01-01T00:00:00Z", now), /^2025-01-01$/);
    assert.equal(fmtDuration(500), "0 秒");
    assert.equal(fmtDuration(59_000), "59 秒");
    assert.equal(fmtDuration(60_000), "1 分钟");
    assert.equal(fmtDuration(3_600_000), "1 小时");
    assert.equal(fmtDuration(5_400_000), "1 小时 30 分");
    assert.equal(fmtDuration(90_000_000), "1 天 1 小时");
    assert.equal(fmtDuration(null), "—");
  });

  it("workerStateMeta 未知状态诚实回退", () => {
    assert.equal(workerStateMeta("running").settled, false);
    assert.equal(workerStateMeta("failed").settled, true);
    assert.equal(workerStateMeta("mystery").label, "mystery");
    assert.equal(workerStateMeta(null).label, "未知");
  });
});

describe("orca v3 座舱纯 helper", () => {
  it("orcaRunStepperState：MERGED 全部 done；进行中状态 current 定位正确；失败停留原阶段", async () => {
    const { orcaRunStepperState } = await import("@/lib/orca/v3/ui-shared");
    assert.deepEqual(orcaRunStepperState("MERGED").map((s) => s.state), ["done", "done", "done", "done"]);
    assert.deepEqual(orcaRunStepperState("AWAITING_APPROVAL").map((s) => s.state), ["done", "current", "todo", "todo"]);
    assert.deepEqual(orcaRunStepperState("QA_REVIEWING").map((s) => s.state), ["done", "done", "current", "todo"]);
    assert.deepEqual(orcaRunStepperState("PR_READY").map((s) => s.state), ["done", "done", "done", "current"]);
    assert.deepEqual(orcaRunStepperState("QUEUED").map((s) => s.state), ["current", "todo", "todo", "todo"]);
    assert.equal(orcaRunStepperState("FAILED")[0].state, "current");
    assert.equal(orcaRunStepperState("CANCELED")[0].state, "current");
  });

  it("cockpitHostOptionLabel：不就绪附原因，就绪省略", async () => {
    const { cockpitHostOptionLabel } = await import("@/lib/orca/v3/ui-shared");
    assert.equal(cockpitHostOptionLabel({ instanceName: "MimoMac", branch: "main", ready: true }), "MimoMac · main");
    assert.equal(cockpitHostOptionLabel({ instanceName: "MimoMac", branch: "main", ready: false, notReadyReason: "目录缺失" }), "MimoMac · main（目录缺失）");
    assert.equal(cockpitHostOptionLabel({ instanceName: "WinPC" }), "WinPC");
  });
});
