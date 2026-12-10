import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ORCA_TABS,
  buildOrcaHref,
  foldChatStreamEntries,
  foldToolEntries,
  fmtDuration,
  fmtRelative,
  isNoReplyEntry,
  isSystemMailEntry,
  parseOrcaNav,
  parseSystemMailMeta,
  projectMatchesFilter,
  tokenizeChatInlineRefs,
  workerStateMeta,
} from "@/lib/orca/v3/ui-shared";

describe("orca v3/v4 ui-shared 纯 helper", () => {
  it("N1：仅有 3 个页签；parseOrcaNav/buildOrcaHref 兼容 repos/runs/hosts/sessions 旧深链", () => {
    assert.deepEqual(
      ORCA_TABS.map((t) => t.key),
      ["overview", "bots", "projects"],
    );

    const nav = parseOrcaNav({ tab: "bots", bot: "b1", session: "s1", item: "uid x", q: "货运" });
    assert.equal(nav.tab, "bots");
    assert.equal(nav.bot, "b1");
    assert.equal(nav.session, "s1");
    const href = buildOrcaHref(nav);
    assert.equal(href, `/orca?tab=bots&bot=b1&item=uid+x&session=s1&q=${encodeURIComponent("货运")}`);
    const back = parseOrcaNav(new URLSearchParams(href.split("?")[1]));
    assert.deepEqual(back, nav);

    assert.equal(parseOrcaNav({ tab: "nonsense" }).tab, "overview");
    assert.equal(parseOrcaNav({ tab: "repos" }).tab, "projects");
    assert.equal(parseOrcaNav({ tab: "runs" }).tab, "overview");
    assert.equal(parseOrcaNav({ tab: "hosts" }).tab, "overview");
    assert.deepEqual(parseOrcaNav({ tab: "sessions", session: "s1" }), { tab: "bots", session: "s1" });
    assert.equal(parseOrcaNav({}).tab, "overview");

    // 不属于该 tab 的对象参数被丢弃
    assert.equal(buildOrcaHref({ tab: "projects", project: "p1", bot: "b1", item: "i1" }), "/orca?tab=projects&project=p1");
    assert.equal(buildOrcaHref({ tab: "bots", session: "s1", bot: "b1", project: "p1" }), "/orca?tab=bots&bot=b1&session=s1");
    assert.equal(buildOrcaHref({ tab: "overview", project: "p1" }), "/orca?tab=overview");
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

  it("C2：foldChatStreamEntries 折叠连续系统信件、默认隐藏 NO_REPLY、保留工具折叠", () => {
    const userMsg = (id: string, seq: number, content: string) => ({ id, seq, kind: "message", role: "user", content });
    const botMsg = (id: string, seq: number, content: string) => ({ id, seq, kind: "message", role: "assistant", content });
    const tool = (id: string, seq: number, name: string) => ({ id, seq, kind: "tool_group", content: JSON.stringify({ name }), toolGroup: { name } });

    const mail1 = userMsg("sm1", 1, "──── From: worker-a (worker_done) ────\n已完成测试");
    const mail2 = userMsg("sm2", 2, "──── From: worker-b (status) ────\n进度 80%");
    assert.equal(isSystemMailEntry(mail1), true);
    assert.deepEqual(parseSystemMailMeta(mail1.content), { from: "worker-a", mailType: "worker_done" });
    assert.equal(isNoReplyEntry(botMsg("nr1", 3, "  NO_REPLY \n")), true);
    assert.equal(isNoReplyEntry(userMsg("u_nr", 3, "NO_REPLY")), false);

    const stream = [
      userMsg("u1", 0, "请推进一下"),
      mail1,
      mail2,
      botMsg("nr1", 3, "NO_REPLY"),
      tool("t1", 4, "Read"),
      tool("t2", 5, "Edit"),
      botMsg("b1", 6, "已汇总结果，详见 (item:86) 与 PRJ001-12"),
      botMsg("nr2", 7, "\nNO_REPLY\t"),
    ];

    const hiddenRes = foldChatStreamEntries(stream);
    assert.equal(hiddenRes.hiddenNoReplyCount, 2);
    assert.equal(hiddenRes.items.length, 4);
    assert.equal(hiddenRes.items[0].type, "entry");
    assert.equal(hiddenRes.items[1].type, "system_mail");
    if (hiddenRes.items[1].type === "system_mail") {
      assert.equal(hiddenRes.items[1].count, 2);
      assert.match(hiddenRes.items[1].summary, /worker-a/);
      assert.match(hiddenRes.items[1].summary, /worker-b/);
    }
    assert.equal(hiddenRes.items[2].type, "tools");
    assert.equal(hiddenRes.items[3].type, "entry");

    const shownRes = foldChatStreamEntries(stream, { showNoReply: true });
    assert.equal(shownRes.hiddenNoReplyCount, 2);
    assert.equal(shownRes.items.length, 6);
  });

  it("C2：tokenizeChatInlineRefs 精准解析 (item:NN)/Item #NN 与已验权 taskRefs，不误判 UTF-8/GPT-4/未授权编号", () => {
    const tokens = tokenizeChatInlineRefs(
      "请看 (item:86) 和 Item #92，关联 PRJ001-12；不要误判 UTF-8、GPT-4、SHA-256 或 SECRET-99。",
      [{ code: "PRJ001-12", taskId: "tid_12", title: "联调任务", href: "/pms/tasks/tid_12" }],
    );
    const itemRefs = tokens.filter((t) => t.type === "item_ref");
    const taskRefs = tokens.filter((t) => t.type === "task_ref");
    assert.deepEqual(itemRefs.map((t) => t.number), [86, 92]);
    assert.equal(taskRefs.length, 1);
    assert.equal(taskRefs[0].code, "PRJ001-12");
    assert.equal(taskRefs[0].href, "/pms/tasks/tid_12");
    const joinedText = tokens.filter((t) => t.type === "text").map((t) => t.value).join("");
    assert.ok(joinedText.includes("UTF-8"));
    assert.ok(joinedText.includes("GPT-4"));
    assert.ok(joinedText.includes("SHA-256"));
    assert.ok(joinedText.includes("SECRET-99"));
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
